import type { BackendProfile, BackendRule } from './messages';

/**
 * Per-key local SWR snapshot & conditional-GET (ETag) cache stored in
 * chrome.storage.local.
 *
 * ARCHITECTURE (MV3 Cross-Realm Safety + Quota Efficiency):
 * - Every ETag entry, origin profile list, profile target (policies/anchors),
 *   and anchor rule list is stored under its own dedicated chrome.storage.local
 *   key (`pm.etag.v2:*`, `pm.profiles.v2:*`, `pm.profile.v2:*`, `pm.rules.v2:*`).
 * - Writing an entry NEVER performs a read-modify-write on a shared mega-blob,
 *   eliminating lost-update races between the Popup JS realm and the MV3
 *   Background Service Worker JS realm.
 * - `BackendRule[]` lists are stored ONCE under `pm.rules.v2:<origin>:<profileId>:<anchor>`
 *   alongside compact per-page ETag metadata (zero 2x duplication with HTTP ETag
 *   entries or popup snapshots).
 * - Legacy v1 mega-blob keys are read-only fallbacks during migration and are
 *   cleaned up once v2 writes occur.
 *
 * SECURITY INVARIANT:
 * - NEVER persists `/api/v1/meta` or `/api/v1/extension/bootstrap` capabilities
 *   (preserves fail-closed downgrade protection if a server rolls back).
 * - NEVER persists `adminKey`, `/local-fetch-spec`, or any secret material.
 * - Strictly scoped by `backendOrigin` (and `profileId` for profile-scoped data).
 */

export const HTTP_ETAG_KEY_PREFIX = 'pm.etag.v2:';
export const PROFILES_SNAPSHOT_KEY_PREFIX = 'pm.profiles.v2:';
export const PROFILE_TARGET_KEY_PREFIX = 'pm.profile.v2:';
export const ANCHOR_RULES_KEY_PREFIX = 'pm.rules.v2:';

const LEGACY_HTTP_ETAG_CACHE_KEY = 'proxymanager.httpEtagCache.v1';
const LEGACY_POPUP_SNAPSHOT_KEY = 'proxymanager.popupSnapshot.v1';

export const MAX_HTTP_CACHE_ENTRIES = 32;
export const MAX_PROFILES_SNAPSHOTS = 8;
export const MAX_ANCHOR_ENTRIES_PER_PROFILE = 8;
const EVICTION_CHECK_INTERVAL = 8;

export interface LocalStorageLike {
  get(keys?: string | string[] | null): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove?(keys: string | string[]): Promise<void>;
}

function defaultLocalStorage(): LocalStorageLike | null {
  const g = globalThis as {
    chrome?: { storage?: { local?: LocalStorageLike } };
    browser?: { storage?: { local?: LocalStorageLike } };
  };
  return g.browser?.storage?.local ?? g.chrome?.storage?.local ?? null;
}

interface RealmStorageState {
  etagKeys: Set<string>;
  ruleKeys: Set<string>;
  profileKeys: Set<string>;
  etagWriteCount: number;
  ruleWriteCount: number;
  profileWriteCount: number;
  legacyEtagCleaned: boolean;
  legacySnapshotCleaned: boolean;
}

const realmStateByStorage = new WeakMap<LocalStorageLike, RealmStorageState>();

function getRealmState(storage: LocalStorageLike): RealmStorageState {
  let state = realmStateByStorage.get(storage);
  if (!state) {
    state = {
      etagKeys: new Set(),
      ruleKeys: new Set(),
      profileKeys: new Set(),
      etagWriteCount: 0,
      ruleWriteCount: 0,
      profileWriteCount: 0,
      legacyEtagCleaned: false,
      legacySnapshotCleaned: false,
    };
    realmStateByStorage.set(storage, state);
  }
  return state;
}

export interface HttpEtagEntry<T = unknown> {
  etag: string;
  body: T;
  updatedAt: number;
}

export interface RulePageEtagMeta {
  etag: string;
  offset: number;
  limit: number;
  start: number;
  count: number;
  total: number;
  configVersion: number;
}

export interface CachedAnchorRulesEntry {
  origin: string;
  profileId: string;
  anchor: string;
  rules: BackendRule[];
  updatedAt: number;
  pages?: Record<string, RulePageEtagMeta>;
}

export interface ProfilesSnapshotEntry {
  origin: string;
  profiles: BackendProfile[];
  updatedAt: number;
}

export interface ProfileTargetSnapshotEntry {
  origin: string;
  profileId: string;
  policies: string[];
  anchors: string[];
  updatedAt: number;
}

export interface ProfileSnapshot {
  policies: string[];
  anchors: string[];
  updatedAt: number;
  rulesByAnchor: Record<string, { rules: BackendRule[]; updatedAt: number }>;
}

export interface OriginSnapshot {
  profiles: BackendProfile[];
  profilesUpdatedAt: number;
  byProfile: Record<string, ProfileSnapshot>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

async function readSingleKey(
  storage: LocalStorageLike,
  key: string,
): Promise<unknown> {
  try {
    const res = await storage.get(key);
    return res?.[key];
  } catch {
    return undefined;
  }
}

async function readAllItems(
  storage: LocalStorageLike,
  fallbackKeys?: Iterable<string>,
): Promise<Record<string, unknown>> {
  try {
    const all = await storage.get(null);
    if (isPlainRecord(all) && Object.keys(all).length > 0) {
      return all;
    }
  } catch {
    // Fall through to per-key fallback for minimal storage mocks.
  }
  const out: Record<string, unknown> = {};
  if (fallbackKeys) {
    for (const key of fallbackKeys) {
      const value = await readSingleKey(storage, key);
      if (value !== undefined && value !== null) {
        out[key] = value;
      }
    }
  }
  return out;
}

async function removeKeys(
  storage: LocalStorageLike,
  keys: string[],
): Promise<void> {
  if (keys.length === 0) return;
  try {
    if (typeof storage.remove === 'function') {
      await storage.remove(keys);
    } else {
      const cleared: Record<string, unknown> = {};
      for (const key of keys) cleared[key] = null;
      await storage.set(cleared);
    }
  } catch {
    // Non-fatal cache cleanup failure.
  }
}

async function cleanupLegacyKeyOnce(
  storage: LocalStorageLike,
  key: string,
  flag: 'legacyEtagCleaned' | 'legacySnapshotCleaned',
): Promise<void> {
  const state = getRealmState(storage);
  if (state[flag]) return;
  state[flag] = true;
  const existing = await readSingleKey(storage, key);
  if (existing !== undefined && existing !== null) {
    await removeKeys(storage, [key]);
  }
}

/* ─── Deterministic Per-Entry Storage Keys ────────────────────────────────── */

export function httpCacheKey(origin: string, path: string): string {
  return `${origin}|${path}`;
}

export function httpEtagStorageKey(origin: string, path: string): string {
  return `${HTTP_ETAG_KEY_PREFIX}${httpCacheKey(origin, path)}`;
}

export function profilesSnapshotKey(origin: string): string {
  return `${PROFILES_SNAPSHOT_KEY_PREFIX}${origin}`;
}

export function profileTargetSnapshotKey(
  origin: string,
  profileId: string,
): string {
  return `${PROFILE_TARGET_KEY_PREFIX}${origin}:${profileId}`;
}

export function anchorRulesStorageKey(
  origin: string,
  profileId: string,
  anchor: string,
): string {
  return `${ANCHOR_RULES_KEY_PREFIX}${origin}:${profileId}:${anchor}`;
}

/* ─── Bounded LRU Eviction (Remove-Only, Zero Live-Key Overwrite) ─────────── */

async function evictExcessKeys(
  storage: LocalStorageLike,
  prefix: string,
  maxEntries: number,
  knownKeys: Set<string>,
  filter?: (key: string, value: Record<string, unknown>) => boolean,
): Promise<void> {
  const all = await readAllItems(storage, knownKeys);
  const candidates: Array<{ key: string; updatedAt: number }> = [];
  for (const [key, value] of Object.entries(all)) {
    if (!key.startsWith(prefix) || !isPlainRecord(value)) continue;
    if (filter && !filter(key, value)) continue;
    const updatedAt =
      typeof value.updatedAt === 'number' ? value.updatedAt : 0;
    candidates.push({ key, updatedAt });
  }
  if (candidates.length <= maxEntries) return;
  candidates.sort((a, b) => b.updatedAt - a.updatedAt);
  const excess = candidates.slice(maxEntries).map((c) => c.key);
  for (const key of excess) knownKeys.delete(key);
  await removeKeys(storage, excess);
}

/* ─── Per-Key HTTP ETag Cache ─────────────────────────────────────────────── */

export async function getHttpEtagEntry<T>(
  origin: string,
  path: string,
  storage: LocalStorageLike | null = defaultLocalStorage(),
): Promise<HttpEtagEntry<T> | null> {
  if (!storage) return null;
  const key = httpEtagStorageKey(origin, path);
  const raw = await readSingleKey(storage, key);
  if (isPlainRecord(raw) && typeof raw.etag === 'string') {
    return raw as unknown as HttpEtagEntry<T>;
  }

  // Clean read-only fallback for legacy v1 blob before migration completes.
  const state = getRealmState(storage);
  if (!state.legacyEtagCleaned) {
    const legacy = await readSingleKey(storage, LEGACY_HTTP_ETAG_CACHE_KEY);
    if (isPlainRecord(legacy)) {
      const entry = legacy[httpCacheKey(origin, path)];
      if (isPlainRecord(entry) && typeof entry.etag === 'string') {
        return entry as unknown as HttpEtagEntry<T>;
      }
    } else {
      state.legacyEtagCleaned = true;
    }
  }
  return null;
}

export async function setHttpEtagEntry<T>(
  origin: string,
  path: string,
  etag: string,
  body: T,
  storage: LocalStorageLike | null = defaultLocalStorage(),
): Promise<void> {
  if (!storage) return;
  const key = httpEtagStorageKey(origin, path);
  const entry: HttpEtagEntry<T> = { etag, body, updatedAt: Date.now() };
  try {
    await storage.set({ [key]: entry });
  } catch {
    return;
  }

  const state = getRealmState(storage);
  state.etagKeys.add(key);
  state.etagWriteCount += 1;

  if (!state.legacyEtagCleaned) {
    await cleanupLegacyKeyOnce(
      storage,
      LEGACY_HTTP_ETAG_CACHE_KEY,
      'legacyEtagCleaned',
    );
  }
  if (
    state.etagKeys.size > MAX_HTTP_CACHE_ENTRIES ||
    state.etagWriteCount % EVICTION_CHECK_INTERVAL === 0
  ) {
    await evictExcessKeys(
      storage,
      HTTP_ETAG_KEY_PREFIX,
      MAX_HTTP_CACHE_ENTRIES,
      state.etagKeys,
    );
  }
}

export async function invalidateHttpEtagPrefix(
  origin: string,
  pathPrefix: string,
  storage: LocalStorageLike | null = defaultLocalStorage(),
): Promise<void> {
  if (!storage) return;
  const state = getRealmState(storage);
  const fullPrefix = `${HTTP_ETAG_KEY_PREFIX}${origin}|${pathPrefix}`;
  const all = await readAllItems(storage, state.etagKeys);
  const keysToRemove: string[] = [];
  for (const key of Object.keys(all)) {
    if (key.startsWith(fullPrefix)) {
      keysToRemove.push(key);
      state.etagKeys.delete(key);
    }
  }
  if (keysToRemove.length > 0) {
    await removeKeys(storage, keysToRemove);
  }
  await cleanupLegacyKeyOnce(
    storage,
    LEGACY_HTTP_ETAG_CACHE_KEY,
    'legacyEtagCleaned',
  );
  if (pathPrefix.startsWith('/api/v1/rules')) {
    await invalidateAnchorRulesEtags(origin, undefined, storage);
  }
}

/* ─── Single-Copy Per-Anchor Rules Cache (`pm.rules.v2:*`) ────────────────── */

export async function getAnchorRulesCacheEntry(
  origin: string,
  profileId: string,
  anchor: string,
  storage: LocalStorageLike | null = defaultLocalStorage(),
): Promise<CachedAnchorRulesEntry | null> {
  if (!storage || !origin || !profileId || !anchor) return null;
  const key = anchorRulesStorageKey(origin, profileId, anchor);
  const raw = await readSingleKey(storage, key);
  if (isPlainRecord(raw) && Array.isArray(raw.rules)) {
    return raw as unknown as CachedAnchorRulesEntry;
  }

  // Read-only fallback to legacy v1 popup snapshot if present.
  const state = getRealmState(storage);
  if (!state.legacySnapshotCleaned) {
    const legacy = await readSingleKey(storage, LEGACY_POPUP_SNAPSHOT_KEY);
    if (isPlainRecord(legacy)) {
      const originEntry = legacy[origin];
      if (isPlainRecord(originEntry) && isPlainRecord(originEntry.byProfile)) {
        const profileEntry = originEntry.byProfile[profileId];
        if (
          isPlainRecord(profileEntry) &&
          isPlainRecord(profileEntry.rulesByAnchor)
        ) {
          const anchorEntry = profileEntry.rulesByAnchor[anchor];
          if (isPlainRecord(anchorEntry) && Array.isArray(anchorEntry.rules)) {
            return {
              origin,
              profileId,
              anchor,
              rules: anchorEntry.rules as BackendRule[],
              updatedAt:
                typeof anchorEntry.updatedAt === 'number'
                  ? anchorEntry.updatedAt
                  : 0,
            };
          }
        }
      }
    } else {
      state.legacySnapshotCleaned = true;
    }
  }
  return null;
}

export async function saveAnchorRulesCacheEntry(
  origin: string,
  profileId: string,
  anchor: string,
  rules: BackendRule[],
  pages?: Record<string, RulePageEtagMeta>,
  storage: LocalStorageLike | null = defaultLocalStorage(),
): Promise<void> {
  if (!storage || !origin || !profileId || !anchor) return;
  const key = anchorRulesStorageKey(origin, profileId, anchor);
  const entry: CachedAnchorRulesEntry = {
    origin,
    profileId,
    anchor,
    rules,
    updatedAt: Date.now(),
    ...(pages && Object.keys(pages).length > 0 ? { pages } : {}),
  };
  try {
    await storage.set({ [key]: entry });
  } catch {
    return;
  }

  const state = getRealmState(storage);
  state.ruleKeys.add(key);
  state.ruleWriteCount += 1;

  if (!state.legacySnapshotCleaned) {
    await cleanupLegacyKeyOnce(
      storage,
      LEGACY_POPUP_SNAPSHOT_KEY,
      'legacySnapshotCleaned',
    );
  }
  if (
    state.ruleKeys.size > MAX_ANCHOR_ENTRIES_PER_PROFILE ||
    state.ruleWriteCount % EVICTION_CHECK_INTERVAL === 0
  ) {
    await evictExcessKeys(
      storage,
      ANCHOR_RULES_KEY_PREFIX,
      MAX_ANCHOR_ENTRIES_PER_PROFILE,
      state.ruleKeys,
      (_k, value) => value.origin === origin && value.profileId === profileId,
    );
  }
}

export async function invalidateAnchorRulesEtags(
  origin: string,
  profileId?: string,
  storage: LocalStorageLike | null = defaultLocalStorage(),
): Promise<void> {
  if (!storage || !origin) return;
  const state = getRealmState(storage);
  const all = await readAllItems(storage, state.ruleKeys);
  const updates: Record<string, CachedAnchorRulesEntry> = {};
  for (const [key, value] of Object.entries(all)) {
    if (!key.startsWith(ANCHOR_RULES_KEY_PREFIX) || !isPlainRecord(value)) {
      continue;
    }
    if (value.origin !== origin) continue;
    if (profileId && value.profileId !== profileId) continue;
    if (!value.pages) continue;
    const { pages: _dropped, ...rest } = value as unknown as CachedAnchorRulesEntry;
    updates[key] = rest;
  }
  if (Object.keys(updates).length > 0) {
    try {
      await storage.set(updates);
    } catch {
      // Non-fatal invalidation failure.
    }
  }
}

export async function getCachedAnchorRules(
  origin: string,
  profileId: string,
  anchor: string,
  storage: LocalStorageLike | null = defaultLocalStorage(),
): Promise<BackendRule[] | null> {
  const entry = await getAnchorRulesCacheEntry(origin, profileId, anchor, storage);
  return Array.isArray(entry?.rules) ? entry.rules : null;
}

export async function saveCachedAnchorRules(
  origin: string,
  profileId: string,
  anchor: string,
  rules: BackendRule[],
  storage: LocalStorageLike | null = defaultLocalStorage(),
): Promise<void> {
  await saveAnchorRulesCacheEntry(
    origin,
    profileId,
    anchor,
    rules,
    undefined,
    storage,
  );
}

/* ─── Per-Key Popup SWR Snapshot Cache ────────────────────────────────────── */

export async function getProfilesSnapshot(
  origin: string,
  storage: LocalStorageLike | null = defaultLocalStorage(),
): Promise<BackendProfile[] | null> {
  if (!storage || !origin) return null;
  const raw = await readSingleKey(storage, profilesSnapshotKey(origin));
  if (isPlainRecord(raw) && Array.isArray(raw.profiles)) {
    return raw.profiles as BackendProfile[];
  }
  const state = getRealmState(storage);
  if (!state.legacySnapshotCleaned) {
    const legacy = await readSingleKey(storage, LEGACY_POPUP_SNAPSHOT_KEY);
    if (isPlainRecord(legacy)) {
      const originEntry = legacy[origin];
      if (isPlainRecord(originEntry) && Array.isArray(originEntry.profiles)) {
        return originEntry.profiles as BackendProfile[];
      }
    } else {
      state.legacySnapshotCleaned = true;
    }
  }
  return null;
}

export async function getProfileTargetSnapshot(
  origin: string,
  profileId: string,
  storage: LocalStorageLike | null = defaultLocalStorage(),
): Promise<{ policies: string[]; anchors: string[]; updatedAt: number } | null> {
  if (!storage || !origin || !profileId) return null;
  const raw = await readSingleKey(
    storage,
    profileTargetSnapshotKey(origin, profileId),
  );
  if (
    isPlainRecord(raw) &&
    Array.isArray(raw.policies) &&
    Array.isArray(raw.anchors)
  ) {
    return {
      policies: raw.policies as string[],
      anchors: raw.anchors as string[],
      updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
    };
  }
  const state = getRealmState(storage);
  if (!state.legacySnapshotCleaned) {
    const legacy = await readSingleKey(storage, LEGACY_POPUP_SNAPSHOT_KEY);
    if (isPlainRecord(legacy)) {
      const originEntry = legacy[origin];
      if (isPlainRecord(originEntry) && isPlainRecord(originEntry.byProfile)) {
        const profileEntry = originEntry.byProfile[profileId];
        if (
          isPlainRecord(profileEntry) &&
          Array.isArray(profileEntry.policies) &&
          Array.isArray(profileEntry.anchors)
        ) {
          return {
            policies: profileEntry.policies as string[],
            anchors: profileEntry.anchors as string[],
            updatedAt:
              typeof profileEntry.updatedAt === 'number'
                ? profileEntry.updatedAt
                : 0,
          };
        }
      }
    } else {
      state.legacySnapshotCleaned = true;
    }
  }
  return null;
}

export async function getOriginSnapshot(
  origin: string,
  storage: LocalStorageLike | null = defaultLocalStorage(),
): Promise<OriginSnapshot | null> {
  if (!storage || !origin) return null;
  const state = getRealmState(storage);
  const profilesRaw = await readSingleKey(storage, profilesSnapshotKey(origin));
  const all = await readAllItems(storage, state.profileKeys);
  const byProfile: Record<string, ProfileSnapshot> = {};

  for (const [key, value] of Object.entries(all)) {
    if (!key.startsWith(PROFILE_TARGET_KEY_PREFIX) || !isPlainRecord(value)) {
      continue;
    }
    if (
      value.origin === origin &&
      typeof value.profileId === 'string' &&
      Array.isArray(value.policies) &&
      Array.isArray(value.anchors)
    ) {
      byProfile[value.profileId] = {
        policies: value.policies as string[],
        anchors: value.anchors as string[],
        updatedAt: typeof value.updatedAt === 'number' ? value.updatedAt : 0,
        rulesByAnchor: {},
      };
    }
  }

  if (isPlainRecord(profilesRaw) && Array.isArray(profilesRaw.profiles)) {
    return {
      profiles: profilesRaw.profiles as BackendProfile[],
      profilesUpdatedAt:
        typeof profilesRaw.updatedAt === 'number' ? profilesRaw.updatedAt : 0,
      byProfile,
    };
  }
  if (Object.keys(byProfile).length > 0) {
    return {
      profiles: [],
      profilesUpdatedAt: 0,
      byProfile,
    };
  }

  // Legacy v1 fallback
  if (!state.legacySnapshotCleaned) {
    const legacy = await readSingleKey(storage, LEGACY_POPUP_SNAPSHOT_KEY);
    if (isPlainRecord(legacy)) {
      const entry = legacy[origin];
      if (isPlainRecord(entry) && Array.isArray(entry.profiles)) {
        return entry as unknown as OriginSnapshot;
      }
    } else {
      state.legacySnapshotCleaned = true;
    }
  }
  return null;
}

export async function saveProfilesSnapshot(
  origin: string,
  profiles: BackendProfile[],
  storage: LocalStorageLike | null = defaultLocalStorage(),
): Promise<void> {
  if (!storage || !origin) return;
  const key = profilesSnapshotKey(origin);
  const entry: ProfilesSnapshotEntry = {
    origin,
    profiles,
    updatedAt: Date.now(),
  };
  try {
    await storage.set({ [key]: entry });
  } catch {
    return;
  }
  await cleanupLegacyKeyOnce(
    storage,
    LEGACY_POPUP_SNAPSHOT_KEY,
    'legacySnapshotCleaned',
  );
}

export async function saveProfileTargetSnapshot(
  origin: string,
  profileId: string,
  policies: string[],
  anchors: string[],
  storage: LocalStorageLike | null = defaultLocalStorage(),
): Promise<void> {
  if (!storage || !origin || !profileId) return;
  const key = profileTargetSnapshotKey(origin, profileId);
  const entry: ProfileTargetSnapshotEntry = {
    origin,
    profileId,
    policies,
    anchors,
    updatedAt: Date.now(),
  };
  try {
    await storage.set({ [key]: entry });
  } catch {
    return;
  }

  const state = getRealmState(storage);
  state.profileKeys.add(key);
  state.profileWriteCount += 1;

  if (!state.legacySnapshotCleaned) {
    await cleanupLegacyKeyOnce(
      storage,
      LEGACY_POPUP_SNAPSHOT_KEY,
      'legacySnapshotCleaned',
    );
  }
  if (
    state.profileKeys.size > MAX_PROFILES_SNAPSHOTS ||
    state.profileWriteCount % EVICTION_CHECK_INTERVAL === 0
  ) {
    await evictExcessKeys(
      storage,
      PROFILE_TARGET_KEY_PREFIX,
      MAX_PROFILES_SNAPSHOTS,
      state.profileKeys,
      (_k, value) => value.origin === origin,
    );
  }
}

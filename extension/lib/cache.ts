import type { BackendProfile, BackendRule } from './messages';

/**
 * Local SWR snapshot & conditional-GET (ETag) cache stored in chrome.storage.local.
 *
 * SECURITY INVARIANT:
 * - NEVER persists `/api/v1/meta` capabilities (preserves fail-closed downgrade
 *   protection if a server rolls back).
 * - NEVER persists `adminKey`, `/local-fetch-spec`, or any secret material.
 * - Strictly scoped by `backendOrigin` (and `profileId` for profile-scoped data).
 */

const HTTP_ETAG_CACHE_KEY = 'proxymanager.httpEtagCache.v1';
const POPUP_SNAPSHOT_KEY = 'proxymanager.popupSnapshot.v1';
const MAX_HTTP_CACHE_ENTRIES = 32;
const MAX_PROFILES_SNAPSHOTS = 8;
const MAX_ANCHOR_ENTRIES_PER_PROFILE = 8;

export interface LocalStorageLike {
  get(keys: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

function defaultLocalStorage(): LocalStorageLike | null {
  const g = globalThis as {
    chrome?: { storage?: { local?: LocalStorageLike } };
    browser?: { storage?: { local?: LocalStorageLike } };
  };
  return g.browser?.storage?.local ?? g.chrome?.storage?.local ?? null;
}

export interface HttpEtagEntry<T = unknown> {
  etag: string;
  body: T;
  updatedAt: number;
}

type HttpEtagStore = Record<string, HttpEtagEntry>;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

async function readHttpStore(storage: LocalStorageLike): Promise<HttpEtagStore> {
  try {
    const res = await storage.get(HTTP_ETAG_CACHE_KEY);
    const raw = res[HTTP_ETAG_CACHE_KEY];
    if (!isPlainRecord(raw)) return {};
    return raw as HttpEtagStore;
  } catch {
    return {};
  }
}

async function writeHttpStore(
  storage: LocalStorageLike,
  store: HttpEtagStore,
): Promise<void> {
  // Evict oldest entries beyond MAX_HTTP_CACHE_ENTRIES.
  const entries = Object.entries(store);
  let trimmed = store;
  if (entries.length > MAX_HTTP_CACHE_ENTRIES) {
    entries.sort((a, b) => (b[1]?.updatedAt ?? 0) - (a[1]?.updatedAt ?? 0));
    trimmed = Object.fromEntries(entries.slice(0, MAX_HTTP_CACHE_ENTRIES));
  }
  try {
    await storage.set({ [HTTP_ETAG_CACHE_KEY]: trimmed });
  } catch {
    // Non-fatal cache write failure.
  }
}

export function httpCacheKey(origin: string, path: string): string {
  return `${origin}|${path}`;
}

export async function getHttpEtagEntry<T>(
  origin: string,
  path: string,
  storage: LocalStorageLike | null = defaultLocalStorage(),
): Promise<HttpEtagEntry<T> | null> {
  if (!storage) return null;
  const store = await readHttpStore(storage);
  const entry = store[httpCacheKey(origin, path)];
  if (!entry || typeof entry.etag !== 'string') return null;
  return entry as HttpEtagEntry<T>;
}

export async function setHttpEtagEntry<T>(
  origin: string,
  path: string,
  etag: string,
  body: T,
  storage: LocalStorageLike | null = defaultLocalStorage(),
): Promise<void> {
  if (!storage) return;
  const store = await readHttpStore(storage);
  store[httpCacheKey(origin, path)] = { etag, body, updatedAt: Date.now() };
  await writeHttpStore(storage, store);
}

export async function invalidateHttpEtagPrefix(
  origin: string,
  pathPrefix: string,
  storage: LocalStorageLike | null = defaultLocalStorage(),
): Promise<void> {
  if (!storage) return;
  const store = await readHttpStore(storage);
  const prefix = `${origin}|${pathPrefix}`;
  let changed = false;
  for (const key of Object.keys(store)) {
    if (key.startsWith(prefix)) {
      delete store[key];
      changed = true;
    }
  }
  if (changed) await writeHttpStore(storage, store);
}

/* ─── Popup SWR Snapshot Cache ────────────────────────────────────────────── */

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

type PopupSnapshotStore = Record<string, OriginSnapshot>;

async function readSnapshotStore(
  storage: LocalStorageLike,
): Promise<PopupSnapshotStore> {
  try {
    const res = await storage.get(POPUP_SNAPSHOT_KEY);
    const raw = res[POPUP_SNAPSHOT_KEY];
    if (!isPlainRecord(raw)) return {};
    return raw as PopupSnapshotStore;
  } catch {
    return {};
  }
}

async function writeSnapshotStore(
  storage: LocalStorageLike,
  store: PopupSnapshotStore,
): Promise<void> {
  try {
    await storage.set({ [POPUP_SNAPSHOT_KEY]: store });
  } catch {
    // Non-fatal cache write failure.
  }
}

export async function getOriginSnapshot(
  origin: string,
  storage: LocalStorageLike | null = defaultLocalStorage(),
): Promise<OriginSnapshot | null> {
  if (!storage || !origin) return null;
  const store = await readSnapshotStore(storage);
  const entry = store[origin];
  if (!entry || !Array.isArray(entry.profiles)) return null;
  return entry;
}

export async function saveProfilesSnapshot(
  origin: string,
  profiles: BackendProfile[],
  storage: LocalStorageLike | null = defaultLocalStorage(),
): Promise<void> {
  if (!storage || !origin) return;
  const store = await readSnapshotStore(storage);
  const existing = store[origin];
  store[origin] = {
    profiles,
    profilesUpdatedAt: Date.now(),
    byProfile: existing?.byProfile ?? {},
  };
  await writeSnapshotStore(storage, store);
}

export async function saveProfileTargetSnapshot(
  origin: string,
  profileId: string,
  policies: string[],
  anchors: string[],
  storage: LocalStorageLike | null = defaultLocalStorage(),
): Promise<void> {
  if (!storage || !origin || !profileId) return;
  const store = await readSnapshotStore(storage);
  const originEntry: OriginSnapshot = store[origin] ?? {
    profiles: [],
    profilesUpdatedAt: 0,
    byProfile: {},
  };
  const existingProfile = originEntry.byProfile[profileId];
  originEntry.byProfile[profileId] = {
    policies,
    anchors,
    updatedAt: Date.now(),
    rulesByAnchor: existingProfile?.rulesByAnchor ?? {},
  };

  // Cap stored profiles per origin to keep local storage lean.
  const profileEntries = Object.entries(originEntry.byProfile);
  if (profileEntries.length > MAX_PROFILES_SNAPSHOTS) {
    profileEntries.sort(
      (a, b) => (b[1]?.updatedAt ?? 0) - (a[1]?.updatedAt ?? 0),
    );
    originEntry.byProfile = Object.fromEntries(
      profileEntries.slice(0, MAX_PROFILES_SNAPSHOTS),
    );
  }
  store[origin] = originEntry;
  await writeSnapshotStore(storage, store);
}

export async function getCachedAnchorRules(
  origin: string,
  profileId: string,
  anchor: string,
  storage: LocalStorageLike | null = defaultLocalStorage(),
): Promise<BackendRule[] | null> {
  const snapshot = await getOriginSnapshot(origin, storage);
  const entry = snapshot?.byProfile?.[profileId]?.rulesByAnchor?.[anchor];
  return Array.isArray(entry?.rules) ? entry.rules : null;
}

export async function saveCachedAnchorRules(
  origin: string,
  profileId: string,
  anchor: string,
  rules: BackendRule[],
  storage: LocalStorageLike | null = defaultLocalStorage(),
): Promise<void> {
  if (!storage || !origin || !profileId || !anchor) return;
  const store = await readSnapshotStore(storage);
  const originEntry: OriginSnapshot = store[origin] ?? {
    profiles: [],
    profilesUpdatedAt: 0,
    byProfile: {},
  };
  const profileEntry: ProfileSnapshot = originEntry.byProfile[profileId] ?? {
    policies: [],
    anchors: [],
    updatedAt: 0,
    rulesByAnchor: {},
  };
  profileEntry.rulesByAnchor[anchor] = { rules, updatedAt: Date.now() };
  const anchorEntries = Object.entries(profileEntry.rulesByAnchor);
  if (anchorEntries.length > MAX_ANCHOR_ENTRIES_PER_PROFILE) {
    anchorEntries.sort(
      (a, b) => (b[1]?.updatedAt ?? 0) - (a[1]?.updatedAt ?? 0),
    );
    profileEntry.rulesByAnchor = Object.fromEntries(
      anchorEntries.slice(0, MAX_ANCHOR_ENTRIES_PER_PROFILE),
    );
  }
  originEntry.byProfile[profileId] = profileEntry;
  store[origin] = originEntry;
  await writeSnapshotStore(storage, store);
}

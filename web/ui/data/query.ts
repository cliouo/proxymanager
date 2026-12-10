'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { getAdminKey, request, withConditionalEtag, withLowPriority } from './api';

/**
 * A deliberately small stale-while-revalidate cache.
 *
 *  - one entry per string key, in-flight requests are de-duplicated;
 *  - components subscribe with useSyncExternalStore (no provider needed);
 *  - `invalidate()` marks matching keys stale and coalesces mounted refetches;
 *  - visibility/focus/online revalidation respects each query's `staleTime`
 *    and sends conditional `If-None-Match` when an ETag is cached.
 */

type Status = 'idle' | 'loading' | 'success' | 'error';

export const DEFAULT_STALE_TIME = 30_000;
const ERROR_COOLDOWN_MS = 5_000;
const MAX_UNMOUNTED_ENTRIES = 80;

interface Entry<T = unknown> {
  data: T | undefined;
  error: unknown;
  status: Status;
  etag: string | undefined;
  updatedAt: number;
  failedAt: number;
  startedAt: number;
  invalidatedAt: number;
  lastAccessedAt: number;
  staleTime: number;
  conditional: boolean;
  promise: Promise<T> | null;
  fetcher: (() => Promise<T>) | null;
  fetchers: Set<() => Promise<T>>;
  staleTimes: Map<() => void, number>;
  listeners: Set<() => void>;
  version: number;
}

const entries = new Map<string, Entry>();
let lastVersionEtag: string | undefined;
let lastConfigVersion: number | null = null;
let versionCheckPromise: Promise<void> | null = null;

/** Seed the global configVersion heartbeat from responses that already report configVersion. */
export function noteConfigVersion(version: number, etag?: string): void {
  if (!Number.isFinite(version) || version < 0) return;
  if (lastConfigVersion === null || version >= lastConfigVersion) {
    lastConfigVersion = version;
    lastVersionEtag = etag ?? `W/"v${version}"`;
  }
}

function entryFor<T>(key: string): Entry<T> {
  let entry = entries.get(key) as Entry<T> | undefined;
  if (!entry) {
    entry = {
      data: undefined,
      error: undefined,
      status: 'idle',
      etag: undefined,
      updatedAt: 0,
      failedAt: 0,
      startedAt: 0,
      invalidatedAt: 0,
      lastAccessedAt: Date.now(),
      staleTime: DEFAULT_STALE_TIME,
      conditional: true,
      promise: null,
      fetcher: null,
      fetchers: new Set(),
      staleTimes: new Map(),
      listeners: new Set(),
      version: 0,
    };
    entries.set(key, entry as Entry);
    evictUnmountedIfNeeded(key);
  } else {
    entry.lastAccessedAt = Date.now();
  }
  return entry;
}

function effectiveStaleTime(entry: Entry): number {
  if (entry.staleTimes.size === 0) return entry.staleTime;
  let min = Infinity;
  for (const ms of entry.staleTimes.values()) {
    if (ms < min) min = ms;
  }
  return Number.isFinite(min) ? min : entry.staleTime;
}

function activeFetcherFor<T>(entry: Entry<T>): (() => Promise<T>) | null {
  for (const fn of entry.fetchers) return fn;
  return entry.fetcher;
}

function evictUnmountedIfNeeded(keepKey?: string): void {
  const unmounted: Array<[string, number]> = [];
  for (const [key, entry] of entries) {
    if (key === keepKey) continue;
    if (entry.listeners.size === 0 && !entry.promise) {
      unmounted.push([key, entry.lastAccessedAt]);
    }
  }
  if (unmounted.length <= MAX_UNMOUNTED_ENTRIES) return;
  unmounted.sort((a, b) => a[1] - b[1]);
  const toDrop = unmounted.length - MAX_UNMOUNTED_ENTRIES;
  for (let i = 0; i < toDrop; i++) {
    entries.delete(unmounted[i][0]);
  }
}

function notify(entry: Entry): void {
  entry.version++;
  for (const listener of entry.listeners) listener();
}

/* ─── persistence ─────────────────────────────────────────────────────
 * List/overview data survives reloads in localStorage, so a cold load
 * paints last session's view at once and revalidates in the background
 * (stale-while-revalidate). Only read models are kept: editors that seed a
 * draft from their document (base YAML, source pipeline, device detail …)
 * always start from a fresh fetch, and every write already carries a
 * version/revision so a briefly stale list can't overwrite newer data.
 * The cache is bound to the admin key it was fetched with (the key itself
 * already lives in localStorage) and cleared on logout.
 */

const STORE_KEY = 'pm.query-cache.v1';
const STORE_MAX_AGE = 7 * 24 * 3600_000;
const ENTRY_MAX_CHARS = 400_000;
const STORE_MAX_CHARS = 2_500_000;

const PERSISTED = [
  /^(workspace-bootstrap|profiles|setup|sources|pools|templates|history:ledger|source-labels)$/,
  /^p:[^:]+:(workspace|dashboard|meta|groups|groups-book|policies|anchors|rule-summary|rule-sets|rule-book|rules-all|devices|chains|preview-meta|summary)$/,
];

export function isPersistedKey(key: string): boolean {
  return PERSISTED.some((pattern) => pattern.test(key));
}

/** FNV-1a: enough to tell admin keys apart without storing one twice. */
function ownerTag(): string | null {
  const secret = getAdminKey();
  if (!secret) return null;
  let hash = 0x811c9dc5;
  for (let i = 0; i < secret.length; i++) {
    hash ^= secret.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

interface Stored {
  owner: string;
  savedAt: number;
  entries: Record<string, unknown>;
  etags?: Record<string, string>;
}

let persistTimer: ReturnType<typeof setTimeout> | null = null;

function writeStore(): void {
  persistTimer = null;
  const owner = ownerTag();
  if (!owner) return;
  const rows: Array<[string, string, string | undefined]> = [];
  for (const [key, entry] of entries) {
    if (entry.data === undefined || !isPersistedKey(key)) continue;
    const json = JSON.stringify(entry.data);
    if (json.length <= ENTRY_MAX_CHARS) rows.push([key, json, entry.etag]);
  }
  // Over budget: drop the biggest entries (rendered previews) first.
  rows.sort((a, b) => a[1].length - b[1].length);
  let total = 0;
  const kept = rows.filter(([, json]) => (total += json.length) <= STORE_MAX_CHARS);
  const etagPairs = kept
    .filter((row): row is [string, string, string] => typeof row[2] === 'string' && row[2].length > 0)
    .map(([key, , etag]) => `${JSON.stringify(key)}:${JSON.stringify(etag)}`);
  const etagsField = etagPairs.length > 0 ? `,"etags":{${etagPairs.join(',')}}` : '';
  const body = `{"owner":${JSON.stringify(owner)},"savedAt":${Date.now()},"entries":{${kept
    .map(([key, json]) => `${JSON.stringify(key)}:${json}`)
    .join(',')}}${etagsField}}`;
  try {
    window.localStorage.setItem(STORE_KEY, body);
  } catch {
    try {
      window.localStorage.removeItem(STORE_KEY);
    } catch {
      /* storage unavailable */
    }
  }
}

function schedulePersist(key: string): void {
  if (typeof window === 'undefined' || !isPersistedKey(key) || persistTimer) return;
  persistTimer = setTimeout(writeStore, 800);
}

function hydrate(): void {
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(STORE_KEY);
  } catch {
    return;
  }
  if (!raw) return;
  try {
    const stored = JSON.parse(raw) as Stored;
    if (stored.owner !== ownerTag() || Date.now() - stored.savedAt > STORE_MAX_AGE) {
      window.localStorage.removeItem(STORE_KEY);
      return;
    }
    const storedEtags =
      stored.etags && typeof stored.etags === 'object' ? (stored.etags as Record<string, unknown>) : undefined;
    for (const [key, data] of Object.entries(stored.entries)) {
      if (!isPersistedKey(key)) continue;
      const entry = entryFor(key);
      entry.data = data;
      const etag = storedEtags?.[key];
      entry.etag = typeof etag === 'string' && etag.length > 0 ? etag : undefined;
      entry.status = 'success';
      // updatedAt 0 = stale: shown immediately, refetched as soon as it mounts.
      entry.updatedAt = 0;
    }
  } catch {
    window.localStorage.removeItem(STORE_KEY);
  }
}

if (typeof window !== 'undefined') hydrate();

export function fetchQuery<T>(
  key: string,
  fetcher: () => Promise<T>,
  force = false,
  start: (fetcher: () => Promise<T>) => Promise<T> = (f) => f(),
): Promise<T> {
  const entry = entryFor<T>(key);
  entry.fetcher = fetcher;
  if (entry.promise && !force) return entry.promise;
  entry.startedAt = Date.now();
  const useEtag = entry.conditional && entry.data !== undefined ? entry.etag : undefined;
  const run = () => withConditionalEtag(useEtag, () => start(fetcher));
  const promise = run().then(
    (outcome) => {
      if (outcome.notModified) {
        if (entry.promise === promise) {
          entry.error = undefined;
          entry.failedAt = 0;
          entry.status = 'success';
          entry.updatedAt = Date.now();
          const nextEtag = outcome.etag ?? entry.etag;
          const etagChanged = nextEtag !== entry.etag;
          entry.etag = nextEtag;
          entry.promise = null;
          notify(entry as Entry);
          if (etagChanged) schedulePersist(key);
        }
        return entry.data as T;
      }
      if (entry.promise === promise) {
        entry.data = outcome.value;
        entry.etag = outcome.etag;
        entry.error = undefined;
        entry.failedAt = 0;
        entry.status = 'success';
        entry.updatedAt = Date.now();
        entry.promise = null;
        notify(entry as Entry);
        schedulePersist(key);
        evictUnmountedIfNeeded(key);
      }
      return outcome.value;
    },
    (error: unknown) => {
      if (entry.promise === promise) {
        entry.error = error;
        entry.failedAt = Date.now();
        // Keep status 'success' when stale data exists so SWR persistence isn't wiped on transient blips.
        entry.status = entry.data !== undefined ? 'success' : 'error';
        entry.promise = null;
        notify(entry as Entry);
      }
      throw error;
    },
  );
  entry.promise = promise;
  if (entry.data === undefined) entry.status = 'loading';
  notify(entry as Entry);
  return promise;
}

export function getQueryData<T>(key: string): T | undefined {
  return entries.get(key)?.data as T | undefined;
}

/** Passively subscribe to cached query data without triggering any network fetch. */
export function useCachedQueryData<T>(key: string | null): T | undefined {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!key) return () => undefined;
      const entry = entryFor<T>(key);
      entry.listeners.add(listener);
      return () => {
        entry.listeners.delete(listener);
        if (entry.listeners.size === 0) evictUnmountedIfNeeded();
      };
    },
    [key],
  );
  useSyncExternalStore(
    key ? subscribe : noopSubscribe,
    () => (key ? entryFor<T>(key).version : -1),
    () => -1,
  );
  return key ? (entries.get(key)?.data as T | undefined) : undefined;
}

export function setQueryData<T>(key: string, updater: T | ((current: T | undefined) => T)): void {
  const entry = entryFor<T>(key);
  entry.data =
    typeof updater === 'function' ? (updater as (current: T | undefined) => T)(entry.data) : updater;
  entry.etag = undefined;
  entry.status = 'success';
  entry.error = undefined;
  entry.failedAt = 0;
  entry.updatedAt = Date.now();
  notify(entry as Entry);
  schedulePersist(key);
}

type Matcher = string | RegExp | ((key: string) => boolean);

function matches(key: string, matcher: Matcher): boolean {
  if (typeof matcher === 'string') {
    if (key === matcher) return true;
    if (matcher.endsWith(':')) return key.startsWith(matcher);
    return key.startsWith(`${matcher}:`) || key.startsWith(`${matcher}?`);
  }
  if (matcher instanceof RegExp) return matcher.test(key);
  return matcher(key);
}

const pendingInvalidations = new Set<string>();
let invalidationScheduled = false;

function flushInvalidations(): void {
  invalidationScheduled = false;
  const keysToRefresh = [...pendingInvalidations];
  pendingInvalidations.clear();
  for (const key of keysToRefresh) {
    const entry = entries.get(key);
    if (!entry || entry.listeners.size === 0) continue;
    const fetcher = activeFetcherFor(entry);
    if (!fetcher) continue;
    // Force only if an in-flight request started *before* this invalidation;
    // coalesce duplicate same-tick invalidations into one request.
    const force = Boolean(entry.promise && entry.startedAt < entry.invalidatedAt);
    fetchQuery(key, fetcher, force).catch(() => undefined);
  }
}

/** Mark matching keys stale; mounted ones refetch coalesced in a microtask. */
export function invalidate(...matchers: Matcher[]): void {
  const now = Date.now();
  let queuedAny = false;
  for (const [key, entry] of entries) {
    if (!matchers.some((m) => matches(key, m))) continue;
    entry.updatedAt = 0;
    entry.failedAt = 0;
    entry.invalidatedAt = now;
    if (entry.listeners.size > 0 && activeFetcherFor(entry)) {
      pendingInvalidations.add(key);
      queuedAny = true;
    }
  }
  if (queuedAny && !invalidationScheduled) {
    invalidationScheduled = true;
    queueMicrotask(flushInvalidations);
  }
}

/** Drop everything (used on logout). */
export function clearQueries(): void {
  entries.clear();
  pendingInvalidations.clear();
  lastVersionEtag = undefined;
  lastConfigVersion = null;
  versionCheckPromise = null;
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = null;
  try {
    window.localStorage.removeItem(STORE_KEY);
  } catch {
    /* storage unavailable / SSR */
  }
}

/** Start loading a key ahead of need (hover/focus intent); no-op while fresh. */
export function prefetchQuery<T>(key: string, fetcher: () => Promise<T>, staleTime = DEFAULT_STALE_TIME): void {
  const entry = entryFor<T>(key);
  entry.staleTime = staleTime;
  if (entry.promise) return;
  if (entry.data !== undefined && Date.now() - entry.updatedAt < staleTime) return;
  // Speculative: sent at low fetch priority (the entry keeps the plain fetcher
  // for later revalidation).
  fetchQuery(key, fetcher, false, (f) => withLowPriority(f)).catch(() => undefined);
}

function getStaleMountedEntries(now: number): Array<[string, Entry, () => Promise<unknown>]> {
  const stale: Array<[string, Entry, () => Promise<unknown>]> = [];
  for (const [key, entry] of entries) {
    if (entry.listeners.size === 0) continue;
    const fetcher = activeFetcherFor(entry);
    if (!fetcher) continue;
    if (entry.data !== undefined && now - entry.failedAt < ERROR_COOLDOWN_MS) continue;
    const ttl = effectiveStaleTime(entry);
    if (now - entry.updatedAt > ttl) {
      stale.push([key, entry, fetcher]);
    }
  }
  return stale;
}

function triggerStaleRevalidation(stale: Array<[string, Entry, () => Promise<unknown>]>): void {
  for (const [key, , fetcher] of stale) {
    fetchQuery(key, fetcher).catch(() => undefined);
  }
}

if (typeof window !== 'undefined') {
  const revalidateActive = () => {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    const checkStartedAt = Date.now();
    const stale = getStaleMountedEntries(checkStartedAt);
    if (stale.length === 0) return;
    if (versionCheckPromise) return;

    let check: Promise<void> | null = null;
    check = (async () => {
      try {
        const outcome = await withConditionalEtag(lastVersionEtag, () =>
          request<{ configVersion?: number; data?: { configVersion?: number } }>('/version', { retries: 0 }),
        );
        const now = Date.now();
        if (outcome.notModified) {
          lastVersionEtag = outcome.etag ?? lastVersionEtag;
          for (const [key, entry, fetcher] of stale) {
            if (entry.invalidatedAt >= checkStartedAt) continue;
            if (entry.data !== undefined) {
              entry.updatedAt = now;
            } else if (entry.listeners.size > 0) {
              fetchQuery(key, fetcher).catch(() => undefined);
            }
          }
          return;
        }
        const payload = outcome.value;
        const nextVersion =
          typeof payload?.configVersion === 'number'
            ? payload.configVersion
            : typeof payload?.data?.configVersion === 'number'
              ? payload.data.configVersion
              : null;
        const nextEtag = outcome.etag ?? (nextVersion !== null ? `W/"v${nextVersion}"` : undefined);
        const unchanged =
          lastConfigVersion !== null && nextVersion !== null && nextVersion === lastConfigVersion;
        if (nextVersion !== null) lastConfigVersion = nextVersion;
        if (nextEtag) lastVersionEtag = nextEtag;
        if (unchanged) {
          for (const [key, entry, fetcher] of stale) {
            if (entry.invalidatedAt >= checkStartedAt) continue;
            if (entry.data !== undefined) {
              entry.updatedAt = now;
            } else if (entry.listeners.size > 0) {
              fetchQuery(key, fetcher).catch(() => undefined);
            }
          }
          return;
        }
        triggerStaleRevalidation(getStaleMountedEntries(now));
      } catch {
        // Fallback for older backends or mocked tests where /api/v1/version returns 404 or fails.
        triggerStaleRevalidation(getStaleMountedEntries(Date.now()));
      } finally {
        if (versionCheckPromise === check) versionCheckPromise = null;
      }
    })();

    versionCheckPromise = check;
  };
  window.addEventListener('focus', revalidateActive);
  window.addEventListener('online', revalidateActive);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') revalidateActive();
  });
}

export interface QueryOptions {
  /** ms a cached value counts as fresh on mount & focus (default 30s). */
  staleTime?: number;
  /** Keep showing the previous key's data while the next key loads. */
  keepPrevious?: boolean;
  /** Poll every n ms while mounted. */
  refreshInterval?: number;
  /** Enable HTTP ETag / If-None-Match conditional requests (default true). */
  conditional?: boolean;
}

export interface QueryResult<T> {
  data: T | undefined;
  error: unknown;
  /** True only while there is nothing to show yet. */
  isLoading: boolean;
  /** True whenever a request for this key is in flight. */
  isValidating: boolean;
  refetch: () => Promise<T | undefined>;
  mutate: (updater: T | ((current: T | undefined) => T)) => void;
}

const noopSubscribe = () => () => undefined;

/** Layout effect on the client (runs before passive effects), plain effect during SSR. */
export const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export function useQuery<T>(
  key: string | null,
  fetcher: () => Promise<T>,
  options: QueryOptions = {},
): QueryResult<T> {
  const { staleTime = DEFAULT_STALE_TIME, keepPrevious = false, refreshInterval, conditional = true } = options;
  const fetcherRef = useRef(fetcher);
  useIsomorphicLayoutEffect(() => {
    fetcherRef.current = fetcher;
  });
  const stableFetcher = useCallback(() => fetcherRef.current(), []);

  const subscribe = useCallback(
    (listener: () => void) => {
      if (!key) return () => undefined;
      const entry = entryFor<T>(key);
      entry.listeners.add(listener);
      entry.fetchers.add(stableFetcher);
      entry.staleTimes.set(listener, staleTime);
      entry.staleTime = effectiveStaleTime(entry as Entry);
      entry.conditional = conditional;
      return () => {
        entry.listeners.delete(listener);
        entry.fetchers.delete(stableFetcher);
        entry.staleTimes.delete(listener);
        if (entry.listeners.size === 0) evictUnmountedIfNeeded();
      };
    },
    [key, stableFetcher, staleTime, conditional],
  );

  useSyncExternalStore(
    key ? subscribe : noopSubscribe,
    () => (key ? entryFor<T>(key).version : -1),
    () => -1,
  );

  useEffect(() => {
    if (!key) return;
    const entry = entryFor<T>(key);
    entry.fetcher = stableFetcher;
    entry.conditional = conditional;
    const now = Date.now();
    const fresh = entry.data !== undefined && now - entry.updatedAt < staleTime;
    const coolingDown = entry.data !== undefined && now - entry.failedAt < ERROR_COOLDOWN_MS;
    if (!fresh && !coolingDown) fetchQuery(key, stableFetcher).catch(() => undefined);
  }, [key, staleTime, stableFetcher, conditional]);

  useEffect(() => {
    if (!key || !refreshInterval) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        fetchQuery(key, stableFetcher).catch(() => undefined);
      }
    }, refreshInterval);
    return () => window.clearInterval(timer);
  }, [key, refreshInterval, stableFetcher]);

  const entry = key ? entryFor<T>(key) : null;
  const current = entry?.data;
  // Derived state (not a ref): remember the last loaded value while the next key loads.
  const [previous, setPrevious] = useState<T | undefined>(undefined);
  if (keepPrevious && current !== undefined && current !== previous) setPrevious(current);
  const data = current ?? (keepPrevious ? previous : undefined);

  const refetch = useCallback(async () => {
    if (!key) return undefined;
    try {
      return await fetchQuery(key, stableFetcher, true);
    } catch {
      return undefined;
    }
  }, [key, stableFetcher]);

  const mutate = useCallback(
    (updater: T | ((current: T | undefined) => T)) => {
      if (key) setQueryData<T>(key, updater);
    },
    [key],
  );

  return {
    data,
    error: entry?.error,
    isLoading: data === undefined && (entry?.status === 'loading' || entry?.status === 'idle') && !!key,
    isValidating: !!entry?.promise,
    refetch,
    mutate,
  };
}

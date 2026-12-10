/**
 * MV3-resilient per-tab domain & URL tracker + bounded-concurrency helpers.
 *
 * - O(1) per-request dedup via Map<origin+pathname, fullUrl>.
 * - Bounded memory: MAX_TABS × MAX_HOSTS_PER_TAB × MAX_URLS_PER_HOST.
 * - Low-churn per-tab persistence (`pm.tab.${tabId}`) in chrome.storage.session:
 *   - Tracks `dirtyTabs` and `deletedTabs` so `flush()` writes/removes ONLY
 *     changed tabs instead of rewriting all 50 tabs on every debounce tick.
 *   - Persists pre-parsed `{ host, path, url }` entries so `runHydration()`
 *     after MV3 SW wakeup never re-runs `new URL()` across stored URLs.
 *   - `clearTab(tabId)` skips flush/remove completely for untracked tabs.
 */

export const MAX_TABS = 50;
export const MAX_HOSTS_PER_TAB = 100;
export const MAX_URLS_PER_HOST = 20;
export const TAB_STORAGE_PREFIX = 'pm.tab.';
/** Legacy v1 monolithic session key (read-only migration fallback). */
export const SESSION_STORAGE_KEY = 'proxymanager.tabHostUrls.v1';

export function tabStorageKey(tabId: number): string {
  return `${TAB_STORAGE_PREFIX}${tabId}`;
}

const SKIP_SCHEMES = new Set([
  'chrome:',
  'chrome-extension:',
  'about:',
  'edge:',
  'devtools:',
  'data:',
]);

export interface StoredTabUrlEntry {
  host: string;
  /** Pre-parsed dedup key (`origin + pathname`) so hydration avoids `new URL()`. */
  path: string;
  url: string;
}

export interface SessionStorageLike {
  get(keys?: string | string[] | null): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove?(keys: string | string[]): Promise<void>;
}

type LegacyPersistedSnapshot = Record<string, Record<string, string[]>>;

export interface DomainTrackerOptions {
  storage?: SessionStorageLike | null;
  debounceMs?: number;
  maxTabs?: number;
  maxHostsPerTab?: number;
  maxUrlsPerHost?: number;
}

function isStoredTabUrlEntry(value: unknown): value is StoredTabUrlEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.host === 'string' &&
    entry.host.length > 0 &&
    typeof entry.path === 'string' &&
    entry.path.length > 0 &&
    typeof entry.url === 'string' &&
    entry.url.length > 0
  );
}

export class DomainTracker {
  /** tabId -> (hostname -> Map<origin+pathname, fullUrl>) */
  private readonly tabs = new Map<number, Map<string, Map<string, string>>>();
  /** Tabs whose in-memory entries changed since the last flush. */
  private readonly dirtyTabs = new Set<number>();
  /** Persisted tabs awaiting removal from chrome.storage.session. */
  private readonly deletedTabs = new Set<number>();
  /** Tabs known to currently exist in chrome.storage.session. */
  private readonly persistedTabs = new Set<number>();
  /** Tabs explicitly cleared before initial hydration completed. */
  private readonly clearedBeforeHydrate = new Set<number>();
  private readonly storage: SessionStorageLike | null;
  private readonly debounceMs: number;
  private readonly maxTabs: number;
  private readonly maxHostsPerTab: number;
  private readonly maxUrlsPerHost: number;
  private hydrated = false;
  private hydrationPromise: Promise<void> | null = null;
  private persistTimer: ReturnType<typeof globalThis.setTimeout> | undefined;

  constructor(options: DomainTrackerOptions = {}) {
    this.storage = options.storage ?? null;
    this.debounceMs = options.debounceMs ?? 400;
    this.maxTabs = options.maxTabs ?? MAX_TABS;
    this.maxHostsPerTab = options.maxHostsPerTab ?? MAX_HOSTS_PER_TAB;
    this.maxUrlsPerHost = options.maxUrlsPerHost ?? MAX_URLS_PER_HOST;
  }

  /** Lazily hydrate from chrome.storage.session once per SW lifecycle. */
  hydrate(): Promise<void> {
    if (this.hydrated || !this.storage) {
      this.hydrated = true;
      return Promise.resolve();
    }
    if (!this.hydrationPromise) {
      this.hydrationPromise = this.runHydration();
    }
    return this.hydrationPromise;
  }

  private async runHydration(): Promise<void> {
    let shouldScheduleCleanup = false;
    try {
      let all: Record<string, unknown> | undefined;
      try {
        all = await this.storage?.get(null);
      } catch {
        all = undefined;
      }

      if (all && typeof all === 'object' && !Array.isArray(all)) {
        for (const [key, value] of Object.entries(all)) {
          if (!key.startsWith(TAB_STORAGE_PREFIX)) continue;
          const tabId = Number(key.slice(TAB_STORAGE_PREFIX.length));
          if (!Number.isInteger(tabId) || tabId < 0) continue;
          if (!Array.isArray(value)) continue;

          this.persistedTabs.add(tabId);
          if (this.clearedBeforeHydrate.has(tabId)) {
            this.deletedTabs.add(tabId);
            shouldScheduleCleanup = true;
            continue;
          }

          for (const item of value) {
            if (isStoredTabUrlEntry(item)) {
              // Fast path: pre-parsed fields — ZERO `new URL()` calls on hydration.
              this.insertPreParsed(tabId, item.host, item.path, item.url, false);
            }
          }
        }
      }

      // Clean read-only migration fallback if legacy v1 monolithic key exists.
      const legacySnapshot =
        all?.[SESSION_STORAGE_KEY] ??
        (await this.storage
          ?.get(SESSION_STORAGE_KEY)
          .then((r) => r?.[SESSION_STORAGE_KEY])
          .catch(() => undefined));

      if (
        legacySnapshot &&
        typeof legacySnapshot === 'object' &&
        !Array.isArray(legacySnapshot)
      ) {
        for (const [tabKey, hostRecord] of Object.entries(
          legacySnapshot as LegacyPersistedSnapshot,
        )) {
          const tabId = Number(tabKey);
          if (!Number.isInteger(tabId) || tabId < 0) continue;
          if (this.clearedBeforeHydrate.has(tabId)) continue;
          if (this.tabs.has(tabId)) continue;
          if (
            !hostRecord ||
            typeof hostRecord !== 'object' ||
            Array.isArray(hostRecord)
          ) {
            continue;
          }
          for (const [hostname, urls] of Object.entries(hostRecord)) {
            if (!hostname || !Array.isArray(urls)) continue;
            for (const urlStr of urls) {
              if (typeof urlStr === 'string') {
                this.insertParsed(tabId, urlStr, false);
              }
            }
          }
        }
      }
    } catch {
      // Session storage unavailability must never break domain collection.
    } finally {
      this.hydrated = true;
      this.clearedBeforeHydrate.clear();
    }

    if (shouldScheduleCleanup) {
      this.schedulePersist();
    }
  }

  private insertPreParsed(
    tabId: number,
    hostname: string,
    dedupKey: string,
    urlStr: string,
    trackEviction: boolean,
  ): boolean {
    if (tabId < 0 || !hostname) return false;

    let hostMap = this.tabs.get(tabId);
    if (!hostMap) {
      if (this.tabs.size >= this.maxTabs) {
        const oldestTab = this.tabs.keys().next().value;
        if (oldestTab !== undefined) {
          this.tabs.delete(oldestTab);
          if (trackEviction) {
            this.dirtyTabs.delete(oldestTab);
            if (this.persistedTabs.has(oldestTab)) {
              this.deletedTabs.add(oldestTab);
            }
          }
        }
      }
      hostMap = new Map();
      this.tabs.set(tabId, hostMap);
    } else if (trackEviction) {
      // Refresh LRU position on active tab.
      this.tabs.delete(tabId);
      this.tabs.set(tabId, hostMap);
    }

    let urlMap = hostMap.get(hostname);
    if (!urlMap) {
      if (hostMap.size >= this.maxHostsPerTab) return false;
      urlMap = new Map();
      hostMap.set(hostname, urlMap);
    }

    if (urlMap.has(dedupKey)) return false;

    urlMap.set(dedupKey, urlStr);
    if (urlMap.size > this.maxUrlsPerHost) {
      const oldestKey = urlMap.keys().next().value;
      if (oldestKey !== undefined) urlMap.delete(oldestKey);
    }
    return true;
  }

  private insertParsed(
    tabId: number,
    urlStr: string,
    trackEviction: boolean,
  ): boolean {
    if (tabId < 0) return false;
    let parsed: URL;
    try {
      parsed = new URL(urlStr);
    } catch {
      return false;
    }
    if (SKIP_SCHEMES.has(parsed.protocol) || !parsed.hostname) return false;
    return this.insertPreParsed(
      tabId,
      parsed.hostname,
      parsed.origin + parsed.pathname,
      urlStr,
      trackEviction,
    );
  }

  /** Synchronous hot path called from webRequest.onBeforeRequest. */
  recordRequest(tabId: number, urlStr: string): void {
    // Trigger background hydration so prior session data merges before first persist.
    if (!this.hydrated && this.storage) void this.hydrate();
    if (this.insertParsed(tabId, urlStr, true)) {
      this.deletedTabs.delete(tabId);
      this.dirtyTabs.add(tabId);
      this.schedulePersist();
    }
  }

  clearTab(tabId: number): void {
    const hadInMemory = this.tabs.delete(tabId);
    this.dirtyTabs.delete(tabId);

    if (!this.hydrated) {
      this.clearedBeforeHydrate.add(tabId);
      // Do not schedule a flush/remove until hydration confirms whether
      // `pm.tab.${tabId}` actually exists in chrome.storage.session.
      return;
    }

    if (this.persistedTabs.has(tabId)) {
      this.deletedTabs.add(tabId);
      this.schedulePersist();
    } else if (!hadInMemory) {
      // Tab was never present in memory or storage — skip flush/remove entirely.
      return;
    }
  }

  async listDomains(tabId: number): Promise<string[]> {
    await this.hydrate();
    const hostMap = this.tabs.get(tabId);
    return hostMap ? [...hostMap.keys()].sort() : [];
  }

  async listUrlsForDomain(tabId: number, domain: string): Promise<string[]> {
    await this.hydrate();
    const urlMap = this.tabs.get(tabId)?.get(domain);
    return urlMap ? [...urlMap.values()] : [];
  }

  private schedulePersist(): void {
    if (!this.storage) return;
    if (this.persistTimer !== undefined) return;
    this.persistTimer = globalThis.setTimeout(() => {
      this.persistTimer = undefined;
      void this.flush();
    }, this.debounceMs);
  }

  /** Persist ONLY dirty tabs and remove ONLY deleted tabs in chrome.storage.session. */
  async flush(): Promise<void> {
    if (this.persistTimer !== undefined) {
      globalThis.clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }
    if (!this.storage) {
      this.dirtyTabs.clear();
      this.deletedTabs.clear();
      return;
    }

    // If nothing is dirty, deleted, or pending pre-hydrate clear, skip all I/O.
    if (
      this.dirtyTabs.size === 0 &&
      this.deletedTabs.size === 0 &&
      this.clearedBeforeHydrate.size === 0
    ) {
      return;
    }

    // Wait for hydration before writing/removing so cold-start updates merge cleanly.
    await this.hydrate();

    if (this.dirtyTabs.size === 0 && this.deletedTabs.size === 0) {
      return;
    }

    const dirtySnapshot = [...this.dirtyTabs];
    this.dirtyTabs.clear();
    const deletedSnapshot = [...this.deletedTabs];
    this.deletedTabs.clear();

    const toWrite: Record<string, StoredTabUrlEntry[]> = {};
    const writtenTabIds: number[] = [];
    const removeTabIds = new Set<number>(deletedSnapshot);

    for (const tabId of dirtySnapshot) {
      removeTabIds.delete(tabId);
      const hostMap = this.tabs.get(tabId);
      if (!hostMap || hostMap.size === 0) {
        if (this.persistedTabs.has(tabId)) removeTabIds.add(tabId);
        continue;
      }
      const entries: StoredTabUrlEntry[] = [];
      for (const [host, urlMap] of hostMap) {
        for (const [path, url] of urlMap) {
          entries.push({ host, path, url });
        }
      }
      toWrite[tabStorageKey(tabId)] = entries;
      writtenTabIds.push(tabId);
    }

    const keysToRemove: string[] = [];
    for (const tabId of removeTabIds) {
      keysToRemove.push(tabStorageKey(tabId));
    }

    try {
      if (writtenTabIds.length > 0) {
        await this.storage.set(toWrite);
        for (const tabId of writtenTabIds) this.persistedTabs.add(tabId);
      }
      if (keysToRemove.length > 0) {
        if (typeof this.storage.remove === 'function') {
          await this.storage.remove(keysToRemove);
        } else {
          const cleared: Record<string, unknown> = {};
          for (const key of keysToRemove) cleared[key] = null;
          await this.storage.set(cleared);
        }
        for (const tabId of removeTabIds) this.persistedTabs.delete(tabId);
      }
    } catch {
      // Ignore transient quota/session storage failures.
    }
  }
}

/**
 * Bounded async concurrency semaphore with direct permit handoff (prevents
 * oversubscription when new callers arrive between release and waiter wakeup).
 */
export class AsyncSemaphore {
  private active = 0;
  private readonly queue: Array<() => void> = [];
  private readonly capacity: number;

  constructor(capacity: number) {
    this.capacity = Math.max(1, Math.trunc(capacity));
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active < this.capacity) {
      this.active += 1;
    } else {
      await new Promise<void>((resolve) => {
        this.queue.push(resolve);
      });
    }
    try {
      return await task();
    } finally {
      const next = this.queue.shift();
      if (next) {
        next();
      } else {
        this.active -= 1;
      }
    }
  }
}

/**
 * Run async work over `items` with bounded concurrency while preserving exact
 * input order in the returned array.
 */
export async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(Math.trunc(concurrency), items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function runWorker(): Promise<void> {
    while (true) {
      const current = nextIndex;
      nextIndex += 1;
      if (current >= items.length) return;
      results[current] = await worker(items[current], current);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

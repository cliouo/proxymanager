/**
 * MV3-resilient per-tab domain & URL tracker + bounded-concurrency helper.
 *
 * - O(1) per-request dedup via Map<origin+pathname, fullUrl> (replaces O(U) URL re-parsing).
 * - Bounded memory: MAX_TABS × MAX_HOSTS_PER_TAB × MAX_URLS_PER_HOST.
 * - Debounced persistence to chrome.storage.session so captured domains survive
 *   MV3 service worker termination (~30s idle).
 */

export const MAX_TABS = 50;
export const MAX_HOSTS_PER_TAB = 100;
export const MAX_URLS_PER_HOST = 20;
export const SESSION_STORAGE_KEY = 'proxymanager.tabHostUrls.v1';

const SKIP_SCHEMES = new Set([
  'chrome:',
  'chrome-extension:',
  'about:',
  'edge:',
  'devtools:',
  'data:',
]);

export interface SessionStorageLike {
  get(keys: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

type PersistedSnapshot = Record<string, Record<string, string[]>>;

export interface DomainTrackerOptions {
  storage?: SessionStorageLike | null;
  debounceMs?: number;
  maxTabs?: number;
  maxHostsPerTab?: number;
  maxUrlsPerHost?: number;
}

export class DomainTracker {
  /** tabId -> (hostname -> Map<origin+pathname, fullUrl>) */
  private readonly tabs = new Map<number, Map<string, Map<string, string>>>();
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
    try {
      const raw = await this.storage?.get(SESSION_STORAGE_KEY);
      const snapshot = raw?.[SESSION_STORAGE_KEY];
      if (snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)) {
        for (const [tabKey, hostRecord] of Object.entries(
          snapshot as PersistedSnapshot,
        )) {
          const tabId = Number(tabKey);
          if (!Number.isInteger(tabId) || tabId < 0) continue;
          if (this.clearedBeforeHydrate.has(tabId)) continue;
          if (!hostRecord || typeof hostRecord !== 'object' || Array.isArray(hostRecord)) {
            continue;
          }
          for (const [hostname, urls] of Object.entries(hostRecord)) {
            if (!hostname || !Array.isArray(urls)) continue;
            for (const urlStr of urls) {
              if (typeof urlStr === 'string') {
                this.insertParsed(tabId, urlStr);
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
  }

  private insertParsed(tabId: number, urlStr: string): boolean {
    if (tabId < 0) return false;
    let parsed: URL;
    try {
      parsed = new URL(urlStr);
    } catch {
      return false;
    }
    if (SKIP_SCHEMES.has(parsed.protocol) || !parsed.hostname) return false;

    let hostMap = this.tabs.get(tabId);
    if (!hostMap) {
      if (this.tabs.size >= this.maxTabs) {
        const oldestTab = this.tabs.keys().next().value;
        if (oldestTab !== undefined) this.tabs.delete(oldestTab);
      }
      hostMap = new Map();
      this.tabs.set(tabId, hostMap);
    } else {
      // Refresh LRU position on active tab.
      this.tabs.delete(tabId);
      this.tabs.set(tabId, hostMap);
    }

    let urlMap = hostMap.get(parsed.hostname);
    if (!urlMap) {
      if (hostMap.size >= this.maxHostsPerTab) return false;
      urlMap = new Map();
      hostMap.set(parsed.hostname, urlMap);
    }

    const dedupKey = parsed.origin + parsed.pathname;
    if (urlMap.has(dedupKey)) return false;

    urlMap.set(dedupKey, urlStr);
    if (urlMap.size > this.maxUrlsPerHost) {
      const oldestKey = urlMap.keys().next().value;
      if (oldestKey !== undefined) urlMap.delete(oldestKey);
    }
    return true;
  }

  /** Synchronous hot path called from webRequest.onBeforeRequest. */
  recordRequest(tabId: number, urlStr: string): void {
    // Trigger background hydration so prior session data merges before first persist.
    if (!this.hydrated && this.storage) void this.hydrate();
    if (this.insertParsed(tabId, urlStr)) {
      this.schedulePersist();
    }
  }

  clearTab(tabId: number): void {
    if (!this.hydrated) this.clearedBeforeHydrate.add(tabId);
    if (this.tabs.delete(tabId)) {
      this.schedulePersist();
    } else if (this.storage) {
      // Even if not yet hydrated in memory, ensure persisted copy is updated after hydration.
      this.schedulePersist();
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

  /** Serialize and persist current map to chrome.storage.session. */
  async flush(): Promise<void> {
    if (this.persistTimer !== undefined) {
      globalThis.clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }
    if (!this.storage) return;
    // Wait for hydration before overwriting storage so cold-start writes don't clobber prior tabs.
    await this.hydrate();
    const snapshot: PersistedSnapshot = {};
    for (const [tabId, hostMap] of this.tabs) {
      const hosts: Record<string, string[]> = {};
      for (const [hostname, urlMap] of hostMap) {
        hosts[hostname] = [...urlMap.values()];
      }
      snapshot[String(tabId)] = hosts;
    }
    try {
      await this.storage.set({ [SESSION_STORAGE_KEY]: snapshot });
    } catch {
      // Ignore transient quota/session storage failures.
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

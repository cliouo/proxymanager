import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  backendListRulesByAnchor,
  clearBackendCapabilityCache,
  getExtensionBootstrap,
  MAX_RETRY_AFTER_MS,
  parseRetryAfterMs,
  RULES_PAGE_CONCURRENCY,
} from '../../../extension/lib/backend';
import {
  ANCHOR_RULES_KEY_PREFIX,
  anchorRulesStorageKey,
  getCachedAnchorRules,
  getHttpEtagEntry,
  getProfilesSnapshot,
  getProfileTargetSnapshot,
  HTTP_ETAG_KEY_PREFIX,
  httpEtagStorageKey,
  invalidateHttpEtagPrefix,
  MAX_HTTP_CACHE_ENTRIES,
  saveProfilesSnapshot,
  saveProfileTargetSnapshot,
  setHttpEtagEntry,
  type LocalStorageLike,
} from '../../../extension/lib/cache';
import {
  AsyncSemaphore,
  DomainTracker,
  TAB_STORAGE_PREFIX,
  tabStorageKey,
  type SessionStorageLike,
} from '../../../extension/lib/domain-tracker';
import type { BackendRule } from '../../../extension/lib/messages';
import { DEFAULT_SETTINGS, type Settings } from '../../../extension/lib/settings';
import {
  CLASH_PROBE_CONCURRENCY,
  runSpeedtestBatch,
} from '../../../extension/lib/speedtest';

const PROFILE_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PROFILE_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const SETTINGS: Settings = {
  ...DEFAULT_SETTINGS,
  backendUrl: 'https://pm.test',
  adminKey: 'test-key',
  profileId: PROFILE_A,
  profileName: 'default',
  clashUrl: 'http://127.0.0.1:9090',
};

interface InstrumentedStorage extends LocalStorageLike, SessionStorageLike {
  data: Record<string, unknown>;
  setCalls: Array<Record<string, unknown>>;
  removeCalls: string[][];
}

function makeInstrumentedStorage(options?: {
  writeDelayMs?: (keys: string[]) => number;
}): InstrumentedStorage {
  const data: Record<string, unknown> = {};
  const setCalls: Array<Record<string, unknown>> = [];
  const removeCalls: string[][] = [];

  return {
    data,
    setCalls,
    removeCalls,
    async get(keys?: string | string[] | null) {
      if (keys == null) return structuredClone(data);
      if (Array.isArray(keys)) {
        const out: Record<string, unknown> = {};
        for (const k of keys) {
          if (k in data) out[k] = structuredClone(data[k]);
        }
        return out;
      }
      return keys in data ? { [keys]: structuredClone(data[keys]) } : {};
    },
    async set(items: Record<string, unknown>) {
      const cloned = structuredClone(items);
      setCalls.push(cloned);
      const delay = options?.writeDelayMs?.(Object.keys(items)) ?? 0;
      if (delay > 0) {
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
      for (const [k, v] of Object.entries(cloned)) {
        data[k] = v;
      }
    },
    async remove(keys: string | string[]) {
      const list = Array.isArray(keys) ? keys : [keys];
      removeCalls.push([...list]);
      for (const k of list) {
        delete data[k];
      }
    },
  };
}

afterEach(() => {
  clearBackendCapabilityCache();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Phase 2 per-key cache.ts (zero cross-realm RMW races & zero 2x rule duplication)', () => {
  it('concurrent setHttpEtagEntry writes for different URLs never clobber each other', async () => {
    // Give different URLs staggered async delays so a monolithic RMW store would lose updates.
    const storage = makeInstrumentedStorage({
      writeDelayMs: (keys) => (keys[0]?.includes('/policies') ? 15 : 2),
    });

    const paths = [
      '/api/v1/profiles',
      '/api/v1/policies?profileId=a',
      '/api/v1/anchors?profileId=a',
      '/api/v1/extension/bootstrap',
      '/api/v1/policies?profileId=b',
      '/api/v1/anchors?profileId=b',
    ];

    await Promise.all(
      paths.map((path, idx) =>
        setHttpEtagEntry('https://pm.test', path, `W/"v${idx}"`, { idx }, storage),
      ),
    );

    // Every single ETag entry must survive under its own dedicated `pm.etag.v2:*` key.
    for (let idx = 0; idx < paths.length; idx += 1) {
      const key = httpEtagStorageKey('https://pm.test', paths[idx]);
      expect(key.startsWith(HTTP_ETAG_KEY_PREFIX)).toBe(true);
      expect(storage.data[key]).toBeDefined();
      const entry = await getHttpEtagEntry<{ idx: number }>(
        'https://pm.test',
        paths[idx],
        storage,
      );
      expect(entry?.etag).toBe(`W/"v${idx}"`);
      expect(entry?.body).toEqual({ idx });
    }

    // Prefix invalidation removes only matching entries.
    await invalidateHttpEtagPrefix('https://pm.test', '/api/v1/policies', storage);
    expect(
      await getHttpEtagEntry('https://pm.test', '/api/v1/policies?profileId=a', storage),
    ).toBeNull();
    expect(
      await getHttpEtagEntry('https://pm.test', '/api/v1/policies?profileId=b', storage),
    ).toBeNull();
    expect(
      await getHttpEtagEntry('https://pm.test', '/api/v1/anchors?profileId=a', storage),
    ).not.toBeNull();
  });

  it('evicts oldest per-key ETag entries beyond MAX_HTTP_CACHE_ENTRIES without touching newer entries', async () => {
    const storage = makeInstrumentedStorage();
    let now = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => {
      now += 10;
      return now;
    });

    const total = MAX_HTTP_CACHE_ENTRIES + 8;
    for (let i = 0; i < total; i += 1) {
      await setHttpEtagEntry(
        'https://pm.test',
        `/api/v1/policies?i=${i}`,
        `W/"${i}"`,
        { i },
        storage,
      );
    }

    const survivingEtagKeys = Object.keys(storage.data).filter((k) =>
      k.startsWith(HTTP_ETAG_KEY_PREFIX),
    );
    expect(survivingEtagKeys.length).toBeLessThanOrEqual(MAX_HTTP_CACHE_ENTRIES);
    // Most recent entry must survive.
    expect(
      await getHttpEtagEntry(
        'https://pm.test',
        `/api/v1/policies?i=${total - 1}`,
        storage,
      ),
    ).not.toBeNull();
    // Oldest entry must have been evicted.
    expect(
      await getHttpEtagEntry('https://pm.test', '/api/v1/policies?i=0', storage),
    ).toBeNull();
  });

  it('reads legacy v1 snapshots cleanly and migrates to per-key v2 storage', async () => {
    const storage = makeInstrumentedStorage();
    storage.data['proxymanager.popupSnapshot.v1'] = {
      'https://pm.test': {
        profiles: [{ id: PROFILE_A, name: 'default' }],
        profilesUpdatedAt: 100,
        byProfile: {
          [PROFILE_A]: {
            policies: ['HK', 'JP'],
            anchors: ['manual'],
            updatedAt: 100,
            rulesByAnchor: {
              manual: {
                rules: [
                  {
                    id: 'r1',
                    anchor: 'manual',
                    type: 'DOMAIN',
                    value: 'a.test',
                    policy: 'HK',
                  },
                ],
                updatedAt: 100,
              },
            },
          },
        },
      },
    };

    expect(await getProfilesSnapshot('https://pm.test', storage)).toEqual([
      { id: PROFILE_A, name: 'default' },
    ]);
    expect(
      await getProfileTargetSnapshot('https://pm.test', PROFILE_A, storage),
    ).toMatchObject({ policies: ['HK', 'JP'], anchors: ['manual'] });
    expect(
      await getCachedAnchorRules('https://pm.test', PROFILE_A, 'manual', storage),
    ).toHaveLength(1);

    // Writing v2 cleans up legacy monolithic blob.
    await saveProfilesSnapshot(
      'https://pm.test',
      [{ id: PROFILE_A, name: 'default' }],
      storage,
    );
    await saveProfileTargetSnapshot(
      'https://pm.test',
      PROFILE_A,
      ['HK', 'SG'],
      ['manual'],
      storage,
    );
    expect(storage.data['proxymanager.popupSnapshot.v1']).toBeUndefined();
    expect(
      await getProfileTargetSnapshot('https://pm.test', PROFILE_A, storage),
    ).toMatchObject({ policies: ['HK', 'SG'], anchors: ['manual'] });
  });
});

describe('Phase 2 single-request /api/v1/extension/bootstrap + 404 fallback', () => {
  it('loads capabilities/profiles/policies/anchors in 1 HTTP request, supports ETag 304, and never persists capabilities', async () => {
    const localStorage = makeInstrumentedStorage();
    vi.stubGlobal('chrome', { storage: { local: localStorage } });

    const requests: Array<{ url: string; ifNoneMatch: string | null }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        const inm = headers.get('if-none-match');
        requests.push({ url, ifNoneMatch: inm });

        if (url.includes('/api/v1/extension/bootstrap')) {
          if (inm === 'W/"ext-boot-v7-a"') {
            return new Response(null, {
              status: 304,
              headers: { ETag: 'W/"ext-boot-v7-a"' },
            });
          }
          return Response.json(
            {
              data: {
                capabilities: { profileIdScope: true },
                profiles: [
                  { id: PROFILE_A, name: 'default' },
                  { id: PROFILE_B, name: 'office' },
                ],
                activeProfileId: PROFILE_A,
                policies: ['HK', 'JP', 'DIRECT'],
                anchors: ['manual', 'streaming'],
                configVersion: 7,
              },
            },
            { headers: { ETag: 'W/"ext-boot-v7-a"' } },
          );
        }
        throw new Error(`Unexpected request: ${url}`);
      }),
    );

    const first = await getExtensionBootstrap(SETTINGS, PROFILE_A);
    expect(first).toEqual({
      capabilities: { profileIdScope: true },
      profiles: [
        { id: PROFILE_A, name: 'default' },
        { id: PROFILE_B, name: 'office' },
      ],
      activeProfileId: PROFILE_A,
      policies: ['HK', 'JP', 'DIRECT'],
      anchors: ['manual', 'streaming'],
      configVersion: 7,
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toEqual({
      url: `https://pm.test/api/v1/extension/bootstrap?profileId=${PROFILE_A}`,
      ifNoneMatch: null,
    });

    // Security invariant: capabilities must NEVER be persisted to chrome.storage.local.
    expect(JSON.stringify(localStorage.data)).not.toContain('profileIdScope');
    expect(JSON.stringify(localStorage.data)).not.toContain('"capabilities"');

    // Second call sends If-None-Match and handles 304 in 1 request.
    const second = await getExtensionBootstrap(SETTINGS, PROFILE_A);
    expect(second).toEqual(first);
    expect(requests).toHaveLength(2);
    expect(requests[1].ifNoneMatch).toBe('W/"ext-boot-v7-a"');
  });

  it('gracefully falls back to legacy /meta -> /profiles -> /policies + /anchors on 404', async () => {
    const localStorage = makeInstrumentedStorage();
    vi.stubGlobal('chrome', { storage: { local: localStorage } });

    const seen: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        seen.push(url);
        if (url.includes('/api/v1/extension/bootstrap')) {
          return new Response('Not Found', { status: 404 });
        }
        if (url.endsWith('/api/v1/meta')) {
          return Response.json({ data: { capabilities: { profileIdScope: true } } });
        }
        if (url.endsWith('/api/v1/profiles')) {
          return Response.json({
            data: [
              { id: PROFILE_A, name: 'default' },
              { id: PROFILE_B, name: 'office' },
            ],
          });
        }
        if (url.includes('/api/v1/policies')) {
          return Response.json({ data: ['HK', 'US'] });
        }
        if (url.includes('/api/v1/anchors')) {
          return Response.json({ data: ['manual'] });
        }
        throw new Error(`Unexpected URL: ${url}`);
      }),
    );

    const boot = await getExtensionBootstrap(SETTINGS, PROFILE_B);
    expect(boot).toEqual({
      capabilities: { profileIdScope: true },
      profiles: [
        { id: PROFILE_A, name: 'default' },
        { id: PROFILE_B, name: 'office' },
      ],
      activeProfileId: PROFILE_B,
      policies: ['HK', 'US'],
      anchors: ['manual'],
      configVersion: 0,
    });
    expect(seen).toContain(
      `https://pm.test/api/v1/extension/bootstrap?profileId=${PROFILE_B}`,
    );
    expect(seen).toContain('https://pm.test/api/v1/meta');
    expect(seen).toContain('https://pm.test/api/v1/profiles');
    expect(seen).toContain(`https://pm.test/api/v1/policies?profileId=${PROFILE_B}`);
    expect(seen).toContain(`https://pm.test/api/v1/anchors?profileId=${PROFILE_B}`);
  });

  it('refuses bootstrap payload when capabilities.profileIdScope is not true', async () => {
    const localStorage = makeInstrumentedStorage();
    vi.stubGlobal('chrome', { storage: { local: localStorage } });

    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json(
          {
            data: {
              capabilities: { profileIdScope: false },
              profiles: [{ id: PROFILE_A, name: 'default' }],
              activeProfileId: PROFILE_A,
              policies: [],
              anchors: [],
              configVersion: 1,
            },
          },
          { headers: { ETag: 'W/"bad"' } },
        ),
      ),
    );

    await expect(getExtensionBootstrap(SETTINGS)).rejects.toThrow('升级服务器');
    expect(Object.keys(localStorage.data)).toHaveLength(0);
  });
});

describe('Phase 2 429 Retry-After parsing and retry delay', () => {
  it('parses integer seconds, HTTP-date, caps at MAX_RETRY_AFTER_MS, and returns null on invalid headers', () => {
    const now = Date.UTC(2026, 0, 1, 12, 0, 0);
    expect(parseRetryAfterMs('3', now)).toBe(3_000);
    expect(parseRetryAfterMs('0', now)).toBe(0);
    expect(parseRetryAfterMs('120', now)).toBe(MAX_RETRY_AFTER_MS);

    const futureDate = new Date(now + 4_000).toUTCString();
    expect(parseRetryAfterMs(futureDate, now)).toBe(4_000);

    const farFutureDate = new Date(now + 60_000).toUTCString();
    expect(parseRetryAfterMs(farFutureDate, now)).toBe(MAX_RETRY_AFTER_MS);

    const pastDate = new Date(now - 5_000).toUTCString();
    expect(parseRetryAfterMs(pastDate, now)).toBe(0);

    expect(parseRetryAfterMs(null, now)).toBeNull();
    expect(parseRetryAfterMs('', now)).toBeNull();
    expect(parseRetryAfterMs('not-a-date', now)).toBeNull();
  });

  it('waits the Retry-After duration on GET 429 before retrying', async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');

    let attempts = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        attempts += 1;
        if (attempts === 1) {
          return new Response('Too Many Requests', {
            status: 429,
            headers: { 'Retry-After': '2' },
          });
        }
        return Response.json({
          data: {
            capabilities: { profileIdScope: true },
            profiles: [{ id: PROFILE_A, name: 'default' }],
            activeProfileId: PROFILE_A,
            policies: ['HK'],
            anchors: ['manual'],
            configVersion: 3,
          },
        });
      }),
    );

    const pending = getExtensionBootstrap(SETTINGS);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(attempts).toBe(1);

    await vi.advanceTimersByTimeAsync(1);
    const boot = await pending;
    expect(attempts).toBe(2);
    expect(boot.policies).toEqual(['HK']);
    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 2_000);
  });
});

describe('Phase 2 backendListRulesByAnchor concurrency cap (<= 4) & single-copy pm.rules.v2 storage', () => {
  it('caps parallel remaining page fetches to <= 4 and stores rules once under pm.rules.v2 without duplicating in pm.etag.v2', async () => {
    const localStorage = makeInstrumentedStorage();
    vi.stubGlobal('chrome', { storage: { local: localStorage } });

    const totalPages = 12; // 1 initial page + 11 remaining pages (6,000 rules)
    const pageSize = 500;
    const total = totalPages * pageSize;

    let activePageFetches = 0;
    let maxConcurrentPageFetches = 0;
    let conditional304Hits = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith('/api/v1/meta')) {
          return Response.json({ data: { capabilities: { profileIdScope: true } } });
        }
        if (url.includes('/api/v1/rules')) {
          const parsed = new URL(url);
          const offset = Number(parsed.searchParams.get('offset') ?? '0');
          const etag = `W/"v42-o${offset}"`;
          const headers = new Headers(init?.headers);
          if (headers.get('if-none-match') === etag) {
            conditional304Hits += 1;
            return new Response(null, { status: 304, headers: { ETag: etag } });
          }

          activePageFetches += 1;
          maxConcurrentPageFetches = Math.max(
            maxConcurrentPageFetches,
            activePageFetches,
          );
          await new Promise((resolve) => setTimeout(resolve, 6));
          activePageFetches -= 1;

          const data: BackendRule[] = Array.from({ length: pageSize }, (_, i) => ({
            id: `r-${offset + i}`,
            anchor: 'manual',
            type: 'DOMAIN',
            value: `host-${offset + i}.test`,
            policy: 'HK',
          }));
          return Response.json(
            { data, meta: { total, configVersion: 42 } },
            { headers: { ETag: etag } },
          );
        }
        throw new Error(`Unexpected URL: ${url}`);
      }),
    );

    const rules = await backendListRulesByAnchor(SETTINGS, 'manual');
    expect(rules).toHaveLength(total);
    expect(rules[0].id).toBe('r-0');
    expect(rules[total - 1].id).toBe(`r-${total - 1}`);
    expect(maxConcurrentPageFetches).toBeLessThanOrEqual(RULES_PAGE_CONCURRENCY);
    expect(maxConcurrentPageFetches).toBe(RULES_PAGE_CONCURRENCY);

    // Single-copy storage check: stored ONCE under `pm.rules.v2:*`, ZERO copies under `pm.etag.v2:*`.
    const rulesKey = anchorRulesStorageKey('https://pm.test', PROFILE_A, 'manual');
    expect(rulesKey.startsWith(ANCHOR_RULES_KEY_PREFIX)).toBe(true);
    expect(localStorage.data[rulesKey]).toBeDefined();
    const etagRuleKeys = Object.keys(localStorage.data).filter(
      (k) => k.startsWith(HTTP_ETAG_KEY_PREFIX) && k.includes('/api/v1/rules'),
    );
    expect(etagRuleKeys).toEqual([]);

    // Second call revalidates all 12 pages via 304 from the single `pm.rules.v2:*` copy.
    const cachedAgain = await backendListRulesByAnchor(SETTINGS, 'manual');
    expect(cachedAgain).toEqual(rules);
    expect(conditional304Hits).toBe(totalPages);
  });
});

describe('Phase 2 low-churn MV3 DomainTracker', () => {
  it('writes ONLY dirty pm.tab.${tabId} keys, avoids new URL() during hydration, and skips flush on untracked clearTab', async () => {
    const storage = makeInstrumentedStorage();
    const tracker = new DomainTracker({ storage, debounceMs: 0 });

    // Populate 6 tabs and flush initially.
    for (let tabId = 1; tabId <= 6; tabId += 1) {
      tracker.recordRequest(tabId, `https://site${tabId}.example.com/page?q=1`);
    }
    await tracker.flush();

    expect(storage.setCalls).toHaveLength(1);
    expect(Object.keys(storage.setCalls[0]).sort()).toEqual([
      'pm.tab.1',
      'pm.tab.2',
      'pm.tab.3',
      'pm.tab.4',
      'pm.tab.5',
      'pm.tab.6',
    ]);
    // Verify pre-parsed `{ host, path, url }` schema is persisted.
    expect(storage.data[tabStorageKey(3)]).toEqual([
      {
        host: 'site3.example.com',
        path: 'https://site3.example.com/page',
        url: 'https://site3.example.com/page?q=1',
      },
    ]);

    // Modify ONLY tab 3 — flush must write ONLY `pm.tab.3` (not tabs 1, 2, 4, 5, 6!).
    storage.setCalls.length = 0;
    tracker.recordRequest(3, 'https://cdn.example.com/app.js');
    await tracker.flush();

    expect(storage.setCalls).toHaveLength(1);
    expect(Object.keys(storage.setCalls[0])).toEqual([`${TAB_STORAGE_PREFIX}3`]);

    // Duplicate URL (same origin+pathname) must not mark dirty or trigger storage writes.
    storage.setCalls.length = 0;
    tracker.recordRequest(3, 'https://cdn.example.com/app.js?v=2');
    await tracker.flush();
    expect(storage.setCalls).toHaveLength(0);

    // clearTab on an untracked tab must skip flush/remove completely!
    storage.setCalls.length = 0;
    storage.removeCalls.length = 0;
    tracker.clearTab(999);
    await tracker.flush();
    expect(storage.setCalls).toHaveLength(0);
    expect(storage.removeCalls).toHaveLength(0);

    // clearTab on a tracked tab removes ONLY that tab's key.
    tracker.clearTab(2);
    await tracker.flush();
    expect(storage.removeCalls).toEqual([[tabStorageKey(2)]]);
    expect(storage.data[tabStorageKey(2)]).toBeUndefined();
    expect(storage.data[tabStorageKey(3)]).toBeDefined();

    // Simulate MV3 SW wakeup: runHydration() must NEVER call `new URL()`.
    const OriginalURL = globalThis.URL;
    let urlConstructorCalls = 0;
    class CountingURL extends OriginalURL {
      constructor(input: string | URL, base?: string | URL) {
        urlConstructorCalls += 1;
        super(input, base);
      }
    }
    vi.stubGlobal('URL', CountingURL);

    const restarted = new DomainTracker({ storage, debounceMs: 0 });
    expect(await restarted.listDomains(3)).toEqual([
      'cdn.example.com',
      'site3.example.com',
    ]);
    expect(await restarted.listUrlsForDomain(3, 'site3.example.com')).toEqual([
      'https://site3.example.com/page?q=1',
    ]);
    expect(await restarted.listDomains(2)).toEqual([]);
    expect(urlConstructorCalls).toBe(0);
  });

  it('skips flush/remove when clearing an untracked tab before cold-start hydration', async () => {
    const storage = makeInstrumentedStorage();
    const initial = new DomainTracker({ storage, debounceMs: 0 });
    initial.recordRequest(5, 'https://tracked.test/a');
    await initial.flush();

    storage.setCalls.length = 0;
    storage.removeCalls.length = 0;

    const restarted = new DomainTracker({ storage, debounceMs: 0 });
    restarted.clearTab(404);
    await restarted.flush();

    expect(storage.setCalls).toHaveLength(0);
    expect(storage.removeCalls).toHaveLength(0);
    expect(await restarted.listDomains(5)).toEqual(['tracked.test']);
  });
});

describe('Phase 2 global Clash speedtest probe semaphore (<= 8)', () => {
  it('caps concurrent Clash probes to <= 8 across overlapping speedtest batches and groups', async () => {
    let activeProbes = 0;
    let maxActiveProbes = 0;
    let totalProbes = 0;

    const probe = async (
      _settings: Settings,
      group: string,
      probedUrl: string,
    ): Promise<number | null> => {
      activeProbes += 1;
      totalProbes += 1;
      maxActiveProbes = Math.max(maxActiveProbes, activeProbes);
      await new Promise((resolve) => setTimeout(resolve, 8));
      activeProbes -= 1;
      if (group === 'ERR') throw new Error('boom');
      return 20 + group.length + probedUrl.length;
    };

    const groups = ['HK', 'JP', 'SG', 'US', 'UK', 'ERR'];
    const targetsA = Array.from({ length: 6 }, (_, i) => ({
      label: `a${i}.example.com`,
      url: `https://a${i}.example.com/`,
    }));
    const targetsB = Array.from({ length: 4 }, (_, i) => ({
      label: `b${i}.example.com`,
      url: `https://b${i}.example.com/`,
    }));

    // 10 targets × 6 groups = 60 probes launched across two overlapping batches
    // sharing the module-global Clash probe semaphore (without it: up to 10 × 6 = 60!).
    const [resA, resB] = await Promise.all([
      runSpeedtestBatch(SETTINGS, targetsA, groups, { probe }),
      runSpeedtestBatch(SETTINGS, targetsB, groups, { probe }),
    ]);

    expect(totalProbes).toBe(60);
    expect(maxActiveProbes).toBeLessThanOrEqual(CLASH_PROBE_CONCURRENCY);
    expect(maxActiveProbes).toBe(CLASH_PROBE_CONCURRENCY);
    expect(resA).toHaveLength(6);
    expect(resB).toHaveLength(4);
    // Error entries are captured cleanly without leaking semaphore permits.
    expect(resA[0].entries.find((e) => e.group === 'ERR')?.error).toBe('boom');
    expect(resA[0].best?.delayMs).toBeGreaterThan(0);
  });

  it('AsyncSemaphore never oversubscribes even under synchronous re-entrant arrivals', async () => {
    const sem = new AsyncSemaphore(3);
    let active = 0;
    let maxActive = 0;

    const tasks = Array.from({ length: 20 }, (_, i) =>
      sem.run(async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await Promise.resolve();
        await new Promise((resolve) => setTimeout(resolve, (i % 3) + 1));
        active -= 1;
        return i;
      }),
    );

    const results = await Promise.all(tasks);
    expect(results).toEqual(Array.from({ length: 20 }, (_, i) => i));
    expect(maxActive).toBeLessThanOrEqual(3);
    expect(maxActive).toBe(3);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Subscription, SubscriptionFetchHealth } from '@/schemas';
import { REDIS_KEYS } from '@/lib/redis/keys';

const redisStore = new Map<string, unknown>();
const redisMocks = vi.hoisted(() => ({
  get: vi.fn<(key: string) => Promise<unknown>>(),
  set: vi.fn<(key: string, value: unknown, opts?: unknown) => Promise<void>>(),
  del: vi.fn<(key: string) => Promise<void>>(),
  eval: vi.fn<(script: string, keys: string[], args: string[]) => Promise<unknown>>(),
}));

const yamlSpy = vi.hoisted(() => ({
  parseCalls: 0,
  stringifyCalls: 0,
}));

vi.mock('yaml', async (importOriginal) => {
  const actual = await importOriginal<typeof import('yaml')>();
  return {
    ...actual,
    parse: (...args: Parameters<typeof actual.parse>) => {
      yamlSpy.parseCalls += 1;
      return actual.parse(...args);
    },
    stringify: (...args: Parameters<typeof actual.stringify>) => {
      yamlSpy.stringifyCalls += 1;
      return actual.stringify(...args);
    },
  };
});

vi.mock('@/lib/redis/client', () => ({
  getRedis: () => redisMocks,
}));

import { subscriptionUserAgent } from '@/schemas/subscription';
import {
  buildCacheKey,
  createFetchCacheEntryV2,
  FETCH_CACHE_EPOCH,
  getFetchCache,
  setFetchCache,
} from '@/lib/repos/fetchCacheRepo';
import {
  computeSubscriptionDefinitionFingerprint,
  recordSubscriptionFetchHealth,
} from '@/lib/repos/subscriptionFetchHealthRepo';
import {
  resolveSubscriptionContent,
  resolveSubscriptionProxies,
} from '@/lib/services/subscriptionFetcher';
import { RemoteFetchAttemptError } from '@/lib/services/subscriptionResolutionErrors';

const SAMPLE_PROXY = {
  name: 'HK-01',
  type: 'ss',
  server: 'hk.example.com',
  port: 443,
  cipher: 'aes-128-gcm',
  password: 'secret',
};

const FRESH_YAML =
  'proxies:\n  - { name: FRESH-01, type: ss, server: fresh.example.com, port: 443, cipher: aes-128-gcm, password: p }\n';
const LEGACY_YAML =
  'proxies:\n  - { name: LEGACY-01, type: ss, server: legacy.example.com, port: 443, cipher: aes-128-gcm, password: p }\n';

function makeSub(over: Partial<Subscription> = {}): Subscription {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'air',
    enabled: true,
    kind: 'remote',
    url: 'https://upstream.example/sub',
    ttl_ms: 60_000,
    tags: [],
    operators: [],
    ...over,
  } as Subscription;
}

function cacheKeyFor(sub: Subscription): string {
  return buildCacheKey({
    url: sub.url!,
    userAgent: subscriptionUserAgent(sub),
    keepInfoNodes: sub.keep_info_nodes,
  });
}

describe('Phase 1′ FetchCache v2 JSON, lazy stale-cache parse & defer', () => {
  const realFetch = globalThis.fetch;

  beforeEach(() => {
    redisStore.clear();
    yamlSpy.parseCalls = 0;
    yamlSpy.stringifyCalls = 0;
    redisMocks.get.mockReset().mockImplementation(async (key) => redisStore.get(key) ?? null);
    redisMocks.set.mockReset().mockImplementation(async (key, value) => {
      redisStore.set(key, value);
    });
    redisMocks.del.mockReset().mockImplementation(async (key) => {
      redisStore.delete(key);
    });
    redisMocks.eval.mockReset().mockResolvedValue(1);
    globalThis.fetch = vi.fn() as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.restoreAllMocks();
  });

  describe('FetchCache v2 structured JSON + v1 dual-read (no FETCH_CACHE_EPOCH bump)', () => {
    it('keeps FETCH_CACHE_EPOCH pinned at 19 so 7-day LKG entries are never orphaned', () => {
      expect(FETCH_CACHE_EPOCH).toBe(19);
    });

    it('round-trips v2 structured JSON without writing YAML content into Redis and materializes content lazily', async () => {
      const now = Date.now();
      const entry = createFetchCacheEntryV2([SAMPLE_PROXY], {
        fetched_at: now,
        proxy_count: 1,
        traffic: { upload: 1, download: 2, total: 100, expire: 0 },
      });

      await setFetchCache('abc123', entry, 60_000);

      // Redis payload stores structured JSON proxies with v: 2 and NO duplicate YAML string.
      const stored = redisStore.get(REDIS_KEYS.fetchCache('abc123')) as Record<string, unknown>;
      expect(stored).toEqual({
        v: 2,
        proxies: [SAMPLE_PROXY],
        fetched_at: now,
        proxy_count: 1,
        traffic: { upload: 1, download: 2, total: 100, expire: 0 },
      });
      expect('content' in stored).toBe(false);
      expect(yamlSpy.stringifyCalls).toBe(0);

      const read = await getFetchCache('abc123');
      expect(read).not.toBeNull();
      expect(read?.v).toBe(2);
      expect(read?.proxies).toEqual([SAMPLE_PROXY]);
      expect(yamlSpy.stringifyCalls).toBe(0);

      // JSON.stringify does not trigger lazy YAML serialization.
      expect(JSON.parse(JSON.stringify(read))).toEqual(stored);
      expect(yamlSpy.stringifyCalls).toBe(0);

      // Accessing .content (e.g. server-auto → server-manual snapshot promotion) materializes valid YAML once.
      const yamlText = read!.content;
      expect(yamlText).toContain('HK-01');
      expect(yamlSpy.stringifyCalls).toBe(1);
      expect(read!.content).toBe(yamlText);
      expect(yamlSpy.stringifyCalls).toBe(1);
    });

    it('skips yaml.parse completely on fresh v2 cache hit while still running Mihomo validation', async () => {
      const sub = makeSub();
      const key = cacheKeyFor(sub);
      redisStore.set(REDIS_KEYS.fetchCache(key), {
        v: 2,
        proxies: [SAMPLE_PROXY],
        fetched_at: Date.now(),
        proxy_count: 999, // tampered metadata — validated payload count must win
      });

      const res = await resolveSubscriptionProxies(sub);
      expect(res.proxies.map((p) => p.name)).toEqual(['HK-01']);
      expect(res.proxyCount).toBe(1);
      expect(yamlSpy.parseCalls).toBe(0);
      expect(yamlSpy.stringifyCalls).toBe(0);
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it('rejects a corrupt v2 cache entry via validateMihomoProxyList and falls through to upstream fetch', async () => {
      const sub = makeSub();
      const key = cacheKeyFor(sub);
      redisStore.set(REDIS_KEYS.fetchCache(key), {
        v: 2,
        proxies: [{ name: 'BAD', type: 'not-a-real-protocol', server: 'bad.example', port: 443 }],
        fetched_at: Date.now(),
        proxy_count: 1,
      });
      (globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
        new Response(FRESH_YAML, { status: 200 }),
      );

      const res = await resolveSubscriptionProxies(sub);
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      expect(res.proxies.map((p) => p.name)).toEqual(['FRESH-01']);
      // Fresh fetch wrote a clean v2 structured cache entry.
      const stored = redisStore.get(REDIS_KEYS.fetchCache(key)) as Record<string, unknown>;
      expect(stored.v).toBe(2);
      expect(Array.isArray(stored.proxies)).toBe(true);
    });

    it('dual-reads legacy v1 YAML cache entries seamlessly', async () => {
      const sub = makeSub();
      const key = cacheKeyFor(sub);
      redisStore.set(REDIS_KEYS.fetchCache(key), {
        content: LEGACY_YAML,
        fetched_at: Date.now(),
        proxy_count: 1,
      });

      const res = await resolveSubscriptionProxies(sub);
      expect(res.proxies.map((p) => p.name)).toEqual(['LEGACY-01']);
      expect(res.proxyCount).toBe(1);
      expect(yamlSpy.parseCalls).toBe(1);
      expect(globalThis.fetch).not.toHaveBeenCalled();

      const asYaml = await resolveSubscriptionContent(sub);
      expect(asYaml.yaml).toBe(LEGACY_YAML);
    });
  });

  describe('Lazy stale-cache parse', () => {
    it('does NOT parse expired cache when upstream refresh succeeds', async () => {
      const sub = makeSub({ ttl_ms: 1_000 });
      const key = cacheKeyFor(sub);
      // Expired v1 entry — if eagerly parsed, yaml.parse would be called for it.
      redisStore.set(REDIS_KEYS.fetchCache(key), {
        content: LEGACY_YAML,
        fetched_at: Date.now() - 60_000,
        proxy_count: 1,
      });
      // Upstream returns a URI list (which does NOT trigger yaml.parse at all!),
      // so yaml.parse call count stays 0 iff the stale cache was never parsed.
      const uriLine = `ss://${Buffer.from('aes-128-gcm:p').toString('base64')}@fresh.example.com:443#URI-FRESH`;
      (globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
        new Response(uriLine, { status: 200 }),
      );

      const res = await resolveSubscriptionProxies(sub);
      expect(res.proxies.map((p) => p.name)).toEqual(['URI-FRESH']);
      expect(res.stale).toBeUndefined();
      expect(yamlSpy.parseCalls).toBe(0);
    });

    it('parses expired cache lazily when upstream fails and serves LKG fallback', async () => {
      const sub = makeSub({ ttl_ms: 1_000 });
      const key = cacheKeyFor(sub);
      redisStore.set(REDIS_KEYS.fetchCache(key), {
        content: LEGACY_YAML,
        fetched_at: Date.now() - 60_000,
        proxy_count: 1,
      });
      (globalThis.fetch as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
        new Error('ECONNRESET'),
      );

      const res = await resolveSubscriptionProxies(sub);
      expect(res.stale).toBe(true);
      expect(res.proxies.map((p) => p.name)).toEqual(['LEGACY-01']);
      expect(yamlSpy.parseCalls).toBe(1);
    });

    it('parses corrupt expired cache lazily on upstream failure and reports invalid disposition', async () => {
      const sub = makeSub({ ttl_ms: 1_000 });
      const key = cacheKeyFor(sub);
      redisStore.set(REDIS_KEYS.fetchCache(key), {
        content: 'proxies:\n  - { name: BAD, type: bogus }\n',
        fetched_at: Date.now() - 60_000,
        proxy_count: 1,
      });
      (globalThis.fetch as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
        new Error('ECONNRESET'),
      );

      await expect(resolveSubscriptionProxies(sub)).rejects.toBeInstanceOf(RemoteFetchAttemptError);
      expect(yamlSpy.parseCalls).toBe(1);
      // Health CAS recorded failed-no-cache with cache_disposition: 'invalid'.
      expect(redisMocks.eval).toHaveBeenCalledTimes(1);
      const writtenHealth = JSON.parse(redisMocks.eval.mock.calls[0][2][0]) as Record<string, unknown>;
      expect(writtenHealth.state).toBe('failed-no-cache');
      expect(writtenHealth.cache_disposition).toBe('invalid');
    });
  });

  describe('Route-injected defer for advisory fetch-health writes', () => {
    it('offloads recordSubscriptionFetchHealth via defer while keeping setFetchCache synchronous', async () => {
      const sub = makeSub();
      (globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
        new Response(FRESH_YAML, { status: 200 }),
      );

      const deferredTasks: Array<() => Promise<void>> = [];
      let resolveHealthEval!: () => void;
      redisMocks.eval.mockImplementationOnce(
        () =>
          new Promise<number>((resolve) => {
            resolveHealthEval = () => resolve(1);
          }),
      );

      const result = await resolveSubscriptionProxies(sub, {
        defer: (task) => {
          deferredTasks.push(task);
        },
      });

      // Response resolved WITHOUT waiting for health eval; fetch-cache + sibling meta writes completed synchronously!
      expect(result.proxies.map((p) => p.name)).toEqual(['FRESH-01']);
      expect(redisMocks.set).toHaveBeenCalledTimes(2);
      expect(redisMocks.set.mock.calls.map(([key]) => key)).toEqual([
        REDIS_KEYS.fetchCache(cacheKeyFor(sub)),
        REDIS_KEYS.fetchCacheMeta(cacheKeyFor(sub)),
      ]);
      expect(redisMocks.eval).not.toHaveBeenCalled();
      expect(deferredTasks).toHaveLength(1);

      // Running the deferred task invokes health CAS asynchronously.
      const bgPromise = deferredTasks[0]();
      expect(redisMocks.eval).toHaveBeenCalledTimes(1);
      resolveHealthEval();
      await bgPromise;
    });

    it('awaits recordSubscriptionFetchHealth synchronously when defer is omitted (interactive refresh)', async () => {
      const sub = makeSub();
      (globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
        new Response(FRESH_YAML, { status: 200 }),
      );

      let settled = false;
      let resolveHealthEval!: () => void;
      redisMocks.eval.mockImplementationOnce(
        () =>
          new Promise<number>((resolve) => {
            resolveHealthEval = () => {
              settled = true;
              resolve(1);
            };
          }),
      );

      const pending = resolveSubscriptionProxies(sub);
      // Wait for fetch + setFetchCache to reach health eval.
      await vi.waitFor(() => expect(redisMocks.eval).toHaveBeenCalledTimes(1));
      expect(settled).toBe(false);

      resolveHealthEval();
      const result = await pending;
      expect(settled).toBe(true);
      expect(result.proxies.map((p) => p.name)).toEqual(['FRESH-01']);
    });
  });

  describe('Tightened subscriptionFetchHealthRepo eval fallback', () => {
    function makeHealth(over: Partial<SubscriptionFetchHealth> = {}): SubscriptionFetchHealth {
      return {
        definition_fingerprint: computeSubscriptionDefinitionFingerprint(makeSub()),
        state: 'fresh',
        attempted_at: 1000,
        observed_at: 1000,
        fresh_at: 1000,
        proxy_count: 2,
        ...over,
      } as SubscriptionFetchHealth;
    }

    it('does NOT issue a blind fallback SET on WRONGTYPE / OOM / AbortError', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      for (const err of [
        new Error('WRONGTYPE Operation against a key holding the wrong kind of value'),
        new Error('OOM command not allowed when used memory > maxmemory'),
        new DOMException('aborted', 'AbortError'),
      ]) {
        redisMocks.set.mockClear();
        redisMocks.eval.mockRejectedValueOnce(err);
        await recordSubscriptionFetchHealth(makeSub(), makeHealth());
        expect(redisMocks.set).not.toHaveBeenCalled();
      }
      expect(warnSpy).toHaveBeenCalledTimes(3);
    });

    it('enforces (attempted_at, observed_at) monotonicity in the fallback path so older attempts never overwrite newer health', async () => {
      const sub = makeSub();
      const key = REDIS_KEYS.subscriptionFetchHealth(sub.id);
      const newer = makeHealth({ attempted_at: 2000, observed_at: 2000, proxy_count: 5 });
      redisStore.set(key, newer);

      redisMocks.eval.mockRejectedValueOnce(new Error('ERR unknown command EVAL'));
      await recordSubscriptionFetchHealth(
        sub,
        makeHealth({ attempted_at: 1999, observed_at: 9999, proxy_count: 1 }),
      );
      expect(redisMocks.set).not.toHaveBeenCalled();
      expect(redisStore.get(key)).toEqual(newer);

      // Newer timestamp succeeds in fallback path.
      const newest = makeHealth({ attempted_at: 2001, observed_at: 1, proxy_count: 8 });
      redisMocks.eval.mockRejectedValueOnce(new Error('ERR unknown command EVAL'));
      await recordSubscriptionFetchHealth(sub, newest);
      expect(redisMocks.set).toHaveBeenCalledTimes(1);
      expect(redisStore.get(key)).toEqual(newest);
    });
  });
});

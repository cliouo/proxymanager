import { beforeEach, describe, expect, it, vi } from 'vitest';
import { REDIS_KEYS } from '@/lib/redis/keys';
import {
  L1EntityCacheStore,
  clearL1EntityCache,
  deepFreeze,
  getL1EntityCacheStore,
  readL1CachedEntity,
} from '@/lib/redis/l1EntityCache';
import { RAW_OPERATORS } from '@/lib/repos/rawOperators';
import type { Profile } from '@/schemas/profile';
import type { Rule } from '@/schemas/rule';

interface MockRedisBackend {
  kv: Map<string, unknown>;
  hashes: Map<string, Map<string, unknown>>;
  counters: Map<string, number>;
  stats: {
    getCalls: number;
    hgetallCalls: number;
    mgetCalls: number;
    pipelineExecCalls: number;
    pipelineCommands: string[][];
  };
  createClient: () => Record<string, unknown>;
}

function createSharedMockRedis(): MockRedisBackend {
  const kv = new Map<string, unknown>();
  const hashes = new Map<string, Map<string, unknown>>();
  const counters = new Map<string, number>();
  const stats = {
    getCalls: 0,
    hgetallCalls: 0,
    mgetCalls: 0,
    pipelineExecCalls: 0,
    pipelineCommands: [] as string[][],
  };

  function readKey(key: string): unknown {
    if (counters.has(key)) return counters.get(key)!;
    return kv.get(key) ?? null;
  }

  function readHash(key: string): Record<string, unknown> | null {
    const h = hashes.get(key);
    return h && h.size > 0 ? Object.fromEntries(h) : null;
  }

  function createClient(): Record<string, unknown> {
    return {
      get: async (key: string) => {
        stats.getCalls += 1;
        return readKey(key);
      },
      mget: async (...keys: string[]) => {
        stats.mgetCalls += 1;
        return keys.map((k) => readKey(k));
      },
      hgetall: async (key: string) => {
        stats.hgetallCalls += 1;
        return readHash(key);
      },
      hget: async (key: string, field: string) => hashes.get(key)?.get(field) ?? null,
      hexists: async (key: string, field: string) => (hashes.get(key)?.has(field) ? 1 : 0),
      pipeline: () => {
        const ops: Array<() => unknown> = [];
        const names: string[] = [];
        const pipe = {
          get: (key: string) => {
            names.push(`get:${key}`);
            ops.push(() => readKey(key));
            return pipe;
          },
          hgetall: (key: string) => {
            names.push(`hgetall:${key}`);
            ops.push(() => readHash(key));
            return pipe;
          },
          mget: (...keys: string[]) => {
            names.push(`mget:${keys.join(',')}`);
            ops.push(() => keys.map((k) => readKey(k)));
            return pipe;
          },
          exec: async () => {
            stats.pipelineExecCalls += 1;
            stats.pipelineCommands.push([...names]);
            return ops.map((op) => op());
          },
        };
        return pipe;
      },
    };
  }

  return { kv, hashes, counters, stats, createClient };
}

let activeClient: Record<string, unknown> = {};
vi.mock('@/lib/redis/client', () => ({ getRedis: () => activeClient }));

import { listCollections } from '@/lib/repos/collectionsRepo';
import { listProfiles } from '@/lib/repos/profilesRepo';
import { listRules } from '@/lib/repos/rulesRepo';
import { listSubscriptions } from '@/lib/repos/subscriptionsRepo';
import { versionedRead } from '@/lib/services/versionedRead';

beforeEach(() => {
  clearL1EntityCache();
});

describe('L1EntityCacheStore — byte-bounded LRU, freeze, mutation isolation, singleflight', () => {
  it('evicts least-recently-used entries when byte budget is exceeded and refreshes LRU on hit', () => {
    const store = new L1EntityCacheStore({ maxBytes: 220 });
    const big = (ch: string) => ({ payload: ch.repeat(60) }); // ~80 bytes each

    expect(store.set('k1', 1, big('a'))).toBe(true);
    expect(store.set('k2', 1, big('b'))).toBe(true);
    expect(store.size).toBe(2);

    // Touch k1 so k2 becomes LRU.
    expect(store.get<{ payload: string }>('k1', 1)?.payload).toBe('a'.repeat(60));

    // Inserting k3 must evict k2 (LRU), keeping k1 (MRU) and k3.
    expect(store.set('k3', 1, big('c'))).toBe(true);
    expect(store.get('k2', 1)).toBeUndefined();
    expect(store.get<{ payload: string }>('k1', 1)?.payload).toBe('a'.repeat(60));
    expect(store.get<{ payload: string }>('k3', 1)?.payload).toBe('c'.repeat(60));
    expect(store.byteLength).toBeLessThanOrEqual(220);
  });

  it('refuses an oversized single entry without flushing existing cached entries', () => {
    const store = new L1EntityCacheStore({ maxBytes: 150 });
    expect(store.set('small', 1, { ok: true })).toBe(true);
    expect(store.set('huge', 1, { data: 'x'.repeat(500) })).toBe(false);
    expect(store.get<{ ok: boolean }>('small', 1)).toEqual({ ok: true });
    expect(store.get('huge', 1)).toBeUndefined();
  });

  it('isolates cross-request mutations via structuredClone and deep-freezes stored values in dev/test', () => {
    const store = new L1EntityCacheStore({ maxBytes: 4096, freezeValues: true });
    const source = { list: [{ name: 'HK', nested: { rank: 1 } }] };
    store.set('groups', 5, source);

    // Mutating original input after set cannot corrupt L1.
    source.list.push({ name: 'MUTATED-INPUT', nested: { rank: 99 } });

    const first = store.get<typeof source>('groups', 5)!;
    first.list[0].name = 'CORRUPTED-BY-REQUEST-1';
    first.list[0].nested.rank = 999;

    const second = store.get<typeof source>('groups', 5)!;
    expect(second).toEqual({ list: [{ name: 'HK', nested: { rank: 1 } }] });

    // Confirm deepFreeze freezes nested structures in place.
    const frozen = deepFreeze({ a: [{ b: 1 }] });
    expect(Object.isFrozen(frozen)).toBe(true);
    expect(Object.isFrozen(frozen.a)).toBe(true);
    expect(Object.isFrozen(frozen.a[0])).toBe(true);
  });

  it('coalesces concurrent misses for (key, version) via singleflight and clones per caller', async () => {
    const store = new L1EntityCacheStore();
    let loads = 0;
    const loader = async () => {
      loads += 1;
      await new Promise((r) => setTimeout(r, 10));
      return { items: ['alpha', 'beta'] };
    };

    const results = await Promise.all(
      Array.from({ length: 8 }, () => store.getOrLoad('rules:p1', 3, loader)),
    );
    expect(loads).toBe(1);
    // Every caller gets its own independent clone.
    results[0].items.push('mutated');
    for (let i = 1; i < results.length; i += 1) {
      expect(results[i].items).toEqual(['alpha', 'beta']);
    }
  });

  it('clears all entries automatically if config:version rolls backwards (e.g. Redis FLUSHDB)', () => {
    const store = new L1EntityCacheStore();
    store.set('profiles', 5, [{ id: 'p1' }]);
    expect(store.get('profiles', 5)).toEqual([{ id: 'p1' }]);

    // Version drops from 5 -> 2 -> stale entries cleared immediately.
    expect(store.get('profiles', 2)).toBeUndefined();
    expect(store.size).toBe(0);
    expect(store.byteLength).toBe(0);
  });
});

describe('multi-instance linearizable RYOW (two Fluid isolates sharing 1 Redis)', () => {
  it('propagates a write from instance B to instance A with 0ms stale window via global config:version', async () => {
    const shared = createSharedMockRedis();
    const clientA = shared.createClient();
    const clientB = shared.createClient();
    const storeA = new L1EntityCacheStore();
    const storeB = new L1EntityCacheStore();

    shared.counters.set(REDIS_KEYS.configVersion, 1);
    const profilesHash = new Map<string, unknown>();
    const p1: Profile = {
      id: '11111111-1111-4111-8111-111111111111',
      name: 'default',
      kind: 'normal',
      source: { type: 'none' },
      created_at: 1,
      updated_at: 1,
    };
    profilesHash.set(p1.id, p1);
    shared.hashes.set(REDIS_KEYS.profiles, profilesHash);

    const readFrom = (client: Record<string, unknown>, store: L1EntityCacheStore) =>
      readL1CachedEntity<Profile[], Record<string, unknown> | null>({
        redis: client as never,
        store,
        cacheKey: REDIS_KEYS.profiles,
        pipelineCommand: 'hgetall',
        enqueuePipeline: (pipe) => pipe.hgetall!(REDIS_KEYS.profiles),
        directRead: async () => null,
        parse: (raw) => (raw ? (Object.values(raw) as Profile[]) : []),
      });

    // Cold fill on Instance A -> 1 single explicit pipeline [GET v, HGETALL, GET v].
    const a1 = await readFrom(clientA, storeA);
    expect(a1.map((p) => p.name)).toEqual(['default']);
    expect(shared.stats.pipelineExecCalls).toBe(1);
    expect(shared.stats.pipelineCommands[0]).toEqual([
      `get:${REDIS_KEYS.configVersion}`,
      `hgetall:${REDIS_KEYS.profiles}`,
      `get:${REDIS_KEYS.configVersion}`,
    ]);

    // Warm read on Instance A at v=1 -> 1 GET config:version, 0 pipelines, 0 HGETALLs.
    const a2 = await readFrom(clientA, storeA);
    expect(a2.map((p) => p.name)).toEqual(['default']);
    expect(shared.stats.getCalls).toBe(1);
    expect(shared.stats.pipelineExecCalls).toBe(1);

    // Instance B writes a new profile and bumps global config:version 1 -> 2.
    const p2: Profile = {
      id: '22222222-2222-4222-8222-222222222222',
      name: 'work',
      kind: 'normal',
      source: { type: 'none' },
      created_at: 2,
      updated_at: 2,
    };
    profilesHash.set(p2.id, p2);
    shared.counters.set(REDIS_KEYS.configVersion, 2);

    // Instance B reads fresh v=2.
    const b1 = await readFrom(clientB, storeB);
    expect(b1.map((p) => p.name).sort()).toEqual(['default', 'work']);

    // Instance A IMMEDIATELY observes v=2 (0ms stale window!) via 1 GET + 1 pipeline.
    const a3 = await readFrom(clientA, storeA);
    expect(a3.map((p) => p.name).sort()).toEqual(['default', 'work']);
  });
});

describe('repo + versionedRead integration with WeakMap client isolation', () => {
  it('serves warm versionedRead(() => listRules) in 1 RTT with 0 HGETALLs and 2 RTTs on cold miss', async () => {
    const shared = createSharedMockRedis();
    activeClient = shared.createClient();
    shared.counters.set(REDIS_KEYS.configVersion, 4);

    const profileId = '11111111-1111-4111-8111-111111111111';
    const rule: Rule = {
      id: '33333333-3333-4333-8333-333333333333',
      anchor: 'manual',
      type: 'DOMAIN',
      value: 'example.com',
      policy: 'DIRECT',
      rank: 10,
      source: 'manual',
      added_at: 1,
      updated_at: 1,
    };
    shared.hashes.set(REDIS_KEYS.rules(profileId), new Map([[rule.id, rule]]));

    // Cold versionedRead: 1 GET config:version + 1 pipeline([HGETALL, GET config:version]) = 2 RTTs (not 3!).
    const cold = await versionedRead(() => listRules(profileId));
    expect(cold.configVersion).toBe(4);
    expect(cold.data).toHaveLength(1);
    expect(shared.stats.getCalls).toBe(1);
    expect(shared.stats.pipelineExecCalls).toBe(1);
    expect(shared.stats.hgetallCalls).toBe(0);

    // Warm versionedRead: 1 GET config:version, 0 pipelines, 0 HGETALLs!
    const warm = await versionedRead(() => listRules(profileId));
    expect(warm.configVersion).toBe(4);
    expect(warm.data).toHaveLength(1);
    expect(shared.stats.getCalls).toBe(2);
    expect(shared.stats.pipelineExecCalls).toBe(1);
    expect(shared.stats.hgetallCalls).toBe(0);

    // Caller mutation cannot poison L1.
    warm.data[0].policy = 'MUTATED';
    const warmAgain = await versionedRead(() => listRules(profileId));
    expect(warmAgain.data[0].policy).toBe('DIRECT');
  });

  it('gives each fresh mock Redis client its own isolated WeakMap L1 store', async () => {
    const backend1 = createSharedMockRedis();
    const client1 = backend1.createClient();
    backend1.counters.set(REDIS_KEYS.configVersion, 1);
    backend1.hashes.set(
      REDIS_KEYS.profiles,
      new Map([
        [
          '11111111-1111-4111-8111-111111111111',
          {
            id: '11111111-1111-4111-8111-111111111111',
            name: 'from-client-1',
            source: { type: 'none' },
            updated_at: 1,
          },
        ],
      ]),
    );

    activeClient = client1;
    expect((await listProfiles()).map((p) => p.name)).toEqual(['from-client-1']);

    const backend2 = createSharedMockRedis();
    const client2 = backend2.createClient();
    backend2.counters.set(REDIS_KEYS.configVersion, 1);
    backend2.hashes.set(
      REDIS_KEYS.profiles,
      new Map([
        [
          '22222222-2222-4222-8222-222222222222',
          {
            id: '22222222-2222-4222-8222-222222222222',
            name: 'from-client-2',
            source: { type: 'none' },
            updated_at: 1,
          },
        ],
      ]),
    );

    activeClient = client2;
    expect(getL1EntityCacheStore(client1)).not.toBe(getL1EntityCacheStore(client2));
    expect((await listProfiles()).map((p) => p.name)).toEqual(['from-client-2']);
  });

  it('preserves RAW_OPERATORS symbols on warm L1 hits for subscriptions and collections while isolating mutations', async () => {
    const shared = createSharedMockRedis();
    activeClient = shared.createClient();
    shared.counters.set(REDIS_KEYS.configVersion, 3);

    const rawOps = [{ id: 'future-1', kind: 'quantum-op', custom: 'keep' }];
    const subId = '11111111-1111-4111-8111-111111111111';
    const colId = '22222222-2222-4222-8222-222222222222';
    shared.hashes.set(
      REDIS_KEYS.subscriptions,
      new Map([
        [
          subId,
          {
            id: subId,
            name: 'sub-a',
            enabled: true,
            kind: 'remote',
            url: 'https://example.test/sub',
            ttl_ms: 600_000,
            tags: [],
            operators: rawOps,
          },
        ],
      ]),
    );
    shared.hashes.set(
      REDIS_KEYS.collections,
      new Map([
        [
          colId,
          {
            id: colId,
            name: 'col-a',
            slug: 'col-a',
            enabled: true,
            type: 'select',
            subscription_ids: [subId],
            subscription_tags: [],
            operators: rawOps,
          },
        ],
      ]),
    );

    // Cold fill -> warm hit for both repos.
    const subs1 = await listSubscriptions();
    const subs2 = await listSubscriptions();
    expect(shared.stats.pipelineExecCalls).toBe(1);
    expect((subs2[0] as unknown as Record<symbol, unknown>)[RAW_OPERATORS]).toEqual(rawOps);
    // Mutating returned rawOperators must not corrupt L1.
    ((subs1[0] as unknown as Record<symbol, unknown>)[RAW_OPERATORS] as unknown[]).push('bad');
    const subs3 = await listSubscriptions();
    expect((subs3[0] as unknown as Record<symbol, unknown>)[RAW_OPERATORS]).toEqual(rawOps);

    const cols1 = await listCollections();
    const cols2 = await listCollections();
    expect(shared.stats.pipelineExecCalls).toBe(2);
    expect((cols2[0] as unknown as Record<symbol, unknown>)[RAW_OPERATORS]).toEqual(rawOps);
    ((cols1[0] as unknown as Record<symbol, unknown>)[RAW_OPERATORS] as unknown[]).push('bad');
    const cols3 = await listCollections();
    expect((cols3[0] as unknown as Record<symbol, unknown>)[RAW_OPERATORS]).toEqual(rawOps);
  });
});

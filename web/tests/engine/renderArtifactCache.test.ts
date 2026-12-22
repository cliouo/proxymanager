import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deriveSubToken } from '@/lib/auth';
import { REDIS_KEYS } from '@/lib/redis/keys';
import { getKnownConfigVersion } from '@/lib/redis/l1EntityCache';
import type { BaseConfig, Device, Profile, RuleSet, Subscription } from '@/schemas';
import { SubscriptionSchema, subscriptionUserAgent } from '@/schemas/subscription';

/**
 * Shared in-memory Redis backing store that supports multiple isolated client
 * handles (simulating independent Vercel Fluid Compute isolates sharing one
 * Upstash Redis instance), with per-command counters for exact RTT assertions.
 */
interface BackingRedis {
  kv: Map<string, { value: unknown; ex?: number }>;
  hashes: Map<string, Map<string, unknown>>;
}

interface InstrumentedRedisClient {
  get: ReturnType<typeof vi.fn>;
  mget: ReturnType<typeof vi.fn>;
  set: ReturnType<typeof vi.fn>;
  del: ReturnType<typeof vi.fn>;
  hset: ReturnType<typeof vi.fn>;
  hget: ReturnType<typeof vi.fn>;
  hgetall: ReturnType<typeof vi.fn>;
  eval: ReturnType<typeof vi.fn>;
  multi: ReturnType<typeof vi.fn>;
  counts: {
    get: number;
    mget: number;
    set: number;
    del: number;
    multiExec: number;
    multiOps: Array<{ op: 'set' | 'del'; key: string; ex?: number }>;
  };
  resetCounts: () => void;
}

function createBackingRedis(): BackingRedis {
  return { kv: new Map(), hashes: new Map() };
}

function createRedisClientHandle(backing: BackingRedis): InstrumentedRedisClient {
  const counts = {
    get: 0,
    mget: 0,
    set: 0,
    del: 0,
    multiExec: 0,
    multiOps: [] as Array<{ op: 'set' | 'del'; key: string; ex?: number }>,
  };

  const readVal = (key: string): unknown => {
    const entry = backing.kv.get(key);
    return entry ? structuredClone(entry.value) : null;
  };

  const client: InstrumentedRedisClient = {
    counts,
    resetCounts: () => {
      counts.get = 0;
      counts.mget = 0;
      counts.set = 0;
      counts.del = 0;
      counts.multiExec = 0;
      counts.multiOps = [];
      client.get.mockClear();
      client.mget.mockClear();
      client.set.mockClear();
      client.del.mockClear();
      client.multi.mockClear();
    },
    get: vi.fn(async (key: string) => {
      counts.get += 1;
      return readVal(key);
    }),
    mget: vi.fn(async (...keys: string[]) => {
      counts.mget += 1;
      return keys.map(readVal);
    }),
    set: vi.fn(async (key: string, value: unknown, opts?: { ex?: number }) => {
      counts.set += 1;
      backing.kv.set(key, { value: structuredClone(value), ex: opts?.ex });
      return 'OK';
    }),
    del: vi.fn(async (...keys: string[]) => {
      counts.del += 1;
      let removed = 0;
      for (const k of keys) {
        if (backing.kv.delete(k)) removed += 1;
      }
      return removed;
    }),
    hset: vi.fn(async (key: string, record: Record<string, unknown>) => {
      let hash = backing.hashes.get(key);
      if (!hash) {
        hash = new Map();
        backing.hashes.set(key, hash);
      }
      for (const [f, v] of Object.entries(record)) {
        hash.set(f, structuredClone(v));
      }
      return Object.keys(record).length;
    }),
    hget: vi.fn(async (key: string, field: string) => {
      return backing.hashes.get(key)?.get(field) ?? null;
    }),
    hgetall: vi.fn(async (key: string) => {
      const hash = backing.hashes.get(key);
      if (!hash) return null;
      return Object.fromEntries(hash.entries());
    }),
    eval: vi.fn(async () => 1),
    multi: vi.fn(() => {
      const ops: Array<{ op: 'set' | 'del'; key: string; value?: unknown; ex?: number }> = [];
      const tx = {
        set: (key: string, value: unknown, opts?: { ex?: number }) => {
          ops.push({ op: 'set', key, value, ex: opts?.ex });
          return tx;
        },
        del: (...keys: string[]) => {
          for (const key of keys) ops.push({ op: 'del', key });
          return tx;
        },
        exec: async () => {
          counts.multiExec += 1;
          const results: unknown[] = [];
          for (const item of ops) {
            counts.multiOps.push({ op: item.op, key: item.key, ex: item.ex });
            if (item.op === 'set') {
              backing.kv.set(item.key, { value: structuredClone(item.value), ex: item.ex });
              results.push('OK');
            } else {
              results.push(backing.kv.delete(item.key) ? 1 : 0);
            }
          }
          return results;
        },
      };
      return tx;
    }),
  };

  return client;
}

const state = vi.hoisted(() => ({
  activeRedis: null as unknown as InstrumentedRedisClient,
  yamlParseCalls: 0,
  resolveConfigCalls: 0,
  observedKnownConfigVersions: [] as Array<number | undefined>,
  profile: null as unknown as Profile,
  base: null as unknown as BaseConfig,
  device: null as unknown as Device,
  subscriptions: [] as Subscription[],
  ruleSets: [] as RuleSet[],
  setResolvedSnapshot: vi.fn(async (): Promise<void> => undefined),
}));

vi.mock('@/lib/redis/client', () => ({
  getRedis: () => state.activeRedis,
}));

vi.mock('yaml', async (importOriginal) => {
  const actual = await importOriginal<typeof import('yaml')>();
  return {
    ...actual,
    parse: (...args: Parameters<typeof actual.parse>) => {
      state.yamlParseCalls += 1;
      return actual.parse(...args);
    },
  };
});

vi.mock('@/lib/engine/resolve', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/engine/resolve')>();
  return {
    ...actual,
    resolveConfig: (...args: Parameters<typeof actual.resolveConfig>) => {
      state.resolveConfigCalls += 1;
      return actual.resolveConfig(...args);
    },
  };
});

vi.mock('@/lib/repos/profilesRepo', () => ({
  getProfileByName: vi.fn(async (name: string) =>
    state.profile && state.profile.name === name ? state.profile : null,
  ),
}));
vi.mock('@/lib/repos/devicesRepo', () => ({
  getDeviceByName: vi.fn(async (profileId: string, deviceName: string) =>
    state.device && state.profile?.id === profileId && state.device.name === deviceName
      ? state.device
      : null,
  ),
}));
vi.mock('@/lib/repos/baseRepo', () => ({
  getBase: vi.fn(async () => {
    state.observedKnownConfigVersions.push(getKnownConfigVersion());
    return state.base;
  }),
}));
vi.mock('@/lib/repos/rulesRepo', () => ({
  listRules: vi.fn(async () => {
    state.observedKnownConfigVersions.push(getKnownConfigVersion());
    return [];
  }),
}));
vi.mock('@/lib/repos/ruleSetsRepo', () => ({
  listRuleSets: vi.fn(async () => {
    state.observedKnownConfigVersions.push(getKnownConfigVersion());
    return state.ruleSets;
  }),
}));
vi.mock('@/lib/repos/proxyGroupsRepo', () => ({
  listProxyGroups: vi.fn(async () => []),
}));
vi.mock('@/lib/repos/proxyGroupTemplatesRepo', () => ({
  listProxyGroupTemplates: vi.fn(async () => []),
}));
vi.mock('@/lib/repos/collectionsRepo', () => ({
  listCollections: vi.fn(async () => []),
}));
vi.mock('@/lib/repos/subscriptionsRepo', () => ({
  listSubscriptions: vi.fn(async () => state.subscriptions),
}));
vi.mock('@/lib/repos/resolvedRepo', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/repos/resolvedRepo')>();
  return {
    ...actual,
    setResolvedSnapshot: (...args: unknown[]) =>
      state.setResolvedSnapshot(...(args as Parameters<typeof state.setResolvedSnapshot>)),
  };
});

import { GET as profileGET } from '@/app/api/sub/[token]/[profile]/route';
import { GET as deviceGET } from '@/app/api/sub/[token]/[profile]/[device]/route';
import { renderProfileConfig } from '@/lib/engine/renderCache';
import {
  buildCacheKey,
  computeFetchCacheContentSha256,
  createFetchCacheEntryV2,
  deleteFetchCache,
  setFetchCache,
} from '@/lib/repos/fetchCacheRepo';
import {
  L1ArtifactCache,
  computeVariantHash,
  resetL1ArtifactCache,
} from '@/lib/repos/renderArtifactRepo';

const SUB_ID = '11111111-1111-4111-8111-111111111111';
const PROFILE_ID = '22222222-2222-4222-8222-222222222222';
const DEVICE_ID = '33333333-3333-4333-8333-333333333333';
const RULESET_ID = '44444444-4444-4444-8444-444444444444';

function makeBase(mixedPort = 7890, includeRuleProvider = false): BaseConfig {
  const rulesBlock = includeRuleProvider
    ? 'rules:\n  - RULE-SET,private_rules,DIRECT\n  - MATCH,DIRECT\n'
    : 'rules:\n  - MATCH,DIRECT\n';
  return {
    content: [
      `mixed-port: ${mixedPort}`,
      'mode: rule',
      'proxies: []',
      '# === PROXY-GROUPS ===',
      '# === RULE-PROVIDERS ===',
      rulesBlock,
    ].join('\n'),
    etag: `etag-${mixedPort}`,
    anchors: [],
    policies: ['DIRECT'],
    updated_at: 1_700_000_000,
  };
}

function makeSub(ttlMs = 600_000): Subscription {
  return SubscriptionSchema.parse({
    id: SUB_ID,
    name: 'airport',
    kind: 'remote',
    url: 'https://airport.example/sub',
    ttl_ms: ttlMs,
    enabled: true,
    tags: [],
    operators: [],
    updated_at: 1,
  });
}

function makeProviderYaml(nodeName: string, port: number): string {
  return `proxies:\n  - name: ${nodeName}\n    type: ss\n    server: ${nodeName.toLowerCase()}.example.com\n    port: ${port}\n    cipher: aes-128-gcm\n    password: secret\n`;
}

function profileCtx(token: string, profile = 'home') {
  return { params: Promise.resolve({ token, profile }) } as never;
}

function deviceCtx(token: string, profile = 'home', device = 'macbook') {
  return { params: Promise.resolve({ token, profile, device }) } as never;
}

describe('Phase 1″ Dependency-Stamped Render Artifact Cache & 1-RTT 304 Gate', () => {
  let backing: BackingRedis;
  let instanceA: InstrumentedRedisClient;
  let instanceB: InstrumentedRedisClient;
  let fetchMock: ReturnType<typeof vi.fn>;
  const realFetch = globalThis.fetch;

  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv('SUB_TOKEN', 'master-sub-token-v1');
    vi.stubEnv('VERCEL_DEPLOYMENT_ID', 'dpl-v1');
    vi.stubEnv('DISABLE_RENDER_ARTIFACT_CACHE', '');

    backing = createBackingRedis();
    backing.kv.set(REDIS_KEYS.configVersion, { value: 5 });
    backing.kv.set(REDIS_KEYS.nodeOrdinalGeneration, { value: 0 });

    instanceA = createRedisClientHandle(backing);
    instanceB = createRedisClientHandle(backing);
    state.activeRedis = instanceA;

    state.yamlParseCalls = 0;
    state.resolveConfigCalls = 0;
    state.observedKnownConfigVersions = [];
    state.setResolvedSnapshot.mockReset().mockResolvedValue(undefined);

    state.profile = {
      id: PROFILE_ID,
      name: 'home',
      kind: 'normal',
      source: { type: 'subscription', id: SUB_ID },
      token_version: 1,
      updated_at: 1,
    } as Profile;
    state.base = makeBase(7890);
    state.device = {
      id: DEVICE_ID,
      name: 'macbook',
      base_patch: { 'mixed-port': 7891 },
      features: {},
      created_at: 1,
      updated_at: 1,
    };
    state.subscriptions = [makeSub(600_000)];
    state.ruleSets = [];

    fetchMock = vi.fn(async () => new Response(makeProviderYaml('HK-01', 63333), { status: 200 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    resetL1ArtifactCache(instanceA);
    resetL1ArtifactCache(instanceB);
    globalThis.fetch = realFetch;
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  function profileToken(tokenVersion = 1): string {
    return deriveSubToken({ type: 'profile', id: PROFILE_ID, tokenVersion });
  }

  it('1 & 2. Warm 304 and warm L1 200 each complete in 1 single MGET RTT with 0 resolveConfig & 0 yaml.parse calls', async () => {
    const tok = profileToken();
    const url = `https://pm.test/api/sub/${tok}/home`;

    // Cold render populates fetch-cache + fetch-cache-meta + L1 + L2 render artifact.
    const cold = await profileGET(new Request(url), profileCtx(tok));
    expect(cold.status).toBe(200);
    expect(cold.headers.get('Cache-Control')).toBe('no-store');
    expect(cold.headers.get('X-Render-Cache')).toBe('miss');
    const coldBody = await cold.text();
    expect(coldBody).toContain('HK-01');
    const etag = cold.headers.get('ETag')!;
    expect(etag).toBeTruthy();
    expect(state.resolveConfigCalls).toBe(1);

    // Scenario 1: Warm 304 -> EXACTLY 1 MGET RTT, 0 GET, 0 resolveConfig, 0 yaml.parse!
    instanceA.resetCounts();
    state.resolveConfigCalls = 0;
    state.yamlParseCalls = 0;

    const hit304 = await profileGET(
      new Request(url, { headers: { 'If-None-Match': etag } }),
      profileCtx(tok),
    );
    expect(hit304.status).toBe(304);
    expect(hit304.headers.get('ETag')).toBe(etag);
    expect(hit304.headers.get('Cache-Control')).toBe('no-store');
    expect(hit304.headers.get('X-Render-Cache')).toBe('hit');
    expect(instanceA.counts.mget).toBe(1);
    expect(instanceA.counts.get).toBe(0);
    expect(state.resolveConfigCalls).toBe(0);
    expect(state.yamlParseCalls).toBe(0);

    // Scenario 2: Warm L1 200 -> EXACTLY 1 MGET RTT, 0 GET, 0 resolveConfig, 0 yaml.parse!
    instanceA.resetCounts();
    state.resolveConfigCalls = 0;
    state.yamlParseCalls = 0;

    const hit200 = await profileGET(new Request(url), profileCtx(tok));
    expect(hit200.status).toBe(200);
    expect(hit200.headers.get('ETag')).toBe(etag);
    expect(hit200.headers.get('Cache-Control')).toBe('no-store');
    expect(hit200.headers.get('X-Render-Cache')).toBe('hit');
    expect(await hit200.text()).toBe(coldBody);
    expect(instanceA.counts.mget).toBe(1);
    expect(instanceA.counts.get).toBe(0);
    expect(state.resolveConfigCalls).toBe(0);
    expect(state.yamlParseCalls).toBe(0);

    // Same 1-RTT guarantee on device route too!
    const devUrl = `https://pm.test/api/sub/${tok}/home/macbook`;
    const devCold = await deviceGET(new Request(devUrl), deviceCtx(tok));
    expect(devCold.status).toBe(200);
    const devEtag = devCold.headers.get('ETag')!;
    const devBody = await devCold.text();
    expect(devBody).toContain('mixed-port: 7891');

    instanceA.resetCounts();
    state.resolveConfigCalls = 0;
    state.yamlParseCalls = 0;
    const dev304 = await deviceGET(
      new Request(devUrl, { headers: { 'If-None-Match': devEtag } }),
      deviceCtx(tok),
    );
    expect(dev304.status).toBe(304);
    expect(dev304.headers.get('X-Render-Cache')).toBe('hit');
    expect(dev304.headers.get('Cache-Control')).toBe('no-store');
    expect(instanceA.counts.mget).toBe(1);
    expect(instanceA.counts.get).toBe(0);
    expect(state.resolveConfigCalls).toBe(0);
    expect(state.yamlParseCalls).toBe(0);
  });

  it('3. Cold L1 / warm L2 serves 304 without body GET, and 200 without resolveConfig, then warms L1', async () => {
    const tok = profileToken();
    const url = `https://pm.test/api/sub/${tok}/home`;

    // Instance A populates L2.
    const warmA = await profileGET(new Request(url), profileCtx(tok));
    const etag = warmA.headers.get('ETag')!;
    const bodyA = await warmA.text();

    // Switch to cold Instance B (fresh L1, shared L2).
    state.activeRedis = instanceB;
    instanceB.resetCounts();
    state.resolveConfigCalls = 0;
    state.yamlParseCalls = 0;

    // Cold L1 / warm L2 304: 1 GET (manifest) + 1 MGET (live validation), 0 body GET!
    const l2_304 = await profileGET(
      new Request(url, { headers: { 'If-None-Match': etag } }),
      profileCtx(tok),
    );
    expect(l2_304.status).toBe(304);
    expect(l2_304.headers.get('X-Render-Cache')).toBe('hit');
    expect(instanceB.counts.get).toBe(1);
    expect(instanceB.counts.mget).toBe(1);
    expect(state.resolveConfigCalls).toBe(0);
    expect(state.yamlParseCalls).toBe(0);

    // Cold L1 / warm L2 200: 1 GET (manifest) + 1 MGET + 1 GET (body), 0 resolveConfig!
    instanceB.resetCounts();
    const l2_200 = await profileGET(new Request(url), profileCtx(tok));
    expect(l2_200.status).toBe(200);
    expect(l2_200.headers.get('X-Render-Cache')).toBe('hit');
    expect(await l2_200.text()).toBe(bodyA);
    expect(instanceB.counts.get).toBe(2);
    expect(instanceB.counts.mget).toBe(1);
    expect(state.resolveConfigCalls).toBe(0);
    expect(state.yamlParseCalls).toBe(0);

    // Subsequent call on Instance B is now a warm L1 hit (1 MGET, 0 GET)!
    instanceB.resetCounts();
    const l1_200 = await profileGET(new Request(url), profileCtx(tok));
    expect(l1_200.status).toBe(200);
    expect(l1_200.headers.get('X-Render-Cache')).toBe('hit');
    expect(instanceB.counts.get).toBe(0);
    expect(instanceB.counts.mget).toBe(1);
  });

  it('4. Two isolated L1 instances sharing Redis: config:version or ordinalGen bump on B causes immediate miss on A (0ms stale window)', async () => {
    const tok = profileToken();
    const url = `https://pm.test/api/sub/${tok}/home`;

    // Warm Instance A at config:version = 5.
    const first = await profileGET(new Request(url), profileCtx(tok));
    expect(await first.text()).toContain('mixed-port: 7890');
    const firstEtag = first.headers.get('ETag')!;

    // Instance B edits base config & bumps config:version 5 -> 6.
    state.activeRedis = instanceB;
    state.base = makeBase(9999);
    backing.kv.set(REDIS_KEYS.configVersion, { value: 6 });

    // Instance A immediately misses (0ms stale window!) even with old If-None-Match.
    state.activeRedis = instanceA;
    state.resolveConfigCalls = 0;
    const afterConfigEdit = await profileGET(
      new Request(url, { headers: { 'If-None-Match': firstEtag } }),
      profileCtx(tok),
    );
    expect(afterConfigEdit.status).toBe(200);
    expect(afterConfigEdit.headers.get('X-Render-Cache')).toBe('miss');
    expect(await afterConfigEdit.text()).toContain('mixed-port: 9999');
    expect(state.resolveConfigCalls).toBe(1);

    // Now bump node-ordinal-generation (0 -> 1) WITHOUT bumping config:version -> immediate miss!
    backing.kv.set(REDIS_KEYS.nodeOrdinalGeneration, { value: 1 });
    state.resolveConfigCalls = 0;
    const afterOrdinalBump = await profileGET(new Request(url), profileCtx(tok));
    expect(afterOrdinalBump.status).toBe(200);
    expect(afterOrdinalBump.headers.get('X-Render-Cache')).toBe('miss');
    expect(state.resolveConfigCalls).toBe(1);
  });

  it('5. Subscription refresh via setFetchCache (NO config edit) invalidates immediately & exposes new nodes; v1/v2 sha256 match and deleteFetchCache clears both keys', async () => {
    const tok = profileToken();
    const url = `https://pm.test/api/sub/${tok}/home`;
    const sub = state.subscriptions[0];
    const cacheKey = buildCacheKey({
      url: sub.url!,
      userAgent: subscriptionUserAgent(sub),
      keepInfoNodes: sub.keep_info_nodes,
    });

    // Verify v1 YAML and v2 JSON produce identical content_sha256 for the same proxy list!
    const proxyObj = {
      name: 'JP-02',
      type: 'ss',
      server: 'jp-02.example.com',
      port: 64321,
      cipher: 'aes-128-gcm',
      password: 'secret',
    };
    const shaV2 = computeFetchCacheContentSha256(
      createFetchCacheEntryV2([proxyObj], { fetched_at: Date.now(), proxy_count: 1 }),
    );
    const shaV1 = computeFetchCacheContentSha256({
      content: makeProviderYaml('JP-02', 64321),
      fetched_at: Date.now(),
      proxy_count: 1,
    });
    expect(shaV2).toBe(shaV1);

    // Initial cold render caches HK-01 (port 63333) at config:version = 5.
    const first = await profileGET(new Request(url), profileCtx(tok));
    expect(await first.text()).toContain('port: 63333');
    const firstEtag = first.headers.get('ETag')!;

    // Verify setFetchCache wrote BOTH fetch-cache:{k} and fetch-cache-meta:{k} atomically with identical EX TTL.
    const dataEntry = backing.kv.get(REDIS_KEYS.fetchCache(cacheKey));
    const metaEntry = backing.kv.get(REDIS_KEYS.fetchCacheMeta(cacheKey));
    expect(dataEntry).toBeDefined();
    expect(metaEntry).toBeDefined();
    expect(dataEntry?.ex).toBe(metaEntry?.ex);

    // Refresh subscription via setFetchCache with NEW nodes — config:version stays at 5!
    await setFetchCache(
      cacheKey,
      createFetchCacheEntryV2([proxyObj], { fetched_at: Date.now() + 1, proxy_count: 1 }),
      600_000,
    );
    expect(backing.kv.get(REDIS_KEYS.configVersion)?.value).toBe(5);

    // Next request MUST miss immediately and serve JP-02 (port 64321), NOT stale 304!
    state.resolveConfigCalls = 0;
    const refreshed = await profileGET(
      new Request(url, { headers: { 'If-None-Match': firstEtag } }),
      profileCtx(tok),
    );
    expect(refreshed.status).toBe(200);
    expect(refreshed.headers.get('X-Render-Cache')).toBe('miss');
    const refreshedBody = await refreshed.text();
    expect(refreshedBody).toContain('JP-02');
    expect(refreshedBody).toContain('port: 64321');
    expect(refreshedBody).not.toContain('63333');
    expect(state.resolveConfigCalls).toBe(1);

    // Verify deleteFetchCache deletes BOTH fetch-cache:{k} and fetch-cache-meta:{k} atomically.
    await deleteFetchCache(cacheKey);
    expect(backing.kv.has(REDIS_KEYS.fetchCache(cacheKey))).toBe(false);
    expect(backing.kv.has(REDIS_KEYS.fetchCacheMeta(cacheKey))).toBe(false);
  });

  it('6. TTL expiry (now - fetched_at >= ttl_ms) or deleted fetch-cache-meta:{k} forces immediate miss & upstream fetch', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

    state.subscriptions = [makeSub(30_000)]; // 30s TTL
    const sub = state.subscriptions[0];
    const cacheKey = buildCacheKey({
      url: sub.url!,
      userAgent: subscriptionUserAgent(sub),
      keepInfoNodes: sub.keep_info_nodes,
    });
    const tok = profileToken();
    const url = `https://pm.test/api/sub/${tok}/home`;

    fetchMock
      .mockResolvedValueOnce(new Response(makeProviderYaml('SG-1', 10001), { status: 200 }))
      .mockResolvedValueOnce(new Response(makeProviderYaml('SG-2', 10002), { status: 200 }))
      .mockResolvedValueOnce(new Response(makeProviderYaml('SG-3', 10003), { status: 200 }));

    // Cold render at t=0 -> caches SG-1.
    const first = await profileGET(new Request(url), profileCtx(tok));
    expect(await first.text()).toContain('SG-1');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Advance 30s -> TTL expired -> MUST miss & fetch SG-2 from upstream!
    vi.advanceTimersByTime(30_000);
    state.resolveConfigCalls = 0;
    const afterExpiry = await profileGET(new Request(url), profileCtx(tok));
    expect(afterExpiry.status).toBe(200);
    expect(afterExpiry.headers.get('X-Render-Cache')).toBe('miss');
    expect(await afterExpiry.text()).toContain('SG-2');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(state.resolveConfigCalls).toBe(1);

    // Now delete ONLY fetch-cache-meta:{k} while leaving fetch-cache:{k} intact -> MUST miss!
    backing.kv.delete(REDIS_KEYS.fetchCacheMeta(cacheKey));
    state.resolveConfigCalls = 0;
    const afterMissingMeta = await profileGET(new Request(url), profileCtx(tok));
    expect(afterMissingMeta.status).toBe(200);
    expect(afterMissingMeta.headers.get('X-Render-Cache')).toBe('miss');
    expect(state.resolveConfigCalls).toBe(1);

    // Because fetch-cache-meta:{k} is still absent after reading existing fetch-cache:{k},
    // the render failed closed and did NOT cache a new manifest (subsequent request also misses).
    state.resolveConfigCalls = 0;
    const stillMiss = await profileGET(new Request(url), profileCtx(tok));
    expect(stillMiss.headers.get('X-Render-Cache')).toBe('miss');
    expect(state.resolveConfigCalls).toBe(1);
  });

  it('6b. An artifact written under the previous schema version is never served', async () => {
    const tok = profileToken();
    const url = `https://pm.test/api/sub/${tok}/home`;
    await (await profileGET(new Request(url), profileCtx(tok))).text();
    // Rewrite every stored artifact as if the previous release had produced it.
    let downgraded = 0;
    for (const [key, entry] of backing.kv) {
      const text = typeof entry.value === 'string' ? entry.value : JSON.stringify(entry.value);
      if (!key.includes('artifact') || !text.includes('"v":2')) continue;
      const old = text.replaceAll('"v":2', '"v":1');
      entry.value = typeof entry.value === 'string' ? old : JSON.parse(old);
      downgraded += 1;
    }
    expect(downgraded).toBeGreaterThan(0);
    resetL1ArtifactCache(instanceA);
    state.resolveConfigCalls = 0;
    const res = await profileGET(new Request(url), profileCtx(tok));
    expect(res.status).toBe(200);
    expect(state.resolveConfigCalls).toBe(1);
  });

  it('7. ?noCache=1 always bypasses the artifact cache and refreshes upstream', async () => {
    const tok = profileToken();
    const baseUrl = `https://pm.test/api/sub/${tok}/home`;

    fetchMock
      .mockResolvedValueOnce(new Response(makeProviderYaml('US-1', 20001), { status: 200 }))
      .mockResolvedValueOnce(new Response(makeProviderYaml('US-2', 20002), { status: 200 }));

    const warm = await profileGET(new Request(baseUrl), profileCtx(tok));
    expect(await warm.text()).toContain('US-1');
    const warmEtag = warm.headers.get('ETag')!;

    state.resolveConfigCalls = 0;
    const bypassed = await profileGET(
      new Request(`${baseUrl}?noCache=1`, { headers: { 'If-None-Match': warmEtag } }),
      profileCtx(tok),
    );
    expect(bypassed.status).toBe(200);
    expect(bypassed.headers.get('X-Render-Cache')).toBe('bypass');
    expect(await bypassed.text()).toContain('US-2');
    expect(state.resolveConfigCalls).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('8. Deploy stamp change or SUB_TOKEN rotation causes immediate miss and regenerates signed provider URLs', async () => {
    state.base = makeBase(7890, true);
    state.ruleSets = [
      {
        id: RULESET_ID,
        name: 'private_rules',
        behavior: 'domain',
        format: 'yaml',
        source: 'local',
        content: 'payload:\n  - DOMAIN,example.com\n',
        token_version: 1,
        updated_at: 1,
      } as RuleSet,
    ];

    const tok1 = profileToken();
    const url1 = `https://pm.test/api/sub/${tok1}/home`;
    const first = await profileGET(new Request(url1), profileCtx(tok1));
    const body1 = await first.text();
    const rsTok1 = deriveSubToken({ type: 'rule-set', id: RULESET_ID, tokenVersion: 1 });
    expect(body1).toContain(`/api/rule-providers/${rsTok1}/private_rules`);

    // Change VERCEL_DEPLOYMENT_ID -> immediate miss!
    vi.stubEnv('VERCEL_DEPLOYMENT_ID', 'dpl-v2');
    state.resolveConfigCalls = 0;
    const afterDeploy = await profileGET(new Request(url1), profileCtx(tok1));
    expect(afterDeploy.headers.get('X-Render-Cache')).toBe('miss');
    expect(state.resolveConfigCalls).toBe(1);

    // Rotate SUB_TOKEN (without changing VERCEL_DEPLOYMENT_ID) -> immediate miss + new signed rule-provider URL!
    vi.stubEnv('SUB_TOKEN', 'master-sub-token-v2');
    const tok2 = profileToken();
    const url2 = `https://pm.test/api/sub/${tok2}/home`;
    state.resolveConfigCalls = 0;
    const afterTokenRotate = await profileGET(new Request(url2), profileCtx(tok2));
    expect(afterTokenRotate.headers.get('X-Render-Cache')).toBe('miss');
    expect(state.resolveConfigCalls).toBe(1);
    const body2 = await afterTokenRotate.text();
    const rsTok2 = deriveSubToken({ type: 'rule-set', id: RULESET_ID, tokenVersion: 1 });
    expect(rsTok2).not.toBe(rsTok1);
    expect(body2).toContain(`/api/rule-providers/${rsTok2}/private_rules`);
    expect(body2).not.toContain(rsTok1);
  });

  it('9. token_version bump (401) and template profile (404) execute guardSubToken/template gate FIRST with ZERO artifact reads', async () => {
    const oldTok = profileToken(1);
    const url = `https://pm.test/api/sub/${oldTok}/home`;

    // Warm the cache under token_version = 1.
    const warm = await profileGET(new Request(url), profileCtx(oldTok));
    expect(warm.status).toBe(200);
    const etag = warm.headers.get('ETag')!;

    // Rotate profile token_version 1 -> 2.
    state.profile = { ...state.profile, token_version: 2 };
    instanceA.resetCounts();
    state.resolveConfigCalls = 0;

    const rejected = await profileGET(
      new Request(url, { headers: { 'If-None-Match': etag } }),
      profileCtx(oldTok),
    );
    expect(rejected.status).toBe(401);
    expect(instanceA.counts.mget).toBe(0);
    expect(instanceA.counts.get).toBe(0);
    expect(state.resolveConfigCalls).toBe(0);

    // Convert profile to kind: 'template' with valid token -> immediate 404 with ZERO artifact reads!
    const validTok = profileToken(2);
    state.profile = { ...state.profile, kind: 'template' };
    instanceA.resetCounts();
    state.resolveConfigCalls = 0;

    const templateRes = await profileGET(
      new Request(`https://pm.test/api/sub/${validTok}/home`, {
        headers: { 'If-None-Match': etag },
      }),
      profileCtx(validTok),
    );
    expect(templateRes.status).toBe(404);
    expect(instanceA.counts.mget).toBe(0);
    expect(instanceA.counts.get).toBe(0);
    expect(state.resolveConfigCalls).toBe(0);
  });

  it('10. DISABLE_RENDER_ARTIFACT_CACHE=1 disables all artifact reads/writes, and static scan enforces canonical fetch-cache writer', async () => {
    vi.stubEnv('DISABLE_RENDER_ARTIFACT_CACHE', '1');
    const tok = profileToken();
    const url = `https://pm.test/api/sub/${tok}/home`;

    const first = await profileGET(new Request(url), profileCtx(tok));
    expect(first.status).toBe(200);
    expect(first.headers.get('X-Render-Cache')).toBe('miss');
    expect([...backing.kv.keys()].some((k) => k.startsWith('render-manifest:'))).toBe(false);
    expect([...backing.kv.keys()].some((k) => k.startsWith('render-artifact:'))).toBe(false);

    state.resolveConfigCalls = 0;
    const second = await profileGET(
      new Request(url, { headers: { 'If-None-Match': first.headers.get('ETag')! } }),
      profileCtx(tok),
    );
    expect(second.status).toBe(304);
    expect(second.headers.get('X-Render-Cache')).toBe('miss');
    expect(state.resolveConfigCalls).toBe(1);
    expect([...backing.kv.keys()].some((k) => k.startsWith('render-manifest:'))).toBe(false);

    // Static architecture invariant check across web/lib/ and web/app/:
    // 1) No file outside web/lib/redis/keys.ts may hardcode raw `fetch-cache:` keys.
    // 2) Only fetchCacheRepo.ts (canonical writer) and subscriptionsRepo.ts (config:version-bumping CAS)
    //    may reference REDIS_KEYS.fetchCache.
    const webRoot = resolve(__dirname, '../..');
    const scanDirs = [join(webRoot, 'lib'), join(webRoot, 'app')];
    const rawKeyLiterals: string[] = [];
    const fetchCacheKeyUsers: string[] = [];

    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (!/\.(ts|tsx)$/.test(entry.name)) continue;
        const rel = relative(webRoot, full).replace(/\\/g, '/');
        const src = readFileSync(full, 'utf8');
        if (/['"`]fetch-cache:/.test(src) && rel !== 'lib/redis/keys.ts') {
          rawKeyLiterals.push(rel);
        }
        if (/REDIS_KEYS\.fetchCache\s*\(/.test(src)) {
          fetchCacheKeyUsers.push(rel);
        }
      }
    };
    for (const dir of scanDirs) walk(dir);

    expect(rawKeyLiterals).toEqual([]);
    expect(fetchCacheKeyUsers.sort()).toEqual([
      'lib/repos/fetchCacheRepo.ts',
      'lib/repos/subscriptionsRepo.ts',
    ]);
  });

  it('Phase 1′ integration checks: renderProfileConfig shares known config:version via AsyncLocalStorage and forwards defer to resolveConfig', async () => {
    const deferred: Array<() => Promise<void>> = [];
    let releaseSnapshot!: () => void;
    state.setResolvedSnapshot.mockImplementationOnce(
      () =>
        new Promise<void>((resolveWrite) => {
          releaseSnapshot = resolveWrite;
        }),
    );

    const rendered = await renderProfileConfig('home', {
      expectedProfileId: PROFILE_ID,
      providerUrlBase: 'https://pm.test/api/rule-providers/tok',
      defer: (task) => {
        deferred.push(task);
      },
    });

    // Known config:version (5) was propagated into parallel repo reads.
    expect(state.observedKnownConfigVersions.length).toBeGreaterThanOrEqual(3);
    expect(state.observedKnownConfigVersions.every((v) => v === 5)).toBe(true);

    // setResolvedSnapshot was offloaded via defer instead of blocking renderProfileConfig.
    expect(rendered.resolved.content).toContain('HK-01');
    expect(state.setResolvedSnapshot).not.toHaveBeenCalled();
    expect(deferred.length).toBeGreaterThanOrEqual(1);

    const pendingTasks = deferred.map((fn) => fn());
    expect(state.setResolvedSnapshot).toHaveBeenCalledTimes(1);
    releaseSnapshot();
    await Promise.all(pendingTasks);
  });

  it('enforces full variant isolation and L1ArtifactCache byte-cap LRU eviction', async () => {
    const tok = profileToken();
    const baseUrl = `https://pm.test/api/sub/${tok}/home/macbook`;

    // Plain YAML vs materialize=proxy-groups vs origin produce distinct variant hashes.
    const hPlain = computeVariantHash({
      profileId: PROFILE_ID,
      device: 'macbook',
      format: 'clash',
      materialize: false,
      client: '',
      strict: false,
      origin: 'https://pm.test',
    });
    const hMat = computeVariantHash({
      profileId: PROFILE_ID,
      device: 'macbook',
      format: 'clash',
      materialize: true,
      client: '',
      strict: false,
      origin: 'https://pm.test',
    });
    const hOrigin2 = computeVariantHash({
      profileId: PROFILE_ID,
      device: 'macbook',
      format: 'clash',
      materialize: false,
      client: '',
      strict: false,
      origin: 'https://other.test',
    });
    expect(new Set([hPlain, hMat, hOrigin2]).size).toBe(3);

    // Shadowrocket strict=1 on MATCH,DIRECT returns 422 and NEVER writes an artifact.
    const sr422 = await deviceGET(
      new Request(`${baseUrl}?client=shadowrocket&strict=1`),
      deviceCtx(tok),
    );
    expect(sr422.status).toBe(422);
    expect([...backing.kv.keys()].some((k) => k.startsWith('render-manifest:'))).toBe(false);

    // L1ArtifactCache evicts LRU entries cleanly when byte cap is exceeded.
    const tinyCache = new L1ArtifactCache(1024);
    const dummyManifest = {
      v: 1,
      deployStamp: 's',
      profileId: 'p',
      variantHash: 'v1',
      configVersion: 1,
      ordinalGen: 0,
      origin: 'https://pm.test',
      etag: '"a"',
      buildId: 'a',
      headers: {},
      deps: [],
    };
    expect(tinyCache.set('k1', dummyManifest, 'x'.repeat(300))).toBe(true);
    expect(tinyCache.set('k2', dummyManifest, 'y'.repeat(300))).toBe(true);
    expect(tinyCache.get('k1')).toBeDefined();
    expect(tinyCache.set('k3', dummyManifest, 'z'.repeat(300))).toBe(true);
    // k2 was least recently used after touching k1.
    expect(tinyCache.get('k2')).toBeUndefined();
    expect(tinyCache.get('k1')).toBeDefined();
    expect(tinyCache.get('k3')).toBeDefined();
    expect(tinyCache.byteLength).toBeLessThanOrEqual(1024);
  });
});

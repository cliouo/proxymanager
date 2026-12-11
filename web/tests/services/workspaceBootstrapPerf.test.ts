import { beforeEach, describe, expect, it, vi } from 'vitest';
import { REDIS_KEYS } from '@/lib/redis/keys';
import { clearL1EntityCache } from '@/lib/redis/l1EntityCache';
import { buildStarterBlueprint } from '@/lib/setup/starterBlueprint';
import type { SetupProvenance } from '@/schemas/setup';

const kv = new Map<string, unknown>();
const hashes = new Map<string, Map<string, unknown>>();
const zsets = new Map<string, Map<string, number>>();
let getCalls = 0;
let setCalls = 0;
let pipelineExecCalls = 0;
const pipelineCommands: string[][] = [];

function hash(key: string): Map<string, unknown> {
  let m = hashes.get(key);
  if (!m) {
    m = new Map();
    hashes.set(key, m);
  }
  return m;
}

function redisType(key: string): string {
  if (kv.has(key)) return 'string';
  if ((hashes.get(key)?.size ?? 0) > 0) return 'hash';
  if ((zsets.get(key)?.size ?? 0) > 0) return 'zset';
  return 'none';
}

const fakeRedis = {
  get: async (key: string) => {
    getCalls += 1;
    return kv.get(key) ?? null;
  },
  set: async (key: string, value: unknown) => {
    setCalls += 1;
    kv.set(key, value);
    return 'OK';
  },
  hgetall: async (key: string) => {
    const m = hashes.get(key);
    return m && m.size > 0 ? Object.fromEntries(m) : null;
  },
  type: async (key: string) => redisType(key),
  pipeline: () => {
    const ops: Array<() => unknown> = [];
    const names: string[] = [];
    const pipe = {
      get: (key: string) => {
        names.push(`get:${key}`);
        ops.push(() => kv.get(key) ?? null);
        return pipe;
      },
      hgetall: (key: string) => {
        names.push(`hgetall:${key}`);
        ops.push(() => {
          const m = hashes.get(key);
          return m && m.size > 0 ? Object.fromEntries(m) : null;
        });
        return pipe;
      },
      type: (key: string) => {
        names.push(`type:${key}`);
        ops.push(() => redisType(key));
        return pipe;
      },
      exists: (key: string) => {
        names.push(`exists:${key}`);
        ops.push(() => (kv.has(key) || (hashes.get(key)?.size ?? 0) > 0 ? 1 : 0));
        return pipe;
      },
      hlen: (key: string) => {
        names.push(`hlen:${key}`);
        ops.push(() => hashes.get(key)?.size ?? 0);
        return pipe;
      },
      exec: async () => {
        pipelineExecCalls += 1;
        pipelineCommands.push([...names]);
        return ops.map((op) => op());
      },
    };
    return pipe;
  },
};

vi.mock('@/lib/redis/client', () => ({ getRedis: () => fakeRedis }));

import { getWorkspaceBootstrap } from '@/lib/services/setupService';

const STARTER = buildStarterBlueprint(1_700_000_000);

function seedConfiguredWorkspace(opts: { withProvenance: boolean; version?: number }): void {
  const version = opts.version ?? 1;
  const profile = STARTER.profile;
  kv.set(REDIS_KEYS.configVersion, version);
  hash(REDIS_KEYS.profiles).set(profile.id, profile);
  kv.set(REDIS_KEYS.base.content(profile.id), STARTER.baseContent);
  kv.set(REDIS_KEYS.base.meta(profile.id), STARTER.baseMeta);
  for (const g of STARTER.proxyGroups) {
    hash(REDIS_KEYS.proxyGroups(profile.id)).set(g.id, g);
  }
  for (const r of STARTER.rules) {
    hash(REDIS_KEYS.rules(profile.id)).set(r.id, r);
  }
  if (opts.withProvenance) {
    const prov: SetupProvenance = {
      starter_version: 'starter-v1',
      expected_revision: 0,
      completed_revision: 1,
      created: true,
      profile_id: profile.id,
      base_etag: STARTER.baseMeta.etag,
      build_id: 'abcdef12',
      proxy_group_ids: STARTER.proxyGroups.map((g) => g.id),
      rule_ids: STARTER.rules.map((r) => r.id),
      audit_event_id: '35000000-0000-4000-8000-000000000099',
    };
    kv.set(REDIS_KEYS.setupProvenance, prov);
  }
}

beforeEach(() => {
  kv.clear();
  hashes.clear();
  zsets.clear();
  clearL1EntityCache();
  getCalls = 0;
  setCalls = 0;
  pipelineExecCalls = 0;
  pipelineCommands.length = 0;
});

describe('getWorkspaceBootstrap explicit pipeline + L1 optimization', () => {
  it('completes cold miss without setup:provenance in 2 read pipelines + 1 cache write and never downloads rules/groups/base content', async () => {
    seedConfiguredWorkspace({ withProvenance: false, version: 5 });

    const res = await getWorkspaceBootstrap();

    expect(res.status.state).toBe('configured');
    expect(res.status.revision).toBe(5);
    expect(res.status.provenance).toBeNull();
    expect(res.status.inventory.proxy_groups_total).toBe(STARTER.proxyGroups.length);
    expect(res.status.inventory.rules_total).toBe(STARTER.rules.length);
    expect(res.profiles).toHaveLength(1);

    // 2 read pipelines + 1 cache SET = 3 RTTs total (down from 9 RTTs!).
    expect(pipelineExecCalls).toBe(2);
    expect(setCalls).toBe(1);
    expect(getCalls).toBe(0);

    const flatCommands = pipelineCommands.flat();
    expect(flatCommands).toContain(`exists:${REDIS_KEYS.base.content(STARTER.profile.id)}`);
    expect(flatCommands).toContain(`hlen:${REDIS_KEYS.proxyGroups(STARTER.profile.id)}`);
    expect(flatCommands).toContain(`hlen:${REDIS_KEYS.rules(STARTER.profile.id)}`);
    // Never downloaded full base:content, proxy-groups, or rules hashes!
    expect(flatCommands).not.toContain(`get:${REDIS_KEYS.base.content(STARTER.profile.id)}`);
    expect(flatCommands).not.toContain(`hgetall:${REDIS_KEYS.proxyGroups(STARTER.profile.id)}`);
    expect(flatCommands).not.toContain(`hgetall:${REDIS_KEYS.rules(STARTER.profile.id)}`);
  });

  it('serves warm L1 hit in 1 RTT (GET config:version) and immediately invalidates on version bump', async () => {
    seedConfiguredWorkspace({ withProvenance: false, version: 5 });

    await getWorkspaceBootstrap();
    getCalls = 0;
    setCalls = 0;
    pipelineExecCalls = 0;

    // Warm L1 hit: only 1 GET config:version, 0 pipelines!
    const warm = await getWorkspaceBootstrap();
    expect(warm.status.revision).toBe(5);
    expect(getCalls).toBe(1);
    expect(pipelineExecCalls).toBe(0);
    expect(setCalls).toBe(0);

    // Bump config:version 5 -> 6 -> immediate fresh read (0ms stale window).
    kv.set(REDIS_KEYS.configVersion, 6);
    const refreshed = await getWorkspaceBootstrap();
    expect(refreshed.status.revision).toBe(6);
    expect(pipelineExecCalls).toBe(2);
  });

  it('completes cold miss WITH setup:provenance in 2 read pipelines + 1 cache write and verifies exact provenance', async () => {
    seedConfiguredWorkspace({ withProvenance: true, version: 1 });

    const res = await getWorkspaceBootstrap();

    expect(res.status.state).toBe('configured');
    expect(res.status.provenance).not.toBeNull();
    expect(res.status.provenance?.profile_id).toBe(STARTER.profile.id);
    expect(pipelineExecCalls).toBe(2);
    expect(setCalls).toBe(1);
    expect(getCalls).toBe(0);
  });
});

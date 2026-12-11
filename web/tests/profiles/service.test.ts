import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REDIS_KEYS } from '@/lib/redis/keys';
import { runLua51 } from '../helpers/lua51';
import {
  RuleSchema,
  type Collection,
  type Device,
  type Profile,
  type ProxyGroup,
  type Rule,
  type Subscription,
} from '@/schemas';

const stores = new Map<string, Map<string, unknown>>();
/** Plain string keys (base:content/meta, config:version, backups). */
const kv = new Map<string, unknown>();
/** Plain-key counters (config:version INCRs land here). */
const counters = new Map<string, number>();
let evalCount = 0;
const hexistsCalls: Array<[string, string]> = [];
const hgetallCalls: string[] = [];
function bucket(key: string): Map<string, unknown> {
  let m = stores.get(key);
  if (!m) {
    m = new Map();
    stores.set(key, m);
  }
  return m;
}

function toRedisString(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function fromRedisString(key: string, raw: string): unknown {
  if (key.startsWith('base:content:')) return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

const luaRedisBridge = {
  call(cmd: string, ...args: unknown[]): unknown {
    const key = String(args[0] ?? '');
    switch (cmd) {
      case 'GET': {
        if (counters.has(key)) return String(counters.get(key)!);
        const val = kv.get(key);
        return val === undefined ? null : toRedisString(val);
      }
      case 'SET': {
        const raw = String(args[1] ?? '');
        if (key === REDIS_KEYS.configVersion) {
          counters.set(key, Number(raw));
        } else {
          kv.set(key, fromRedisString(key, raw));
        }
        return 'OK';
      }
      case 'INCR': {
        const next = (counters.get(key) ?? 0) + 1;
        counters.set(key, next);
        return next;
      }
      case 'DEL': {
        let deleted = 0;
        for (const k of args.map(String)) {
          if (kv.delete(k)) deleted += 1;
          if (stores.delete(k)) deleted += 1;
        }
        return deleted;
      }
      case 'HGET': {
        const field = String(args[1] ?? '');
        const val = stores.get(key)?.get(field);
        return val === undefined ? null : toRedisString(val);
      }
      case 'HEXISTS': {
        const field = String(args[1] ?? '');
        return stores.get(key)?.has(field) ? 1 : 0;
      }
      case 'HLEN':
        return stores.get(key)?.size ?? 0;
      case 'HGETALL': {
        const m = stores.get(key);
        if (!m) return [];
        const flat: string[] = [];
        for (const [f, v] of m.entries()) {
          flat.push(f, toRedisString(v));
        }
        return flat;
      }
      case 'HSET': {
        const field = String(args[1] ?? '');
        const raw = String(args[2] ?? '');
        bucket(key).set(field, fromRedisString(key, raw));
        return 1;
      }
      case 'HDEL': {
        const m = stores.get(key);
        if (!m) return 0;
        let removed = 0;
        for (const f of args.slice(1).map(String)) {
          if (m.delete(f)) removed += 1;
        }
        if (m.size === 0) stores.delete(key);
        return removed;
      }
      default:
        throw new Error(`unsupported lua redis cmd: ${cmd}`);
    }
  },
};

const luaGlobals = {
  cjson: {
    decode: (raw: unknown): unknown => {
      if (typeof raw !== 'string') throw new Error('cjson.decode expects a string');
      return JSON.parse(raw);
    },
  },
  pcall: ((fn: (raw: unknown) => unknown, raw: unknown): unknown => {
    try {
      return [true, fn(raw)];
    } catch {
      return [false, 'decode error'];
    }
  }) as unknown as (raw: unknown) => unknown,
};

const fakeRedis = {
  hgetall: async (key: string) => {
    hgetallCalls.push(key);
    const m = stores.get(key);
    return !m || m.size === 0 ? null : Object.fromEntries(m);
  },
  hget: async (key: string, id: string) => stores.get(key)?.get(id) ?? null,
  hexists: async (key: string, id: string) => {
    hexistsCalls.push([key, id]);
    return stores.get(key)?.has(id) ? 1 : 0;
  },
  hset: async (key: string, payload: Record<string, unknown>) => {
    const m = bucket(key);
    for (const [id, v] of Object.entries(payload)) m.set(id, v);
  },
  hdel: async (key: string, ...ids: string[]) => {
    const m = stores.get(key);
    if (!m) return 0;
    let n = 0;
    for (const id of ids) if (m.delete(id)) n++;
    if (m.size === 0) stores.delete(key);
    return n;
  },
  get: async (key: string) => kv.get(key) ?? counters.get(key) ?? null,
  mget: async (...keys: string[]) => keys.map((k) => kv.get(k) ?? counters.get(k) ?? null),
  set: async (key: string, value: unknown) => {
    kv.set(key, value);
  },
  eval: async (script: string, keys: string[], args: (string | number)[]) => {
    evalCount += 1;
    return runLua51(
      script,
      { KEYS: keys, ARGV: args.map(String) },
      luaRedisBridge,
      { globals: luaGlobals as never },
    );
  },
  del: async (key: string) => {
    kv.delete(key);
    stores.delete(key);
  },
  incr: async (key: string) => {
    const next = (counters.get(key) ?? 0) + 1;
    counters.set(key, next);
    return next;
  },
  // Chainable multi — repos now bundle the config:version INCR into the
  // same multi() as their writes.
  multi: () => {
    const ops: Array<() => Promise<unknown>> = [];
    const tx = {
      set: (key: string, value: unknown) => {
        ops.push(() => fakeRedis.set(key, value));
        return tx;
      },
      hset: (key: string, payload: Record<string, unknown>) => {
        ops.push(() => fakeRedis.hset(key, payload));
        return tx;
      },
      hdel: (key: string, ...ids: string[]) => {
        ops.push(() => fakeRedis.hdel(key, ...ids));
        return tx;
      },
      del: (key: string) => {
        ops.push(() => fakeRedis.del(key));
        return tx;
      },
      incr: (key: string) => {
        ops.push(() => fakeRedis.incr(key));
        return tx;
      },
      exec: async () => {
        const out: unknown[] = [];
        for (const op of ops) out.push(await op());
        return out;
      },
    };
    return tx;
  },
};

vi.mock('@/lib/redis/client', () => ({ getRedis: () => fakeRedis }));
vi.mock('@/lib/repos/resolvedRepo', () => ({
  invalidateResolvedSnapshot: vi.fn(async () => undefined),
  setResolvedSnapshot: vi.fn(async () => undefined),
}));

let svc: typeof import('@/lib/services/profileService');

beforeEach(async () => {
  stores.clear();
  kv.clear();
  counters.clear();
  evalCount = 0;
  hexistsCalls.length = 0;
  hgetallCalls.length = 0;
  svc = await import('@/lib/services/profileService');
});

afterEach(() => {
  vi.restoreAllMocks();
});

function seedSub(over: Partial<Subscription>): Subscription {
  const s: Subscription = {
    id: crypto.randomUUID(),
    name: 'sub-a',
    enabled: true,
    kind: 'remote',
    url: 'https://example.com',
    tags: [],
    operators: [],
    ttl_ms: 600_000,
    ...over,
  } as Subscription;
  bucket('subscriptions').set(s.id, s);
  return s;
}

function seedCollection(over: Partial<Collection>): Collection {
  const c: Collection = {
    id: crypto.randomUUID(),
    name: 'pool-a',
    enabled: true,
    type: 'select',
    subscription_ids: [],
    subscription_tags: [],
    ...over,
  } as Collection;
  bucket('collections').set(c.id, c);
  return c;
}

function seedProfile(over: Partial<Profile>): Profile {
  const p: Profile = {
    id: crypto.randomUUID(),
    name: 'seeded',
    source: { type: 'none' },
    updated_at: 1_700_000_000,
    ...over,
  } as Profile;
  bucket('profiles').set(p.id, p);
  return p;
}

describe('profileService — create', () => {
  it('creates with auto id and defaults source to none (unbound)', async () => {
    const p = await svc.createProfile({ name: 'default' });
    expect(p.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(p.name).toBe('default');
    expect(p.source).toEqual({ type: 'none' });
  });

  it('binds to a single subscription', async () => {
    const a = seedSub({ name: 'a' });
    const p = await svc.createProfile({
      name: 'work',
      source: { type: 'subscription', id: a.id },
    });
    expect(p.source).toEqual({ type: 'subscription', id: a.id });
  });

  it('binds to a collection', async () => {
    const c = seedCollection({ name: 'pool' });
    const p = await svc.createProfile({
      name: 'agg',
      source: { type: 'collection', id: c.id },
    });
    expect(p.source).toEqual({ type: 'collection', id: c.id });
  });

  it('refuses an unknown subscription source', async () => {
    await expect(
      svc.createProfile({
        name: 'broken',
        source: { type: 'subscription', id: '00000000-0000-0000-0000-000000000000' },
      }),
    ).rejects.toThrow(/绑定的订阅源不存在/);
  });

  it('refuses an unknown collection source', async () => {
    await expect(
      svc.createProfile({
        name: 'broken',
        source: { type: 'collection', id: '00000000-0000-0000-0000-000000000000' },
      }),
    ).rejects.toThrow(/绑定的聚合订阅不存在/);
  });

  it('refuses duplicate profile name', async () => {
    seedProfile({ name: 'default' });
    await expect(svc.createProfile({ name: 'default' })).rejects.toThrow(/已存在/);
  });
});

describe('profileService — patch', () => {
  it('switches source to a single subscription', async () => {
    const a = seedSub({ name: 'a' });
    const p = seedProfile({ name: 'default', source: { type: 'none' } });
    const next = await svc.patchProfile(p.id, { source: { type: 'subscription', id: a.id } });
    expect(next.source).toEqual({ type: 'subscription', id: a.id });
  });

  it('switches source to a collection', async () => {
    const c = seedCollection({ name: 'pool' });
    const p = seedProfile({ name: 'default', source: { type: 'none' } });
    const next = await svc.patchProfile(p.id, { source: { type: 'collection', id: c.id } });
    expect(next.source).toEqual({ type: 'collection', id: c.id });
  });

  it('resetting source to none (unbound) is legal', async () => {
    const a = seedSub({ name: 'a' });
    const p = seedProfile({ name: 'default', source: { type: 'subscription', id: a.id } });
    const next = await svc.patchProfile(p.id, { source: { type: 'none' } });
    expect(next.source).toEqual({ type: 'none' });
  });

  it('rejects rename to an existing name', async () => {
    seedProfile({ name: 'default' });
    const other = seedProfile({ name: 'work' });
    await expect(svc.patchProfile(other.id, { name: 'default' })).rejects.toThrow(/已存在/);
  });

  it('rejects binding to an unknown subscription', async () => {
    const p = seedProfile({ name: 'default' });
    await expect(
      svc.patchProfile(p.id, {
        source: { type: 'subscription', id: '00000000-0000-0000-0000-000000000000' },
      }),
    ).rejects.toThrow(/绑定的订阅源不存在/);
  });

  it('P1-1: refuses to rename the default profile', async () => {
    const def = seedProfile({ name: 'default' });
    seedProfile({ name: 'work' });
    await expect(svc.patchProfile(def.id, { name: 'home' })).rejects.toThrow(/默认配置文件/);
  });

  it('P1-1: still allows renaming a non-default profile', async () => {
    seedProfile({ name: 'default' });
    const work = seedProfile({ name: 'work' });
    const next = await svc.patchProfile(work.id, { name: 'home' });
    expect(next.name).toBe('home');
  });
});

describe('profileService — delete', () => {
  it('refuses to delete the last remaining profile (which is default)', async () => {
    // The sole profile is `default`, so the P1-1 default guard refuses first —
    // either way the deletion is blocked, which is the point.
    const p = seedProfile({ name: 'default' });
    await expect(svc.deleteProfile(p.id)).rejects.toThrow(/默认配置文件|至少保留一个/);
  });

  it('deletes a non-last profile', async () => {
    seedProfile({ name: 'default' });
    const other = seedProfile({ name: 'work' });
    const removed = await svc.deleteProfile(other.id);
    expect(removed).toBe(true);
    expect(await svc.getProfile(other.id)).toBeNull();
  });

  it('P1-1: refuses to delete the default profile even when others exist', async () => {
    const def = seedProfile({ name: 'default' });
    seedProfile({ name: 'work' });
    await expect(svc.deleteProfile(def.id)).rejects.toThrow(/默认配置文件/);
    expect(await svc.getProfile(def.id)).not.toBeNull();
  });

  it('returns false for an unknown id', async () => {
    expect(await svc.deleteProfile('00000000-0000-0000-0000-000000000000')).toBe(false);
  });

  it('cleans up the deleted profile’s owned config keys', async () => {
    seedProfile({ name: 'default' });
    const other = seedProfile({ name: 'work' });
    // Seed the profile's owned config.
    kv.set(REDIS_KEYS.base.content(other.id), 'proxies: []\n');
    kv.set(REDIS_KEYS.base.meta(other.id), { etag: 'e', anchors: [], policies: [], updated_at: 0 });
    bucket(REDIS_KEYS.rules(other.id)).set('r1', { id: 'r1' });
    bucket(REDIS_KEYS.proxyGroups(other.id)).set('g1', { id: 'g1' });

    expect(await svc.deleteProfile(other.id)).toBe(true);
    expect(kv.get(REDIS_KEYS.base.content(other.id))).toBeUndefined();
    expect(kv.get(REDIS_KEYS.base.meta(other.id))).toBeUndefined();
    expect(stores.get(REDIS_KEYS.rules(other.id))).toBeUndefined();
    expect(stores.get(REDIS_KEYS.proxyGroups(other.id))).toBeUndefined();
  });
});

describe('profileService — clone-on-create (Phase 2)', () => {
  /**
   * Seed a source profile that owns a base + one group + one rule + taxonomy.
   * Records are built schema-valid (real uuids) so listProxyGroups/listRules,
   * which normalise on read, don't drop them. Returns the source ids.
   */
  function seedOwnedConfig(p: Profile): { groupId: string; ruleId: string } {
    kv.set(REDIS_KEYS.base.content(p.id), 'proxies: []\n# === PROXY-GROUPS ===\n');
    kv.set(REDIS_KEYS.base.meta(p.id), {
      etag: 'etag-src',
      anchors: ['manual'],
      policies: ['PROXY'],
      updated_at: 100,
    });
    const groupId = crypto.randomUUID();
    const group = {
      id: groupId,
      name: 'MyGroup',
      type: 'select',
      kind: 'manual',
      rank: 10,
      proxies: ['DIRECT'],
      updated_at: 0,
    } as unknown as ProxyGroup;
    bucket(REDIS_KEYS.proxyGroups(p.id)).set(groupId, group);
    const rule = RuleSchema.parse({
      id: crypto.randomUUID(),
      anchor: 'manual',
      type: 'DOMAIN',
      value: 'a.com',
      policy: 'MyGroup',
      rank: 10,
      source: 'manual',
      added_at: 0,
      updated_at: 0,
    }) as Rule;
    bucket(REDIS_KEYS.rules(p.id)).set(rule.id, rule);
    bucket(REDIS_KEYS.taxonomy.groups(p.id)).set('MyGroup', { kind: 'custom' });
    return { groupId, ruleId: rule.id };
  }

  /** 给 profile 挂一台设备（P1 设备层）。 */
  function seedDevice(p: Profile, over: Partial<Device> = {}): Device {
    const d: Device = {
      id: crypto.randomUUID(),
      name: 'macbook',
      base_patch: { 'mixed-port': 7891 },
      created_at: 5,
      updated_at: 5,
      ...over,
    } as Device;
    bucket(REDIS_KEYS.devices(p.id)).set(d.id, d);
    return d;
  }

  it('copy_from 连设备补丁一起深拷贝(新 id,名字与补丁保留)', async () => {
    const src = seedProfile({ name: 'default' });
    seedOwnedConfig(src);
    const srcDevice = seedDevice(src, { name: 'home-server', base_patch: { secret: 's' } });

    const dest = await svc.createProfile({ name: 'cloned', copy_from: src.id });

    const cloned = Object.values(
      Object.fromEntries(bucket(REDIS_KEYS.devices(dest.id))),
    ) as Device[];
    expect(cloned).toHaveLength(1);
    expect(cloned[0].name).toBe('home-server');
    expect(cloned[0].base_patch).toEqual({ secret: 's' });
    expect(cloned[0].id).not.toBe(srcDevice.id);
  });

  it('删除 profile 时级联删掉它的设备', async () => {
    seedProfile({ name: 'default' });
    const victim = seedProfile({ name: 'victim' });
    seedDevice(victim);
    expect(bucket(REDIS_KEYS.devices(victim.id)).size).toBe(1);

    await svc.deleteProfile(victim.id);

    expect(stores.get(REDIS_KEYS.devices(victim.id))).toBeUndefined();
  });

  it('无设备的 profile 克隆后依然无设备(零设备回归)', async () => {
    const src = seedProfile({ name: 'default' });
    seedOwnedConfig(src);

    const dest = await svc.createProfile({ name: 'cloned', copy_from: src.id });

    expect(stores.get(REDIS_KEYS.devices(dest.id))).toBeUndefined();
  });

  it('copy_from deep-copies base + groups + rules + taxonomy with new ids, names preserved', async () => {
    const src = seedProfile({ name: 'default' });
    const seeded = seedOwnedConfig(src);

    const dest = await svc.createProfile({ name: 'cloned', copy_from: src.id });

    // base copied
    expect(kv.get(REDIS_KEYS.base.content(dest.id))).toBe('proxies: []\n# === PROXY-GROUPS ===\n');
    // groups copied with NEW id, SAME name
    const groups = Object.values(
      Object.fromEntries(bucket(REDIS_KEYS.proxyGroups(dest.id))),
    ) as ProxyGroup[];
    expect(groups).toHaveLength(1);
    expect(groups[0].name).toBe('MyGroup');
    expect(groups[0].id).not.toBe(seeded.groupId);
    // rules copied with NEW id, references preserved (policy by name)
    const rules = Object.values(Object.fromEntries(bucket(REDIS_KEYS.rules(dest.id)))) as Rule[];
    expect(rules).toHaveLength(1);
    expect(rules[0].policy).toBe('MyGroup');
    expect(rules[0].id).not.toBe(seeded.ruleId);
    // taxonomy copied (keyed by group name)
    expect(bucket(REDIS_KEYS.taxonomy.groups(dest.id)).get('MyGroup')).toEqual({ kind: 'custom' });
  });

  it('editing the clone’s groups does not touch the source (isolation)', async () => {
    const src = seedProfile({ name: 'default' });
    seedOwnedConfig(src);
    const dest = await svc.createProfile({ name: 'cloned', copy_from: src.id });

    // Mutate the clone's proxy-groups hash directly.
    bucket(REDIS_KEYS.proxyGroups(dest.id)).clear();

    // Source is untouched.
    expect(bucket(REDIS_KEYS.proxyGroups(src.id)).size).toBe(1);
  });

  it('blank create (no copy_from) seeds base only from default, no groups/rules', async () => {
    const def = seedProfile({ name: 'default' });
    seedOwnedConfig(def);

    const dest = await svc.createProfile({ name: 'fresh' }); // no copy_from

    expect(kv.get(REDIS_KEYS.base.content(dest.id))).toBe('proxies: []\n# === PROXY-GROUPS ===\n');
    expect(stores.get(REDIS_KEYS.proxyGroups(dest.id))).toBeUndefined();
    expect(stores.get(REDIS_KEYS.rules(dest.id))).toBeUndefined();
  });

  it('rejects copy_from pointing at a non-existent profile', async () => {
    seedProfile({ name: 'default' });
    await expect(
      svc.createProfile({ name: 'x', copy_from: '00000000-0000-0000-0000-000000000000' }),
    ).rejects.toThrow(/复制来源/);
  });

  it('assertSourceValid uses lightweight HEXISTS and never calls HGETALL on subscriptions/collections', async () => {
    const sub = seedSub({ name: 's1' });
    const col = seedCollection({ name: 'c1' });
    hgetallCalls.length = 0;
    hexistsCalls.length = 0;

    await svc.createProfile({ name: 'bound-sub', source: { type: 'subscription', id: sub.id } });
    await svc.createProfile({ name: 'bound-col', source: { type: 'collection', id: col.id } });

    expect(hexistsCalls).toEqual([
      [REDIS_KEYS.subscriptions, sub.id],
      [REDIS_KEYS.collections, col.id],
    ]);
    expect(hgetallCalls).not.toContain(REDIS_KEYS.subscriptions);
    expect(hgetallCalls).not.toContain(REDIS_KEYS.collections);
  });

  it('clones base + groups + rules + multi-entry taxonomy + devices atomically in 1 eval and 1 version bump', async () => {
    const src = seedProfile({ name: 'default' });
    seedOwnedConfig(src);
    // Add multiple taxonomy entries to verify zero N+1 taxonomy writes.
    bucket(REDIS_KEYS.taxonomy.groups(src.id)).set('GroupA', { kind: 'regional', region: 'HK' });
    bucket(REDIS_KEYS.taxonomy.groups(src.id)).set('GroupB', { kind: 'platform' });
    seedDevice(src, { name: 'iphone' });
    counters.set(REDIS_KEYS.configVersion, 10);
    evalCount = 0;

    const dest = await svc.createProfile({ name: 'atomic-clone', copy_from: src.id });

    // Single atomic Lua eval, single config:version bump (10 -> 11, NOT +5!).
    expect(evalCount).toBe(1);
    expect(counters.get(REDIS_KEYS.configVersion)).toBe(11);
    expect(bucket(REDIS_KEYS.taxonomy.groups(dest.id)).size).toBe(3);
    expect(bucket(REDIS_KEYS.taxonomy.groups(dest.id)).get('GroupA')).toEqual({
      kind: 'regional',
      region: 'HK',
    });
    expect(bucket(REDIS_KEYS.devices(dest.id)).size).toBe(1);
  });

  it('prevents concurrent duplicate-name creates via atomic Lua CAS', async () => {
    seedProfile({ name: 'default' });
    const settled = await Promise.allSettled([
      svc.createProfile({ name: 'race-profile' }),
      svc.createProfile({ name: 'race-profile' }),
    ]);

    const fulfilled = settled.filter((r) => r.status === 'fulfilled');
    const rejected = settled.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      problem: { status: 409 },
    });
  });

  it('merges concurrent non-conflicting patches via CAS retry without lost updates', async () => {
    seedProfile({ name: 'default' });
    const sub = seedSub({ name: 's1' });
    const target = seedProfile({ name: 'work', source: { type: 'none' } });
    counters.set(REDIS_KEYS.configVersion, 5);

    const [p1, p2] = await Promise.all([
      svc.patchProfile(target.id, { notes: 'hello' }),
      svc.patchProfile(target.id, { source: { type: 'subscription', id: sub.id } }),
    ]);
    expect(p1).toBeDefined();
    expect(p2).toBeDefined();

    const finalRecord = await svc.getProfile(target.id);
    expect(finalRecord?.notes).toBe('hello');
    expect(finalRecord?.source).toEqual({ type: 'subscription', id: sub.id });
    expect(counters.get(REDIS_KEYS.configVersion)).toBe(7);
  });

  it('prevents concurrent renames to the same target name via atomic Lua CAS', async () => {
    seedProfile({ name: 'default' });
    const a = seedProfile({ name: 'alpha' });
    const b = seedProfile({ name: 'beta' });
    counters.set(REDIS_KEYS.configVersion, 3);

    const settled = await Promise.allSettled([
      svc.patchProfile(a.id, { name: 'shared-name' }),
      svc.patchProfile(b.id, { name: 'shared-name' }),
    ]);
    const fulfilled = settled.filter((r) => r.status === 'fulfilled');
    const rejected = settled.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      problem: { status: 409 },
    });
  });
});

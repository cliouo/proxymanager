import { beforeEach, describe, expect, it, vi } from 'vitest';

const redisState = vi.hoisted(() => ({
  hget: vi.fn(),
  hmget: vi.fn(),
  hgetall: vi.fn(),
  mget: vi.fn(),
  hset: vi.fn(),
  expire: vi.fn(),
  pipelineCalls: [] as Array<{ op: string; args: unknown[] }>,
  pipelineExec: vi.fn(async () => ['OK', 1]),
}));

const fakeRedis = {
  hget: redisState.hget,
  hmget: redisState.hmget,
  hgetall: redisState.hgetall,
  mget: redisState.mget,
  hset: redisState.hset,
  expire: redisState.expire,
  pipeline: () => {
    const pipe = {
      hset: (...args: unknown[]) => {
        redisState.pipelineCalls.push({ op: 'hset', args });
        return pipe;
      },
      expire: (...args: unknown[]) => {
        redisState.pipelineCalls.push({ op: 'expire', args });
        return pipe;
      },
      exec: redisState.pipelineExec,
    };
    return pipe;
  },
};

vi.mock('@/lib/redis/client', () => ({ getRedis: () => fakeRedis }));

import { setResolvedSnapshot } from '@/lib/repos/resolvedRepo';
import { listSubscriptions } from '@/lib/repos/subscriptionsRepo';
import { DeviceSchema } from '@/schemas/device';
import { RuleCreateSchema } from '@/schemas/rule';

beforeEach(() => {
  vi.clearAllMocks();
  redisState.pipelineCalls.length = 0;
});

describe('setResolvedSnapshot pipelining', () => {
  it('bundles HSET + EXPIRE into a single pipeline roundtrip', async () => {
    const snapshot = {
      profileId: 'p-1',
      nodeNames: ['HK-1'],
      collisions: [],
      subscriptions: [],
      warnings: [],
      computedAt: 1000,
      buildId: 'abcd1234',
    };
    await setResolvedSnapshot('p-1', snapshot);

    expect(redisState.pipelineExec).toHaveBeenCalledOnce();
    expect(redisState.pipelineCalls.map((c) => c.op)).toEqual(['hset', 'expire']);
    expect(redisState.hset).not.toHaveBeenCalled();
    expect(redisState.expire).not.toHaveBeenCalled();
  });
});

describe('listSubscriptions lazy filtering', () => {
  const SUB_A = {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'sub-a',
    kind: 'local',
    enabled: true,
    ttl_ms: 600_000,
    tags: ['hk'],
    operators: [],
  };
  const SUB_B = {
    id: '22222222-2222-4222-8222-222222222222',
    name: 'sub-b',
    kind: 'local',
    enabled: true,
    ttl_ms: 600_000,
    tags: ['jp'],
    operators: [],
  };

  it('makes zero Redis calls when filter has empty ids and tags', async () => {
    const out = await listSubscriptions({ ids: new Set(), tags: new Set() });
    expect(out).toEqual([]);
    expect(redisState.hget).not.toHaveBeenCalled();
    expect(redisState.hmget).not.toHaveBeenCalled();
    expect(redisState.hgetall).not.toHaveBeenCalled();
    expect(redisState.mget).not.toHaveBeenCalled();
  });

  it('uses HGET (not HGETALL) for a single bound subscription id and hydrates only its local body', async () => {
    redisState.hget.mockResolvedValue(SUB_A);
    redisState.mget.mockResolvedValue(['proxies: []']);

    const out = await listSubscriptions({ ids: new Set([SUB_A.id]), tags: new Set() });
    expect(out).toHaveLength(1);
    expect(out[0].id).toBe(SUB_A.id);
    expect(out[0].content).toBe('proxies: []');
    expect(redisState.hget).toHaveBeenCalledOnce();
    expect(redisState.hgetall).not.toHaveBeenCalled();
    expect(redisState.mget).toHaveBeenCalledWith(`subscription-local-content:${SUB_A.id}`);
  });

  it('uses HMGET (not HGETALL) for multiple bound subscription ids', async () => {
    redisState.hmget.mockResolvedValue({ [SUB_A.id]: SUB_A, [SUB_B.id]: SUB_B });
    redisState.mget.mockResolvedValue(['body-a', 'body-b']);

    const out = await listSubscriptions({ ids: new Set([SUB_A.id, SUB_B.id]) });
    expect(out.map((s) => s.name)).toEqual(['sub-a', 'sub-b']);
    expect(redisState.hmget).toHaveBeenCalledOnce();
    expect(redisState.hgetall).not.toHaveBeenCalled();
  });

  it('pre-filters unmatched subscriptions before normalising/hydrating when tags are present', async () => {
    const corruptUnmatched = { id: 'not-even-valid', tags: ['other'], kind: 'local' };
    redisState.hgetall.mockResolvedValue({
      [SUB_A.id]: SUB_A,
      [SUB_B.id]: SUB_B,
      corrupt: corruptUnmatched,
    });
    redisState.mget.mockResolvedValue(['body-a']);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const out = await listSubscriptions({ tags: new Set(['hk']) });
      expect(out.map((s) => s.id)).toEqual([SUB_A.id]);
      expect(redisState.mget).toHaveBeenCalledWith(`subscription-local-content:${SUB_A.id}`);
      // Corrupt unmatched entry was skipped before Zod parsing, so no warning was emitted.
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe('TailscaleCidrSchema direct validation parity with RuleCreateSchema', () => {
  const cases = [
    '10.0.0.0/8',
    '100.64.0.0/10',
    '192.168.1.1/32',
    '0.0.0.0/0',
    'fd7a:115c:a1e0::/48',
    '2001:db8::1/128',
    '::/0',
    '::ffff:192.0.2.1/128',
    '10.0.0.0/33',
    '10.0.0.0/08',
    '10.0.0.0/-1',
    '10.0.0.0',
    '2001:db8::/129',
    'fe80::1%eth0/64',
    '10.0.0.0/8,DIRECT',
    '10.0.0.0/8 # comment',
    '10.0.0.0/8\n- MATCH,DIRECT',
    'not-a-cidr',
    '',
  ];

  it.each(cases)('matches RuleCreateSchema accept/reject for %j', (cidr) => {
    const trimmed = cidr.trim();
    const deviceResult = DeviceSchema.safeParse({
      id: '11111111-1111-4111-8111-111111111111',
      name: 'srv',
      base_patch: {},
      features: { tailscale: { hostname: 'srv-ts', extraCidrs: [cidr] } },
      created_at: 1,
      updated_at: 1,
    });
    const ruleResult =
      trimmed.length >= 1 && trimmed.length <= 64
        ? RuleCreateSchema.safeParse({
            anchor: 'device-feature',
            type: trimmed.includes(':') ? 'IP-CIDR6' : 'IP-CIDR',
            value: trimmed,
            policy: 'Tailscale',
            options: ['no-resolve'],
            source: 'manual',
          })
        : { success: false };
    expect(deviceResult.success).toBe(ruleResult.success);
  });
});

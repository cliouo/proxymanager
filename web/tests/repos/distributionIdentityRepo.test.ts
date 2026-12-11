import { beforeEach, describe, expect, it, vi } from 'vitest';
import { REDIS_KEYS } from '@/lib/redis/keys';

const mocks = vi.hoisted(() => ({
  evalFn: vi.fn(),
}));

vi.mock('@/lib/redis/client', () => ({
  getRedis: () => ({ eval: mocks.evalFn }),
}));

import { findDistributionIdentity } from '@/lib/repos/distributionIdentityRepo';

describe('findDistributionIdentity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('projects content_etag inside Redis for rule-sets without returning content', async () => {
    mocks.evalFn.mockResolvedValueOnce(
      JSON.stringify({
        id: 'rs-1',
        token_version: 2,
        source: 'local',
        content_etag: '"abcdef"',
      }),
    );

    const res = await findDistributionIdentity('rule-set', 'cn_domain');
    expect(res).toEqual({
      id: 'rs-1',
      token_version: 2,
      source: 'local',
      content_etag: '"abcdef"',
    });
    const [script, keys, args] = mocks.evalFn.mock.calls[0];
    expect(script).toContain('content_etag = row.content_etag');
    expect(script).not.toContain('content = row.content');
    expect(keys).toEqual([REDIS_KEYS.ruleSets]);
    expect(args).toEqual(['cn_domain']);
  });

  it('resolves collections via single-pass Redis Lua with slug > uuid-id > name precedence', async () => {
    const uuid = '11111111-1111-4111-8111-111111111111';
    mocks.evalFn
      .mockResolvedValueOnce(JSON.stringify({ id: uuid, token_version: 3, name: 'Pool', slug: 'pool' }))
      .mockResolvedValueOnce(JSON.stringify({ id: uuid, token_version: 3, name: 'Pool', slug: 'pool' }));

    expect(await findDistributionIdentity('collection', 'pool')).toEqual({
      id: uuid,
      token_version: 3,
      name: 'Pool',
      slug: 'pool',
    });
    expect(mocks.evalFn.mock.calls[0][1]).toEqual([REDIS_KEYS.collections]);
    expect(mocks.evalFn.mock.calls[0][2]).toEqual(['pool', '0']);
    expect(mocks.evalFn.mock.calls[0][0]).toContain('local hit = slugHit or idHit or nameHit');

    await findDistributionIdentity('collection', uuid);
    expect(mocks.evalFn.mock.calls[1][2]).toEqual([uuid, '1']);
  });
});

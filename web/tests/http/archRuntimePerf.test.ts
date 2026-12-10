import { beforeEach, describe, expect, it, vi } from 'vitest';
import { contentEtag } from '@/lib/http/etag';
import { readCapped } from '@/lib/net/readCapped';

const mocks = vi.hoisted(() => ({
  evalFn: vi.fn(),
  hget: vi.fn(),
  get: vi.fn(),
  multi: vi.fn(),
  guardSubToken: vi.fn(),
  findDistributionIdentity: vi.fn(),
  resolveScopeProfile: vi.fn(),
  getBase: vi.fn(),
  getBaseMeta: vi.fn(),
  listProxyGroups: vi.fn(),
  getConfigVersion: vi.fn(),
  listProfiles: vi.fn(),
  listRuleSets: vi.fn(),
  getAssistantConfig: vi.fn(),
  renderProfileConfig: vi.fn(),
  getDashboardSummary: vi.fn(),
  getSubscriptionFetchHealthMany: vi.fn(),
}));

vi.mock('@/lib/redis/client', () => ({
  getRedis: () => ({
    eval: mocks.evalFn,
    hget: mocks.hget,
    get: mocks.get,
    multi: mocks.multi,
  }),
}));
vi.mock('@/lib/http/subGuard', () => ({ guardSubToken: mocks.guardSubToken }));
vi.mock('@/lib/repos/distributionIdentityRepo', () => ({
  findDistributionIdentity: mocks.findDistributionIdentity,
}));
vi.mock('@/lib/profileScope', () => ({
  resolveScopeProfile: mocks.resolveScopeProfile,
  resolveScopeProfileName: () => 'default',
}));
vi.mock('@/lib/repos/baseRepo', () => ({
  getBase: mocks.getBase,
  getBaseMeta: mocks.getBaseMeta,
  setBase: vi.fn(),
}));
vi.mock('@/lib/repos/proxyGroupsRepo', () => ({
  listProxyGroups: mocks.listProxyGroups,
}));
vi.mock('@/lib/repos/configVersionRepo', () => ({
  getConfigVersion: mocks.getConfigVersion,
}));
vi.mock('@/lib/services/profileService', () => ({
  listProfiles: mocks.listProfiles,
  createProfile: vi.fn(),
}));
vi.mock('@/lib/services/ruleSetService', () => ({
  listRuleSets: mocks.listRuleSets,
}));
vi.mock('@/lib/repos/assistantConfigRepo', () => ({
  getAssistantConfig: mocks.getAssistantConfig,
  setAssistantConfig: vi.fn(),
}));
vi.mock('@/lib/engine/renderCache', () => ({
  renderProfileConfig: mocks.renderProfileConfig,
}));
vi.mock('@/lib/repos/dashboardRepo', () => ({
  getDashboardSummary: mocks.getDashboardSummary,
}));
vi.mock('@/lib/repos/subscriptionFetchHealthRepo', () => ({
  getSubscriptionFetchHealthMany: mocks.getSubscriptionFetchHealthMany,
}));
vi.mock('@/lib/repos/profilesRepo', () => ({
  getProfileByName: vi.fn(async () => ({ id: 'p1', name: 'default' })),
}));

import { registerAuthFailure } from '@/lib/rateLimit';
import { getRuleSet } from '@/lib/repos/ruleSetsRepo';
import { GET as ruleProviderGET } from '@/app/api/rule-providers/[token]/[name]/route';
import { GET as anchorsGET } from '@/app/api/v1/anchors/route';
import { GET as policiesGET } from '@/app/api/v1/policies/route';
import { GET as assistantConfigGET } from '@/app/api/v1/assistant/config/route';
import { GET as metaGET } from '@/app/api/v1/meta/route';
import { GET as previewGET } from '@/app/api/v1/preview/[profile]/route';
import { GET as profilesGET } from '@/app/api/v1/profiles/route';
import { GET as baseGET } from '@/app/api/v1/base/route';
import { GET as dashboardGET } from '@/app/api/v1/dashboard/route';

describe('arch-runtime performance & correctness invariants', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.SUB_TOKEN = 'master-sub-token';
    mocks.guardSubToken.mockResolvedValue(undefined);
    mocks.resolveScopeProfile.mockResolvedValue({
      id: 'p1',
      name: 'default',
      token_version: 1,
    });
    mocks.getConfigVersion.mockResolvedValue(7);
    mocks.getBaseMeta.mockResolvedValue({
      etag: 'abcdef0123456789',
      anchors: ['manual'],
      policies: ['DIRECT'],
      updated_at: 1700000000,
    });
    mocks.listProxyGroups.mockResolvedValue([]);
    mocks.listProfiles.mockResolvedValue([{ id: 'p1', name: 'default' }]);
  });

  it('registerAuthFailure executes a single atomic Lua script with TTL guard', async () => {
    mocks.evalFn.mockResolvedValueOnce(1).mockResolvedValueOnce(31);
    expect(await registerAuthFailure('admin', '1.2.3.4')).toBe(false);
    expect(await registerAuthFailure('admin', '1.2.3.4')).toBe(true);
    expect(mocks.evalFn).toHaveBeenCalledTimes(2);
    const [script, keys, args] = mocks.evalFn.mock.calls[0];
    expect(script).toContain("redis.call('INCR', KEYS[1])");
    expect(script).toContain("redis.call('TTL', KEYS[1]) == -1");
    expect(keys).toEqual(['ratelimit:authfail:admin:1.2.3.4']);
    expect(args).toEqual([300]);
  });

  it('readCapped truncates cleanly at maxBytes', async () => {
    const res = new Response('abcdefghij');
    const out = await readCapped(res, 4);
    expect(new TextDecoder().decode(out.buf)).toBe('abcd');
    expect(out.truncated).toBe(true);
  });

  it('getRuleSet uses atomic multi().hget().get().exec() and rule-providers serves content-hash 304', async () => {
    const content = 'payload:\n  - DOMAIN,example.com\n';
    const record = { id: 'rs-1', name: 'test-rs', format: 'yaml', updated_at: 100, content: '' };
    const tx = {
      hget: vi.fn(),
      get: vi.fn(),
      exec: vi.fn(async () => [record, content]),
    };
    tx.hget.mockReturnValue(tx);
    tx.get.mockReturnValue(tx);
    mocks.multi.mockReturnValue(tx);
    mocks.findDistributionIdentity.mockResolvedValue({ id: 'rs-1', source: 'local' });

    const loaded = await getRuleSet('rs-1');
    expect(loaded?.content).toBe(content);
    expect(tx.hget).toHaveBeenCalledTimes(1);
    expect(tx.get).toHaveBeenCalledTimes(1);
    expect(tx.exec).toHaveBeenCalledTimes(1);

    const expectedEtag = contentEtag(content);
    const res200 = await ruleProviderGET(new Request('https://pm.test/api/rule-providers/t/test-rs'), {
      params: Promise.resolve({ token: 't', name: 'test-rs' }),
    });
    expect(res200.status).toBe(200);
    expect(res200.headers.get('etag')).toBe(expectedEtag);
    expect(res200.headers.get('cache-control')).toBe('private, no-cache');
    expect(await res200.text()).toBe(content);

    const res304 = await ruleProviderGET(
      new Request('https://pm.test/api/rule-providers/t/test-rs', {
        headers: { 'If-None-Match': expectedEtag },
      }),
      { params: Promise.resolve({ token: 't', name: 'test-rs' }) },
    );
    expect(res304.status).toBe(304);
    expect(res304.headers.get('etag')).toBe(expectedEtag);
    expect(res304.headers.get('cache-control')).toBe('private, no-cache');
    expect(await res304.text()).toBe('');
  });

  it('anchors & policies use getBaseMeta (never getBase) and short-circuit 304 on version match', async () => {
    const a200 = await anchorsGET(new Request('https://pm.test/api/v1/anchors'));
    expect(a200.status).toBe(200);
    expect(mocks.getBaseMeta).toHaveBeenCalledWith('p1');
    expect(mocks.getBase).not.toHaveBeenCalled();
    const aEtag = a200.headers.get('etag')!;
    expect(aEtag).toBe('W/"v7-anchors-p1"');
    expect(a200.headers.get('cache-control')).toBe('private, no-cache');

    mocks.getBaseMeta.mockClear();
    const a304 = await anchorsGET(
      new Request('https://pm.test/api/v1/anchors', { headers: { 'If-None-Match': aEtag } }),
    );
    expect(a304.status).toBe(304);
    expect(mocks.getBaseMeta).not.toHaveBeenCalled();

    const p200 = await policiesGET(new Request('https://pm.test/api/v1/policies'));
    expect(p200.status).toBe(200);
    expect(mocks.getBaseMeta).toHaveBeenCalledWith('p1');
    expect(mocks.getBase).not.toHaveBeenCalled();
    const pEtag = p200.headers.get('etag')!;
    expect(pEtag).toBe('W/"v7-policies-p1"');

    mocks.getBaseMeta.mockClear();
    mocks.listProxyGroups.mockClear();
    const p304 = await policiesGET(
      new Request('https://pm.test/api/v1/policies', { headers: { 'If-None-Match': pEtag } }),
    );
    expect(p304.status).toBe(304);
    expect(mocks.getBaseMeta).not.toHaveBeenCalled();
    expect(mocks.listProxyGroups).not.toHaveBeenCalled();
  });

  it('enforces Cache-Control: no-store on credential-bearing GETs (assistant/config, meta)', async () => {
    mocks.getAssistantConfig.mockResolvedValue({ apiKey: 'sk-secret', model: 'deepseek' });
    const ac = await assistantConfigGET();
    expect(ac.status).toBe(200);
    expect(ac.headers.get('cache-control')).toBe('no-store');
    expect(ac.headers.get('etag')).toBeNull();

    const meta = await metaGET(new Request('https://pm.test/api/v1/meta'));
    expect(meta.status).toBe(200);
    expect(meta.headers.get('cache-control')).toBe('no-store');
    expect(meta.headers.get('etag')).toBeNull();
  });

  it('preview/[profile]?view=meta omits YAML content while keeping node metadata', async () => {
    mocks.renderProfileConfig.mockResolvedValue({
      resolved: {
        content: 'proxies:\n  - { name: HK-1, type: ss, server: 1.1.1.1, port: 443 }\nrules:\n  - MATCH,DIRECT\n',
        buildId: 'build123',
        anchorsApplied: ['manual'],
        unmatchedAnchors: [],
        inlinedProxyCount: 1,
        proxyGroupCount: 0,
        nodeNames: ['HK-1'],
        nodesBySub: { sub1: ['HK-1'] },
        collisions: [],
        subscriptions: [],
        warnings: [],
      },
      cache: 'miss',
      renderedAt: 1700000000000,
    });

    const metaRes = await previewGET(
      new Request('https://pm.test/api/v1/preview/default?view=meta'),
      { params: Promise.resolve({ profile: 'default' }) },
    );
    const metaJson = await metaRes.json();
    expect(metaRes.status).toBe(200);
    expect(metaJson.data.content).toBeUndefined();
    expect(metaJson.data.node_names).toEqual(['HK-1']);
    expect(metaJson.data.node_types).toEqual({ 'HK-1': 'ss' });

    const fullRes = await previewGET(new Request('https://pm.test/api/v1/preview/default'), {
      params: Promise.resolve({ profile: 'default' }),
    });
    const fullJson = await fullRes.json();
    expect(fullJson.data.content).toContain('HK-1');
    expect(fullJson.data.node_names).toEqual(['HK-1']);
  });

  it('profiles, base, and dashboard emit ETag and return 304 on If-None-Match match', async () => {
    const pr200 = await profilesGET(new Request('https://pm.test/api/v1/profiles'));
    expect(pr200.headers.get('etag')).toBe('W/"v7-profiles"');
    mocks.listProfiles.mockClear();
    const pr304 = await profilesGET(
      new Request('https://pm.test/api/v1/profiles', {
        headers: { 'If-None-Match': 'W/"v7-profiles"' },
      }),
    );
    expect(pr304.status).toBe(304);
    expect(mocks.listProfiles).not.toHaveBeenCalled();

    mocks.getBase.mockResolvedValue({
      content: 'proxies: []\n',
      etag: 'abcdef0123456789',
      anchors: ['manual'],
      policies: ['DIRECT'],
      updated_at: 1700000000,
    });
    const b200 = await baseGET(new Request('https://pm.test/api/v1/base'));
    expect(b200.headers.get('etag')).toBe('W/"abcdef0123456789-v7"');
    mocks.getBase.mockClear();
    const b304 = await baseGET(
      new Request('https://pm.test/api/v1/base', {
        headers: { 'If-None-Match': 'W/"abcdef0123456789-v7"' },
      }),
    );
    expect(b304.status).toBe(304);
    expect(mocks.getBase).not.toHaveBeenCalled();

    mocks.getDashboardSummary.mockResolvedValue({
      hasBase: true,
      buildId: 'b1',
      subscriptions: [],
      recentEventSummaries: [],
    });
    const d200 = await dashboardGET(new Request('https://pm.test/api/v1/dashboard'));
    const dEtag = d200.headers.get('etag')!;
    expect(dEtag).toMatch(/^W\/"v7-dashboard-p1-[0-9a-f]{16}"$/);
    expect(d200.headers.get('cache-control')).toBe('private, no-cache');
    const d304 = await dashboardGET(
      new Request('https://pm.test/api/v1/dashboard', { headers: { 'If-None-Match': dEtag } }),
    );
    expect(d304.status).toBe(304);
  });
});

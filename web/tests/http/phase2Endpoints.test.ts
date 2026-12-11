import { beforeEach, describe, expect, it, vi } from 'vitest';
import { weakEtagMatches } from '@/lib/http/etag';
import { getKnownConfigVersion } from '@/lib/redis/l1EntityCache';
import type { Collection } from '@/schemas/collection';
import type { Device } from '@/schemas/device';
import type { Profile } from '@/schemas/profile';
import type { ProxyGroup, ProxyGroupTemplate } from '@/schemas/proxyGroup';
import type { Rule } from '@/schemas/rule';
import type { SubscriptionAdminView, SubscriptionFetchHealth } from '@/schemas/subscription';

const mocks = vi.hoisted(() => ({
  getConfigVersion: vi.fn<() => Promise<number>>(),
  resolveScopeProfile: vi.fn<(request: Request) => Promise<Profile>>(),
  listProfiles: vi.fn<() => Promise<Profile[]>>(),
  listCollections: vi.fn<() => Promise<Collection[]>>(),
  getDashboardSummary: vi.fn(),
  listProxyGroups: vi.fn<() => Promise<ProxyGroup[]>>(),
  listDevices: vi.fn<() => Promise<Device[]>>(),
  listProfileDevices: vi.fn<() => Promise<Device[]>>(),
  listRules: vi.fn<() => Promise<Rule[]>>(),
  getBaseMeta: vi.fn(),
  getBase: vi.fn(),
  listRuleSets: vi.fn(),
  getSubscriptionFetchHealthMany: vi.fn(),
  getWorkspaceBootstrap: vi.fn(),
  listSubscriptionAdminViews: vi.fn<() => Promise<SubscriptionAdminView[]>>(),
  listProxyGroupTemplates: vi.fn<() => Promise<ProxyGroupTemplate[]>>(),
  getResolvedSnapshot: vi.fn(),
}));

vi.mock('@/lib/repos/configVersionRepo', () => ({
  getConfigVersion: mocks.getConfigVersion,
}));
vi.mock('@/lib/profileScope', () => ({
  resolveScopeProfile: mocks.resolveScopeProfile,
  resolveScopeProfileName: () => 'default',
}));
vi.mock('@/lib/repos/profilesRepo', () => ({
  listProfiles: mocks.listProfiles,
  getProfileByName: vi.fn(async (name: string) =>
    (await mocks.listProfiles()).find((p) => p.name === name) ?? null,
  ),
}));
vi.mock('@/lib/repos/collectionsRepo', () => ({
  listCollections: mocks.listCollections,
}));
vi.mock('@/lib/repos/dashboardRepo', () => ({
  getDashboardSummary: mocks.getDashboardSummary,
}));
vi.mock('@/lib/repos/proxyGroupsRepo', () => ({
  listProxyGroups: mocks.listProxyGroups,
}));
vi.mock('@/lib/services/proxyGroupService', () => ({
  listProxyGroups: mocks.listProxyGroups,
  createProxyGroup: vi.fn(),
}));
vi.mock('@/lib/repos/devicesRepo', () => ({
  listDevices: mocks.listDevices,
}));
vi.mock('@/lib/services/deviceService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/deviceService')>();
  return {
    ...actual,
    listProfileDevices: mocks.listProfileDevices,
  };
});
vi.mock('@/lib/repos/rulesRepo', () => ({
  listRules: mocks.listRules,
}));
vi.mock('@/lib/repos/baseRepo', () => ({
  getBaseMeta: mocks.getBaseMeta,
  getBase: mocks.getBase,
  setBase: vi.fn(),
}));
vi.mock('@/lib/services/ruleSetService', () => ({
  listRuleSets: mocks.listRuleSets,
}));
vi.mock('@/lib/repos/subscriptionFetchHealthRepo', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/lib/repos/subscriptionFetchHealthRepo')>();
  return {
    ...actual,
    getSubscriptionFetchHealthMany: mocks.getSubscriptionFetchHealthMany,
  };
});
vi.mock('@/lib/services/setupService', () => ({
  getWorkspaceBootstrap: mocks.getWorkspaceBootstrap,
}));
vi.mock('@/lib/services/subscriptionService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/subscriptionService')>();
  return {
    ...actual,
    listSubscriptionAdminViews: mocks.listSubscriptionAdminViews,
  };
});
vi.mock('@/lib/services/proxyGroupTemplateService', () => ({
  listProxyGroupTemplates: mocks.listProxyGroupTemplates,
  createProxyGroupTemplate: vi.fn(),
}));
vi.mock('@/lib/repos/resolvedRepo', () => ({
  getResolvedSnapshot: mocks.getResolvedSnapshot,
}));

import { GET as versionGET } from '@/app/api/v1/version/route';
import { GET as workspaceGET } from '@/app/api/v1/profiles/[id]/workspace/route';
import { GET as extensionBootstrapGET } from '@/app/api/v1/extension/bootstrap/route';
import { GET as metaGET } from '@/app/api/v1/meta/route';
import { GET as policiesGET } from '@/app/api/v1/policies/route';
import { GET as anchorsGET } from '@/app/api/v1/anchors/route';
import { GET as bootstrapGET } from '@/app/api/v1/bootstrap/route';
import { GET as subscriptionsGET } from '@/app/api/v1/subscriptions/route';
import { GET as devicesGET } from '@/app/api/v1/profiles/[id]/devices/route';
import { GET as templatesGET } from '@/app/api/v1/proxy-group-templates/route';
import { GET as resolvedSnapshotGET } from '@/app/api/v1/resolved-snapshot/route';
import { GET as proxyGroupsGET } from '@/app/api/v1/proxy-groups/route';
import { GET as rulesSummaryGET } from '@/app/api/v1/rules/summary/route';
import { GET as ruleSetsGET } from '@/app/api/v1/rule-sets/route';
import { GET as baseGET } from '@/app/api/v1/base/route';
import { GET as dashboardGET } from '@/app/api/v1/dashboard/route';

const P_DEFAULT_ID = '11111111-1111-4111-8111-111111111111';
const P_WORK_ID = '22222222-2222-4222-8222-222222222222';
const P_NONE_ID = '33333333-3333-4333-8333-333333333333';
const SUB_A_ID = '44444444-4444-4444-8444-444444444444';
const COL_A_ID = '55555555-5555-4555-8555-555555555555';

const PROFILES: Profile[] = [
  {
    id: P_DEFAULT_ID,
    name: 'default',
    display_name: '默认配置',
    kind: 'normal',
    source: { type: 'subscription', id: SUB_A_ID },
    token_version: 1,
    created_at: 1700000000,
    updated_at: 1700000000,
  },
  {
    id: P_WORK_ID,
    name: 'work',
    display_name: '工作配置',
    kind: 'normal',
    source: { type: 'collection', id: COL_A_ID },
    token_version: 1,
    created_at: 1700000000,
    updated_at: 1700000000,
  },
  {
    id: P_NONE_ID,
    name: 'blank',
    kind: 'template',
    source: { type: 'none' },
    token_version: 1,
    created_at: 1700000000,
    updated_at: 1700000000,
  },
];

const COLLECTIONS: Collection[] = [
  {
    id: COL_A_ID,
    name: '主力聚合',
    slug: 'main-pool',
    enabled: true,
    type: 'select',
    subscription_ids: [SUB_A_ID],
    subscription_tags: [],
    operators: [],
    token_version: 1,
    created_at: 1700000000,
    updated_at: 1700000000,
  },
];

const PROXY_GROUPS: ProxyGroup[] = [
  {
    id: 'g-1',
    name: 'Proxy',
    kind: 'manual',
    type: 'select',
    proxies: ['Auto', 'DIRECT'],
    rank: 10,
    updated_at: 1700000000,
  },
  {
    id: 'g-2',
    name: 'FrontPool',
    kind: 'filter',
    type: 'url-test',
    proxies: [],
    rank: 20,
    updated_at: 1700000000,
  },
  {
    id: 'g-3',
    name: 'Chained',
    kind: 'manual',
    type: 'select',
    proxies: ['DIRECT'],
    'dialer-proxy': 'FrontPool',
    rank: 30,
    updated_at: 1700000000,
  },
];

const DEVICES: Device[] = [
  {
    id: 'd-1',
    name: 'macbook',
    display_name: 'MacBook Pro',
    base_patch: { 'mixed-port': 7890 },
    features: {
      tailscale: {
        hostname: 'macbook-ts',
        authKey: 'tskey-auth-SUPER-SECRET-LEGACY',
        ephemeral: false,
        acceptRoutes: false,
        udp: true,
        exitNodeAllowLanAccess: false,
        extraCidrs: [],
        routeMode: 'cidr',
      },
      tailscaleInstances: [
        {
          id: 'inst-1',
          hostname: 'macbook-corp',
          authKey: 'tskey-auth-SUPER-SECRET-INSTANCE',
          ephemeral: false,
          acceptRoutes: false,
          udp: true,
          exitNodeAllowLanAccess: false,
          extraCidrs: [],
          routeMode: 'service',
          serviceRoutes: [{ ip: '100.64.0.10', port: 443 }],
        },
      ],
    },
    created_at: 1700000000,
    updated_at: 1700000000,
  },
];

function makeRule(over: Partial<Rule> & { id: string }): Rule {
  return {
    anchor: 'manual',
    type: 'DOMAIN-SUFFIX',
    value: 'example.com',
    policy: 'Proxy',
    source: 'manual',
    enabled: true,
    rank: 10,
    added_at: 1700000000,
    updated_at: 1700000000,
    ...over,
  };
}

const RULES: Rule[] = [
  makeRule({ id: 'r-1', type: 'DOMAIN-SUFFIX', value: 'a.com', policy: 'Proxy' }),
  makeRule({ id: 'r-2', type: 'DOMAIN', value: 'b.com', policy: 'Proxy' }),
  makeRule({ id: 'r-3', type: 'IP-CIDR', value: '1.1.1.0/24', policy: 'DIRECT' }),
  makeRule({ id: 'r-4', type: 'DOMAIN', value: 'disabled.com', policy: 'REJECT', enabled: false }),
  // 8 distinct rule-sets so top 7 stay individual and the 8th folds into set:__rest.
  ...Array.from({ length: 8 }, (_, idx) =>
    makeRule({
      id: `r-set-${idx + 1}`,
      type: 'RULE-SET',
      value: `rs-${idx + 1}`,
      policy: idx % 2 === 0 ? 'Proxy' : 'DIRECT',
    }),
  ),
  // Give rs-1 an extra rule so it sorts ahead cleanly.
  makeRule({ id: 'r-set-1b', type: 'RULE-SET', value: 'rs-1', policy: 'Proxy' }),
];

function makeDashboardRaw(overrides: Record<string, unknown> = {}) {
  return {
    counts: { anchors: 2, subscriptions: 1, ruleSets: 0, proxyGroups: 3, rules: RULES.length },
    groupTypeBreakdown: { select: 2, 'url-test': 1 },
    chainCount: 1,
    deviceCounts: { total: 1, tailscale: 1 },
    subscriptions: [
      {
        id: SUB_A_ID,
        name: 'airport-a',
        display_name: '机场A',
        kind: 'remote',
        url: 'https://sub.example/a',
        enabled: true,
        tags: [],
        operators: [],
        ttl_ms: 600000,
        refresh_mode: 'server-auto',
        fetch_identity_revision: 0,
        token_version: 1,
        created_at: 1700000000,
        updated_at: 1700000000,
      },
    ],
    lastRenderSummary: {
      buildId: 'build-abc',
      computedAt: 1700000000000,
      subscriptions: [],
      warnings: [],
      unmatchedAnchors: [],
    },
    recentEventSummaries: [{ id: 'ev-1', ts: 1700000000, op: 'rule.create', actor: 'admin' }],
    hasBase: true,
    buildId: 'base-etag-1',
    ...overrides,
  };
}

describe('Phase 2 API consolidation & ETag endpoints', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.SUB_TOKEN = 'test-master-sub-token';
    mocks.getConfigVersion.mockResolvedValue(12);
    mocks.resolveScopeProfile.mockResolvedValue(PROFILES[0]);
    mocks.listProfiles.mockResolvedValue(PROFILES);
    mocks.listCollections.mockResolvedValue(COLLECTIONS);
    mocks.listProxyGroups.mockResolvedValue(PROXY_GROUPS);
    mocks.listDevices.mockResolvedValue(DEVICES);
    mocks.listProfileDevices.mockResolvedValue(DEVICES);
    mocks.listRules.mockResolvedValue(RULES);
    mocks.getDashboardSummary.mockImplementation(async () => makeDashboardRaw());
    mocks.getSubscriptionFetchHealthMany.mockResolvedValue([null]);
    mocks.getBaseMeta.mockResolvedValue({
      etag: 'baseetag123',
      anchors: ['manual', 'media'],
      policies: ['DIRECT', 'REJECT'],
      updated_at: 1700000000,
    });
    mocks.getBase.mockResolvedValue({
      content: 'proxies: []\nrules:\n  - MATCH,DIRECT\n',
      etag: 'baseetag123',
      anchors: ['manual', 'media'],
      policies: ['DIRECT', 'REJECT'],
      updated_at: 1700000000,
    });
    mocks.listRuleSets.mockResolvedValue([]);
    mocks.listProxyGroupTemplates.mockResolvedValue([]);
    mocks.getResolvedSnapshot.mockResolvedValue({
      profileId: P_DEFAULT_ID,
      nodeNames: ['HK-01'],
      collisions: [],
      subscriptions: [],
      warnings: [],
      computedAt: 1700000000000,
      buildId: 'snap-build-1',
    });
  });

  describe('weakEtagMatches', () => {
    it('supports weak/strong tags, comma-separated lists, and wildcard *', () => {
      expect(weakEtagMatches(null, 'W/"v12"')).toBe(false);
      expect(weakEtagMatches('', 'W/"v12"')).toBe(false);
      expect(weakEtagMatches('W/"v12"', 'W/"v12"')).toBe(true);
      expect(weakEtagMatches('"v12"', 'W/"v12"')).toBe(true);
      expect(weakEtagMatches('W/"v12"', '"v12"')).toBe(true);
      expect(weakEtagMatches('"v12"', '"v12"')).toBe(true);
      expect(weakEtagMatches('W/"v10", "v12", W/"v13"', 'W/"v12"')).toBe(true);
      expect(weakEtagMatches('W/"v10", "v11"', 'W/"v12"')).toBe(false);
      expect(weakEtagMatches('*', 'W/"v12"')).toBe(true);
      expect(weakEtagMatches(' * ', '"abc"')).toBe(true);
    });
  });

  describe('GET /api/v1/version', () => {
    it('returns configVersion with weak ETag and 304 on If-None-Match', async () => {
      const res200 = await versionGET(new Request('https://pm.test/api/v1/version'));
      expect(res200.status).toBe(200);
      expect(res200.headers.get('etag')).toBe('W/"v12"');
      expect(res200.headers.get('cache-control')).toBe('private, no-cache');
      expect(await res200.json()).toEqual({ data: { configVersion: 12 } });

      const res304 = await versionGET(
        new Request('https://pm.test/api/v1/version', {
          headers: { 'If-None-Match': 'W/"v12"' },
        }),
      );
      expect(res304.status).toBe(304);
      expect(res304.headers.get('etag')).toBe('W/"v12"');
      expect(res304.headers.get('cache-control')).toBe('private, no-cache');
      expect(await res304.text()).toBe('');

      const resStrong304 = await versionGET(
        new Request('https://pm.test/api/v1/version', {
          headers: { 'If-None-Match': '"v12"' },
        }),
      );
      expect(resStrong304.status).toBe(304);

      const resStale = await versionGET(
        new Request('https://pm.test/api/v1/version', {
          headers: { 'If-None-Match': 'W/"v11"' },
        }),
      );
      expect(resStale.status).toBe(200);
      expect(await resStale.json()).toEqual({ data: { configVersion: 12 } });
    });
  });

  describe('GET /api/v1/profiles/[id]/workspace', () => {
    it('returns unified workspace with flowStats, sourceLabels, no device secrets, and health-aware 304', async () => {
      const res = await workspaceGET(
        new Request(`https://pm.test/api/v1/profiles/${P_DEFAULT_ID}/workspace`),
        { params: Promise.resolve({ id: P_DEFAULT_ID }) },
      );
      expect(res.status).toBe(200);
      const etag = res.headers.get('etag')!;
      expect(etag).toMatch(new RegExp(`^W/"workspace-v12-${P_DEFAULT_ID}-[0-9a-f]{16}"$`));
      expect(res.headers.get('cache-control')).toBe('private, no-cache');

      const text = await res.text();
      // Zero device secrets leaked anywhere in the payload.
      expect(text).not.toContain('tskey-auth-SUPER-SECRET-LEGACY');
      expect(text).not.toContain('tskey-auth-SUPER-SECRET-INSTANCE');

      const { data } = JSON.parse(text);
      expect(data.configVersion).toBe(12);
      expect(data.profile.id).toBe(P_DEFAULT_ID);
      expect(data.profiles).toHaveLength(3);
      expect(data.sourceLabels).toEqual({
        [P_DEFAULT_ID]: '订阅 · 机场A',
        [P_WORK_ID]: '聚合 · 主力聚合',
        [P_NONE_ID]: '未绑定节点来源',
      });
      expect(data.proxyGroups).toEqual(PROXY_GROUPS);
      expect(data.devices).toHaveLength(1);
      expect(data.devices[0].features.tailscale.hasAuthKey).toBe(true);
      expect(data.devices[0].features.tailscale.authKey).toBeUndefined();
      expect(data.devices[0].features.tailscaleInstances[0].hasAuthKey).toBe(true);
      expect(data.devices[0].features.tailscaleInstances[0].authKey).toBeUndefined();

      expect(data.ruleSummary).toMatchObject({
        total: RULES.length,
        active: RULES.length - 1,
        disabled: 1,
      });

      expect(data.flowStats.totalRules).toBe(RULES.length);
      expect(data.flowStats.enabledRules).toBe(RULES.length - 1);
      expect(data.flowStats.disabledRules).toBe(1);
      expect(data.flowStats.byPolicy).toEqual([
        { policy: 'Proxy', count: 7 },
        { policy: 'DIRECT', count: 5 },
      ]);
      expect(data.flowStats.byType).toEqual([
        { type: 'RULE-SET', count: 9 },
        { type: 'DOMAIN', count: 1 },
        { type: 'DOMAIN-SUFFIX', count: 1 },
        { type: 'IP-CIDR', count: 1 },
      ]);
      // Top 7 rule-sets + folded set:__rest + cat:domain + cat:ip
      expect(data.flowStats.left.map((n: { id: string }) => n.id)).toContain('set:rs-1');
      expect(data.flowStats.left.map((n: { id: string }) => n.id)).toContain('set:__rest');
      expect(data.flowStats.left.map((n: { id: string }) => n.id)).toContain('cat:domain');
      expect(data.flowStats.left.map((n: { id: string }) => n.id)).toContain('cat:ip');
      expect(data.flowStats.links.reduce((s: number, l: { value: number }) => s + l.value, 0)).toBe(
        RULES.length - 1,
      );

      // Matching If-None-Match -> 304 Not Modified.
      const res304 = await workspaceGET(
        new Request(`https://pm.test/api/v1/profiles/${P_DEFAULT_ID}/workspace`, {
          headers: { 'If-None-Match': etag },
        }),
        { params: Promise.resolve({ id: P_DEFAULT_ID }) },
      );
      expect(res304.status).toBe(304);
      expect(res304.headers.get('etag')).toBe(etag);

      // Health update at the SAME configVersion must invalidate the ETag!
      mocks.getDashboardSummary.mockImplementation(async () =>
        makeDashboardRaw({
          lastRenderSummary: {
            buildId: 'build-xyz',
            computedAt: 1700000099000,
            subscriptions: [],
            warnings: ['stale'],
            unmatchedAnchors: [],
          },
        }),
      );
      const resChanged = await workspaceGET(
        new Request(`https://pm.test/api/v1/profiles/${P_DEFAULT_ID}/workspace`, {
          headers: { 'If-None-Match': etag },
        }),
        { params: Promise.resolve({ id: P_DEFAULT_ID }) },
      );
      expect(resChanged.status).toBe(200);
      expect(resChanged.headers.get('etag')).not.toBe(etag);
    });

    it('resolves profile by kebab-case name and returns 404 for unknown profile', async () => {
      const byName = await workspaceGET(
        new Request('https://pm.test/api/v1/profiles/work/workspace'),
        { params: Promise.resolve({ id: 'work' }) },
      );
      expect(byName.status).toBe(200);
      const { data } = await byName.json();
      expect(data.profile.id).toBe(P_WORK_ID);

      const missing = await workspaceGET(
        new Request('https://pm.test/api/v1/profiles/nonexistent/workspace'),
        { params: Promise.resolve({ id: 'nonexistent' }) },
      );
      expect(missing.status).toBe(404);
    });
  });

  describe('GET /api/v1/extension/bootstrap', () => {
    it('matches /meta, /profiles, /policies, and /anchors exactly and short-circuits 304', async () => {
      const [bootRes, metaRes, policiesRes, anchorsRes] = await Promise.all([
        extensionBootstrapGET(
          new Request(`https://pm.test/api/v1/extension/bootstrap?profileId=${P_DEFAULT_ID}`),
        ),
        metaGET(new Request(`https://pm.test/api/v1/meta?profileId=${P_DEFAULT_ID}`)),
        policiesGET(new Request(`https://pm.test/api/v1/policies?profileId=${P_DEFAULT_ID}`)),
        anchorsGET(new Request(`https://pm.test/api/v1/anchors?profileId=${P_DEFAULT_ID}`)),
      ]);

      expect(bootRes.status).toBe(200);
      const bootEtag = bootRes.headers.get('etag')!;
      expect(bootEtag).toBe(`W/"ext-boot-v12-${P_DEFAULT_ID}"`);
      expect(bootRes.headers.get('cache-control')).toBe('private, no-cache');

      const bootJson = await bootRes.json();
      const metaJson = await metaRes.json();
      const policiesJson = await policiesRes.json();
      const anchorsJson = await anchorsRes.json();

      expect(bootJson.data).toEqual({
        capabilities: metaJson.data.capabilities,
        profiles: PROFILES,
        activeProfileId: P_DEFAULT_ID,
        policies: policiesJson.data,
        anchors: anchorsJson.data,
        configVersion: 12,
      });
      // FrontPool (dialer-proxy target) is excluded from policies just like /api/v1/policies.
      expect(bootJson.data.policies).not.toContain('FrontPool');
      expect(bootJson.data.policies).toContain('Proxy');
      expect(bootJson.data.policies).toContain('Chained');

      // 304 short-circuit skips getBaseMeta and listProxyGroups.
      mocks.getBaseMeta.mockClear();
      mocks.listProxyGroups.mockClear();
      const res304 = await extensionBootstrapGET(
        new Request(`https://pm.test/api/v1/extension/bootstrap?profileId=${P_DEFAULT_ID}`, {
          headers: { 'If-None-Match': bootEtag },
        }),
      );
      expect(res304.status).toBe(304);
      expect(res304.headers.get('etag')).toBe(bootEtag);
      expect(mocks.getBaseMeta).not.toHaveBeenCalled();
      expect(mocks.listProxyGroups).not.toHaveBeenCalled();
    });

    it('defaults to default profile when profileId omitted and refuses fallback for unknown profileId', async () => {
      const defRes = await extensionBootstrapGET(
        new Request('https://pm.test/api/v1/extension/bootstrap'),
      );
      expect(defRes.status).toBe(200);
      expect((await defRes.json()).data.activeProfileId).toBe(P_DEFAULT_ID);

      const unknownRes = await extensionBootstrapGET(
        new Request('https://pm.test/api/v1/extension/bootstrap?profileId=deleted-id'),
      );
      expect(unknownRes.status).toBe(200);
      expect(unknownRes.headers.get('etag')).toBe('W/"ext-boot-v12-none"');
      expect((await unknownRes.json()).data).toMatchObject({
        capabilities: { profileIdScope: true },
        activeProfileId: null,
        policies: [],
        anchors: [],
        configVersion: 12,
      });
    });
  });

  describe('Admin ETag 304 coverage on bootstrap, subscriptions, devices, proxy-group-templates, resolved-snapshot', () => {
    it('GET /api/v1/bootstrap emits ETag and returns 304 without calling getWorkspaceBootstrap', async () => {
      mocks.getWorkspaceBootstrap.mockResolvedValue({
        status: { state: 'configured', revision: 12 },
        profiles: PROFILES,
      });

      const res200 = await bootstrapGET(new Request('https://pm.test/api/v1/bootstrap'));
      expect(res200.status).toBe(200);
      expect(res200.headers.get('etag')).toBe('W/"v12-bootstrap"');
      expect(res200.headers.get('cache-control')).toBe('no-store');

      mocks.getWorkspaceBootstrap.mockClear();
      const res304 = await bootstrapGET(
        new Request('https://pm.test/api/v1/bootstrap', {
          headers: { 'If-None-Match': 'W/"v12-bootstrap"' },
        }),
      );
      expect(res304.status).toBe(304);
      expect(res304.headers.get('etag')).toBe('W/"v12-bootstrap"');
      expect(res304.headers.get('cache-control')).toBe('no-store');
      expect(mocks.getWorkspaceBootstrap).not.toHaveBeenCalled();
    });

    it('GET /api/v1/subscriptions emits health-sensitive ETag and returns 304 on match', async () => {
      const subView = (health: SubscriptionFetchHealth | null): SubscriptionAdminView =>
        ({
          id: SUB_A_ID,
          name: 'airport-a',
          kind: 'remote',
          url: 'https://sub.example/a',
          enabled: true,
          tags: [],
          operators: [],
          ttl_ms: 600000,
          refresh_mode: 'server-auto',
          fetch_failure_policy: 'use-stale-cache',
          fetch_identity_revision: 0,
          fetch_health: health,
          token_version: 1,
          created_at: 1700000000,
          updated_at: 1700000000,
        }) as unknown as SubscriptionAdminView;

      mocks.listSubscriptionAdminViews.mockResolvedValue([subView(null)]);
      const res200 = await subscriptionsGET(new Request('https://pm.test/api/v1/subscriptions'));
      expect(res200.status).toBe(200);
      expect(res200.headers.get('cache-control')).toBe('no-store');
      const etag1 = res200.headers.get('etag')!;
      expect(etag1).toMatch(/^W\/"v12-subscriptions-[0-9a-f]{16}"$/);

      const res304 = await subscriptionsGET(
        new Request('https://pm.test/api/v1/subscriptions', {
          headers: { 'If-None-Match': etag1 },
        }),
      );
      expect(res304.status).toBe(304);
      expect(res304.headers.get('cache-control')).toBe('no-store');

      // When fetch_health updates at the same configVersion, ETag changes and returns 200.
      mocks.listSubscriptionAdminViews.mockResolvedValue([
        subView({
          state: 'fresh',
          definition_fingerprint: 'fp1',
          attempted_at: 1700000100000,
          observed_at: 1700000100000,
          fresh_at: 1700000100000,
          proxy_count: 42,
        }),
      ]);
      const resInvalidated = await subscriptionsGET(
        new Request('https://pm.test/api/v1/subscriptions', {
          headers: { 'If-None-Match': etag1 },
        }),
      );
      expect(resInvalidated.status).toBe(200);
      expect(resInvalidated.headers.get('etag')).not.toBe(etag1);
    });

    it('GET /api/v1/profiles/[id]/devices emits ETag, strips secrets, and short-circuits 304', async () => {
      const res200 = await devicesGET(
        new Request(`https://pm.test/api/v1/profiles/${P_DEFAULT_ID}/devices`),
        { params: Promise.resolve({ id: P_DEFAULT_ID }) } as never,
      );
      expect(res200.status).toBe(200);
      const etag = res200.headers.get('etag')!;
      expect(etag).toBe(`W/"v12-devices-${P_DEFAULT_ID}"`);
      const text = await res200.text();
      expect(text).not.toContain('tskey-auth-SUPER-SECRET');

      mocks.listProfileDevices.mockClear();
      const res304 = await devicesGET(
        new Request(`https://pm.test/api/v1/profiles/${P_DEFAULT_ID}/devices`, {
          headers: { 'If-None-Match': etag },
        }),
        { params: Promise.resolve({ id: P_DEFAULT_ID }) } as never,
      );
      expect(res304.status).toBe(304);
      expect(mocks.listProfileDevices).not.toHaveBeenCalled();
    });

    it('GET /api/v1/proxy-group-templates emits ETag and short-circuits 304', async () => {
      const res200 = await templatesGET(
        new Request('https://pm.test/api/v1/proxy-group-templates'),
      );
      expect(res200.status).toBe(200);
      expect(res200.headers.get('etag')).toBe('W/"v12-proxy-group-templates"');

      mocks.listProxyGroupTemplates.mockClear();
      const res304 = await templatesGET(
        new Request('https://pm.test/api/v1/proxy-group-templates', {
          headers: { 'If-None-Match': 'W/"v12-proxy-group-templates"' },
        }),
      );
      expect(res304.status).toBe(304);
      expect(mocks.listProxyGroupTemplates).not.toHaveBeenCalled();
    });

    it('GET /api/v1/resolved-snapshot emits buildId ETag and returns 304 on match', async () => {
      const res200 = await resolvedSnapshotGET(
        new Request('https://pm.test/api/v1/resolved-snapshot'),
      );
      expect(res200.status).toBe(200);
      const etag = res200.headers.get('etag')!;
      expect(etag).toBe(`W/"snapshot-${P_DEFAULT_ID}-snap-build-1"`);

      const res304 = await resolvedSnapshotGET(
        new Request('https://pm.test/api/v1/resolved-snapshot', {
          headers: { 'If-None-Match': etag },
        }),
      );
      expect(res304.status).toBe(304);

      mocks.getResolvedSnapshot.mockResolvedValueOnce(null);
      const resNull = await resolvedSnapshotGET(
        new Request('https://pm.test/api/v1/resolved-snapshot', {
          headers: { 'If-None-Match': etag },
        }),
      );
      expect(resNull.status).toBe(200);
      expect(resNull.headers.get('etag')).toBe(`W/"snapshot-${P_DEFAULT_ID}-null"`);
    });
  });

  describe('Parallel resolveScopeProfile + getConfigVersion & knownVersion propagation', () => {
    it('dispatches resolveScopeProfile and getConfigVersion concurrently and wraps body reads in runWithKnownConfigVersion', async () => {
      const routes: Array<{
        name: string;
        call: () => Promise<Response>;
        spy: ReturnType<typeof vi.fn>;
      }> = [
        {
          name: 'anchors',
          call: () => anchorsGET(new Request('https://pm.test/api/v1/anchors')),
          spy: mocks.getBaseMeta,
        },
        {
          name: 'policies',
          call: () => policiesGET(new Request('https://pm.test/api/v1/policies')),
          spy: mocks.listProxyGroups,
        },
        {
          name: 'proxy-groups',
          call: () => proxyGroupsGET(new Request('https://pm.test/api/v1/proxy-groups')),
          spy: mocks.listProxyGroups,
        },
        {
          name: 'rules/summary',
          call: () => rulesSummaryGET(new Request('https://pm.test/api/v1/rules/summary')),
          spy: mocks.listRules,
        },
        {
          name: 'rule-sets',
          call: () => ruleSetsGET(new Request('https://pm.test/api/v1/rule-sets')),
          spy: mocks.listRuleSets,
        },
        {
          name: 'base',
          call: () => baseGET(new Request('https://pm.test/api/v1/base')),
          spy: mocks.getBase,
        },
        {
          name: 'dashboard',
          call: () => dashboardGET(new Request('https://pm.test/api/v1/dashboard')),
          spy: mocks.getDashboardSummary,
        },
      ];

      for (const route of routes) {
        let releaseProfile!: () => void;
        let versionStartedBeforeProfileResolved = false;
        const profileGate = new Promise<void>((resolve) => {
          releaseProfile = resolve;
        });

        mocks.resolveScopeProfile.mockImplementationOnce(async () => {
          await profileGate;
          return PROFILES[0];
        });
        mocks.getConfigVersion.mockImplementationOnce(async () => {
          versionStartedBeforeProfileResolved = true;
          releaseProfile();
          return 12;
        });

        let observedKnownVersion: number | undefined;
        const originalImpl = route.spy.getMockImplementation() as
          | ((...args: unknown[]) => unknown)
          | undefined;
        route.spy.mockImplementationOnce(async (...args: unknown[]) => {
          observedKnownVersion = getKnownConfigVersion();
          return originalImpl ? originalImpl(...args) : [];
        });

        const res = await route.call();
        expect(res.status, route.name).toBe(200);
        expect(versionStartedBeforeProfileResolved, `${route.name} parallel wave`).toBe(true);
        expect(observedKnownVersion, `${route.name} runWithKnownConfigVersion`).toBe(12);
      }
    });
  });
});

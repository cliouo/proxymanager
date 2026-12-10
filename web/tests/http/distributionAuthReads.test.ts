import { beforeEach, expect, it, vi } from 'vitest';
import { contentEtag } from '@/lib/http/etag';
import { ProblemDetailsError } from '@/lib/http/problem';
const mocks = vi.hoisted(() => ({
  findDistributionIdentity: vi.fn(),
  guardSubToken: vi.fn(),
  getRuleSet: vi.fn(),
  getSubscription: vi.fn(),
  getCollection: vi.fn(),
  listRuleSets: vi.fn(),
  listSubscriptions: vi.fn(),
  listSubscriptionSummaries: vi.fn(),
  exportCollectionNodes: vi.fn(),
}));
vi.mock('@/lib/repos/distributionIdentityRepo', () => ({
  findDistributionIdentity: mocks.findDistributionIdentity,
}));
vi.mock('@/lib/http/subGuard', () => ({ guardSubToken: mocks.guardSubToken }));
vi.mock('@/lib/repos/ruleSetsRepo', () => ({
  listRuleSets: mocks.listRuleSets,
  getRuleSet: mocks.getRuleSet,
}));
vi.mock('@/lib/services/ruleSetService', () => ({ getRuleSetByName: mocks.getRuleSet }));
vi.mock('@/lib/repos/subscriptionsRepo', () => ({
  listSubscriptions: mocks.listSubscriptions,
  listSubscriptionSummaries: mocks.listSubscriptionSummaries,
  getSubscription: mocks.getSubscription,
}));
vi.mock('@/lib/services/subscriptionService', () => ({
  getSubscriptionByName: mocks.getSubscription,
}));
vi.mock('@/lib/repos/collectionsRepo', () => ({
  getCollection: mocks.getCollection,
}));
vi.mock('@/lib/repos/configVersionRepo', () => ({ getConfigVersion: async () => 1 }));
vi.mock('@/lib/services/nodeExportService', () => ({
  exportSubscriptionNodes: vi.fn(),
  exportCollectionNodes: mocks.exportCollectionNodes,
}));
import { GET as ruleSet } from '@/app/api/rule-providers/[token]/[name]/route';
import { GET as source } from '@/app/api/sub/[token]/source/[name]/route';
import { GET as collectionRoute } from '@/app/api/sub/[token]/collection/[name]/route';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.findDistributionIdentity.mockImplementation(async (kind: string) => ({
    id: kind === 'subscription' ? 'sub-id' : kind === 'collection' ? 'col-id' : 'rules-id',
  }));
  mocks.guardSubToken.mockRejectedValue(ProblemDetailsError.unauthorized('Invalid token'));
  mocks.listRuleSets.mockResolvedValue([{ id: 'rules-id', name: 'large', source: 'local' }]);
  mocks.listSubscriptions.mockResolvedValue([]);
  mocks.listSubscriptionSummaries.mockResolvedValue([
    { id: 'sub-id', name: 'large', kind: 'local', enabled: true },
  ]);
  mocks.getRuleSet.mockResolvedValue({ id: 'rules-id', name: 'large', content: 'large body' });
  mocks.getSubscription.mockResolvedValue({
    id: 'sub-id',
    name: 'large',
    content: 'large body',
    enabled: true,
  });
  mocks.getCollection.mockResolvedValue({
    id: 'col-id',
    name: 'Pool',
    slug: 'pool',
    enabled: true,
    type: 'select',
    subscription_ids: ['sub-a'],
    subscription_tags: ['hk'],
    operators: [],
  });
  mocks.exportCollectionNodes.mockResolvedValue({
    yaml: 'proxies: []\n',
    proxies: [],
    proxyCount: 0,
    stale: false,
    memberErrors: [],
  });
});
it.each([
  ['rules', ruleSet],
  ['source', source],
  ['collection', collectionRoute],
] as const)('does not fetch %s body for an invalid token', async (_kind, handler) => {
  const response = await handler(new Request('https://pm.test/api/public'), {
    params: Promise.resolve({ token: 'invalid', name: 'large' }),
  });
  expect(response.status).toBe(401);
  expect(mocks.getRuleSet).not.toHaveBeenCalled();
  expect(mocks.getSubscription).not.toHaveBeenCalled();
  expect(mocks.getCollection).not.toHaveBeenCalled();
  expect(mocks.listSubscriptions).not.toHaveBeenCalled();
});
it('fetches an authorized rule set by the authenticated ID, never by a reassigned name', async () => {
  mocks.guardSubToken.mockResolvedValue(undefined);
  const response = await ruleSet(new Request('https://pm.test/api/public'), {
    params: Promise.resolve({ token: 'valid', name: 'large' }),
  });
  expect(response.status).toBe(200);
  expect(mocks.getRuleSet).toHaveBeenCalledWith('rules-id');
});
it('serves rule-provider 304 directly from projected content_etag without reading rule-set body', async () => {
  const etag = contentEtag('payload:\n  - DOMAIN,example.com\n');
  mocks.guardSubToken.mockResolvedValue(undefined);
  mocks.findDistributionIdentity.mockResolvedValue({
    id: 'rules-id',
    source: 'local',
    content_etag: etag,
  });

  const response = await ruleSet(
    new Request('https://pm.test/api/rule-providers/valid/large', {
      headers: { 'If-None-Match': etag },
    }),
    { params: Promise.resolve({ token: 'valid', name: 'large' }) },
  );
  expect(response.status).toBe(304);
  expect(response.headers.get('etag')).toBe(etag);
  expect(response.headers.get('cache-control')).toBe('private, no-cache');
  expect(mocks.getRuleSet).not.toHaveBeenCalled();
});
it('loads only bound collection subscriptions after auth (never unfiltered listSubscriptions)', async () => {
  mocks.guardSubToken.mockResolvedValue(undefined);
  const response = await collectionRoute(
    new Request('https://pm.test/api/sub/valid/collection/pool'),
    { params: Promise.resolve({ token: 'valid', name: 'pool' }) },
  );
  expect(response.status).toBe(200);
  expect(mocks.findDistributionIdentity).toHaveBeenCalledWith('collection', 'pool');
  expect(mocks.getCollection).toHaveBeenCalledWith('col-id');
  expect(mocks.listSubscriptions).toHaveBeenCalledWith({
    ids: new Set(['sub-a']),
    tags: new Set(['hk']),
  });
});
it('skips listSubscriptions entirely for an empty collection after auth', async () => {
  mocks.guardSubToken.mockResolvedValue(undefined);
  mocks.getCollection.mockResolvedValue({
    id: 'col-id',
    name: 'Empty',
    slug: 'empty',
    enabled: true,
    type: 'select',
    subscription_ids: [],
    subscription_tags: [],
    operators: [],
  });
  const response = await collectionRoute(
    new Request('https://pm.test/api/sub/valid/collection/empty'),
    { params: Promise.resolve({ token: 'valid', name: 'empty' }) },
  );
  expect(response.status).toBe(200);
  expect(mocks.listSubscriptions).not.toHaveBeenCalled();
});

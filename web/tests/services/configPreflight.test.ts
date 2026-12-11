import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Profile, Rule, Subscription } from '@/schemas';

const mocks = vi.hoisted(() => ({
  resolveConfig: vi.fn(),
  resolveSubscriptionProxies: vi.fn(),
  getBase: vi.fn(),
  getConfigVersion: vi.fn(),
  getProfile: vi.fn(),
  listCollections: vi.fn(),
  listProxyGroups: vi.fn(),
  listProxyGroupTemplates: vi.fn(),
  listRules: vi.fn(),
  listRuleSets: vi.fn(),
  listSubscriptions: vi.fn(),
  listDevices: vi.fn(),
}));

vi.mock('@/lib/engine/resolve', () => ({ resolveConfig: mocks.resolveConfig }));
vi.mock('@/lib/services/subscriptionFetcher', () => ({
  resolveSubscriptionProxies: mocks.resolveSubscriptionProxies,
}));
vi.mock('@/lib/repos/baseRepo', () => ({ getBase: mocks.getBase }));
vi.mock('@/lib/repos/configVersionRepo', () => ({
  getConfigVersion: mocks.getConfigVersion,
}));
vi.mock('@/lib/repos/profilesRepo', () => ({ getProfile: mocks.getProfile }));
vi.mock('@/lib/repos/collectionsRepo', () => ({
  listCollections: mocks.listCollections,
}));
vi.mock('@/lib/repos/proxyGroupsRepo', () => ({
  listProxyGroups: mocks.listProxyGroups,
}));
vi.mock('@/lib/repos/proxyGroupTemplatesRepo', () => ({
  listProxyGroupTemplates: mocks.listProxyGroupTemplates,
}));
vi.mock('@/lib/repos/rulesRepo', () => ({ listRules: mocks.listRules }));
vi.mock('@/lib/repos/ruleSetsRepo', () => ({ listRuleSets: mocks.listRuleSets }));
vi.mock('@/lib/repos/subscriptionsRepo', () => ({
  listSubscriptions: mocks.listSubscriptions,
}));
vi.mock('@/lib/repos/devicesRepo', () => ({ listDevices: mocks.listDevices }));

import {
  ConfigMissingError,
  ConfigPreflightUnavailableError,
  ConfigValidationError,
} from '@/lib/config/errors';
import {
  MihomoProxyValidationError,
  validateMihomoProxyList,
} from '@/lib/proxies/mihomoProxyValidator';
import {
  applyConfigEntityChanges,
  preflightProfileConfig,
  resolveSubscriptionForPreflight,
} from '@/lib/services/configPreflight';
import type { SubscriptionPreflightSnapshot } from '@/lib/services/configPreflight';
import {
  asSubscriptionValidationError,
  RemoteFetchAttemptError,
  SubscriptionContentValidationError,
  SubscriptionResolutionValidationError,
} from '@/lib/services/subscriptionResolutionErrors';

const PROFILE_ID = '11111111-1111-4111-8111-111111111111';
const PROFILE = {
  id: PROFILE_ID,
  name: 'default',
  source: { type: 'none' },
  updated_at: 1,
} as Profile;
const REMOTE_SUB = {
  id: '22222222-2222-4222-8222-222222222222',
  name: 'remote-source',
  enabled: true,
  kind: 'remote',
  url: 'https://example.invalid/sub',
  ttl_ms: 60_000,
  tags: [],
  operators: [],
} as Subscription;
const RULE = {
  id: '33333333-3333-4333-8333-333333333333',
  anchor: 'manual',
  type: 'MATCH',
  value: '',
  policy: 'DIRECT',
  rank: 10,
  source: 'manual',
  added_at: 1,
  updated_at: 1,
} as Rule;

function renderThroughSubscriptionResolver(): void {
  mocks.resolveConfig.mockImplementationOnce(async (...args: unknown[]) => {
    const options = args[5] as {
      subscriptionResolver: (sub: Subscription) => Promise<unknown>;
    };
    await options.subscriptionResolver(REMOTE_SUB);
    return { content: 'unreachable' };
  });
}

describe('preflightProfileConfig', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getConfigVersion.mockResolvedValue(7);
    mocks.getProfile.mockResolvedValue(PROFILE);
    mocks.getBase.mockResolvedValue({
      content: 'proxies: []\nrules: []\n',
      etag: 'base-etag',
      anchors: [],
      policies: [],
      updated_at: 1,
    });
    mocks.listRules.mockResolvedValue([]);
    mocks.listSubscriptions.mockResolvedValue([REMOTE_SUB]);
    mocks.listProxyGroups.mockResolvedValue([]);
    mocks.listProxyGroupTemplates.mockResolvedValue([]);
    mocks.listRuleSets.mockResolvedValue([]);
    mocks.listCollections.mockResolvedValue([]);
    mocks.listDevices.mockResolvedValue([]);
    mocks.resolveConfig.mockResolvedValue({ content: 'ok', buildId: 'abcdef12' });
    mocks.resolveSubscriptionProxies.mockResolvedValue({ proxies: [], proxyCount: 0 });
  });

  it('renders the in-memory candidate without snapshot or fetch-cache writes', async () => {
    mocks.resolveConfig.mockImplementationOnce(async (...args: unknown[]) => {
      const options = args[5] as {
        persistSnapshot?: boolean;
        snapshotProfileId?: string;
        subscriptionResolver: (sub: Subscription) => Promise<unknown>;
      };
      expect(options.persistSnapshot).toBe(false);
      expect(options.snapshotProfileId).toBeUndefined();
      await options.subscriptionResolver(REMOTE_SUB);
      return { content: 'ok', buildId: 'abcdef12' };
    });

    const checked = await preflightProfileConfig(PROFILE_ID, () => ({ rules: [RULE] }));

    expect(checked.configVersion).toBe(7);
    expect(checked.buildId).toBe('abcdef12');
    expect(checked.baseExisted).toBe(true);
    expect(checked.candidate.rules).toEqual([RULE]);
    expect(mocks.resolveConfig).toHaveBeenCalledWith(
      'proxies: []\nrules: []\n',
      [RULE],
      [],
      [],
      [],
      expect.objectContaining({
        ignoreFailedSubs: false,
        persistSnapshot: false,
        boundSource: PROFILE.source,
      }),
    );
    expect(mocks.listSubscriptions).not.toHaveBeenCalled();
    expect(mocks.resolveSubscriptionProxies).toHaveBeenCalledWith(REMOTE_SUB, {
      writeCache: false,
      recordHealth: false,
    });
  });

  it('reuses one immutable upstream result across profile preflights in an outer save', async () => {
    const observedOrders: string[][] = [];
    let fetchCount = 0;
    mocks.resolveSubscriptionProxies.mockImplementation(async () => {
      fetchCount += 1;
      return fetchCount === 1
        ? {
            proxies: [{ name: 'A' }, { name: 'B' }],
            proxyCount: 2,
          }
        : // A second remote request would harmlessly reorder the same nodes.
          // The operation-local snapshot must make this branch unreachable.
          {
            proxies: [{ name: 'B' }, { name: 'A' }],
            proxyCount: 2,
          };
    });
    mocks.resolveConfig.mockImplementation(async (...args: unknown[]) => {
      const options = args[5] as {
        subscriptionResolver: (
          sub: Subscription,
        ) => Promise<{ proxies: Array<{ name?: unknown }> }>;
      };
      const resolved = await options.subscriptionResolver(REMOTE_SUB);
      observedOrders.push(resolved.proxies.map((proxy) => String(proxy.name)));
      return { content: 'ok', buildId: 'abcdef12' };
    });
    const subscriptionSnapshot: SubscriptionPreflightSnapshot = new Map();

    await preflightProfileConfig(PROFILE_ID, () => ({}), { subscriptionSnapshot });
    await preflightProfileConfig(PROFILE_ID, () => ({}), { subscriptionSnapshot });

    expect(mocks.resolveSubscriptionProxies).toHaveBeenCalledTimes(1);
    expect(fetchCount).toBe(1);
    expect(observedOrders).toEqual([
      ['A', 'B'],
      ['A', 'B'],
    ]);
  });

  it("forwards resolveConfig's read-only ordinal session into the source resolver", async () => {
    const ordinalPlanningSession = { marker: 'resolve-owned-session' };
    mocks.resolveConfig.mockImplementationOnce(async (...args: unknown[]) => {
      const options = args[5] as {
        subscriptionResolver: (
          sub: Subscription,
          resolverOptions: { ordinalPlanningSession: unknown },
        ) => Promise<unknown>;
      };
      await options.subscriptionResolver(REMOTE_SUB, { ordinalPlanningSession });
      return { content: 'ok', buildId: 'abcdef12' };
    });

    await preflightProfileConfig(PROFILE_ID, () => ({}));

    expect(mocks.resolveSubscriptionProxies).toHaveBeenCalledWith(REMOTE_SUB, {
      writeCache: false,
      recordHealth: false,
      ordinalPlanningSession,
    });
  });

  it('preflights the first base candidate without requiring a stored base first', async () => {
    const firstBase = 'proxies: []\nrules: []\n';
    mocks.getBase.mockResolvedValue(null);

    const checked = await preflightProfileConfig(PROFILE_ID, () => ({ baseContent: firstBase }), {
      initializeBaseContent: firstBase,
    });

    expect(checked.configVersion).toBe(7);
    expect(checked.baseExisted).toBe(false);
    expect(checked.candidate.baseContent).toBe(firstBase);
    expect(mocks.resolveConfig).toHaveBeenCalledWith(
      firstBase,
      [],
      [],
      [],
      [],
      expect.objectContaining({ persistSnapshot: false }),
    );
  });

  it('preflights an exact bootstrap candidate when both profile and base are absent', async () => {
    const firstBase = 'proxies: []\nrules: []\n';
    mocks.getProfile.mockResolvedValue(null);
    mocks.getBase.mockResolvedValue(null);

    const checked = await preflightProfileConfig(
      PROFILE_ID,
      () => ({ baseContent: firstBase, rules: [RULE] }),
      {
        initializeProfile: PROFILE,
        initializeBaseContent: firstBase,
      },
    );

    expect(checked).toMatchObject({
      configVersion: 7,
      profileExisted: false,
      baseExisted: false,
      candidate: {
        profile: PROFILE,
        baseContent: firstBase,
        rules: [RULE],
      },
    });
    expect(mocks.resolveConfig).toHaveBeenCalledWith(
      firstBase,
      [RULE],
      [],
      [],
      [],
      expect.objectContaining({
        boundSource: PROFILE.source,
        persistSnapshot: false,
      }),
    );
  });

  it('reports an absent stored base as missing configuration for ordinary mutations', async () => {
    mocks.getBase.mockResolvedValue(null);

    await expect(preflightProfileConfig(PROFILE_ID, () => ({}))).rejects.toEqual(
      expect.objectContaining<Partial<ConfigMissingError>>({
        name: 'ConfigMissingError',
        resource: 'base',
      }),
    );
    expect(mocks.resolveConfig).not.toHaveBeenCalled();
  });

  it('classifies a typed transport failure as temporarily unavailable without echoing it', async () => {
    mocks.resolveSubscriptionProxies.mockRejectedValueOnce(new RemoteFetchAttemptError('network'));
    mocks.resolveConfig.mockImplementationOnce(async (...args: unknown[]) => {
      const options = args[5] as {
        subscriptionResolver: (sub: Subscription) => Promise<unknown>;
      };
      await options.subscriptionResolver(REMOTE_SUB);
      return { content: 'unreachable' };
    });

    const error = await preflightProfileConfig(PROFILE_ID, () => ({})).catch((caught) => caught);
    expect(error).toBeInstanceOf(ConfigPreflightUnavailableError);
    expect((error as Error).message).toBe('Configuration validation is temporarily unavailable.');
  });

  it('preserves typed attempt errors through the wrapper so resolveConfig can authorize a collection skip', async () => {
    mocks.resolveSubscriptionProxies.mockRejectedValueOnce(
      new RemoteFetchAttemptError('response-content-format'),
    );

    await expect(resolveSubscriptionForPreflight(REMOTE_SUB)).rejects.toBeInstanceOf(
      RemoteFetchAttemptError,
    );
    // Preflight itself never maps the typed error to a 422 — the skip decision
    // belongs to resolveConfig, which saw the exact typed error above.
    expect(mocks.resolveSubscriptionProxies).toHaveBeenCalledWith(REMOTE_SUB, {
      writeCache: false,
      recordHealth: false,
    });
  });

  it('maps a remaining typed response-content failure to a fixed 422 at subscriptions[safe-name].content', async () => {
    mocks.resolveSubscriptionProxies.mockRejectedValueOnce(
      new RemoteFetchAttemptError('response-content-format', { sourceName: 'remote-source' }),
    );
    mocks.resolveConfig.mockImplementationOnce(async (...args: unknown[]) => {
      const options = args[5] as {
        subscriptionResolver: (sub: Subscription) => Promise<unknown>;
      };
      await options.subscriptionResolver(REMOTE_SUB);
      return { content: 'unreachable' };
    });

    const error = await preflightProfileConfig(PROFILE_ID, () => ({})).catch((caught) => caught);
    expect(error).toBeInstanceOf(ConfigValidationError);
    expect((error as ConfigValidationError).issue).toEqual({
      code: 'subscription_upstream_response_invalid',
      message: 'Upstream response content is not a valid subscription',
      section: 'subscriptions',
      path: 'subscriptions[remote-source].content',
      resource: 'subscription',
    });
  });

  it('maps a remaining typed proxy-node failure to a fixed 422 (structured child path)', async () => {
    mocks.resolveSubscriptionProxies.mockRejectedValueOnce(
      new RemoteFetchAttemptError('proxy-node', { sourceName: 'remote-source' }),
    );
    mocks.resolveConfig.mockImplementationOnce(async (...args: unknown[]) => {
      const options = args[5] as {
        subscriptionResolver: (sub: Subscription) => Promise<unknown>;
      };
      await options.subscriptionResolver(REMOTE_SUB);
      return { content: 'unreachable' };
    });

    const error = await preflightProfileConfig(PROFILE_ID, () => ({})).catch((caught) => caught);
    expect(error).toBeInstanceOf(ConfigValidationError);
    expect((error as ConfigValidationError).issue).toMatchObject({
      code: 'subscription_upstream_response_invalid',
      path: 'subscriptions[remote-source].content',
    });
  });

  it('includes the policy in the operation-local preflight snapshot fingerprint', async () => {
    let fetchCount = 0;
    mocks.resolveSubscriptionProxies.mockImplementation(async () => {
      fetchCount += 1;
      return { proxies: [{ name: 'A' }], proxyCount: 1 };
    });
    mocks.resolveConfig.mockImplementation(async (...args: unknown[]) => {
      const options = args[5] as {
        subscriptionResolver: (sub: Subscription) => Promise<unknown>;
      };
      await options.subscriptionResolver(REMOTE_SUB);
      return { content: 'ok', buildId: 'abcdef12' };
    });
    const subscriptionSnapshot: SubscriptionPreflightSnapshot = new Map();

    await preflightProfileConfig(PROFILE_ID, () => ({}), { subscriptionSnapshot });
    // Same definition except an explicit policy — a different fingerprint, so
    // the shared snapshot must not conflate the two resolution outcomes.
    const strict = { ...REMOTE_SUB, fetch_failure_policy: 'fail-closed' as const };
    mocks.resolveSubscriptionProxies.mockImplementation(async () => {
      fetchCount += 1;
      return { proxies: [{ name: 'A' }], proxyCount: 1 };
    });
    mocks.resolveConfig.mockImplementation(async (...args: unknown[]) => {
      const options = args[5] as {
        subscriptionResolver: (sub: Subscription) => Promise<unknown>;
      };
      await options.subscriptionResolver(strict);
      return { content: 'ok', buildId: 'abcdef12' };
    });
    await preflightProfileConfig(PROFILE_ID, () => ({}), { subscriptionSnapshot });

    expect(fetchCount).toBe(2);
  });

  it('reports a remote operator failure as a safe deterministic validation error', async () => {
    const secret = 'DO_NOT_REFLECT_OPERATOR_OR_NODE_SECRET';
    mocks.resolveSubscriptionProxies.mockRejectedValueOnce(
      new SubscriptionResolutionValidationError('operators', 'subscription_operators_invalid', {
        type: 'https://proxymanager.dev/errors/bad-request',
        title: 'Bad Request',
        status: 400,
        detail: secret,
      }),
    );
    renderThroughSubscriptionResolver();

    const error = await preflightProfileConfig(PROFILE_ID, () => ({})).catch((caught) => caught);
    expect(error).toBeInstanceOf(ConfigValidationError);
    expect((error as ConfigValidationError).issue).toEqual({
      code: 'subscription_operators_invalid',
      message: 'A subscription operator pipeline is invalid.',
      section: 'subscriptions',
      path: 'subscriptions[remote-source].operators',
      resource: 'subscription',
    });
    expect((error as Error).message).not.toContain(secret);
  });

  it('reports the safe source, node index, field, and reason for invalid content', async () => {
    const wrapped = asSubscriptionValidationError(
      new MihomoProxyValidationError(2, 'port', 'must be an integer from 1 through 65535'),
      'content',
      'subscription_content_invalid',
      'Subscription content is invalid.',
    );
    expect(wrapped.nodeIssue).toEqual({
      index: 2,
      field: 'port',
      reason: 'must be an integer from 1 through 65535',
    });
    mocks.resolveSubscriptionProxies.mockRejectedValueOnce(wrapped);
    renderThroughSubscriptionResolver();

    const error = await preflightProfileConfig(PROFILE_ID, () => ({})).catch((caught) => caught);
    expect(error).toBeInstanceOf(ConfigValidationError);
    expect((error as ConfigValidationError).issue).toEqual({
      code: 'subscription_content_invalid',
      message:
        'A subscription contains an invalid proxy node: field "port" must be an integer from 1 through 65535.',
      section: 'subscriptions',
      path: 'subscriptions[remote-source].content.proxies[2].port',
      resource: 'subscription',
    });
  });

  it('reports an invalid operator output at the safe source and node path', async () => {
    const wrapped = asSubscriptionValidationError(
      new MihomoProxyValidationError(1, 'udp', 'must be a boolean'),
      'operators',
      'subscription_operators_invalid',
      'Subscription operator pipeline is invalid.',
    );
    mocks.resolveSubscriptionProxies.mockRejectedValueOnce(wrapped);
    renderThroughSubscriptionResolver();

    const error = await preflightProfileConfig(PROFILE_ID, () => ({})).catch((caught) => caught);
    expect((error as ConfigValidationError).issue).toEqual({
      code: 'subscription_operators_invalid',
      message:
        'A subscription operator pipeline produced an invalid proxy node: field "udp" must be a boolean.',
      section: 'subscriptions',
      path: 'subscriptions[remote-source].operators.proxies[1].udp',
      resource: 'subscription',
    });
  });

  it('keeps attacker-controlled proxy field names out of precise diagnostics', async () => {
    const secretField = 'FAKE_SECRET_UNKNOWN_FIELD';
    let validationError: unknown;
    try {
      validateMihomoProxyList([{ name: 'SAFE-NODE', type: 'direct', [secretField]: true }]);
    } catch (caught) {
      validationError = caught;
    }
    expect(validationError).toBeInstanceOf(MihomoProxyValidationError);
    const wrapped = asSubscriptionValidationError(
      validationError,
      'content',
      'subscription_content_invalid',
      'Subscription content is invalid.',
    );
    mocks.resolveSubscriptionProxies.mockRejectedValueOnce(wrapped);
    renderThroughSubscriptionResolver();

    const error = await preflightProfileConfig(PROFILE_ID, () => ({})).catch((caught) => caught);
    expect((error as ConfigValidationError).issue).toEqual({
      code: 'subscription_content_invalid',
      message:
        'A subscription contains an invalid proxy node: field "proxy" contains an unsupported top-level field.',
      section: 'subscriptions',
      path: 'subscriptions[remote-source].content.proxies[0].proxy',
      resource: 'subscription',
    });
    expect((error as Error).message).not.toContain(secretField);
  });

  it('removes attacker-controlled nested keys from precise diagnostics', async () => {
    const secretField = 'FAKE_SECRET_NESTED_FIELD';
    let validationError: unknown;
    try {
      validateMihomoProxyList([
        {
          name: 'SAFE-NODE',
          type: 'vless',
          uuid: '00000000-0000-4000-8000-000000000000',
          server: 'example.invalid',
          port: 443,
          network: 'ws',
          'ws-opts': {
            [secretField]: { 'reality-opts': {} },
          },
        },
      ]);
    } catch (caught) {
      validationError = caught;
    }
    expect(validationError).toBeInstanceOf(MihomoProxyValidationError);
    expect((validationError as MihomoProxyValidationError).field).toBe(
      'ws-opts.reality-opts.public-key',
    );

    const tlsSecretField = 'FAKE_SECRET_TLS_FIELD';
    let tlsValidationError: unknown;
    try {
      validateMihomoProxyList([
        {
          name: 'SAFE-NODE',
          type: 'vless',
          uuid: '00000000-0000-4000-8000-000000000000',
          server: 'example.invalid',
          port: 443,
          network: 'ws',
          'ws-opts': {
            [tlsSecretField]: {
              certificate: 'NOT_INLINE_PEM',
              'private-key': 'NOT_INLINE_PEM',
            },
          },
        },
      ]);
    } catch (caught) {
      tlsValidationError = caught;
    }
    expect(tlsValidationError).toBeInstanceOf(MihomoProxyValidationError);
    expect((tlsValidationError as MihomoProxyValidationError).field).toBe('ws-opts.certificate');
    expect((tlsValidationError as Error).message).not.toContain(tlsSecretField);

    const wrapped = asSubscriptionValidationError(
      validationError,
      'content',
      'subscription_content_invalid',
      'Subscription content is invalid.',
    );
    mocks.resolveSubscriptionProxies.mockRejectedValueOnce(wrapped);
    renderThroughSubscriptionResolver();

    const error = await preflightProfileConfig(PROFILE_ID, () => ({})).catch((caught) => caught);
    expect((error as ConfigValidationError).issue).toEqual({
      code: 'subscription_content_invalid',
      message:
        'A subscription contains an invalid proxy node: field "ws-opts.reality-opts.public-key" must be a non-empty string.',
      section: 'subscriptions',
      path: 'subscriptions[remote-source].content.proxies[0].ws-opts.reality-opts.public-key',
      resource: 'subscription',
    });
    expect((error as Error).message).not.toContain(secretField);
    expect((error as ConfigValidationError).issue.path).not.toContain(secretField);
  });

  it('keeps arbitrary content errors generic while identifying the safe source slug', async () => {
    const secret = 'DO_NOT_REFLECT_RAW_SUBSCRIPTION_DETAIL';
    mocks.resolveSubscriptionProxies.mockRejectedValueOnce(
      new SubscriptionResolutionValidationError('content', 'subscription_content_invalid', {
        type: 'https://proxymanager.dev/errors/bad-request',
        title: 'Bad Request',
        status: 400,
        detail: secret,
      }),
    );
    renderThroughSubscriptionResolver();

    const error = await preflightProfileConfig(PROFILE_ID, () => ({})).catch((caught) => caught);
    expect((error as ConfigValidationError).issue).toEqual({
      code: 'subscription_content_invalid',
      message: 'A subscription contains invalid proxy nodes.',
      section: 'subscriptions',
      path: 'subscriptions[remote-source].content',
      resource: 'subscription',
    });
    expect((error as Error).message).not.toContain(secret);
  });

  it('reports a structured URI-list issue without reflecting an unknown scheme', async () => {
    const secret = 'FAKE_SECRET_UNKNOWN_SCHEME';
    const wrapped = asSubscriptionValidationError(
      new SubscriptionContentValidationError({
        kind: 'uri_list_invalid',
        failed: 2,
        total: 5,
        samples: [
          { line: 4, category: 'unsupported_scheme' },
          { line: 9, category: 'parser_rejected', scheme: 'vless' },
        ],
      }),
      'content',
      'subscription_content_invalid',
      secret,
    );
    mocks.resolveSubscriptionProxies.mockRejectedValueOnce(wrapped);
    renderThroughSubscriptionResolver();

    const error = await preflightProfileConfig(PROFILE_ID, () => ({})).catch((caught) => caught);
    expect((error as ConfigValidationError).issue).toEqual({
      code: 'subscription_content_invalid',
      message:
        'A subscription URI list has 2 invalid entries out of 5; line 4 uses an unsupported proxy URI scheme.',
      section: 'subscriptions',
      path: 'subscriptions[remote-source].content.lines[4]',
      resource: 'subscription',
    });
    expect((error as Error).message).not.toContain(secret);
  });

  it('preserves deterministic validation errors', async () => {
    const expected = new ConfigValidationError({
      code: 'proxy_group_member_missing',
      message: 'A proxy-group member is missing.',
      section: 'proxy-groups',
      path: 'proxy-groups[0].proxies',
      resource: 'rendered-config',
    });
    mocks.resolveConfig.mockRejectedValueOnce(expected);

    await expect(preflightProfileConfig(PROFILE_ID, () => ({}))).rejects.toBe(expected);
  });

  it('does not misclassify an unknown validator failure as user input', async () => {
    const expected = new Error('programming failure');
    mocks.resolveConfig.mockRejectedValueOnce(expected);

    await expect(preflightProfileConfig(PROFILE_ID, () => ({}))).rejects.toBe(expected);
  });

  it('does not misclassify an unknown repository failure as validation unavailable', async () => {
    const expected = new Error('repository programming failure');
    mocks.getBase.mockRejectedValueOnce(expected);

    await expect(preflightProfileConfig(PROFILE_ID, () => ({}))).rejects.toBe(expected);
  });

  it('retries a mixed storage snapshot before building the candidate', async () => {
    mocks.getConfigVersion
      .mockResolvedValueOnce(4)
      .mockResolvedValueOnce(5)
      .mockResolvedValueOnce(5)
      .mockResolvedValueOnce(5);

    const checked = await preflightProfileConfig(PROFILE_ID, () => ({}));

    expect(checked.configVersion).toBe(5);
    expect(mocks.getBase).toHaveBeenCalledTimes(2);
    expect(mocks.resolveConfig).toHaveBeenCalledTimes(1);
  });

  it('filters subscription loading to the bound direct subscription and never loads unbound local bodies', async () => {
    mocks.getProfile.mockResolvedValue({
      ...PROFILE,
      source: { type: 'subscription', id: REMOTE_SUB.id },
    });
    mocks.listSubscriptions.mockResolvedValue([REMOTE_SUB]);

    await preflightProfileConfig(PROFILE_ID, () => ({ rules: [RULE] }));

    expect(mocks.listSubscriptions).toHaveBeenCalledTimes(1);
    expect(mocks.listSubscriptions).toHaveBeenCalledWith({
      ids: new Set([REMOTE_SUB.id]),
      tags: new Set(),
    });
    expect(mocks.resolveConfig).toHaveBeenCalledWith(
      'proxies: []\nrules: []\n',
      [RULE],
      [REMOTE_SUB],
      [],
      [],
      expect.anything(),
    );
  });

  it('filters subscription loading to collection members/tags and hydrates newly added candidate sources', async () => {
    const colId = '44444444-4444-4444-8444-444444444444';
    const extraSub = { ...REMOTE_SUB, id: '55555555-5555-4555-8555-555555555555', name: 'extra' };
    mocks.getProfile.mockResolvedValue({
      ...PROFILE,
      source: { type: 'collection', id: colId },
    });
    mocks.listCollections.mockResolvedValue([
      {
        id: colId,
        name: 'Pool',
        slug: 'pool',
        enabled: true,
        type: 'select',
        subscription_ids: [REMOTE_SUB.id],
        subscription_tags: ['hk'],
        operators: [],
      },
    ]);
    mocks.listSubscriptions
      .mockResolvedValueOnce([REMOTE_SUB])
      .mockResolvedValueOnce([extraSub]);

    const checked = await preflightProfileConfig(PROFILE_ID, (state) => ({
      collections: state.collections.map((c) =>
        c.id === colId ? { ...c, subscription_ids: [REMOTE_SUB.id, extraSub.id] } : c,
      ),
    }));

    expect(mocks.listSubscriptions).toHaveBeenNthCalledWith(1, {
      ids: new Set([REMOTE_SUB.id]),
      tags: new Set(['hk']),
    });
    expect(mocks.listSubscriptions).toHaveBeenNthCalledWith(2, {
      ids: new Set([extraSub.id]),
      tags: new Set(),
    });
    expect(checked.candidate.subscriptions.map((s) => s.id)).toEqual([
      extraSub.id,
      REMOTE_SUB.id,
    ]);
  });
});

describe('applyConfigEntityChanges', () => {
  it('matches the commit order when the same id is both written and deleted', () => {
    expect(
      applyConfigEntityChanges(
        [{ id: 'same', value: 'old' }],
        [{ id: 'same', value: 'new' }],
        ['same'],
      ),
    ).toEqual([]);
  });
});

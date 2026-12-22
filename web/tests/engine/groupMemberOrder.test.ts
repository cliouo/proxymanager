import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parse, stringify } from 'yaml';
import { buildDeviceConfig } from '@/lib/engine/devicePatch';
import { renderShadowrocket } from '@/lib/proxies/shadowrocket';
import {
  adapterTypeName,
  applyMemberOrder,
  computeMinimalOrderPrefix,
  mergeOfflineSlots,
  renameMemberPreferences,
  resolveGroupMembers,
} from '@/lib/proxies/groupMembers';
import { ProxyGroupCreateSchema, ProxyGroupUpdateSchema } from '@/schemas/proxyGroup';
import { DeviceFeaturesSchema, type ProxyGroup, type ProxyGroupTemplate, type Subscription } from '@/schemas';

vi.mock('@/lib/repos/resolvedRepo', () => ({
  setResolvedSnapshot: vi.fn(async () => undefined),
  invalidateResolvedSnapshot: vi.fn(async () => undefined),
}));
vi.mock('@/lib/services/subscriptionFetcher', () => ({ resolveSubscriptionProxies: vi.fn() }));

import { resolveConfig, validateFinalRenderedConfig } from '@/lib/engine/resolve';
import { resolveSubscriptionProxies } from '@/lib/services/subscriptionFetcher';

const SUB = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const node = (name: string, type = 'http') => ({ name, type, server: 'h.example', port: 80 });
const baseOf = (names: Array<string | ReturnType<typeof node>>, extra = '') =>
  `${stringify({ proxies: names.map((n) => (typeof n === 'string' ? node(n) : n)) })}${extra}# === PROXY-GROUPS ===\nrules:\n  - MATCH,DIRECT\n`;
let rank = 0;
const group = (over: Partial<ProxyGroup>): ProxyGroup =>
  ({ id: crypto.randomUUID(), kind: 'raw', name: 'G', type: 'select', rank: (rank += 10), updated_at: 1, ...over }) as ProxyGroup;
const auto = (over: Partial<ProxyGroup> = {}) => group({ kind: 'all', 'include-all-proxies': true, ...over });

type Out = Array<Record<string, unknown> & { name: string; proxies: string[] }>;
async function render(
  base: string,
  groups: ProxyGroup[],
  options: Parameters<typeof resolveConfig>[5] = {},
  subs: Subscription[] = [],
  templates: ProxyGroupTemplate[] = [],
) {
  const result = await resolveConfig(base, [], subs, groups, templates, options);
  const groupsOut = (parse(result.content) as { 'proxy-groups': Out })['proxy-groups'];
  return { ...result, groups: groupsOut, members: groupsOut[0].proxies };
}

beforeEach(() => {
  vi.mocked(resolveSubscriptionProxies).mockReset();
});

describe('member order (pure)', () => {
  const nodes = Array.from({ length: 216 }, (_, i) => `N${String(i + 1).padStart(3, '0')}`);

  it('stores one entry for one pinned node out of 216, and the tail follows the global order', () => {
    const desired = ['N150', ...nodes.filter((n) => n !== 'N150')];
    const order = computeMinimalOrderPrefix(desired, nodes);
    expect(order).toEqual(['N150']);
    const reversed = [...nodes].reverse();
    expect(applyMemberOrder(reversed, order)).toEqual(['N150', ...reversed.filter((n) => n !== 'N150')]);
  });

  it('is empty for the default order and always reproduces the wanted one', () => {
    expect(computeMinimalOrderPrefix(nodes, nodes)).toEqual([]);
    const base = ['a', 'b', 'c', 'd', 'e'];
    for (const desired of [['e', 'd', 'c', 'b', 'a'], ['a', 'c', 'b', 'd', 'e'], ['b', 'c', 'd', 'e', 'a']]) {
      expect(applyMemberOrder(base, computeMinimalOrderPrefix(desired, base))).toEqual(desired);
    }
  });

  it('keeps offline records in their slot across a reorder and restores them when back online', () => {
    const base = ['a', 'b', 'c'];
    const stored = ['c', 'gone', 'a'];
    const merged = mergeOfflineSlots(['b', 'c', 'a'], stored);
    expect(merged).toEqual(['b', 'c', 'gone', 'a']);
    const order = computeMinimalOrderPrefix(merged, base, ['gone']);
    expect(order).toEqual(['b', 'c', 'gone']);
    expect(applyMemberOrder([...base, 'gone'], order)).toEqual(['b', 'c', 'gone', 'a']);
  });

  it('renames simultaneously', () => {
    const map = new Map([['01', '02'], ['02', '03']]);
    expect(renameMemberPreferences(['01', '02', 'x'], map)).toEqual(['02', '03', 'x']);
  });
});

describe('schema', () => {
  it('dedupes, caps at 5000, and only allows null on update', () => {
    const input = { name: 'G', type: 'select', member_order: ['a', 'b', 'a'] };
    expect(ProxyGroupCreateSchema.parse(input).member_order).toEqual(['a', 'b']);
    const tooMany = Array.from({ length: 5001 }, (_, i) => `n${i}`);
    expect(ProxyGroupUpdateSchema.safeParse({ excluded_nodes: tooMany }).success).toBe(false);
    expect(ProxyGroupUpdateSchema.parse({ member_order: null }).member_order).toBeNull();
    expect(ProxyGroupCreateSchema.safeParse({ ...input, member_order: null }).success).toBe(false);
  });
});

describe('resolveConfig — expanded members', () => {
  it('serves nodes in top-level order instead of leaving Mihomo to sort by name', async () => {
    const { groups } = await render(baseOf(['🇺🇸 US', 'DMIT', 'A1']), [auto({ type: 'fallback', url: 'http://t.example', interval: 60 })]);
    expect(groups[0].proxies).toEqual(['🇺🇸 US', 'DMIT', 'A1']);
    expect(groups[0]).not.toHaveProperty('include-all-proxies');
  });

  it('applies order and exclusions, tolerates offline names, and never emits the preferences', async () => {
    const out = await render(baseOf(['a', 'b', 'c', 'd']), [
      auto({ member_order: ['d', 'offline', 'b'], excluded_nodes: ['c', 'retired'] }),
    ]);
    expect(out.members).toEqual(['d', 'b', 'a']);
    expect(out.content).not.toMatch(/member_order|excluded_nodes|offline|retired/);
    expect(out.warnings).toEqual([expect.stringContaining('1 个排除节点未匹配')]);
  });

  it('falls back to REJECT, or the configured fallback, once everything is excluded', async () => {
    const all = { excluded_nodes: ['a', 'b'] };
    expect((await render(baseOf(['a', 'b']), [auto(all)])).members).toEqual(['REJECT']);
    expect((await render(baseOf(['a', 'b']), [auto({ ...all, 'empty-fallback': 'DIRECT' })])).members).toEqual(['DIRECT']);
  });

  it('orders and excludes a bound source, stays closed when the source is gone', async () => {
    const sub = { id: SUB, name: 's', enabled: true, kind: 'remote', url: 'https://u.example', ttl_ms: 1, tags: [], operators: [] } as unknown as Subscription;
    vi.mocked(resolveSubscriptionProxies).mockResolvedValue({ proxies: [node('x'), node('y'), node('z')], proxyCount: 3 } as never);
    const bound = (over: Partial<ProxyGroup> = {}) => group({ kind: 'single-sub', bound_subscription_id: SUB, ...over });
    const base = baseOf(['static']);
    expect((await render(base, [bound({ member_order: ['z'], excluded_nodes: ['x'] })], {}, [sub])).members).toEqual(['z', 'y']);
    expect((await render(base, [bound({ excluded_nodes: ['x', 'y', 'z'] })], {}, [sub])).members).toEqual(['REJECT']);
    await expect(render(base, [bound({ excluded_nodes: ['x'] })])).rejects.toThrow();
  });

  it.each([
    ['invalid filter', { filter: '(' }, 'filter'],
    ['more than 32 segments', { filter: Array(33).fill('a').join('`') }, 'filter'],
    ['whitespace-only filter', { filter: '  ' }, 'filter'],
    ['bad exclude-type', { 'exclude-type': 'Direct,Reject' }, 'exclude-type'],
    ['dangling empty-fallback', { 'empty-fallback': 'nope' }, 'empty-fallback'],
    ['group as empty-fallback', { 'empty-fallback': 'Other' }, 'empty-fallback'],
  ])('rejects %s before expansion can hide it', async (_label, over, field) => {
    const groups = [auto(over as Partial<ProxyGroup>), group({ name: 'Other', proxies: ['DIRECT'] })];
    await expect(render(baseOf(['a']), groups)).rejects.toMatchObject({
      issue: { path: `proxy-groups[0].${field}` },
    });
  });

  it('refuses preferences on external-provider groups and leaves their native fields alone', async () => {
    const base = baseOf(['a'], 'proxy-providers:\n  ext: {type: http, url: "https://e.example", interval: 60, path: ./e.yaml}\n');
    const over = { kind: 'raw', 'include-all-proxies': undefined, 'include-all': true } as Partial<ProxyGroup>;
    await expect(render(base, [auto({ ...over, member_order: ['a'] })])).rejects.toThrow(/member_order/);
    const { groups } = await render(base, [auto(over)]);
    expect(groups[0]).toMatchObject({ 'include-all': true, 'empty-fallback': 'REJECT' });
  });

  it('writes no YAML aliases when groups share nodes, a template or a source', async () => {
    const order = ['b'];
    const { content, groups } = await render(baseOf(['a', 'b']), [
      auto({ name: 'One', member_order: order }),
      auto({ name: 'Two', member_order: order }),
    ]);
    expect(content).not.toMatch(/[&*]a\d+/);
    expect(groups.map((g) => g.proxies)).toEqual([['b', 'a'], ['b', 'a']]);
  });

  it('keeps uncustomized groups dynamic for Shadowrocket, expands customized ones, 422s what it cannot express', async () => {
    const base = baseOf(['a', 'b', { ...node('wg'), type: 'http', 'dialer-proxy': 'DIRECT' } as never]);
    const options = { materializeDynamicGroups: false };
    const plain = await render(base, [auto({ filter: 'a|b' })], options);
    expect(plain.groups[0]).toMatchObject({ 'include-all-proxies': true, filter: 'a|b' });
    expect(renderShadowrocket(parse(plain.content))).toContain('policy-regex-filter=a|b');

    const custom = await render(base, [auto({ filter: 'a|b', member_order: ['b'] })], options);
    expect(renderShadowrocket(parse(custom.content))).toContain('G = select, b, a');

    // The companion subscription does not carry this node.
    const unsupported = await render(base, [auto({ member_order: ['wg'] })], options);
    expect(() => renderShadowrocket(parse(unsupported.content))).toThrow('「wg」');
  });

  it('keeps device-only Tailscale nodes in their own group on both device render paths', async () => {
    const { content } = await render(baseOf(['a', 'b']), [auto({ member_order: ['b'] })]);
    const fast = buildDeviceConfig(content, { 'mixed-port': 7891 }, 'mac');
    expect(() => validateFinalRenderedConfig(fast)).not.toThrow();
    const features = DeviceFeaturesSchema.parse({
      tailscale: { hostname: 'mac', routeMode: 'service', serviceRoutes: [{ ip: '100.100.1.2', port: 443 }] },
    });
    const full = buildDeviceConfig(content, {}, 'mac', features);
    expect(() => validateFinalRenderedConfig(full)).not.toThrow();
    const doc = parse(full) as { proxies: Array<{ name: string; type: string }>; 'proxy-groups': Out };
    const ts = doc.proxies.find((p) => p.type === 'tailscale')!.name;
    expect(doc['proxy-groups'].filter((g) => g.proxies.includes(ts)).map((g) => g.name)).toEqual(['Tailscale']);
    expect(doc['proxy-groups'].find((g) => g.name === 'G')?.proxies).toEqual(['b', 'a']);
  });

  it('matches the shared pure function for template + chain clone + fixed + excluded + ordered', async () => {
    const template = { id: SUB, name: 'T', updated_at: 1, 'exclude-type': 'Socks5', 'exclude-filter': 'drop' } as ProxyGroupTemplate;
    const nodes = [node('a'), node('drop'), node('b'), node('sock', 'socks5'), node('c')];
    const g = auto({ template_id: SUB, proxies: ['DIRECT', 'Front'], member_order: ['c', 'gone', 'Front'], excluded_nodes: ['b'] });
    const front = group({ name: 'Front', proxies: ['a'] });
    const wrap = group({ name: 'chain', proxies: ['c'], 'dialer-proxy': 'Front' });
    const out = await render(baseOf(nodes), [g, front, wrap], {}, [], [template]);
    const local = resolveGroupMembers({
      group: { proxies: g.proxies, 'exclude-type': 'Socks5', 'exclude-filter': 'drop' },
      source: 'auto',
      nodeNames: out.nodeNames,
      adapterTypes: new Map(nodes.map((n) => [n.name, adapterTypeName(n.type)])),
      chainCloneNames: new Set(['chain']),
      memberOrder: g.member_order,
      excludedNodes: g.excluded_nodes,
    });
    expect(out.members).toEqual(['c', 'Front', 'DIRECT', 'a']);
    expect(local.members).toEqual(out.members);
  });
});

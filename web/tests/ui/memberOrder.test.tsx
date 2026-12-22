import { useState } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parse, stringify } from 'yaml';
import { resolveConfig } from '@/lib/engine/resolve';
import type { ProxyGroup, ProxyGroupTemplate } from '@/ui/data/types';
import { AppToaster } from '@/ui/primitives/feedback';
import { MemberOrderList } from '@/ui/features/groups/member-order';
import {
  buildPatch,
  chainCloneNames,
  createBody,
  dropRecords,
  membersView,
  moveMember,
  pinMember,
  sourceChange,
  staleRecords,
  toDraft,
  type Draft,
  type SummaryContext,
} from '@/ui/features/groups/model';

vi.mock('@/lib/repos/resolvedRepo', () => ({
  setResolvedSnapshot: vi.fn(async () => undefined),
  invalidateResolvedSnapshot: vi.fn(async () => undefined),
}));

const S1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const S2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const group = (over: Partial<ProxyGroup> = {}): ProxyGroup =>
  ({
    id: S1,
    kind: 'all',
    name: 'G',
    type: 'select',
    rank: 1,
    updated_at: 1,
    'include-all-proxies': true,
    ...over,
  }) as ProxyGroup;
const context = (names: string[] | null, over: Partial<SummaryContext> = {}): SummaryContext => ({
  catalog: { names, bySub: null, types: null },
  groupNames: new Set(['G']),
  subsById: new Map(),
  groups: [],
  templates: [],
  ...over,
});

describe('member order model', () => {
  it('stacks consecutive pins in click order and moves a re-pinned member to the front', () => {
    const first = pinMember(['a', 'b', 'c', 'd'], 'c', []);
    const second = pinMember(first.members, 'd', first.run);
    expect(second.members).toEqual(['c', 'd', 'a', 'b']);
    expect(pinMember(second.members, 'd', second.run).members).toEqual(['d', 'c', 'a', 'b']);
    // A run that is no longer the head of the list starts over.
    expect(pinMember(['a', 'b', 'c'], 'b', ['c']).members).toEqual(['b', 'a', 'c']);
  });

  it('moves by name in the complete list', () => {
    expect(moveMember(['a', 'b', 'c', 'd'], 'a', 'c')).toEqual(['b', 'c', 'a', 'd']);
    expect(moveMember(['a', 'b', 'c', 'd'], 'd', 'b')).toEqual(['a', 'd', 'b', 'c']);
  });

  it('round-trips both fields, clears with null, and sends them along with a new source', () => {
    const g = group({ member_order: ['b'], excluded_nodes: ['c'] });
    const draft = toDraft(g);
    expect(buildPatch(g, draft)).toEqual({});
    expect(createBody(draft)).toMatchObject({ member_order: ['b'], excluded_nodes: ['c'] });
    expect(buildPatch(g, { ...draft, memberOrder: [], excludedNodes: [] })).toEqual({
      member_order: null,
      excluded_nodes: null,
    });

    const bound = group({
      kind: 'single-sub',
      'include-all-proxies': undefined,
      bound_subscription_id: S1,
      member_order: ['b'],
    });
    const switched = { ...toDraft(bound), boundSubscriptionId: S2, memberOrder: ['b'] };
    expect(buildPatch(bound, switched)).toMatchObject({
      bound_subscription_id: S2,
      member_order: ['b'],
    });
  });

  it('starts clean on a source change and restores the stored lists when switched back', () => {
    const g = group({ member_order: ['b'], excluded_nodes: ['c'] });
    const away = sourceChange(toDraft(g), { mode: 'bound', boundSubscriptionId: S1 }, g);
    expect(away).toMatchObject({ memberOrder: [], excludedNodes: [] });
    expect(sourceChange({ ...toDraft(g), ...away }, { mode: 'auto' }, g)).toMatchObject({
      memberOrder: ['b'],
      excludedNodes: ['c'],
    });
    expect(sourceChange(toDraft(g), { mode: 'auto' }, g)).toEqual({ mode: 'auto' });
  });

  it('cleans only offline records, and knows none while the catalog is unavailable', () => {
    const g = group({ member_order: ['c', 'gone', 'a'], excluded_nodes: ['b', 'retired'] });
    const draft = toDraft(g);
    const view = membersView(draft, g, context(['a', 'b', 'c']));
    const stale = staleRecords(draft, view, new Set(['G']));
    expect([...stale]).toEqual(['gone', 'retired']);
    expect(dropRecords(draft, stale, view.resolved!.baseMembers)).toEqual({
      memberOrder: ['c'],
      excludedNodes: ['b'],
    });
    expect(staleRecords(draft, membersView(draft, g, context(null)), new Set()).size).toBe(0);
  });

  it('shows exactly what the engine serves for a complex group', async () => {
    const node = (name: string, type = 'http') => ({ name, type, server: 'h.example', port: 80 });
    const nodes = [node('🇺🇸 US'), node('drop'), node('DMIT'), node('sock', 'socks5'), node('A1')];
    const template = {
      id: S2,
      name: 'T',
      updated_at: 1,
      'exclude-type': 'Socks5',
      'exclude-filter': 'drop',
    } as ProxyGroupTemplate;
    const g = group({
      template_id: S2,
      proxies: ['DIRECT', 'Front'],
      member_order: ['A1', 'gone', 'Front'],
      excluded_nodes: ['DMIT'],
    });
    const groups = [
      g,
      group({
        id: S2,
        kind: 'manual',
        name: 'Front',
        'include-all-proxies': undefined,
        proxies: ['DMIT'],
        rank: 2,
      }),
      group({
        id: crypto.randomUUID(),
        kind: 'raw',
        name: 'chain',
        'include-all-proxies': undefined,
        proxies: ['A1'],
        'dialer-proxy': 'Front',
        rank: 3,
      }),
    ];
    const base = `${stringify({ proxies: nodes })}# === PROXY-GROUPS ===\nrules:\n  - MATCH,DIRECT\n`;
    const out = await resolveConfig(base, [], [], groups, [template], {});
    const view = membersView(
      toDraft(g),
      g,
      context(out.nodeNames, {
        catalog: {
          names: out.nodeNames,
          bySub: null,
          types: new Map(nodes.map((n) => [n.name, n.type])),
        },
        groups,
        templates: [template],
      }),
    );
    expect(chainCloneNames(groups)).toEqual(new Set(['chain']));
    expect(view.resolved?.members).toEqual(['A1', 'Front', 'DIRECT', '🇺🇸 US']);
    expect(view.resolved?.members).toEqual(parse(out.content)['proxy-groups'][0].proxies);
  });
});

describe('MemberOrderList', () => {
  const nodes = Array.from({ length: 216 }, (_, i) => `N${String(i + 1).padStart(3, '0')}`);
  let draft: Draft;
  function Harness({
    over,
    names = nodes,
    outdated = false,
  }: {
    over?: Partial<ProxyGroup>;
    names?: string[];
    outdated?: boolean;
  }) {
    const g = group(over);
    const [value, setValue] = useState(() => toDraft(g));
    draft = value;
    return (
      <>
        <MemberOrderList
          draft={value}
          set={(patch) => setValue((d) => ({ ...d, ...patch }))}
          view={membersView(value, g, context(names))}
          kindOf={(name) => (name === 'DIRECT' ? 'builtin' : 'node')}
          groupNames={new Set(['G'])}
          outdated={outdated}
          highlight={null}
        />
        <AppToaster />
      </>
    );
  }
  const rows = () =>
    within(screen.getByRole('list', { name: '成员顺序' })).getAllByRole('listitem');
  const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
  const search = (value: string) =>
    fireEvent.change(screen.getByRole('textbox', { name: '搜索成员' }), { target: { value } });
  const top = (count: number) =>
    rows()
      .slice(0, count)
      .map((row) => row.dataset.member);

  beforeEach(() => {
    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => undefined);
  });

  it('collapses to 60 rows and stores a minimal order for pins made while searching', () => {
    render(<Harness />);
    expect(rows()).toHaveLength(60);
    press('展开全部 216 项');
    expect(rows()).toHaveLength(216);

    search('N20');
    expect(rows()).toHaveLength(10);
    expect(screen.queryByRole('button', { name: /拖动调整/ })).toBeNull();
    press('置顶「N205」');
    search('N150');
    press('置顶「N150」');
    search('');
    expect(top(3)).toEqual(['N205', 'N150', 'N001']);
    expect(draft.memberOrder).toEqual(['N205', 'N150']);

    press('恢复默认顺序');
    expect(draft.memberOrder).toEqual([]);
    expect(top(2)).toEqual(['N001', 'N002']);
  });

  it('moves with the keyboard-reachable buttons', () => {
    render(<Harness />);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '上移「N001」' }).disabled).toBe(
      true,
    );
    press('下移「N001」');
    expect(top(2)).toEqual(['N002', 'N001']);
    expect(draft.memberOrder).toEqual(['N002']);
  });

  it('excludes a node, restores it from its chip, and unfixes a fixed member separately', () => {
    render(<Harness over={{ proxies: ['DIRECT'] }} />);
    expect(screen.queryByRole('button', { name: '彻底排除「DIRECT」' })).toBeNull();
    press('彻底排除「N001」');
    expect(draft.excludedNodes).toEqual(['N001']);
    expect(top(2)).toEqual(['DIRECT', 'N002']);
    press('恢复「N001」');
    expect(top(2)).toEqual(['DIRECT', 'N001']);
    press('取消固定「DIRECT」');
    expect(draft.proxies).toEqual([]);
  });

  it('keeps offline records until the user cleans them', () => {
    render(<Harness over={{ member_order: ['gone', 'N003'] }} names={['N001', 'N002', 'N003']} />);
    press('下移「N003」');
    expect(draft.memberOrder[0]).toBe('gone');
    press('清理 1 条失效记录');
    expect(draft.memberOrder).not.toContain('gone');
  });

  it('aborts a drag in progress when a background refresh changes the list', async () => {
    const { rerender } = render(<Harness names={['a', 'b', 'c']} />);
    const handle = screen.getByRole('button', { name: '拖动调整「a」的顺序' });
    handle.focus();
    fireEvent.keyDown(handle, { code: 'Space' });
    await vi.waitFor(() => expect(handle.getAttribute('aria-pressed')).toBe('true'));
    rerender(<Harness names={['c', 'a', 'b', 'd']} />);
    expect(await screen.findByText('节点列表刚刚更新，已取消这次拖动')).toBeTruthy();
    expect(
      screen.getByRole('button', { name: '拖动调整「a」的顺序' }).getAttribute('aria-pressed'),
    ).not.toBe('true');
    fireEvent.keyDown(document, { code: 'Space' });
    expect(draft.memberOrder).toEqual([]);
    expect(top(4)).toEqual(['c', 'a', 'b', 'd']);
  });

  it('is read-only while the catalog is outdated', () => {
    render(
      <Harness outdated over={{ member_order: ['gone', 'N003'], excluded_nodes: ['N001'] }} />,
    );
    expect(
      screen.queryByRole('button', { name: /^(拖动|上移|置顶|彻底排除|清理|恢复默认)/ }),
    ).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '恢复「N001」' }).disabled).toBe(
      true,
    );
  });
});

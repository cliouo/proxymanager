import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createAgent } from '@ui-sdk/react/agent';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { Profile, Rule } from '@/schemas';
import { Markdown } from '@/ui/assistant/markdown';
import { clearQueries, noteConfigVersion, setQueryData, useQuery } from '@/ui/data/query';
import { RouteTester } from '@/ui/features/rules/route-tester';
import { RulesPage } from '@/ui/features/rules/rules-page';
import { Overview } from '@/ui/features/overview/overview';
import { MAX_VISIBLE_COMBO_OPTIONS, MultiCombobox } from '@/ui/primitives/combobox';
import { ProfileSwitcher } from '@/ui/shell/profile-switcher';
import { ScopeProvider } from '@/ui/shell/scope';
import { LineColorProvider } from '@/ui/viz/lines';

const routerMock = {
  push: vi.fn(),
  replace: vi.fn(),
  prefetch: vi.fn(),
};

vi.mock('next/navigation', () => ({
  useRouter: () => routerMock,
  usePathname: () => '/p/default/rules',
  useSearchParams: () => new URLSearchParams(),
  useParams: () => ({ profile: 'default' }),
}));

const SAMPLE_PROFILE: Profile = {
  id: 'p1',
  name: 'default',
  display_name: '默认配置',
  kind: 'normal',
  source: { type: 'subscription', id: 's1' },
  token_version: 1,
  created_at: 0,
  updated_at: 0,
} as Profile;

function makeRules(count: number): Rule[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `r-${i + 1}`,
    anchor: 'manual',
    type: 'DOMAIN-SUFFIX',
    value: `host-${i + 1}.example.com`,
    policy: i % 2 === 0 ? 'Proxy' : 'DIRECT',
    rank: (i + 1) * 10,
    source: 'manual',
    added_at: 0,
    updated_at: 0,
    enabled: true,
  })) as Rule[];
}

afterEach(() => {
  cleanup();
  clearQueries();
  window.localStorage.removeItem('pm.disable-rules-virtualization');
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Phase 2 UI performance, traffic cut, and virtualization', () => {
  test('focus heartbeat: 304 from /api/v1/version skips all mounted query refetches, 200 new version revalidates', async () => {
    vi.useFakeTimers();
    const fetcherA = vi.fn(async () => 'data-a');
    const fetcherB = vi.fn(async () => 'data-b');
    let serverVersion = 10;

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/v1/version') {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const expectedEtag = `W/"v${serverVersion}"`;
        if (headers['If-None-Match'] === expectedEtag) {
          return {
            ok: false,
            status: 304,
            headers: new Headers({ ETag: expectedEtag }),
            text: async () => '',
          };
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({ ETag: expectedEtag }),
          text: async () => JSON.stringify({ data: { configVersion: serverVersion } }),
        };
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    function Harness() {
      const a = useQuery('test:a', fetcherA, { staleTime: 1000 });
      const b = useQuery('test:b', fetcherB, { staleTime: 1000 });
      return <div>{a.data}-{b.data}</div>;
    }

    noteConfigVersion(10);
    render(<Harness />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetcherA).toHaveBeenCalledTimes(1);
    expect(fetcherB).toHaveBeenCalledTimes(1);

    // Advance past staleTime and regain focus while server configVersion is still 10 -> 304!
    vi.advanceTimersByTime(5000);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/v1/version');
    expect((fetchMock.mock.calls[0][1]?.headers as Record<string, string>)['If-None-Match']).toBe('W/"v10"');
    // Zero mounted query refetches on 304!
    expect(fetcherA).toHaveBeenCalledTimes(1);
    expect(fetcherB).toHaveBeenCalledTimes(1);

    // Now bump configVersion to 11 on server, advance past staleTime, and focus -> 200 triggers refetches!
    serverVersion = 11;
    vi.advanceTimersByTime(5000);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetcherA).toHaveBeenCalledTimes(2);
    expect(fetcherB).toHaveBeenCalledTimes(2);
  });

  test('MultiCombobox with 1,500 options renders 0 items when closed, caps open DOM items to 100, and resolves chips in O(1)', async () => {
    const user = userEvent.setup();
    const options = Array.from({ length: 1500 }, (_, i) => ({
      value: `node-${i + 1}`,
      label: `节点 ${i + 1}`,
    }));

    function Harness() {
      const [selected, setSelected] = useState<string[]>(['node-1499', 'node-42']);
      return (
        <MultiCombobox
          label="节点列表"
          value={selected}
          onChange={setSelected}
          options={options}
        />
      );
    }

    render(<Harness />);

    // Chips resolve labels accurately even for options near the end of 1,500 entries
    expect(screen.getByText('节点 1499')).toBeTruthy();
    expect(screen.getByText('节点 42')).toBeTruthy();

    // Closed state mounts 0 option rows
    expect(document.querySelectorAll('[role="option"]').length).toBe(0);

    // Open popover -> caps DOM items to MAX_VISIBLE_COMBO_OPTIONS (100) + displays truncation hint
    await user.click(screen.getByRole('button', { name: '节点列表' }));
    await waitFor(() => {
      expect(document.querySelectorAll('[role="option"]').length).toBe(MAX_VISIBLE_COMBO_OPTIONS);
    });
    expect(screen.getByText(/100 \/ 1500/)).toBeTruthy();

    // Typing narrows to items beyond index 1000
    const searchInput = screen.getByRole('combobox', { name: '节点列表' });
    await user.type(searchInput, '1450');
    await waitFor(() => {
      const visible = document.querySelectorAll('[role="option"]');
      expect(visible.length).toBe(1);
      expect(visible[0].textContent).toContain('节点 1450');
    });
  });

  test('RulesPage with 1,500 rules mounts only windowed rows and respects localStorage kill-switch', async () => {
    const largeRules = makeRules(1500);
    setQueryData('p:p1:rule-book', { rules: largeRules, version: 5 });
    setQueryData('p:p1:anchors', ['manual']);
    setQueryData('p:p1:policies', ['Proxy', 'DIRECT', 'REJECT']);
    setQueryData('p:p1:rule-sets', []);
    setQueryData('p:p1:groups-book', {
      groups: [{ id: 'g1', name: 'Proxy', rank: 1, kind: 'manual', type: 'select', updated_at: 0 }],
      version: 5,
    });

    const { container } = render(
      <LineColorProvider groupNames={['Proxy']}>
        <ScopeProvider profile={SAMPLE_PROFILE} profiles={[SAMPLE_PROFILE]}>
          <RulesPage />
        </ScopeProvider>
      </LineColorProvider>,
    );

    const listEl = container.querySelector('[data-virtualized="true"]');
    expect(listEl).toBeTruthy();

    const mountedRows = container.querySelectorAll('li[id^="rule-"]');
    // Only a small viewport window (~25-50 rows) mounts out of 1,500 rules
    expect(mountedRows.length).toBeGreaterThanOrEqual(15);
    expect(mountedRows.length).toBeLessThanOrEqual(55);

    // WebMCP DataView still exposes off-screen rules (e.g. #1499) even though only a small DOM window mounts
    expect(container.querySelector('#rule-r-1499')).toBeNull();
    const agent = createAgent();
    const queried = await agent.query({ within: '规则列表', text: 'host-1499' });
    expect(Array.isArray(queried)).toBe(true);
    if (Array.isArray(queried)) {
      expect(queried[0]?.items?.some((item) => item.label.includes('host-1499.example.com'))).toBe(true);
    }

    cleanup();

    // Kill-switch disables virtualization when set to '1'
    window.localStorage.setItem('pm.disable-rules-virtualization', '1');
    setQueryData('p:p1:rule-book', { rules: makeRules(310), version: 5 });
    const unvirtualized = render(
      <LineColorProvider groupNames={['Proxy']}>
        <ScopeProvider profile={SAMPLE_PROFILE} profiles={[SAMPLE_PROFILE]}>
          <RulesPage />
        </ScopeProvider>
      </LineColorProvider>,
    );
    expect(unvirtualized.container.querySelector('[data-virtualized="true"]')).toBeNull();
    expect(unvirtualized.container.querySelectorAll('li[id^="rule-"]').length).toBe(310);
  });

  test('Overview uses /api/v1/profiles/[id]/workspace flowStats without calling /api/v1/rules', async () => {
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (url: string) => {
      requestedUrls.push(url);
      if (url.startsWith('/api/v1/profiles/p1/workspace')) {
        return new Response(
          JSON.stringify({
            data: {
              configVersion: 3,
              profile: SAMPLE_PROFILE,
              profiles: [SAMPLE_PROFILE],
              sourceLabels: { p1: '订阅 · Nebula' },
              dashboard: {
                hasBase: true,
                counts: { subscriptions: 1, anchors: 2, rules: 2500, ruleSets: 1, proxyGroups: 1 },
                groupTypeBreakdown: { select: 1 },
                chainCount: 0,
                deviceCounts: { total: 1, tailscale: 0 },
                subscriptionHealthSummary: [],
                recentEventSummaries: [],
                meta: { hasBase: true, buildId: 'b42', subscriptionUrl: 'https://example.com/sub' },
              },
              proxyGroups: [{ id: 'g1', name: 'Proxy', rank: 1, kind: 'manual', type: 'select', updated_at: 0 }],
              devices: [],
              ruleSummary: { total: 2500, active: 2450, disabled: 50, policies: { Proxy: 2450 }, anchors: {} },
              flowStats: {
                totalRules: 2500,
                enabledRules: 2450,
                disabledRules: 50,
                byPolicy: [{ policy: 'Proxy', count: 2450 }],
                byType: [{ type: 'DOMAIN-SUFFIX', count: 2450 }],
                left: [{ id: 'cat:domain', label: '域名' }],
                links: [{ from: 'cat:domain', to: 'Proxy', value: 2450 }],
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json', ETag: 'W/"workspace-v3-p1"' } },
        );
      }
      if (url.startsWith('/api/v1/preview/')) {
        return new Response(
          JSON.stringify({
            data: {
              rendered_at: Date.now(),
              content: '',
              build_id: 'b42',
              anchors_applied: [],
              unmatched_anchors: [],
              inlined_proxy_count: 12,
              proxy_group_count: 1,
              node_names: ['HK-01'],
              warnings: [],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.startsWith('/api/v1/subscriptions')) {
        return new Response(JSON.stringify({ data: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <LineColorProvider groupNames={['Proxy']}>
        <ScopeProvider profile={SAMPLE_PROFILE} profiles={[SAMPLE_PROFILE]}>
          <Overview />
        </ScopeProvider>
      </LineColorProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('2450')).toBeTruthy();
      expect(screen.getByText('50 条已停用')).toBeTruthy();
      expect(screen.getByText('订阅 · Nebula')).toBeTruthy();
    });

    // Overview NEVER calls /api/v1/rules (no 40-page rulebook download!)
    expect(requestedUrls.some((u) => u.startsWith('/api/v1/rules'))).toBe(false);
    expect(requestedUrls.some((u) => u.startsWith('/api/v1/profiles/p1/workspace'))).toBe(true);
  });

  test('ProfileSwitcher uses cached sourceLabels with 0 /subscriptions or /collections requests', () => {
    const fetchMock = vi.fn(async (url: string) => {
      throw new Error(`ProfileSwitcher should not fetch ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    setQueryData('profiles', [SAMPLE_PROFILE]);
    setQueryData('source-labels', { p1: '订阅 · Nebula' });

    render(<ProfileSwitcher />);
    expect(screen.getByText('订阅 · Nebula')).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('RouteTester deduplicates repeated rule-set fetches and evaluates keystrokes with cached parsed sets', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/v1/rule-sets/rs1') {
        return new Response(
          JSON.stringify({
            data: {
              id: 'rs1',
              name: 'ai-list',
              behavior: 'domain',
              content: 'payload:\n  - "+.openai.com"\n  - "+.anthropic.com"\n',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const rules = [
      makeRules(1)[0] && { ...makeRules(1)[0], id: 'r1', type: 'RULE-SET', value: 'ai-list', policy: 'AI' },
      { ...makeRules(1)[0], id: 'r2', type: 'RULE-SET', value: 'ai-list', policy: 'Proxy' },
    ] as Rule[];

    render(
      <LineColorProvider groupNames={['AI', 'Proxy']}>
        <RouteTester
          ordered={rules}
          ruleSets={[
            {
              id: 'rs1',
              name: 'ai-list',
              source: 'local',
              behavior: 'domain',
              format: 'yaml',
              referenced_in_base: false,
              updated_at: 0,
            } as never,
          ]}
          onReveal={vi.fn()}
          onClose={vi.fn()}
        />
      </LineColorProvider>,
    );

    const input = screen.getByLabelText('路由测试目标');
    fireEvent.change(input, { target: { value: 'chat.openai.com' } });

    await waitFor(() => {
      expect(screen.getByText('AI')).toBeTruthy();
    });
    // Even though 2 rules reference `ai-list`, it was fetched only ONCE
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Subsequent keystroke reuses cached rule-set with 0 additional fetches
    fireEvent.change(input, { target: { value: 'claude.anthropic.com' } });
    await waitFor(() => {
      expect(screen.getByText('claude.anthropic.com')).toBeTruthy();
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test('Streaming Markdown renders memoized blocks with single trailing caret', () => {
    const md = 'Paragraph one.\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\nStreaming tail';
    const { container } = render(<Markdown text={md} streaming />);
    expect(container.textContent).toContain('Paragraph one.');
    expect(container.textContent).toContain('const a = 1;');
    expect(container.textContent).toContain('const b = 2;');
    expect(container.textContent).toContain('Streaming tail');
    // Caret renders once, in the trailing streaming block
    const carets = container.querySelectorAll('span.bg-accent');
    expect(carets.length).toBe(1);
  });
});

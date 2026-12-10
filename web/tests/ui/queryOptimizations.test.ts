import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tailscaleServiceRouteKey } from '@/lib/tailscale/routeKey';

function installBrowser(adminKey: string | null, store = new Map<string, string>()) {
  if (adminKey) store.set('pm.admin-key', adminKey);
  const winListeners = new Map<string, Set<EventListener>>();
  const docListeners = new Map<string, Set<EventListener>>();
  const localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  };
  const win = {
    localStorage,
    addEventListener: (type: string, fn: EventListener) => {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: EventListener) => {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent: (ev: Event) => {
      for (const fn of winListeners.get(ev.type) ?? []) fn(ev);
      return true;
    },
  };
  const doc = {
    visibilityState: 'visible',
    addEventListener: (type: string, fn: EventListener) => {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: EventListener) => {
      docListeners.get(type)?.delete(fn);
    },
    dispatchEvent: (ev: Event) => {
      for (const fn of docListeners.get(ev.type) ?? []) fn(ev);
      return true;
    },
  };
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  vi.stubGlobal('navigator', { onLine: true });
  return { store, win, doc };
}

describe('frontend query/api/stability optimizations', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetModules();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('excludes full preview YAML from persistence while keeping preview-meta', async () => {
    installBrowser('k1');
    const q = await import('@/ui/data/query');
    expect(q.isPersistedKey('p:abc:preview')).toBe(false);
    expect(q.isPersistedKey('p:abc:preview-meta')).toBe(true);
  });

  it('preserves persisted SWR data in localStorage after a transient background revalidation error', async () => {
    const { store } = installBrowser('k1');
    const q = await import('@/ui/data/query');
    q.setQueryData('sources', [{ id: 's1' }]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(store.get('pm.query-cache.v1')).toContain('s1');

    await expect(
      q.fetchQuery('sources', async () => {
        throw new Error('503 temporary');
      }, true),
    ).rejects.toThrow('503 temporary');

    // Trigger another persist cycle and ensure cached data is still retained
    q.setQueryData('pools', [{ id: 'pool1' }]);
    await vi.advanceTimersByTimeAsync(1000);
    const saved = store.get('pm.query-cache.v1') ?? '';
    expect(saved).toContain('s1');
    expect(saved).toContain('pool1');
  });

  it('sends If-None-Match and reuses exact cached object identity on HTTP 304', async () => {
    installBrowser('k1');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers({ ETag: 'W/"v1-profiles"' }),
        text: async () => JSON.stringify({ data: [{ id: 'p1' }] }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 304,
        headers: new Headers({ ETag: 'W/"v1-profiles"' }),
        text: async () => '',
      });
    vi.stubGlobal('fetch', fetchMock);

    const { api } = await import('@/ui/data/api');
    const q = await import('@/ui/data/query');

    const first = await q.fetchQuery('profiles', () => api.get('/profiles'));
    expect(first).toEqual([{ id: 'p1' }]);

    const second = await q.fetchQuery('profiles', () => api.get('/profiles'), true);
    expect(second).toBe(first);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const secondHeaders = fetchMock.mock.calls[1][1].headers as Record<string, string>;
    expect(secondHeaders['If-None-Match']).toBe('W/"v1-profiles"');
  });

  it('respects delimiter matching and coalesces same-tick invalidations', async () => {
    installBrowser('k1');
    const q = await import('@/ui/data/query');

    await q.fetchQuery('p:1:groups', async () => ['g1']);
    await q.fetchQuery('p:10:groups', async () => ['g10']);

    // Use prefetchQuery to confirm p:10:groups stays fresh when invalidating p:1
    q.invalidate('p:1');
    const fetcher10 = vi.fn(async () => ['g10-new']);
    q.prefetchQuery('p:10:groups', fetcher10, 60_000);
    expect(fetcher10).not.toHaveBeenCalled();

    const fetcher1 = vi.fn(async () => ['g1-new']);
    q.prefetchQuery('p:1:groups', fetcher1, 60_000);
    expect(fetcher1).toHaveBeenCalledTimes(1);
  });

  it('evicts oldest unmounted cache entries beyond the bounded LRU cap', async () => {
    installBrowser('k1');
    const q = await import('@/ui/data/query');
    for (let i = 0; i < 110; i++) {
      q.setQueryData(`dynamic:${i}`, i);
      vi.advanceTimersByTime(10);
    }
    expect(q.getQueryData('dynamic:0')).toBeUndefined();
    expect(q.getQueryData('dynamic:109')).toBe(109);
  });

  it('retries transient GET 503 with backoff but never retries POST or /health', async () => {
    installBrowser('k1');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 503,
        headers: new Headers(),
        body: { cancel: vi.fn().mockResolvedValue(undefined) },
        text: async () => '',
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => JSON.stringify({ data: { ok: true } }),
      });
    vi.stubGlobal('fetch', fetchMock);

    const { api, request } = await import('@/ui/data/api');
    const getPromise = api.get<{ ok: boolean }>('/profiles');
    await vi.advanceTimersByTimeAsync(1000);
    await expect(getPromise).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // /health must NOT retry on 503 (503 carries the degraded health document)
    fetchMock.mockReset().mockResolvedValueOnce({
      ok: false,
      status: 503,
      headers: new Headers(),
      text: async () => JSON.stringify({ status: 'degraded', checks: { redis: { ok: false } } }),
    });
    await expect(request('/health')).rejects.toMatchObject({ status: 503 });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // POST must NOT retry on 503
    fetchMock.mockReset().mockResolvedValueOnce({
      ok: false,
      status: 503,
      headers: new Headers(),
      text: async () => JSON.stringify({ title: 'Unavailable' }),
    });
    await expect(api.post('/rules', {})).rejects.toMatchObject({ status: 503 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('resolves superseded confirmAction promises instead of hanging', async () => {
    installBrowser('k1');
    const { confirmAction } = await import('@/ui/primitives/feedback');
    const first = confirmAction({ title: 'First' });
    const second = confirmAction({ title: 'Second' });
    await expect(first).resolves.toBe(false);
    // Clean up second by superseding it too
    void confirmAction({ title: 'Third' });
    await expect(second).resolves.toBe(false);
  });

  it('cancels inline intentProps hover timers across re-renders', async () => {
    installBrowser('k1');
    const { intentProps } = await import('@/ui/shell/prefetch');
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      text: async () => JSON.stringify({ data: [] }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const firstRender = intentProps('/sources');
    firstRender.onPointerEnter();
    // Simulate a re-render creating a brand-new intentProps object before pointer leaves
    const secondRender = intentProps('/sources');
    secondRender.onPointerLeave();
    await vi.advanceTimersByTimeAsync(500);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('canonicalizes IPv6 and IPv4 Tailscale service route keys without Zod', () => {
    expect(tailscaleServiceRouteKey({ ip: '2001:DB8::1', port: 443 })).toBe('2001:db8::1#443');
    expect(tailscaleServiceRouteKey({ ip: '2001:0db8:0:0:0:0:0:1', port: 443 })).toBe('2001:db8::1#443');
    expect(tailscaleServiceRouteKey({ ip: '100.64.0.10', port: 8080 })).toBe('100.64.0.10#8080');
  });
});

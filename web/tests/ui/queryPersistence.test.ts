import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Minimal browser globals: query.ts hydrates from localStorage at import time. */
function installBrowser(adminKey: string | null, store = new Map<string, string>()) {
  if (adminKey) store.set('pm.admin-key', adminKey);
  const localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  };
  vi.stubGlobal('window', { localStorage, addEventListener: () => undefined, dispatchEvent: () => true });
  vi.stubGlobal('document', { addEventListener: () => undefined, visibilityState: 'visible' });
  return store;
}

async function loadQuery() {
  vi.resetModules();
  return import('@/ui/data/query');
}

describe('query cache persistence', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('keeps read models and skips editor documents', async () => {
    installBrowser('k1');
    const { isPersistedKey } = await loadQuery();
    for (const key of ['workspace-bootstrap', 'sources', 'p:abc:dashboard', 'p:abc:rule-book', 'history:ledger']) {
      expect(isPersistedKey(key), key).toBe(true);
    }
    for (const key of ['p:abc:base', 'source:1', 'pool:1', 'p:abc:device:9', 'assistant-config', 'p:abc:rules?q=x']) {
      expect(isPersistedKey(key), key).toBe(false);
    }
  });

  it('restores persisted data as stale after a reload, for the same admin key only', async () => {
    const store = installBrowser('k1');
    let q = await loadQuery();
    q.setQueryData('sources', [{ id: 's1' }]);
    q.setQueryData('p:abc:base', { yaml: 'x' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(store.get('pm.query-cache.v1')).toContain('s1');

    // reload, same key: list is back immediately, the editor document is not
    q = await loadQuery();
    expect(q.getQueryData('sources')).toEqual([{ id: 's1' }]);
    expect(q.getQueryData('p:abc:base')).toBeUndefined();

    // reload under another admin key: nothing leaks, the stale cache is dropped
    store.set('pm.admin-key', 'k2');
    q = await loadQuery();
    expect(q.getQueryData('sources')).toBeUndefined();
    expect(store.has('pm.query-cache.v1')).toBe(false);
  });

  it('forgets everything on logout', async () => {
    const store = installBrowser('k1');
    const q = await loadQuery();
    q.setQueryData('profiles', [{ id: 'p' }]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(store.has('pm.query-cache.v1')).toBe(true);
    q.clearQueries();
    expect(store.has('pm.query-cache.v1')).toBe(false);
  });

  it('persists etags across reload and sends If-None-Match -> 304 on first revalidation', async () => {
    const store = installBrowser('k1');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers({ ETag: 'W/"persisted-v1"' }),
        text: async () => JSON.stringify({ data: [{ id: 's1', name: 'sub-a' }] }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 304,
        headers: new Headers({ ETag: 'W/"persisted-v1"' }),
        text: async () => '',
      });
    vi.stubGlobal('fetch', fetchMock);

    // Session 1: fetch with ETag and wait for debounced persistence
    let q = await loadQuery();
    let { api } = await import('@/ui/data/api');
    const first = await q.fetchQuery('sources', () => api.get('/subscriptions'));
    expect(first).toEqual([{ id: 's1', name: 'sub-a' }]);
    await vi.advanceTimersByTimeAsync(1000);

    const raw = store.get('pm.query-cache.v1');
    expect(raw).toBeTruthy();
    const parsed = JSON.parse(raw!) as { entries: Record<string, unknown>; etags?: Record<string, string> };
    expect(parsed.etags?.sources).toBe('W/"persisted-v1"');

    // Session 2 (reload): data + etag are synchronously hydrated; revalidation sends If-None-Match -> 304
    q = await loadQuery();
    ({ api } = await import('@/ui/data/api'));
    const hydrated = q.getQueryData('sources');
    expect(hydrated).toEqual([{ id: 's1', name: 'sub-a' }]);

    const revalidated = await q.fetchQuery('sources', () => api.get('/subscriptions'));
    expect(revalidated).toBe(hydrated);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const secondHeaders = fetchMock.mock.calls[1][1].headers as Record<string, string>;
    expect(secondHeaders['If-None-Match']).toBe('W/"persisted-v1"');
  });

  it('hydrates legacy localStorage cache entries without etags cleanly', async () => {
    const store = installBrowser('k1');
    // Seed a cache first to capture the valid owner hash, then rewrite without `etags`
    let q = await loadQuery();
    q.setQueryData('sources', [{ id: 'legacy-1' }]);
    await vi.advanceTimersByTimeAsync(1000);
    const saved = JSON.parse(store.get('pm.query-cache.v1')!) as {
      owner: string;
      savedAt: number;
      entries: Record<string, unknown>;
    };
    store.set(
      'pm.query-cache.v1',
      JSON.stringify({ owner: saved.owner, savedAt: saved.savedAt, entries: { sources: [{ id: 'legacy-1' }] } }),
    );

    const fetchMock = vi.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: new Headers({ ETag: 'W/"fresh-v2"' }),
      text: async () => JSON.stringify({ data: [{ id: 'legacy-1' }, { id: 'new-2' }] }),
    });
    vi.stubGlobal('fetch', fetchMock);

    q = await loadQuery();
    const { api } = await import('@/ui/data/api');
    expect(q.getQueryData('sources')).toEqual([{ id: 'legacy-1' }]);

    const refreshed = await q.fetchQuery('sources', () => api.get('/subscriptions'));
    expect(refreshed).toEqual([{ id: 'legacy-1' }, { id: 'new-2' }]);
    const headers = fetchMock.mock.calls[0][1].headers as Record<string, string>;
    expect(headers['If-None-Match']).toBeUndefined();
  });

  it('clears cached etag when setQueryData overwrites entry locally', async () => {
    installBrowser('k1');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers({ ETag: 'W/"v1"' }),
        text: async () => JSON.stringify({ data: [{ id: 's1' }] }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers({ ETag: 'W/"v2"' }),
        text: async () => JSON.stringify({ data: [{ id: 's1' }, { id: 's2' }] }),
      });
    vi.stubGlobal('fetch', fetchMock);

    const q = await loadQuery();
    const { api } = await import('@/ui/data/api');
    await q.fetchQuery('sources', () => api.get('/subscriptions'));
    q.setQueryData('sources', [{ id: 's1' }, { id: 'optimistic' }]);

    await q.fetchQuery('sources', () => api.get('/subscriptions'), true);
    const secondHeaders = fetchMock.mock.calls[1][1].headers as Record<string, string>;
    expect(secondHeaders['If-None-Match']).toBeUndefined();
  });
});

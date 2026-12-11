import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  backendAnchors,
  backendCreateRule,
  backendListRulesByAnchor,
  backendPolicies,
  backendProfiles,
  clearBackendCapabilityCache,
} from '../../../extension/lib/backend';
import { clashDelay } from '../../../extension/lib/clash';
import {
  buildCoveringRuleIndex,
  findCoveringRule,
} from '../../../extension/lib/covering-rules';
import {
  DomainTracker,
  runWithConcurrency,
  type SessionStorageLike,
} from '../../../extension/lib/domain-tracker';
import type { BackendRule } from '../../../extension/lib/messages';
import {
  DEFAULT_SETTINGS,
  parseSettings,
  settingsEqual,
  type Settings,
} from '../../../extension/lib/settings';

const PROFILE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SETTINGS: Settings = {
  ...DEFAULT_SETTINGS,
  backendUrl: 'https://pm.test',
  adminKey: 'test-key',
  profileId: PROFILE_ID,
  profileName: 'default',
  clashUrl: 'http://127.0.0.1:9090',
};

function makeMemoryStorage(): SessionStorageLike & { data: Record<string, unknown> } {
  const data: Record<string, unknown> = {};
  return {
    data,
    async get(keys?: string | string[] | null) {
      if (keys == null) {
        return structuredClone(data);
      }
      if (Array.isArray(keys)) {
        const out: Record<string, unknown> = {};
        for (const k of keys) {
          if (k in data) out[k] = structuredClone(data[k]);
        }
        return out;
      }
      return keys in data ? { [keys]: structuredClone(data[keys]) } : {};
    },
    async set(items: Record<string, unknown>) {
      for (const [k, v] of Object.entries(items)) {
        data[k] = structuredClone(v);
      }
    },
    async remove(keys: string | string[]) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) {
        delete data[k];
      }
    },
  };
}

afterEach(() => {
  clearBackendCapabilityCache();
  vi.unstubAllGlobals();
});

describe('backend /meta deduplication, ETag 304 and downgrade safety', () => {
  it('deduplicates concurrent /meta calls and reuses per-session capability without persisting it', async () => {
    const localStorage = makeMemoryStorage();
    vi.stubGlobal('chrome', { storage: { local: localStorage } });

    const seen: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        seen.push(url);
        if (url.endsWith('/api/v1/meta')) {
          return Response.json({ data: { capabilities: { profileIdScope: true } } });
        }
        if (url.includes('/api/v1/policies')) {
          return Response.json({ data: ['HK', 'JP'] }, { headers: { ETag: 'W/"v1-pol"' } });
        }
        if (url.includes('/api/v1/anchors')) {
          return Response.json({ data: ['manual'] }, { headers: { ETag: 'W/"v1-anc"' } });
        }
        return Response.json({ data: [{ id: PROFILE_ID, name: 'default' }] });
      }),
    );

    const [policies, anchors] = await Promise.all([
      backendPolicies(SETTINGS),
      backendAnchors(SETTINGS),
    ]);
    await backendProfiles(SETTINGS);

    expect(policies).toEqual(['HK', 'JP']);
    expect(anchors).toEqual(['manual']);
    // Only ONE /api/v1/meta call across parallel policies+anchors + subsequent profiles!
    expect(seen.filter((u) => u.endsWith('/api/v1/meta'))).toHaveLength(1);
    // Capabilities must NEVER be persisted into chrome.storage.local.
    expect(JSON.stringify(localStorage.data)).not.toContain('profileIdScope');
  });

  it('sends If-None-Match, reuses cached body on 304, and invalidates rule cache on write', async () => {
    const localStorage = makeMemoryStorage();
    vi.stubGlobal('chrome', { storage: { local: localStorage } });

    const ifNoneMatchHeaders: Array<string | null> = [];
    let rulesHits = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        if (url.endsWith('/api/v1/meta')) {
          return Response.json({ data: { capabilities: { profileIdScope: true } } });
        }
        if (url.includes('/api/v1/rules') && (!init?.method || init.method === 'GET')) {
          rulesHits += 1;
          ifNoneMatchHeaders.push(headers.get('if-none-match'));
          if (headers.get('if-none-match') === 'W/"v10-rules"') {
            return new Response(null, { status: 304 });
          }
          return Response.json(
            {
              data: [
                {
                  id: 'r1',
                  anchor: 'manual',
                  type: 'DOMAIN-SUFFIX',
                  value: 'example.com',
                  policy: 'HK',
                },
              ],
              meta: { total: 1, configVersion: 10 },
            },
            { headers: { ETag: 'W/"v10-rules"' } },
          );
        }
        if (url.includes('/api/v1/rules') && init?.method === 'POST') {
          return Response.json({ data: { id: 'r2' } }, { status: 201 });
        }
        return Response.json({ data: [] });
      }),
    );

    const first = await backendListRulesByAnchor(SETTINGS, 'manual');
    const second = await backendListRulesByAnchor(SETTINGS, 'manual');
    expect(first).toEqual(second);
    expect(ifNoneMatchHeaders).toEqual([null, 'W/"v10-rules"']);

    await backendCreateRule(SETTINGS, {
      anchor: 'manual',
      type: 'DOMAIN',
      value: 'api.example.com',
      policy: 'JP',
      source: 'speedtest',
    });

    await backendListRulesByAnchor(SETTINGS, 'manual');
    // After write, cached ETag for /api/v1/rules was invalidated.
    expect(rulesHits).toBe(3);
    expect(ifNoneMatchHeaders[2]).toBeNull();
  });

  it('retries transient GET 503 with bounded backoff without retrying POST', async () => {
    let getAttempts = 0;
    let postAttempts = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith('/api/v1/meta')) {
          return Response.json({ data: { capabilities: { profileIdScope: true } } });
        }
        if (init?.method === 'POST') {
          postAttempts += 1;
          return Response.json({ detail: 'upstream busy' }, { status: 503 });
        }
        getAttempts += 1;
        if (getAttempts === 1) return new Response('unavailable', { status: 503 });
        return Response.json({ data: ['manual'] });
      }),
    );

    await expect(backendAnchors(SETTINGS)).resolves.toEqual(['manual']);
    expect(getAttempts).toBe(2);

    await expect(
      backendCreateRule(SETTINGS, {
        anchor: 'manual',
        type: 'DOMAIN',
        value: 'a.test',
        policy: 'DIRECT',
        source: 'manual',
      }),
    ).rejects.toThrow('upstream busy');
    expect(postAttempts).toBe(1);
  });
});

describe('DomainTracker MV3 session persistence, caps & O(1) dedup', () => {
  it('survives SW restart via session storage and deduplicates origin+pathname', async () => {
    const storage = makeMemoryStorage();
    const tracker1 = new DomainTracker({ storage, debounceMs: 0 });
    tracker1.recordRequest(7, 'https://api.example.com/v1/items?token=A');
    tracker1.recordRequest(7, 'https://api.example.com/v1/items?token=B');
    tracker1.recordRequest(7, 'https://cdn.example.com/app.js');
    tracker1.recordRequest(7, 'chrome://extensions');
    await tracker1.flush();

    // Simulate MV3 SW restart with a fresh DomainTracker instance.
    const tracker2 = new DomainTracker({ storage, debounceMs: 0 });
    expect(await tracker2.listDomains(7)).toEqual(['api.example.com', 'cdn.example.com']);
    expect(await tracker2.listUrlsForDomain(7, 'api.example.com')).toEqual([
      'https://api.example.com/v1/items?token=A',
    ]);

    tracker2.clearTab(7);
    await tracker2.flush();
    const tracker3 = new DomainTracker({ storage, debounceMs: 0 });
    expect(await tracker3.listDomains(7)).toEqual([]);
  });

  it('enforces maxTabs, maxHostsPerTab, and maxUrlsPerHost bounds', async () => {
    const tracker = new DomainTracker({
      maxTabs: 2,
      maxHostsPerTab: 3,
      maxUrlsPerHost: 2,
    });
    tracker.recordRequest(1, 'https://a.test/1');
    tracker.recordRequest(2, 'https://b.test/1');
    tracker.recordRequest(3, 'https://c.test/1'); // evicts tab 1
    expect(await tracker.listDomains(1)).toEqual([]);
    expect(await tracker.listDomains(2)).toEqual(['b.test']);

    tracker.recordRequest(3, 'https://c.test/2');
    tracker.recordRequest(3, 'https://c.test/3'); // evicts /1
    expect(await tracker.listUrlsForDomain(3, 'c.test')).toEqual([
      'https://c.test/2',
      'https://c.test/3',
    ]);

    tracker.recordRequest(3, 'https://d.test/1');
    tracker.recordRequest(3, 'https://e.test/1');
    tracker.recordRequest(3, 'https://f.test/1'); // over maxHostsPerTab=3
    expect(await tracker.listDomains(3)).toEqual(['c.test', 'd.test', 'e.test']);
  });

  it('does not resurrect a tab cleared before cold-start hydration finishes', async () => {
    const storage = makeMemoryStorage();
    const initial = new DomainTracker({ storage, debounceMs: 0 });
    initial.recordRequest(9, 'https://old.example.com/');
    await initial.flush();

    const restarted = new DomainTracker({ storage, debounceMs: 0 });
    restarted.clearTab(9);
    expect(await restarted.listDomains(9)).toEqual([]);
  });
});

describe('runWithConcurrency', () => {
  it('bounds active workers while preserving input order', async () => {
    let active = 0;
    let maxActive = 0;
    const inputs = Array.from({ length: 10 }, (_, i) => i);
    const out = await runWithConcurrency(inputs, 4, async (n) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, (10 - n) * 2));
      active -= 1;
      return n * 10;
    });
    expect(maxActive).toBeLessThanOrEqual(4);
    expect(maxActive).toBeGreaterThan(1);
    expect(out).toEqual(inputs.map((n) => n * 10));
  });
});

describe('CoveringRuleIndex equivalence with linear scan', () => {
  function linearFind(
    value: string,
    type: 'DOMAIN' | 'DOMAIN-SUFFIX',
    existing: BackendRule[],
  ): BackendRule | null {
    for (const r of existing) {
      if (r.type === type && r.value === value) return r;
      if (r.type === 'DOMAIN-SUFFIX') {
        if (r.value === value) return r;
        if (value.endsWith(`.${r.value}`)) return r;
      }
    }
    return null;
  }

  it('matches linear precedence across suffix shadowing, exact rules, and non-matches', () => {
    const rules: BackendRule[] = [
      { id: '1', anchor: 'manual', type: 'DOMAIN-SUFFIX', value: 'youtube.com', policy: 'US' },
      { id: '2', anchor: 'manual', type: 'DOMAIN', value: 'm.youtube.com', policy: 'HK' },
      { id: '3', anchor: 'manual', type: 'DOMAIN', value: 'api.github.com', policy: 'JP' },
      { id: '4', anchor: 'manual', type: 'DOMAIN-SUFFIX', value: 'github.com', policy: 'SG' },
      { id: '5', anchor: 'manual', type: 'IP-CIDR', value: '1.1.1.1/32', policy: 'DIRECT' },
    ];
    const index = buildCoveringRuleIndex(rules);
    const probes: Array<[string, 'DOMAIN' | 'DOMAIN-SUFFIX']> = [
      ['m.youtube.com', 'DOMAIN'],
      ['m.youtube.com', 'DOMAIN-SUFFIX'],
      ['youtube.com', 'DOMAIN'],
      ['api.github.com', 'DOMAIN'],
      ['api.github.com', 'DOMAIN-SUFFIX'],
      ['a.b.c.github.com', 'DOMAIN-SUFFIX'],
      ['notyoutube.com', 'DOMAIN-SUFFIX'],
      ['example.org', 'DOMAIN'],
    ];
    for (const [domain, type] of probes) {
      expect(findCoveringRule(domain, type, index)).toEqual(linearFind(domain, type, rules));
    }
  });
});

describe('zero-dep settings validator and clashDelay timeout handling', () => {
  it('validates settings without zod and compares equality accurately', () => {
    expect(parseSettings(SETTINGS)).toEqual(SETTINGS);
    expect(parseSettings({ ...SETTINGS, backendUrl: 'not-a-url' })).toBeNull();
    expect(parseSettings({ ...SETTINGS, profileId: 'not-a-uuid' })).toBeNull();
    expect(parseSettings({ ...SETTINGS, speedtestTimeoutMs: 0 })).toBeNull();
    expect(settingsEqual(SETTINGS, { ...SETTINGS })).toBe(true);
    expect(settingsEqual(SETTINGS, { ...SETTINGS, candidateGroups: ['HK'] })).toBe(false);
  });

  it('treats AbortError/TimeoutError in clashDelay as null unreachable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        expect(init?.signal).toBeDefined();
        const err = new Error('timed out');
        err.name = 'TimeoutError';
        throw err;
      }),
    );
    await expect(clashDelay(SETTINGS, 'HK', 'https://example.com/', 1000)).resolves.toBeNull();
  });
});

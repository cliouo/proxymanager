import { describe, expect, it, vi } from 'vitest';
import { parseDocument } from 'yaml';
import { buildDeviceConfig } from '@/lib/engine/devicePatch';
import { parseBaseDocument } from '@/lib/engine/parser';
import { renderBase } from '@/lib/engine/renderer';
import { validateFinalRenderedConfig } from '@/lib/engine/resolve';
import { ConfigValidationError } from '@/lib/config/errors';

const SHARED_YAML = [
  'mixed-port: 7890',
  'mode: rule',
  'dns:',
  '  enable: true',
  '  nameserver:',
  '    - 1.1.1.1',
  'proxies:',
  '  - name: hk-1',
  '    type: ss',
  '    server: hk1.example.com',
  '    port: 443',
  '    cipher: aes-128-gcm',
  '    password: secret',
  'proxy-groups:',
  '  - name: Proxy',
  '    type: select',
  '    include-all-proxies: true',
  '    empty-fallback: REJECT',
  'rules:',
  '  - MATCH,Proxy',
  '',
].join('\n');

describe('devicePatch sharedDoc cloning & merged validation invariants', () => {
  it('produces byte-identical output with and without pre-parsed sharedDoc', () => {
    const sharedDoc = parseDocument(SHARED_YAML);
    const patch = { dns: { enable: false, ipv6: false }, 'mixed-port': 7891 };
    const direct = buildDeviceConfig(SHARED_YAML, patch, 'macbook');
    const viaDoc = buildDeviceConfig(SHARED_YAML, patch, 'macbook', undefined, { sharedDoc });
    expect(viaDoc).toBe(direct);
    // Repeated use of the same sharedDoc must not mutate it across devices.
    const secondDevice = buildDeviceConfig(
      SHARED_YAML,
      { 'mixed-port': 7892 },
      'iphone',
      undefined,
      { sharedDoc },
    );
    expect(secondDevice).toContain('mixed-port: 7892');
    expect(secondDevice).toContain('enable: true');
  });

  it('resolves YAML aliases inside patched top-level mappings via node.toJS(doc)', () => {
    const aliasedYaml = [
      'x-dns-defaults: &dns_defaults',
      '  enable: true',
      '  ipv6: false',
      'dns: *dns_defaults',
      'proxies:',
      '  - name: hk-1',
      '    type: ss',
      '    server: hk1.example.com',
      '    port: 443',
      '    cipher: aes-128-gcm',
      '    password: secret',
      'proxy-groups:',
      '  - name: Proxy',
      '    type: select',
      '    proxies:',
      '      - hk-1',
      'rules:',
      '  - MATCH,Proxy',
      '',
    ].join('\n');
    const out = buildDeviceConfig(aliasedYaml, { dns: { ipv6: true } }, 'macbook');
    expect(out).toContain('enable: true');
    expect(out).toContain('ipv6: true');
  });

  it('preserves exact structure-error issue.code and path when merging parseBaseDocument', () => {
    const brokenShared = SHARED_YAML.replace('mode: rule', 'mode: rule\n<<: {}');
    let caught: ConfigValidationError | undefined;
    try {
      buildDeviceConfig(brokenShared, {}, 'macbook');
    } catch (err) {
      if (err instanceof ConfigValidationError) caught = err;
    }
    expect(caught).toBeInstanceOf(ConfigValidationError);
    expect(caught?.issue.code).toBe('base_merge_unsupported');
    expect(caught?.issue.path).toBe('$');
  });
});

describe('validateFinalRenderedConfig hoisted DAG & pre-parsed doc parity', () => {
  it('still rejects a dynamic include-all-proxies cycle through dialer-proxy', () => {
    const cyclicYaml = [
      'proxies:',
      '  - name: relay-1',
      '    type: ss',
      '    server: r1.example.com',
      '    port: 443',
      '    cipher: aes-128-gcm',
      '    password: secret',
      '    dialer-proxy: Pool',
      'proxy-groups:',
      '  - name: Pool',
      '    type: select',
      '    include-all-proxies: true',
      '    empty-fallback: REJECT',
      'rules:',
      '  - MATCH,Pool',
      '',
    ].join('\n');
    const doc = parseBaseDocument(cyclicYaml);
    expect(() => validateFinalRenderedConfig(cyclicYaml, doc)).toThrow(/cycle/i);
  });

  it('allows dynamic include-all-proxies when dialer-proxy proxy is anchored-excluded', () => {
    const acyclicYaml = [
      'proxies:',
      '  - name: exit-1',
      '    type: ss',
      '    server: e1.example.com',
      '    port: 443',
      '    cipher: aes-128-gcm',
      '    password: secret',
      '  - name: relay-1',
      '    type: ss',
      '    server: r1.example.com',
      '    port: 443',
      '    cipher: aes-128-gcm',
      '    password: secret',
      '    dialer-proxy: Pool',
      'proxy-groups:',
      '  - name: Pool',
      '    type: select',
      '    include-all-proxies: true',
      '    exclude-filter: "^relay-1$"',
      '    empty-fallback: REJECT',
      'rules:',
      '  - MATCH,Pool',
      '',
    ].join('\n');
    const doc = parseBaseDocument(acyclicYaml);
    expect(() => validateFinalRenderedConfig(acyclicYaml, doc)).not.toThrow();
  });

  it('renderBase with pre-computed baseRuleSetRefs matches fallback output byte-for-byte', () => {
    const base = [
      'dns:',
      '  nameserver-policy:',
      '    "rule-set:cn": 223.5.5.5',
      '# === RULE-PROVIDERS ===',
      'rules:',
      '  # === ANCHOR: main ===',
      '  - MATCH,DIRECT',
    ].join('\n');
    const providers = [
      {
        id: 'rs-1',
        name: 'cn',
        source: 'remote' as const,
        behavior: 'domain' as const,
        format: 'yaml' as const,
        content: '',
        url: 'https://example.com/cn.yaml',
        interval: 86400,
        token_version: 1,
        updated_at: 1,
      },
    ];
    const fallback = renderBase(base, [], { providers });
    const fast = renderBase(base, [], { providers, baseRuleSetRefs: new Set(['cn']) });
    expect(fast).toEqual(fallback);
  });
});

describe('subscriptionFetcher singleflight isolation', () => {
  it('coalesces concurrent serving fetches but never coalesces writeCache:false or noCache:true', async () => {
    const getFetchCacheMock = vi.fn().mockResolvedValue(null);
    const setFetchCacheMock = vi.fn().mockResolvedValue(undefined);
    const recordHealthMock = vi.fn().mockResolvedValue(undefined);

    vi.resetModules();
    vi.doMock('@/lib/repos/fetchCacheRepo', async () => {
      const actual = await vi.importActual<typeof import('@/lib/repos/fetchCacheRepo')>(
        '@/lib/repos/fetchCacheRepo',
      );
      return {
        ...actual,
        getFetchCache: getFetchCacheMock,
        setFetchCache: setFetchCacheMock,
      };
    });
    vi.doMock('@/lib/repos/subscriptionFetchHealthRepo', async () => {
      const actual = await vi.importActual<
        typeof import('@/lib/repos/subscriptionFetchHealthRepo')
      >('@/lib/repos/subscriptionFetchHealthRepo');
      return {
        ...actual,
        recordSubscriptionFetchHealth: recordHealthMock,
      };
    });

    const yamlBody =
      'proxies:\n  - name: hk-1\n    type: ss\n    server: hk.example.com\n    port: 443\n    cipher: aes-128-gcm\n    password: secret\n';
    let fetchCalls = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => {
      fetchCalls += 1;
      await new Promise((r) => setTimeout(r, 25));
      return new Response(yamlBody, { status: 200 });
    }) as typeof fetch;

    try {
      const { resolveSubscriptionProxies } = await import('@/lib/services/subscriptionFetcher');
      const sub = {
        id: 'sub-sf',
        name: 'sf-sub',
        enabled: true,
        kind: 'remote' as const,
        url: 'https://sf-test.example.com/sub',
        ttl_ms: 60_000,
        tags: [],
        operators: [],
        token_version: 1,
        created_at: 1,
        updated_at: 1,
      };

      // 4 concurrent serving fetches → 1 upstream fetch & 1 cache write
      const results = await Promise.all([
        resolveSubscriptionProxies(sub, { writeCache: true, recordHealth: false }),
        resolveSubscriptionProxies(sub, { writeCache: true, recordHealth: false }),
        resolveSubscriptionProxies(sub, { writeCache: true, recordHealth: false }),
        resolveSubscriptionProxies(sub, { writeCache: true, recordHealth: false }),
      ]);
      expect(fetchCalls).toBe(1);
      expect(setFetchCacheMock).toHaveBeenCalledTimes(1);
      for (const r of results) expect(r.proxyCount).toBe(1);

      // Preflight (writeCache: false) must NOT join serving singleflight or write cache
      fetchCalls = 0;
      setFetchCacheMock.mockClear();
      await Promise.all([
        resolveSubscriptionProxies(sub, { writeCache: true, recordHealth: false }),
        resolveSubscriptionProxies(sub, { writeCache: false, recordHealth: false }),
      ]);
      expect(fetchCalls).toBe(2);
      expect(setFetchCacheMock).toHaveBeenCalledTimes(1);

      // noCache: true must NOT join serving singleflight
      fetchCalls = 0;
      setFetchCacheMock.mockClear();
      await Promise.all([
        resolveSubscriptionProxies(sub, { writeCache: true, recordHealth: false }),
        resolveSubscriptionProxies(sub, { noCache: true, writeCache: true, recordHealth: false }),
      ]);
      expect(fetchCalls).toBe(2);
    } finally {
      globalThis.fetch = origFetch;
      vi.doUnmock('@/lib/repos/fetchCacheRepo');
      vi.doUnmock('@/lib/repos/subscriptionFetchHealthRepo');
    }
  });
});

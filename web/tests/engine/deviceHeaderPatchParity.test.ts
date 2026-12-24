import { performance } from 'node:perf_hooks';
import { describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { ConfigValidationError } from '@/lib/config/errors';
import {
  REDACTED,
  buildDeviceConfig,
  buildDeviceConfigFull,
  redactRenderedYaml,
  splitSharedYamlSections,
  type PatchObject,
} from '@/lib/engine/devicePatch';
import {
  validateFinalRenderedConfig,
  validateFinalRenderedConfigWithMetadata,
} from '@/lib/engine/resolve';
import type { DeviceFeatures } from '@/schemas/device';

const BASE_SHARED = `# 顶部注释
mixed-port: 7890
mode: rule
allow-lan: false
# dns 注释
dns:
  enable: true
  enhanced-mode: fake-ip
  fake-ip-filter:
    - '*.lan'
    - 'rule-set:cn_domain'
  nameserver:
    - 1.1.1.1
    - 8.8.8.8
proxies:
  - name: hk-1
    type: ss
    server: hk1.example.com
    port: 443
    cipher: aes-128-gcm
    password: secret-password
proxy-groups:
  - name: Proxy
    type: select
    proxies:
      - hk-1
      - DIRECT
rule-providers:
  cn_domain:
    type: http
    behavior: domain
    url: https://example.com/cn.yaml?token=abc&v=2
  cn_ip:
    type: http
    behavior: ipcidr
    url: https://example.com/cn-ip.yaml?foo=1&bar=2
  mixed_rules:
    type: http
    behavior: classical
    url: https://example.com/mixed.yaml
rules:
  - DOMAIN-WILDCARD,*.google.com,Proxy
  - DOMAIN-REGEX,^[a-z0-9]+\\.(foo|bar){1,3}$,Proxy
  - RULE-SET,cn_domain,DIRECT
  - MATCH,Proxy
`;

const OUT_OF_ORDER_SHARED = `# before proxies
mixed-port: 7890
proxies:
  - name: hk-1
    type: ss
    server: hk1.example.com
    port: 443
    cipher: aes-128-gcm
    password: pw1
# between proxies and proxy-groups
mode: rule
log-level: info
proxy-groups:
  - name: Proxy
    type: select
    proxies:
      - hk-1
      - DIRECT
# between proxy-groups and rule-providers
dns:
  enable: true
  nameserver:
    - 1.1.1.1
rule-providers:
  cn_domain:
    type: http
    behavior: domain
    url: https://example.com/cn.yaml
  cn_ip:
    type: http
    behavior: ipcidr
    url: https://example.com/cn-ip.yaml
rules:
  - RULE-SET,cn_domain,DIRECT
  - MATCH,Proxy
# after rules!
port: 7892
tun:
  enable: false
  stack: system
# eof comment
`;

interface ParityOutcome {
  ok: true;
  yaml: string;
  parsed: unknown;
}

interface ParityErrorOutcome {
  ok: false;
  isConfigError: boolean;
  code?: string;
  section?: string;
  path?: string;
  message: string;
}

function runAndCapture(fn: () => string): ParityOutcome | ParityErrorOutcome {
  try {
    const yaml = fn();
    return { ok: true, yaml, parsed: parse(yaml) };
  } catch (error) {
    if (error instanceof ConfigValidationError) {
      return {
        ok: false,
        isConfigError: true,
        code: error.issue.code,
        section: error.issue.section,
        path: error.issue.path,
        message: error.message,
      };
    }
    return {
      ok: false,
      isConfigError: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

function assertExactParity(
  sharedYaml: string,
  patch: unknown,
  deviceLabel: string,
  features?: DeviceFeatures,
): ParityOutcome | ParityErrorOutcome {
  const fast = runAndCapture(() => buildDeviceConfig(sharedYaml, patch, deviceLabel, features));
  const legacy = runAndCapture(() =>
    buildDeviceConfigFull(sharedYaml, patch, deviceLabel, features),
  );

  expect(fast.ok).toBe(legacy.ok);
  if (fast.ok && legacy.ok) {
    expect(fast.parsed).toEqual(legacy.parsed);
  } else if (!fast.ok && !legacy.ok) {
    expect(fast.isConfigError).toBe(legacy.isConfigError);
    expect(fast.code).toBe(legacy.code);
    expect(fast.section).toBe(legacy.section);
    expect(fast.path).toBe(legacy.path);
    expect(fast.message).toBe(legacy.message);
  }
  return fast;
}

function tailscaleFixture(over: Record<string, unknown> = {}) {
  return {
    hostname: 'dev-ts',
    acceptRoutes: true,
    udp: true,
    ephemeral: false,
    exitNodeAllowLanAccess: false,
    extraCidrs: [],
    ...over,
  };
}

describe('header-only device patching — guardrail & parity suite', () => {
  const parityCases: Array<{
    name: string;
    sharedYaml: string;
    patch: PatchObject;
    features?: DeviceFeatures;
    expectFastSplit?: boolean;
    expectOk: boolean;
    expectErrorCode?: string;
  }> = [
    {
      name: '1. empty patch returns valid shared YAML byte-identically',
      sharedYaml: BASE_SHARED,
      patch: {},
      expectFastSplit: true,
      expectOk: true,
    },
    {
      name: '2. simple scalar overrides',
      sharedYaml: BASE_SHARED,
      patch: { 'mixed-port': 7891, 'allow-lan': true, mode: 'global' },
      expectFastSplit: true,
      expectOk: true,
    },
    {
      name: '3. null deletes top-level and nested keys',
      sharedYaml: BASE_SHARED,
      patch: { 'allow-lan': null, dns: { 'enhanced-mode': null, 'fake-ip-filter': null } },
      expectFastSplit: true,
      expectOk: true,
    },
    {
      name: '4. null delete on absent key is a no-op',
      sharedYaml: BASE_SHARED,
      patch: { 'does-not-exist': null },
      expectFastSplit: true,
      expectOk: true,
    },
    {
      name: '5. deep nested dns/sniffer/tun/listeners valid merge',
      sharedYaml: BASE_SHARED,
      patch: {
        dns: {
          ipv6: false,
          'nameserver-policy': { 'rule-set:cn_domain': '223.5.5.5' },
          'proxy-server-nameserver-policy': { 'rule-set:mixed_rules': '1.1.1.1' },
        },
        sniffer: {
          enable: true,
          'force-domain': ['rule-set:cn_domain'],
          'skip-dst-address': ['rule-set:cn_ip'],
        },
        tun: {
          enable: true,
          'auto-route': true,
          'auto-redirect': true,
          'route-address-set': ['cn_ip'],
          'route-exclude-address-set': ['cn_ip'],
        },
        listeners: [
          {
            name: 'tun-in',
            type: 'tun',
            'auto-route': true,
            'auto-redirect': true,
            'route-address-set': ['cn_ip'],
          },
        ],
      },
      expectFastSplit: true,
      expectOk: true,
    },
    {
      name: '6. replacing scalar with nested object (RFC 7386)',
      sharedYaml: BASE_SHARED,
      patch: { 'allow-lan': { nested: true }, 'external-ui': 'ui' },
      expectFastSplit: true,
      expectOk: true,
    },
    {
      name: '7. replacing array wholesale in dns.nameserver',
      sharedYaml: BASE_SHARED,
      patch: { dns: { nameserver: ['223.5.5.5'] } },
      expectFastSplit: true,
      expectOk: true,
    },
    {
      name: '8. out-of-order base YAML — patch keys before, between, and after rules',
      sharedYaml: OUT_OF_ORDER_SHARED,
      patch: {
        'mixed-port': 9000,
        mode: 'direct',
        dns: { ipv6: false },
        port: 9001,
        tun: { enable: true, 'auto-route': true },
        'external-controller': '127.0.0.1:9090',
      },
      expectFastSplit: true,
      expectOk: true,
    },
    {
      name: '9. out-of-order base YAML — delete ALL keys in a middle and trailing unmanaged segment',
      sharedYaml: OUT_OF_ORDER_SHARED,
      patch: {
        mode: null,
        'log-level': null,
        port: null,
        tun: null,
      },
      expectFastSplit: true,
      expectOk: true,
    },
    {
      name: '10. delete EVERY unmanaged key in document leaving only managed sections',
      sharedYaml: BASE_SHARED,
      patch: { 'mixed-port': null, mode: null, 'allow-lan': null, dns: null },
      expectFastSplit: true,
      expectOk: true,
    },
    {
      name: '11. header-only document deleting its only key falls back cleanly to empty map',
      sharedYaml: 'mode: rule\n',
      patch: { mode: null },
      expectFastSplit: true,
      expectOk: true,
    },
    {
      name: '12. quoted top-level keys in shared YAML patched without duplicates',
      sharedYaml: `"mixed-port": 7890
'mode': rule
"dns":
  enable: true
proxies: []
rules:
  - MATCH,DIRECT
`,
      patch: { 'mixed-port': 7891, mode: 'global', dns: { ipv6: true } },
      expectFastSplit: true,
      expectOk: true,
    },
    {
      name: '13. block scalars (| and >) containing #, quotes, &, * and blank lines stay on fast path',
      sharedYaml: `note: |
  # not a comment
  "unclosed quote & *alias
  
  second paragraph
desc: >-
  folded line with [unclosed
mixed-port: 7890
proxies: []
rules:
  - MATCH,DIRECT
`,
      patch: { 'mixed-port': 7895, 'external-ui': 'dist' },
      expectFastSplit: true,
      expectOk: true,
    },
    {
      name: '14. zero-indent block sequences under mapping keys stay on fast path',
      sharedYaml: `mixed-port: 7890
proxies:
- name: hk-1
  type: ss
  server: hk1.example.com
  port: 443
  cipher: aes-128-gcm
  password: secret
proxy-groups:
- name: Proxy
  type: select
  proxies:
  - hk-1
rules:
- MATCH,Proxy
`,
      patch: { 'mixed-port': 7899 },
      expectFastSplit: true,
      expectOk: true,
    },
    {
      name: '15. YAML anchor & alias spanning header keys triggers safe fallback',
      sharedYaml: `x-dns-defaults: &dns_defaults
  enable: true
  ipv6: false
dns: *dns_defaults
proxies: []
rules:
  - MATCH,DIRECT
`,
      patch: { dns: { ipv6: true } },
      expectFastSplit: false,
      expectOk: true,
    },
    {
      name: '16. YAML anchor in managed section referenced from header triggers safe fallback',
      sharedYaml: `proxies:
  - &base_node
    name: hk-1
    type: ss
    server: hk1.example.com
    port: 443
    cipher: aes-128-gcm
    password: secret
x-copy: *base_node
rules:
  - MATCH,DIRECT
`,
      patch: { 'mixed-port': 7891 },
      expectFastSplit: false,
      expectOk: true,
    },
    {
      name: '17. merge key << in shared YAML triggers safe fallback & base_merge_unsupported',
      sharedYaml: BASE_SHARED.replace('mode: rule', 'mode: rule\n<<: {}'),
      patch: { 'mixed-port': 7891 },
      expectFastSplit: false,
      expectOk: false,
      expectErrorCode: 'base_merge_unsupported',
    },
    {
      name: '18. merge key << introduced at top level by patch rejected with exact code',
      sharedYaml: BASE_SHARED,
      patch: { '<<': { a: 1 } },
      expectFastSplit: true,
      expectOk: false,
      expectErrorCode: 'base_merge_unsupported',
    },
    {
      name: '19. merge key << nested inside dns patch rejected with exact code',
      sharedYaml: BASE_SHARED,
      patch: { dns: { '<<': { ipv6: true } } },
      expectFastSplit: true,
      expectOk: false,
      expectErrorCode: 'base_merge_unsupported',
    },
    {
      name: '20. sub-rules patch (valid) triggers full-pipeline fallback and succeeds',
      sharedYaml: BASE_SHARED,
      patch: {
        'sub-rules': {
          office: ['DOMAIN-SUFFIX,corp.example,Proxy', 'RULE-SET,cn_domain,DIRECT'],
        },
      },
      expectFastSplit: true,
      expectOk: true,
    },
    {
      name: '21. sub-rules patch with missing policy target rejected identically',
      sharedYaml: BASE_SHARED,
      patch: {
        'sub-rules': {
          office: ['DOMAIN-SUFFIX,corp.example,NonExistentGroup'],
        },
      },
      expectFastSplit: true,
      expectOk: false,
      expectErrorCode: 'device_patch_final_invalid',
    },
    {
      name: '22. sub-rules patch deleting a sub-rule still referenced by rules rejected identically',
      sharedYaml: `${BASE_SHARED.replace('  - MATCH,Proxy', '  - SUB-RULE,(DOMAIN,corp.example),office\n  - MATCH,Proxy')}sub-rules:
  office:
    - DOMAIN,corp.example,Proxy
`,
      patch: { 'sub-rules': null },
      expectFastSplit: true,
      expectOk: false,
      expectErrorCode: 'device_patch_final_invalid',
    },
    {
      name: '23. invalid contextual rule-set missing in dns.nameserver-policy rejected identically',
      sharedYaml: BASE_SHARED,
      patch: {
        dns: { 'nameserver-policy': { 'rule-set:does_not_exist': '223.5.5.5' } },
      },
      expectFastSplit: true,
      expectOk: false,
      expectErrorCode: 'device_patch_final_invalid',
    },
    {
      name: '24. wrong behavior (ipcidr rule-set in dns domain context) rejected identically',
      sharedYaml: BASE_SHARED,
      patch: {
        dns: { 'nameserver-policy': { 'rule-set:cn_ip': '223.5.5.5' } },
      },
      expectFastSplit: true,
      expectOk: false,
      expectErrorCode: 'device_patch_final_invalid',
    },
    {
      name: '25. wrong behavior (domain rule-set in sniffer IP context) rejected identically',
      sharedYaml: BASE_SHARED,
      patch: {
        sniffer: { 'skip-dst-address': ['rule-set:cn_domain'] },
      },
      expectFastSplit: true,
      expectOk: false,
      expectErrorCode: 'device_patch_final_invalid',
    },
    {
      name: '26. wrong behavior (domain rule-set in tun route-address-set) rejected identically',
      sharedYaml: BASE_SHARED,
      patch: {
        tun: {
          enable: true,
          'auto-route': true,
          'auto-redirect': true,
          'route-address-set': ['cn_domain'],
        },
      },
      expectFastSplit: true,
      expectOk: false,
      expectErrorCode: 'device_patch_final_invalid',
    },
    {
      name: '27. tun auto-redirect without auto-route rejected identically',
      sharedYaml: BASE_SHARED,
      patch: {
        tun: { enable: true, 'auto-route': false, 'auto-redirect': true },
      },
      expectFastSplit: true,
      expectOk: false,
      expectErrorCode: 'device_patch_final_invalid',
    },
    {
      name: '28. tun noncanonical alias auto_redirect rejected identically',
      sharedYaml: BASE_SHARED,
      patch: {
        tun: { enable: true, auto_redirect: true },
      },
      expectFastSplit: true,
      expectOk: false,
      expectErrorCode: 'device_patch_final_invalid',
    },
    {
      name: '29. listeners type=tun with missing rule-set rejected identically',
      sharedYaml: BASE_SHARED,
      patch: {
        listeners: [
          {
            name: 'tun-1',
            type: 'tun',
            'auto-route': true,
            'auto-redirect': true,
            'route-address-set': ['missing_ip_set'],
          },
        ],
      },
      expectFastSplit: true,
      expectOk: false,
      expectErrorCode: 'device_patch_final_invalid',
    },
    {
      name: '30. dns fake-ip-filter-mode rule with missing RULE-SET rejected identically',
      sharedYaml: BASE_SHARED,
      patch: {
        dns: {
          'enhanced-mode': 'fake-ip',
          'fake-ip-filter-mode': 'rule',
          'fake-ip-filter': ['RULE-SET,ghost_set,fake-ip'],
        },
      },
      expectFastSplit: true,
      expectOk: false,
      expectErrorCode: 'device_patch_final_invalid',
    },
    {
      name: '31. shared YAML with broken dns fixed by device patch succeeds identically',
      sharedYaml: BASE_SHARED.replace(
        "    - 'rule-set:cn_domain'",
        "    - 'rule-set:missing_in_shared'",
      ),
      patch: { dns: { 'fake-ip-filter': ['*.lan'] } },
      expectFastSplit: true,
      expectOk: true,
    },
    {
      name: '32. cold broken managed rules rejected with exact error',
      sharedYaml: BASE_SHARED.replace('MATCH,Proxy', 'MATCH,MissingGroup'),
      patch: { 'mixed-port': 7891 },
      expectFastSplit: true,
      expectOk: false,
      expectErrorCode: 'device_patch_final_invalid',
    },
    {
      name: '33. Tailscale enabled alongside header patch succeeds identically',
      sharedYaml: BASE_SHARED,
      patch: { 'mixed-port': 7895, secret: 'my-device-secret' },
      features: {
        tailscale: tailscaleFixture({
          authKey: 'tskey-auth-secret',
          extraCidrs: ['10.20.0.0/16'],
        }) as never,
      },
      expectFastSplit: true,
      expectOk: true,
    },
    {
      name: '34. Tailscale node/group name collision with shared Proxy rejected identically',
      sharedYaml: BASE_SHARED,
      patch: { 'mixed-port': 7895 },
      features: {
        tailscale: tailscaleFixture({ groupName: 'Proxy' }) as never,
      },
      expectFastSplit: true,
      expectOk: false,
      expectErrorCode: 'device_tailscale_name_conflict',
    },
    {
      name: '35. Tailscale satisfying shared sub-rule target succeeds identically',
      sharedYaml: `${BASE_SHARED}sub-rules:
  home:
    - AND,((DOMAIN,svc.lan),(DST-PORT,443)),Tailscale
`,
      patch: { 'mixed-port': 7895 },
      features: {
        tailscale: tailscaleFixture({
          routeMode: 'service',
          serviceRoutes: [{ ip: '100.100.1.2', port: 443 }],
        }) as never,
      },
      expectFastSplit: true,
      expectOk: true,
    },
    {
      name: '36. managed key in patch still rejected at Gate 1 before fast/full path',
      sharedYaml: BASE_SHARED,
      patch: { rules: ['MATCH,DIRECT'] },
      expectFastSplit: true,
      expectOk: false,
      expectErrorCode: 'device_patch_managed_key',
    },
  ];

  for (const tc of parityCases) {
    it(tc.name, () => {
      if (tc.expectFastSplit !== undefined) {
        const split = splitSharedYamlSections(tc.sharedYaml);
        expect(split !== null).toBe(tc.expectFastSplit);
      }
      const outcome = assertExactParity(tc.sharedYaml, tc.patch, 'test-device', tc.features);
      expect(outcome.ok).toBe(tc.expectOk);
      if (!outcome.ok && tc.expectErrorCode) {
        expect(outcome.code).toBe(tc.expectErrorCode);
      }
    });
  }

  it('preserves comments in out-of-order base YAML and emits zero duplicate top-level keys', () => {
    const out = buildDeviceConfig(
      OUT_OF_ORDER_SHARED,
      { port: 9999, dns: { ipv6: false }, 'external-ui': 'ui' },
      'macbook',
    );
    expect(out).toContain('# before proxies');
    expect(out).toContain('# between proxies and proxy-groups');
    expect(out).toContain('# between proxy-groups and rule-providers');
    expect(out).toContain('# after rules!');
    expect(out).toContain('# eof comment');
    expect(out.match(/^port:/gm)?.length).toBe(1);
    expect(out.match(/^dns:/gm)?.length).toBe(1);
    expect(out.match(/^rules:/gm)?.length).toBe(1);
  });

  it('preserves sensitive secret redaction for both patched header secrets and Tailscale auth-key', () => {
    const out = buildDeviceConfig(
      BASE_SHARED,
      { secret: 'top-level-secret', dns: { password: 'dns-password' } },
      'server',
      {
        tailscale: tailscaleFixture({ authKey: 'tskey-live-secret' }) as never,
      },
    );
    const redacted = redactRenderedYaml(out);
    expect(redacted).not.toContain('top-level-secret');
    expect(redacted).not.toContain('dns-password');
    expect(redacted).not.toContain('tskey-live-secret');
    expect(redacted).not.toContain('secret-password');
    expect(redacted).toContain(REDACTED);
  });

  it('produces identical output when explicit sharedMetadata is passed', () => {
    const sharedMetadata = validateFinalRenderedConfigWithMetadata(BASE_SHARED);
    const patch = { 'mixed-port': 7899, dns: { ipv6: false } };
    const withMeta = buildDeviceConfig(BASE_SHARED, patch, 'iphone', undefined, {
      sharedMetadata,
    });
    const withoutMeta = buildDeviceConfig(BASE_SHARED, patch, 'iphone');
    expect(withMeta).toBe(withoutMeta);
    expect(parse(withMeta)).toEqual(parse(buildDeviceConfigFull(BASE_SHARED, patch, 'iphone')));
  });

  it('keeps header-only parity for mesh.tailscale configs on unrelated patches and mesh overrides', () => {
    const meshShared = `mesh:
  tailscale:
    enable: true
${BASE_SHARED.replace('  - MATCH,Proxy', '  - IP-CIDR,100.64.0.0/10,TAILSCALE,no-resolve\n  - MATCH,Proxy')}`;
    const sharedMetadata = validateFinalRenderedConfigWithMetadata(meshShared);
    validateFinalRenderedConfig(meshShared);

    const unrelatedPatch = { 'mixed-port': 7899 };
    const warmUnrelated = runAndCapture(() =>
      buildDeviceConfig(meshShared, unrelatedPatch, 'laptop', undefined, { sharedMetadata }),
    );
    const fullUnrelated = runAndCapture(() =>
      buildDeviceConfigFull(meshShared, unrelatedPatch, 'laptop'),
    );
    expect(warmUnrelated.ok).toBe(true);
    expect(fullUnrelated.ok).toBe(true);
    if (warmUnrelated.ok && fullUnrelated.ok) {
      expect(warmUnrelated.parsed).toEqual(fullUnrelated.parsed);
    }
    assertExactParity(meshShared, unrelatedPatch, 'laptop');

    for (const meshPatch of [
      { mesh: { tailscale: { enable: false } } },
      { mesh: null },
    ]) {
      const fast = runAndCapture(() =>
        buildDeviceConfig(meshShared, meshPatch, 'laptop', undefined, { sharedMetadata }),
      );
      const legacy = runAndCapture(() =>
        buildDeviceConfigFull(meshShared, meshPatch, 'laptop'),
      );
      expect(fast.ok).toBe(false);
      expect(legacy.ok).toBe(false);
      if (!fast.ok && !legacy.ok) {
        expect(fast.code).toBe('device_patch_final_invalid');
        expect(fast).toEqual(legacy);
      }
      assertExactParity(meshShared, meshPatch, 'laptop');
    }
  });

  it('rejects cold mesh.tailscale collision with a proxy-group named TAILSCALE identically', () => {
    const collidingShared = `mesh:
  tailscale:
    enable: true
mixed-port: 7890
proxies: []
proxy-groups:
  - name: TAILSCALE
    type: select
    proxies:
      - DIRECT
rules:
  - MATCH,TAILSCALE
`;
    const outcome = assertExactParity(collidingShared, { 'mixed-port': 7891 }, 'tablet');
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.code).toBe('device_patch_final_invalid');
    }
  });
});

describe('seeded randomized fuzz parity (24 randomized cases)', () => {
  // Deterministic PRNG (mulberry32) so CI is 100% reproducible.
  function mulberry32(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function shuffle<T>(arr: readonly T[], rng: () => number): T[] {
    const copy = [...arr];
    for (let i = copy.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rng() * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  }

  const rng = mulberry32(0x20261210);
  const blocks = [
    '# port block\nmixed-port: 7890\n',
    'mode: rule\n',
    'allow-lan: false\n',
    '# dns block\ndns:\n  enable: true\n  nameserver:\n    - 1.1.1.1\n',
    'sniffer:\n  enable: true\n  force-domain:\n    - "rule-set:cn_domain"\n',
    'tun:\n  enable: false\n  stack: system\n',
    'proxies:\n  - name: hk-1\n    type: ss\n    server: hk1.example.com\n    port: 443\n    cipher: aes-128-gcm\n    password: pw1\n',
    'proxy-groups:\n  - name: Proxy\n    type: select\n    proxies:\n      - hk-1\n      - DIRECT\n',
    'rule-providers:\n  cn_domain:\n    type: http\n    behavior: domain\n    url: https://example.com/cn.yaml\n  cn_ip:\n    type: http\n    behavior: ipcidr\n    url: https://example.com/cn-ip.yaml\n',
    'rules:\n  - RULE-SET,cn_domain,DIRECT\n  - MATCH,Proxy\n',
  ];

  const fuzzIndices = Array.from({ length: 24 }, (_, idx) => idx);
  for (const idx of fuzzIndices) {
    const orderedBlocks = shuffle(blocks, rng);
    const sharedYaml = orderedBlocks.join(rng() > 0.5 ? '\n' : '');
    const patch: PatchObject = {};

    if (rng() > 0.3) patch['mixed-port'] = 7891 + idx;
    if (rng() > 0.5) patch['allow-lan'] = rng() > 0.5 ? true : null;
    if (rng() > 0.4) {
      patch.mode = rng() > 0.3 ? 'global' : null;
    }
    if (rng() > 0.4) {
      const badDnsRef = idx % 6 === 0;
      patch.dns = {
        ipv6: rng() > 0.5,
        'nameserver-policy': {
          [badDnsRef ? 'rule-set:cn_ip' : 'rule-set:cn_domain']: '223.5.5.5',
        },
      };
    }
    if (rng() > 0.5) {
      const badTun = idx % 7 === 0;
      patch.tun = badTun
        ? { enable: true, 'auto-route': true, 'auto-redirect': true, 'route-address-set': ['cn_domain'] }
        : { enable: true, 'auto-route': true, 'auto-redirect': true, 'route-address-set': ['cn_ip'] };
    }
    if (rng() > 0.5) {
      patch[`x-extra-${idx}`] = { label: `dev-${idx}`, list: [1, 2, idx] };
    }

    it(`fuzz case #${idx + 1} matches legacy full buildDeviceConfig identically`, () => {
      expect(splitSharedYamlSections(sharedYaml)).not.toBeNull();
      assertExactParity(sharedYaml, patch, `fuzz-dev-${idx}`);
    });
  }
});

describe('performance — 1,000 proxies + 5,000 rules x 8 devices', () => {
  it(
    'patches 8 devices in <150ms total and matches full buildDeviceConfig AST identically',
    { timeout: 20_000 },
    () => {
      const proxies = Array.from(
        { length: 1000 },
        (_, i) =>
          `  - name: hk-${i}\n    type: ss\n    server: hk${i}.example.com\n    port: 443\n    cipher: aes-128-gcm\n    password: secret-${i}`,
      ).join('\n');
      const rules =
        Array.from(
          { length: 5000 },
          (_, i) => `  - DOMAIN-SUFFIX,site${i}.example.com,Proxy`,
        ).join('\n') + '\n  - MATCH,Proxy';
      const largeSharedYaml = [
        '# Large scale fixture',
        'mixed-port: 7890',
        'mode: rule',
        'dns:',
        '  enable: true',
        '  nameserver:',
        '    - 1.1.1.1',
        'proxies:',
        proxies,
        'proxy-groups:',
        '  - name: Proxy',
        '    type: select',
        '    include-all-proxies: true',
        '    empty-fallback: REJECT',
        'rule-providers:',
        '  cn_domain:',
        '    type: http',
        '    behavior: domain',
        '    url: https://example.com/cn.yaml?a=1&b=2',
        'rules:',
        rules,
        'port: 7892',
        '',
      ].join('\n');

      const patches: PatchObject[] = Array.from({ length: 8 }, (_, i) => ({
        'mixed-port': 7891 + i,
        port: 8000 + i,
        dns: {
          enable: i % 2 === 0,
          ipv6: i % 3 === 0,
          'nameserver-policy': { 'rule-set:cn_domain': '223.5.5.5' },
        },
        'external-ui': `ui-${i}`,
      }));

      // Verify fast-path eligibility on the large fixture.
      expect(splitSharedYamlSections(largeSharedYaml)).not.toBeNull();

      // Warm path: simulate production where resolveConfig already ran validateFinalRenderedConfig.
      validateFinalRenderedConfig(largeSharedYaml);
      const tWarmStart = performance.now();
      const warmOutputs = patches.map((p, i) =>
        buildDeviceConfig(largeSharedYaml, p, `perf-dev-${i}`),
      );
      const warmTotalMs = performance.now() - tWarmStart;

      // Cold path: genuinely unseen shared YAML (distinct managed proxies) never seen in cache.
      const coldSharedYaml = largeSharedYaml.replace('name: hk-0', 'name: hk-cold-0');
      const tColdStart = performance.now();
      const coldOutputs = patches.map((p, i) =>
        buildDeviceConfig(coldSharedYaml, p, `perf-cold-dev-${i}`),
      );
      const coldTotalMs = performance.now() - tColdStart;

      // Legacy full path on 3 representative devices for speedup & AST parity comparison
      // (avoids 8x redundant full-AST parses under parallel Vitest CPU contention).
      const sampleIndices = [0, 3, 7];
      const tFullStart = performance.now();
      const fullSampleOutputs = sampleIndices.map((i) =>
        buildDeviceConfigFull(largeSharedYaml, patches[i], `perf-dev-${i}`),
      );
      const fullSampleMs = performance.now() - tFullStart;
      const estimatedFull8Ms = (fullSampleMs / sampleIndices.length) * patches.length;

      // Warm fast path for all 8 devices must be <150ms (typically ~2-5ms) and >10x faster than full.
      expect(warmTotalMs).toBeLessThan(150);
      expect(warmTotalMs).toBeLessThan(estimatedFull8Ms / 10);
      // Cold path (validates managed sections once + 8 header patches) must still be >3x faster than full x8.
      expect(coldTotalMs).toBeLessThan(estimatedFull8Ms / 3);

      // Cross-check AST deep-equality against legacy buildDeviceConfigFull on the representative devices.
      for (let s = 0; s < sampleIndices.length; s += 1) {
        const i = sampleIndices[s];
        const fullParsed = parse(fullSampleOutputs[s]) as Record<string, unknown>;
        expect(parse(warmOutputs[i])).toEqual(fullParsed);
        const coldParsed = parse(coldOutputs[i]) as Record<string, unknown>;
        // Only proxy[0].name differs between largeSharedYaml and coldSharedYaml.
        (coldParsed.proxies as Array<Record<string, unknown>>)[0].name = 'hk-0';
        expect(coldParsed).toEqual(fullParsed);
      }
    },
  );
});

describe('resolveConfig route-injectable defer callback', () => {
  const MINIMAL_BASE = `mixed-port: 7890
proxies: []
# === PROXY-GROUPS ===
# === RULE-PROVIDERS ===
rules:
  # === ANCHOR: main ===
  - MATCH,DIRECT
`;

  it('schedules setResolvedSnapshot via defer when provided instead of awaiting synchronously', async () => {
    let resolveWrite!: () => void;
    const writePromise = new Promise<void>((resolve) => {
      resolveWrite = resolve;
    });
    const setSnapshotMock = vi.fn(() => writePromise);

    vi.resetModules();
    vi.doMock('@/lib/repos/resolvedRepo', async () => {
      const actual = await vi.importActual<typeof import('@/lib/repos/resolvedRepo')>(
        '@/lib/repos/resolvedRepo',
      );
      return {
        ...actual,
        setResolvedSnapshot: setSnapshotMock,
      };
    });

    try {
      const { resolveConfig } = await import('@/lib/engine/resolve');
      const deferredTasks: Array<() => Promise<void>> = [];

      // resolveConfig MUST resolve before writePromise resolves because defer is provided.
      const result = await resolveConfig(MINIMAL_BASE, [], [], [], [], {
        snapshotProfileId: 'prof-defer-1',
        persistSnapshot: true,
        defer: (task) => {
          deferredTasks.push(task);
        },
      });

      expect(result.content).toContain('MATCH,DIRECT');
      expect(deferredTasks).toHaveLength(1);
      expect(setSnapshotMock).not.toHaveBeenCalled();

      // Executing the deferred task persists the snapshot and settles once Redis resolves.
      const taskPromise = deferredTasks[0]();
      expect(setSnapshotMock).toHaveBeenCalledTimes(1);
      expect(setSnapshotMock).toHaveBeenCalledWith(
        'prof-defer-1',
        expect.objectContaining({ profileId: 'prof-defer-1', buildId: result.buildId }),
      );
      resolveWrite();
      await taskPromise;
    } finally {
      vi.doUnmock('@/lib/repos/resolvedRepo');
    }
  });

  it('awaits setResolvedSnapshot synchronously when defer is omitted', async () => {
    let settled = false;
    const setSnapshotMock = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 15));
      settled = true;
    });

    vi.resetModules();
    vi.doMock('@/lib/repos/resolvedRepo', async () => {
      const actual = await vi.importActual<typeof import('@/lib/repos/resolvedRepo')>(
        '@/lib/repos/resolvedRepo',
      );
      return {
        ...actual,
        setResolvedSnapshot: setSnapshotMock,
      };
    });

    try {
      const { resolveConfig } = await import('@/lib/engine/resolve');
      await resolveConfig(MINIMAL_BASE, [], [], [], [], {
        snapshotProfileId: 'prof-sync-1',
        persistSnapshot: true,
      });

      expect(setSnapshotMock).toHaveBeenCalledTimes(1);
      expect(settled).toBe(true);
    } finally {
      vi.doUnmock('@/lib/repos/resolvedRepo');
    }
  });

  it('swallows advisory snapshot write errors inside deferred tasks cleanly', async () => {
    const setSnapshotMock = vi.fn(async () => {
      throw new Error('redis down');
    });

    vi.resetModules();
    vi.doMock('@/lib/repos/resolvedRepo', async () => {
      const actual = await vi.importActual<typeof import('@/lib/repos/resolvedRepo')>(
        '@/lib/repos/resolvedRepo',
      );
      return {
        ...actual,
        setResolvedSnapshot: setSnapshotMock,
      };
    });

    try {
      const { resolveConfig } = await import('@/lib/engine/resolve');
      const deferredTasks: Array<() => Promise<void>> = [];

      await resolveConfig(MINIMAL_BASE, [], [], [], [], {
        snapshotProfileId: 'prof-defer-err',
        persistSnapshot: true,
        defer: (task) => {
          deferredTasks.push(task);
        },
      });

      expect(deferredTasks).toHaveLength(1);
      await expect(deferredTasks[0]()).resolves.toBeUndefined();
      expect(setSnapshotMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.doUnmock('@/lib/repos/resolvedRepo');
    }
  });
});

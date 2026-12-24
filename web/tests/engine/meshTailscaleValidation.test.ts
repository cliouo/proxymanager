import { describe, expect, it } from 'vitest';
import {
  MESH_TAILSCALE_BUILTIN_POLICY,
  validateFinalRenderedConfig,
} from '@/lib/engine/resolve';

function renderYaml(body: {
  mesh?: string;
  proxies?: string;
  proxyGroups?: string;
  subRules?: string;
  rules: string;
}): string {
  const parts: string[] = [];
  if (body.mesh !== undefined) parts.push(body.mesh.trimEnd());
  parts.push((body.proxies ?? 'proxies: []').trimEnd());
  if (body.proxyGroups !== undefined) parts.push(body.proxyGroups.trimEnd());
  if (body.subRules !== undefined) parts.push(body.subRules.trimEnd());
  parts.push(body.rules.trimEnd());
  return `${parts.join('\n')}\n`;
}

const ENABLED_MESH = `mesh:
  tailscale:
    enable: true`;

describe('mesh.tailscale built-in TAILSCALE policy validation', () => {
  it('accepts TAILSCALE in IP-CIDR, AND logic, MATCH rules, and sub-rules when enabled', () => {
    const yaml = renderYaml({
      mesh: ENABLED_MESH,
      subRules: `sub-rules:
  tailnet:
    - DOMAIN-SUFFIX,ts.internal,${MESH_TAILSCALE_BUILTIN_POLICY}`,
      rules: `rules:
  - IP-CIDR,100.64.0.0/10,${MESH_TAILSCALE_BUILTIN_POLICY},no-resolve
  - AND,((DOMAIN,svc.internal),(DST-PORT,443)),${MESH_TAILSCALE_BUILTIN_POLICY}
  - SUB-RULE,(DOMAIN-SUFFIX,ts.internal),tailnet
  - MATCH,${MESH_TAILSCALE_BUILTIN_POLICY}`,
    });

    expect(() => validateFinalRenderedConfig(yaml)).not.toThrow();
  });

  it('accepts TAILSCALE in OR and NOT logic rules when enabled', () => {
    const yaml = renderYaml({
      mesh: ENABLED_MESH,
      rules: `rules:
  - OR,((DOMAIN,svc.internal),(IP-CIDR,100.64.0.0/10,no-resolve)),${MESH_TAILSCALE_BUILTIN_POLICY}
  - NOT,((DOMAIN,public.example)),${MESH_TAILSCALE_BUILTIN_POLICY}
  - MATCH,DIRECT`,
    });

    expect(() => validateFinalRenderedConfig(yaml)).not.toThrow();
  });

  it.each([
    [
      'OR logic rule when mesh absent',
      undefined,
      `OR,((DOMAIN,svc.internal),(IP-CIDR,100.64.0.0/10,no-resolve)),${MESH_TAILSCALE_BUILTIN_POLICY}`,
    ],
    [
      'OR logic rule when mesh.tailscale.enable false',
      'mesh:\n  tailscale:\n    enable: false',
      `OR,((DOMAIN,svc.internal),(IP-CIDR,100.64.0.0/10,no-resolve)),${MESH_TAILSCALE_BUILTIN_POLICY}`,
    ],
    [
      'NOT logic rule when mesh absent',
      undefined,
      `NOT,((DOMAIN,public.example)),${MESH_TAILSCALE_BUILTIN_POLICY}`,
    ],
    [
      'NOT logic rule when mesh.tailscale.enable false',
      'mesh:\n  tailscale:\n    enable: false',
      `NOT,((DOMAIN,public.example)),${MESH_TAILSCALE_BUILTIN_POLICY}`,
    ],
  ])('rejects TAILSCALE in %s', (_label, mesh, rule) => {
    const yaml = renderYaml({
      mesh,
      rules: `rules:
  - ${rule}
  - MATCH,DIRECT`,
    });

    expect(() => validateFinalRenderedConfig(yaml)).toThrow(/policy is missing/);
  });

  it.each([
    ['mesh absent', undefined],
    ['mesh.tailscale empty', 'mesh:\n  tailscale: {}'],
    ['mesh.tailscale null', 'mesh:\n  tailscale: null'],
    ['mesh.tailscale.enable omitted', 'mesh:\n  tailscale:\n    hostname: dev'],
    ['mesh.tailscale.enable false', 'mesh:\n  tailscale:\n    enable: false'],
    ['mesh.tailscale.enable string "true"', 'mesh:\n  tailscale:\n    enable: "true"'],
  ])('rejects TAILSCALE in rules when %s', (_label, mesh) => {
    const yaml = renderYaml({
      mesh,
      rules: `rules:
  - IP-CIDR,100.64.0.0/10,${MESH_TAILSCALE_BUILTIN_POLICY},no-resolve
  - MATCH,DIRECT`,
    });

    expect(() => validateFinalRenderedConfig(yaml)).toThrow(/policy is missing/);
  });

  it.each([
    ['mesh absent', undefined],
    ['mesh.tailscale empty', 'mesh:\n  tailscale: {}'],
    ['mesh.tailscale null', 'mesh:\n  tailscale: null'],
    ['mesh.tailscale.enable omitted', 'mesh:\n  tailscale:\n    hostname: dev'],
    ['mesh.tailscale.enable false', 'mesh:\n  tailscale:\n    enable: false'],
    ['mesh.tailscale.enable string "true"', 'mesh:\n  tailscale:\n    enable: "true"'],
  ])('rejects TAILSCALE in sub-rules when %s', (_label, mesh) => {
    const yaml = renderYaml({
      mesh,
      subRules: `sub-rules:
  tailnet:
    - DOMAIN-SUFFIX,ts.internal,${MESH_TAILSCALE_BUILTIN_POLICY}`,
      rules: `rules:
  - SUB-RULE,(DOMAIN-SUFFIX,ts.internal),tailnet
  - MATCH,DIRECT`,
    });

    expect(() => validateFinalRenderedConfig(yaml)).toThrow(/policy is missing/);
  });

  it('rejects a proxy named TAILSCALE when mesh.tailscale is enabled', () => {
    const yaml = renderYaml({
      mesh: ENABLED_MESH,
      proxies: `proxies:
  - name: ${MESH_TAILSCALE_BUILTIN_POLICY}
    type: ss
    server: example.com
    port: 443
    cipher: aes-128-gcm
    password: secret`,
      rules: 'rules:\n  - MATCH,DIRECT',
    });

    expect(() => validateFinalRenderedConfig(yaml)).toThrow(/reserved Mihomo name/);
  });

  it('rejects a proxy-group named TAILSCALE when mesh.tailscale is enabled', () => {
    const yaml = renderYaml({
      mesh: ENABLED_MESH,
      proxyGroups: `proxy-groups:
  - name: ${MESH_TAILSCALE_BUILTIN_POLICY}
    type: select
    proxies:
      - DIRECT`,
      rules: 'rules:\n  - MATCH,DIRECT',
    });

    expect(() => validateFinalRenderedConfig(yaml)).toThrow(/proxy-group name collides/);
  });

  it('continues allowing a normal proxy-group named TAILSCALE when mesh.tailscale is not enabled', () => {
    const yaml = renderYaml({
      mesh: 'mesh:\n  tailscale:\n    enable: false',
      proxyGroups: `proxy-groups:
  - name: ${MESH_TAILSCALE_BUILTIN_POLICY}
    type: select
    proxies:
      - DIRECT`,
      rules: `rules:
  - MATCH,${MESH_TAILSCALE_BUILTIN_POLICY}`,
    });

    expect(() => validateFinalRenderedConfig(yaml)).not.toThrow();
  });

  it('rejects TAILSCALE in proxy-groups[].proxies even when mesh.tailscale is enabled', () => {
    const yaml = renderYaml({
      mesh: ENABLED_MESH,
      proxyGroups: `proxy-groups:
  - name: Proxy
    type: select
    proxies:
      - ${MESH_TAILSCALE_BUILTIN_POLICY}
      - DIRECT`,
      rules: 'rules:\n  - MATCH,Proxy',
    });

    expect(() => validateFinalRenderedConfig(yaml)).toThrow(/proxy-group member is missing/);
  });

  it('rejects TAILSCALE in dialer-proxy even when mesh.tailscale is enabled', () => {
    const yaml = renderYaml({
      mesh: ENABLED_MESH,
      proxies: `proxies:
  - name: relay
    type: ss
    server: example.com
    port: 443
    cipher: aes-128-gcm
    password: secret
    dialer-proxy: ${MESH_TAILSCALE_BUILTIN_POLICY}`,
      rules: 'rules:\n  - MATCH,DIRECT',
    });

    expect(() => validateFinalRenderedConfig(yaml)).toThrow(/dialer-proxy target is missing/);
  });

  it('rejects TAILSCALE in empty-fallback even when mesh.tailscale is enabled', () => {
    const yaml = renderYaml({
      mesh: ENABLED_MESH,
      proxyGroups: `proxy-groups:
  - name: Auto
    type: url-test
    include-all-proxies: true
    empty-fallback: ${MESH_TAILSCALE_BUILTIN_POLICY}`,
      rules: 'rules:\n  - MATCH,Auto',
    });

    expect(() => validateFinalRenderedConfig(yaml)).toThrow(/empty-fallback is invalid/);
  });
});

import { describe, expect, it } from 'vitest';
import type { TailscaleDeviceFeature } from '@/schemas/device';
import { parse } from 'yaml';
import {
  MANAGED_PATCH_KEYS,
  REDACTED,
  SENSITIVE_PATCH_KEYS,
  applyDevicePatch,
  assertValidDevicePatch,
  buildDeviceConfig,
  redactRenderedYaml,
  redactSensitive,
  renderDevicePatchedYaml,
  touchesSensitiveKeys,
} from '@/lib/engine/devicePatch';
import { ConfigValidationError } from '@/lib/config/errors';
import { MAX_BASE_PATCH_BYTES, MAX_BASE_PATCH_DEPTH } from '@/schemas';

/* ─── RFC 7386 语义 ─────────────────────────────────────────────────── */

describe('applyDevicePatch — RFC 7386', () => {
  it('deep-merges objects field by field', () => {
    const target = { dns: { enable: true, nameserver: ['1.1.1.1'], 'enhanced-mode': 'fake-ip' } };
    const out = applyDevicePatch(target, { dns: { enable: false } });
    expect(out).toEqual({
      dns: { enable: false, nameserver: ['1.1.1.1'], 'enhanced-mode': 'fake-ip' },
    });
  });

  it('replaces arrays wholesale rather than merging element-wise', () => {
    const out = applyDevicePatch(
      { dns: { nameserver: ['1.1.1.1', '8.8.8.8'] } },
      {
        dns: { nameserver: ['223.5.5.5'] },
      },
    );
    expect(out).toEqual({ dns: { nameserver: ['223.5.5.5'] } });
  });

  it('replaces scalars', () => {
    expect(applyDevicePatch({ 'mixed-port': 7890 }, { 'mixed-port': 7891 })).toEqual({
      'mixed-port': 7891,
    });
  });

  it('deletes a key on null', () => {
    expect(applyDevicePatch({ secret: 'x', mode: 'rule' }, { secret: null })).toEqual({
      mode: 'rule',
    });
  });

  it('deletes a NESTED key on null without touching its siblings', () => {
    const out = applyDevicePatch(
      { dns: { enable: true, listen: '0.0.0.0:53', ipv6: false } },
      { dns: { listen: null } },
    );
    expect(out).toEqual({ dns: { enable: true, ipv6: false } });
  });

  it('is a no-op for a null on a key that does not exist', () => {
    expect(applyDevicePatch({ mode: 'rule' }, { absent: null })).toEqual({ mode: 'rule' });
  });

  it('treats a non-object target side as an empty object when the patch is an object', () => {
    // RFC 7386: 补丁里的对象永远是深合并意图，目标是标量时先视作 {} 再合并。
    expect(applyDevicePatch({ tun: false }, { tun: { enable: true } })).toEqual({
      tun: { enable: true },
    });
  });

  it('creates missing keys', () => {
    expect(applyDevicePatch({}, { 'external-ui': 'ui' })).toEqual({ 'external-ui': 'ui' });
  });

  it('does not mutate the target', () => {
    const target = { dns: { enable: true } };
    const out = applyDevicePatch(target, { dns: { enable: false } });
    expect(target).toEqual({ dns: { enable: true } });
    expect(out).not.toBe(target);
  });

  it('an empty patch is the identity', () => {
    expect(applyDevicePatch({ a: 1, b: { c: 2 } }, {})).toEqual({ a: 1, b: { c: 2 } });
  });
});

/* ─── 静态校验 ──────────────────────────────────────────────────────── */

function issueOf(fn: () => void): ConfigValidationError['issue'] {
  try {
    fn();
  } catch (error) {
    if (error instanceof ConfigValidationError) return error.issue;
    throw error;
  }
  throw new Error('expected a ConfigValidationError');
}

describe('assertValidDevicePatch', () => {
  it('accepts a plain object patch', () => {
    expect(() => assertValidDevicePatch({ 'mixed-port': 7891 }, 'dev')).not.toThrow();
  });

  it.each([[null], [42], ['str'], [[1, 2]], [undefined]])('rejects a non-object patch: %s', (v) => {
    expect(issueOf(() => assertValidDevicePatch(v, 'dev')).code).toBe('device_patch_not_object');
  });

  it.each(MANAGED_PATCH_KEYS)('rejects the managed key %s', (key) => {
    const issue = issueOf(() => assertValidDevicePatch({ [key]: [] }, 'macbook'));
    expect(issue.code).toBe('device_patch_managed_key');
    expect(issue.path).toBe(`base_patch.${key}`);
    expect(issue.message).toContain('macbook');
  });

  it('rejects a managed key even when it is being deleted', () => {
    // `rules: null` would blow away the shared layer's routing for this device.
    expect(issueOf(() => assertValidDevicePatch({ rules: null }, 'dev')).code).toBe(
      'device_patch_managed_key',
    );
  });

  it('allows a managed key nested under a non-managed top-level key', () => {
    // 黑名单只管顶层 —— 顶层才是补丁的作用域。
    expect(() => assertValidDevicePatch({ profile: { rules: 1 } }, 'dev')).not.toThrow();
  });

  it('rejects a patch over the size limit', () => {
    const big = { notes: 'x'.repeat(MAX_BASE_PATCH_BYTES) };
    expect(issueOf(() => assertValidDevicePatch(big, 'dev')).code).toBe('device_patch_too_large');
  });

  it('accepts a patch just under the size limit', () => {
    const ok = { notes: 'x'.repeat(MAX_BASE_PATCH_BYTES - 64) };
    expect(() => assertValidDevicePatch(ok, 'dev')).not.toThrow();
  });

  it('rejects a patch nested past the depth limit', () => {
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < MAX_BASE_PATCH_DEPTH + 2; i += 1) deep = { nest: deep };
    expect(issueOf(() => assertValidDevicePatch(deep, 'dev')).code).toBe('device_patch_too_deep');
  });

  it('accepts a patch exactly at the depth limit', () => {
    let deep: Record<string, unknown> = { leaf: 1 };
    // {leaf} 本身是第 1 层，再套 MAX-1 层正好触到上限。
    for (let i = 0; i < MAX_BASE_PATCH_DEPTH - 1; i += 1) deep = { nest: deep };
    expect(() => assertValidDevicePatch(deep, 'dev')).not.toThrow();
  });

  it('counts array nesting toward the depth limit', () => {
    let deep: unknown = 1;
    for (let i = 0; i < MAX_BASE_PATCH_DEPTH + 2; i += 1) deep = [deep];
    expect(issueOf(() => assertValidDevicePatch({ a: deep }, 'dev')).code).toBe(
      'device_patch_too_deep',
    );
  });
});

/* ─── 敏感键 ────────────────────────────────────────────────────────── */

describe('redactSensitive / touchesSensitiveKeys', () => {
  it.each(SENSITIVE_PATCH_KEYS)('masks %s at the top level', (key) => {
    expect(redactSensitive({ [key]: 'real-value' })).toEqual({ [key]: REDACTED });
    expect(touchesSensitiveKeys({ [key]: 'real-value' })).toBe(true);
  });

  it('masks nested and array-nested occurrences', () => {
    const out = redactSensitive({
      listeners: [{ name: 'a', password: 'p1' }, { name: 'b' }],
      deep: { deeper: { secret: 's' } },
    });
    expect(out).toEqual({
      listeners: [{ name: 'a', password: REDACTED }, { name: 'b' }],
      deep: { deeper: { secret: REDACTED } },
    });
    expect(touchesSensitiveKeys({ deep: { deeper: { secret: 's' } } })).toBe(true);
  });

  it('is case-insensitive on the key name', () => {
    expect(redactSensitive({ Secret: 'x', 'AUTH-KEY': 'y' })).toEqual({
      Secret: REDACTED,
      'AUTH-KEY': REDACTED,
    });
  });

  it('leaves non-sensitive data untouched', () => {
    const input = { 'mixed-port': 7890, dns: { nameserver: ['1.1.1.1'] } };
    expect(redactSensitive(input)).toEqual(input);
    expect(touchesSensitiveKeys(input)).toBe(false);
  });

  it('masks the value but never the key itself', () => {
    expect(Object.keys(redactSensitive({ secret: 'x' }))).toEqual(['secret']);
  });
});

/* ─── YAML 合并（最小改动） ─────────────────────────────────────────── */

const SHARED = `# 顶部说明注释
mixed-port: 7890
mode: rule
# dns 段的注释
dns:
  enable: true
  nameserver:
    - 1.1.1.1
proxies: []
proxy-groups: []
rules:
  - MATCH,DIRECT
`;

describe('renderDevicePatchedYaml', () => {
  it('rewrites only the patched key and keeps every comment', () => {
    const out = renderDevicePatchedYaml(SHARED, { 'mixed-port': 7891 });
    expect(out).toContain('# 顶部说明注释');
    expect(out).toContain('# dns 段的注释');
    expect(out).toContain('mixed-port: 7891');
    expect(out).toContain('mode: rule');
  });

  it('is byte-identical to the input for an empty patch (零设备铁律的基石)', () => {
    expect(renderDevicePatchedYaml(SHARED, {})).toBe(SHARED);
  });

  it('deep-merges into an existing block without dropping siblings', () => {
    const out = renderDevicePatchedYaml(SHARED, { dns: { enable: false } });
    expect(out).toContain('enable: false');
    expect(out).toContain('1.1.1.1');
  });

  it('deletes a top-level key on null', () => {
    const out = renderDevicePatchedYaml(SHARED, { mode: null });
    expect(out).not.toContain('mode: rule');
    expect(out).toContain('mixed-port: 7890');
  });

  it('adds a key that the shared render did not have', () => {
    expect(renderDevicePatchedYaml(SHARED, { 'find-process-mode': 'off' })).toContain(
      'find-process-mode: off',
    );
  });
});

/* ─── 全链路：静态 + 结构 + 全量校验 ────────────────────────────────── */

describe('buildDeviceConfig', () => {
  it('produces the patched document when everything checks out', () => {
    const out = buildDeviceConfig(SHARED, { 'mixed-port': 7891, 'external-ui': 'ui' }, 'server');
    expect(out).toContain('mixed-port: 7891');
    expect(out).toContain('external-ui: ui');
  });

  it('runs the static gate first — a managed key never reaches the renderer', () => {
    expect(issueOf(() => buildDeviceConfig(SHARED, { proxies: [] }, 'dev')).code).toBe(
      'device_patch_managed_key',
    );
  });

  it('rejects a patch that breaks the document structure (base 结构校验那一道)', () => {
    // 补丁里塞一个字面 `<<` 键 → 重新解析时是 YAML 合并键，parseBaseDocument
    // 明令禁止（Go 的 loader 会展开它，我们的 AST 不会,两边就此分叉）。
    // 错误必须点名是哪台设备 —— 共享层保存被拦时用户要知道去改谁。
    const issue = issueOf(() => buildDeviceConfig(SHARED, { '<<': { a: 1 } }, 'iphone'));
    expect(issue.section).toBe('devices');
    expect(issue.message).toContain('iphone');
  });

  it('runs the FINAL validator on the merged document', () => {
    // 顶层区块现在全在黑名单里,补丁已经够不到跨区块引用 —— 但最终校验这道门必须
    // 仍然接着,否则一份本就非法的共享产物会被设备链路原样下发。用一份规则指向
    // 不存在策略组的共享文档 + 空补丁来证明它确实在跑。
    const brokenShared = `proxies: []
proxy-groups:
  - {name: 出口, type: select, proxies: [DIRECT]}
rules:
  - MATCH,不存在的组
`;
    const issue = issueOf(() => buildDeviceConfig(brokenShared, {}, 'server'));
    expect(issue.code).toBe('device_patch_final_invalid');
    expect(issue.message).toContain('server');
  });

  it('拒绝 proxy-providers —— 设备不得引入共享层之外的节点来源', () => {
    const issue = issueOf(() =>
      buildDeviceConfig(SHARED, { 'proxy-providers': { extra: { type: 'http' } } }, 'server'),
    );
    expect(issue.code).toBe('device_patch_managed_key');
    expect(issue.path).toBe('base_patch.proxy-providers');
  });

  it('keeps the three gates in order: static → structure → final', () => {
    // 同时踩三道门时，最早的那道先报 —— 用户一次只需要修一个问题。
    expect(issueOf(() => buildDeviceConfig(SHARED, { rules: 'x' }, 'dev')).code).toBe(
      'device_patch_managed_key',
    );
  });

  it('accepts an empty patch and returns the shared document unchanged', () => {
    expect(buildDeviceConfig(SHARED, {}, 'dev')).toBe(SHARED);
  });

  it('injects a typed Tailscale instance only into this device render', () => {
    const out = buildDeviceConfig(SHARED, {}, 'server', {
      tailscale: {
        hostname: 'server-ts',
        authKey: 'tskey-secret',
        acceptRoutes: true,
        udp: true,
        ephemeral: false,
        exitNodeAllowLanAccess: false,
        extraCidrs: ['10.23.0.0/16'],
      },
    });
    const parsed = parse(out) as {
      proxies: Array<Record<string, unknown>>;
      'proxy-groups': Array<Record<string, unknown>>;
      rules: string[];
    };
    expect(parsed.proxies).toContainEqual(
      expect.objectContaining({
        name: 'ts-server-ts',
        type: 'tailscale',
        hostname: 'server-ts',
        'auth-key': 'tskey-secret',
      }),
    );
    expect(parsed['proxy-groups']).toContainEqual({
      name: 'Tailscale',
      type: 'select',
      proxies: ['ts-server-ts'],
    });
    expect(parsed.rules).toEqual([
      'IP-CIDR,100.64.0.0/10,Tailscale,no-resolve',
      'IP-CIDR,10.23.0.0/16,Tailscale,no-resolve',
      'MATCH,DIRECT',
    ]);
  });

  it('places device Tailscale routes before overlapping shared rules', () => {
    const sharedWithOverlap = SHARED.replace(
      '  - MATCH,DIRECT',
      '  - IP-CIDR,100.64.0.0/10,DIRECT,no-resolve\n  - MATCH,DIRECT',
    );
    const out = buildDeviceConfig(sharedWithOverlap, {}, 'server', {
      tailscale: {
        hostname: 'server-ts',
        acceptRoutes: true,
        udp: true,
        ephemeral: false,
        exitNodeAllowLanAccess: false,
        extraCidrs: [],
      },
    });
    const parsed = parse(out) as { rules: string[] };
    expect(parsed.rules).toEqual([
      'IP-CIDR,100.64.0.0/10,Tailscale,no-resolve',
      'IP-CIDR,100.64.0.0/10,DIRECT,no-resolve',
      'MATCH,DIRECT',
    ]);
  });

  it('blocks device Tailscale while a legacy shared Tailscale node remains', () => {
    const legacy = SHARED.replace(
      'proxies: []',
      'proxies:\n  - {name: old-ts, type: tailscale, hostname: old}',
    );
    const issue = issueOf(() =>
      buildDeviceConfig(legacy, {}, 'server', {
        tailscale: {
          hostname: 'server',
          acceptRoutes: true,
          udp: true,
          ephemeral: false,
          exitNodeAllowLanAccess: false,
          extraCidrs: [],
        },
      }),
    );
    expect(issue.code).toBe('device_tailscale_legacy_conflict');
    expect(issue.message).toContain('先迁移');
  });

  it('rejects node or group names that collide across proxy namespaces', () => {
    const shared = SHARED.replace(
      'proxy-groups: []',
      'proxy-groups:\n  - {name: occupied, type: select, proxies: [DIRECT]}',
    );
    const issue = issueOf(() =>
      buildDeviceConfig(shared, {}, 'server', {
        tailscale: {
          hostname: 'server',
          nodeName: 'occupied',
          acceptRoutes: true,
          udp: true,
          ephemeral: false,
          exitNodeAllowLanAccess: false,
          extraCidrs: [],
        },
      }),
    );
    expect(issue.code).toBe('device_tailscale_name_conflict');
  });
});

/* ─── 预览掩码 ──────────────────────────────────────────────────────── */

describe('redactRenderedYaml', () => {
  it('masks top-level, nested and array-nested sensitive values', () => {
    const out = redactRenderedYaml(`secret: super-secret
mixed-port: 7890
dns:
  password: nested-pw
proxies:
  - name: HK-1
    password: node-pw
  - name: HK-2
    auth-key: tskey-abc
`);
    expect(out).not.toContain('super-secret');
    expect(out).not.toContain('nested-pw');
    expect(out).not.toContain('node-pw');
    expect(out).not.toContain('tskey-abc');
    // 键与非敏感值原样保留 —— 掩的是值，不是结构。
    expect(out).toContain('secret: "***"');
    expect(out).toContain('mixed-port: 7890');
    expect(out).toContain('HK-1');
  });

  it('is case-insensitive on the key name', () => {
    const out = redactRenderedYaml('Secret: x\nAUTH-KEY: y\n');
    expect(out).not.toContain('x');
    expect(out).not.toContain('y');
  });

  it('leaves a document with no sensitive keys semantically intact', () => {
    const out = redactRenderedYaml('mixed-port: 7890\ndns:\n  enable: true\n');
    expect(parse(out)).toEqual({ 'mixed-port': 7890, dns: { enable: true } });
  });

  it('returns unparsable or non-mapping input untouched rather than throwing', () => {
    expect(redactRenderedYaml('- just\n- a\n- list\n')).toBe('- just\n- a\n- list\n');
    expect(redactRenderedYaml('key: [unclosed\n')).toBe('key: [unclosed\n');
  });
});

/* ─── 设备级 Tailscale：多实例与服务分流 ─────────────────────────────── */

const EXTRA_INSTANCE_ID = '22222222-2222-4222-8222-222222222222';

function tailscaleFixture(
  over: Partial<TailscaleDeviceFeature> = {},
): TailscaleDeviceFeature {
  return {
    hostname: 'synthetic-ts',
    acceptRoutes: true,
    udp: true,
    ephemeral: false,
    exitNodeAllowLanAccess: false,
    extraCidrs: [],
    ...over,
  };
}

interface TailscaleRender {
  proxies: Array<Record<string, unknown>>;
  'proxy-groups': Array<Record<string, unknown>>;
  rules: string[];
}

describe('device Tailscale instances', () => {
  it('keeps the historical single-instance output byte for byte', () => {
    const out = buildDeviceConfig(SHARED, {}, 'server', {
      // A legacy record has no explicit routeMode and no serviceRoutes.
      tailscale: tailscaleFixture({ extraCidrs: ['10.23.0.0/16'] }) as never,
    });
    const parsed = parse(out) as TailscaleRender;
    expect(parsed['proxy-groups']).toContainEqual({
      name: 'Tailscale',
      type: 'select',
      proxies: ['ts-synthetic-ts'],
    });
    expect(parsed.rules).toEqual([
      'IP-CIDR,100.64.0.0/10,Tailscale,no-resolve',
      'IP-CIDR,10.23.0.0/16,Tailscale,no-resolve',
      'MATCH,DIRECT',
    ]);
  });

  it('emits an exact host + port conjunction and no broad CIDR in service mode', () => {
    const out = buildDeviceConfig(SHARED, {}, 'server', {
      tailscale: tailscaleFixture({
        routeMode: 'service',
        serviceRoutes: [
          { ip: '100.100.1.2', port: 443 },
          { ip: 'fd7a:115c:a1e0::1', port: 8443 },
        ],
      }) as never,
    });
    const parsed = parse(out) as TailscaleRender;
    expect(parsed.rules).toEqual([
      'AND,((IP-CIDR,100.100.1.2/32,no-resolve),(DST-PORT,443)),Tailscale',
      'AND,((IP-CIDR6,fd7a:115c:a1e0::1/128,no-resolve),(DST-PORT,8443)),Tailscale',
      'MATCH,DIRECT',
    ]);
    expect(parsed.rules.join('\n')).not.toContain('100.64.0.0/10');
  });

  it('renders two instances as separate nodes with service rules before the CIDR instance', () => {
    const out = buildDeviceConfig(SHARED, {}, 'server', {
      tailscale: tailscaleFixture({ hostname: 'legacy-ts' }),
      tailscaleInstances: [
        {
          id: EXTRA_INSTANCE_ID,
          hostname: 'extra-ts',
          routeMode: 'service',
          serviceRoutes: [{ ip: '100.100.1.2', port: 443 }],
          acceptRoutes: true,
          udp: true,
          ephemeral: false,
          exitNodeAllowLanAccess: false,
          extraCidrs: [],
        },
      ],
    } as never);
    const parsed = parse(out) as TailscaleRender;

    expect(parsed.proxies).toContainEqual(
      expect.objectContaining({ name: 'ts-legacy-ts', type: 'tailscale' }),
    );
    expect(parsed.proxies).toContainEqual(
      expect.objectContaining({ name: 'ts-extra-ts', type: 'tailscale' }),
    );
    expect(parsed['proxy-groups']).toContainEqual(
      expect.objectContaining({ name: 'Tailscale', proxies: ['ts-legacy-ts'] }),
    );
    expect(parsed['proxy-groups']).toContainEqual(
      expect.objectContaining({
        name: `Tailscale-${EXTRA_INSTANCE_ID}`,
        proxies: ['ts-extra-ts'],
      }),
    );
    expect(parsed.rules).toEqual([
      `AND,((IP-CIDR,100.100.1.2/32,no-resolve),(DST-PORT,443)),Tailscale-${EXTRA_INSTANCE_ID}`,
      'IP-CIDR,100.64.0.0/10,Tailscale,no-resolve',
      'MATCH,DIRECT',
    ]);
  });

  it('gives additional instances id-based state dirs that survive a hostname edit', () => {
    const instance = (hostname: string) => ({
      id: EXTRA_INSTANCE_ID,
      hostname,
      routeMode: 'service',
      serviceRoutes: [{ ip: '100.100.1.2', port: 443 }],
      acceptRoutes: true,
      udp: true,
      ephemeral: false,
      exitNodeAllowLanAccess: false,
      extraCidrs: [],
    });
    const before = parse(
      buildDeviceConfig(SHARED, {}, 'server', {
        tailscaleInstances: [instance('first-name')],
      } as never),
    ) as TailscaleRender;
    const after = parse(
      buildDeviceConfig(SHARED, {}, 'server', {
        tailscaleInstances: [instance('renamed')],
      } as never),
    ) as TailscaleRender;

    const stateDirOf = (render: TailscaleRender) =>
      render.proxies.find(
        (proxy) => proxy.name === 'ts-first-name' || proxy.name === 'ts-renamed',
      )!['state-dir'];
    expect(stateDirOf(before)).toBe(`./ts-${EXTRA_INSTANCE_ID}`);
    expect(stateDirOf(after)).toBe(`./ts-${EXTRA_INSTANCE_ID}`);
  });

  it('rejects two instances that resolve to the same state directory', () => {
    const issue = issueOf(() =>
      buildDeviceConfig(SHARED, {}, 'server', {
        tailscale: tailscaleFixture({ hostname: 'legacy-ts', stateDir: './shared-ts' }),
        tailscaleInstances: [
          {
            id: EXTRA_INSTANCE_ID,
            hostname: 'extra-ts',
            stateDir: './shared-ts/',
            routeMode: 'service',
            serviceRoutes: [{ ip: '100.100.1.2', port: 443 }],
            acceptRoutes: true,
            udp: true,
            ephemeral: false,
            exitNodeAllowLanAccess: false,
            extraCidrs: [],
          },
        ],
      } as never),
    );
    expect(issue.code).toBe('device_tailscale_state_dir_conflict');
  });

  it('rejects an additional instance whose node or group name collides with the legacy one', () => {
    const issue = issueOf(() =>
      buildDeviceConfig(SHARED, {}, 'server', {
        tailscale: tailscaleFixture({ hostname: 'legacy-ts' }),
        tailscaleInstances: [
          {
            id: EXTRA_INSTANCE_ID,
            hostname: 'extra-ts',
            groupName: 'Tailscale',
            routeMode: 'service',
            serviceRoutes: [{ ip: '100.100.1.2', port: 443 }],
            acceptRoutes: true,
            udp: true,
            ephemeral: false,
            exitNodeAllowLanAccess: false,
            extraCidrs: [],
          },
        ],
      } as never),
    );
    expect(issue.code).toBe('device_tailscale_name_conflict');
  });

  it('leaves other devices and the shared output untouched', () => {
    const withInstances = buildDeviceConfig(SHARED, {}, 'server', {
      tailscale: tailscaleFixture({ hostname: 'legacy-ts' }),
      tailscaleInstances: [
        {
          id: EXTRA_INSTANCE_ID,
          hostname: 'extra-ts',
          routeMode: 'service',
          serviceRoutes: [{ ip: '100.100.1.2', port: 443 }],
          acceptRoutes: true,
          udp: true,
          ephemeral: false,
          exitNodeAllowLanAccess: false,
          extraCidrs: [],
        },
      ],
    } as never);
    expect(buildDeviceConfig(SHARED, {}, 'other', {} as never)).toBe(SHARED);
    const otherDevice = parse(
      buildDeviceConfig(SHARED, {}, 'other', {} as never),
    ) as TailscaleRender;
    expect(otherDevice.proxies).toEqual([]);
    expect(otherDevice.rules).toEqual(['MATCH,DIRECT']);
    expect(withInstances).toContain('extra-ts');
  });
});

describe('device Tailscale duplicate destinations', () => {
  it('rejects two instances claiming the same target IP and port', () => {
    const issue = issueOf(() =>
      buildDeviceConfig(SHARED, {}, 'server', {
        tailscale: tailscaleFixture({
          hostname: 'legacy-ts',
          routeMode: 'service',
          serviceRoutes: [{ ip: '100.100.1.2', port: 443 }],
        }),
        tailscaleInstances: [
          {
            id: EXTRA_INSTANCE_ID,
            hostname: 'extra-ts',
            routeMode: 'service',
            serviceRoutes: [{ ip: '100.100.1.2', port: 443 }],
            acceptRoutes: true,
            udp: true,
            ephemeral: false,
            exitNodeAllowLanAccess: false,
            extraCidrs: [],
          },
        ],
      } as never),
    );
    expect(issue.code).toBe('device_tailscale_service_conflict');
    expect(issue.message).toContain('100.100.1.2:443');
  });

  it('accepts the same IP on a different port', () => {
    const out = buildDeviceConfig(SHARED, {}, 'server', {
      tailscale: tailscaleFixture({
        hostname: 'legacy-ts',
        routeMode: 'service',
        serviceRoutes: [{ ip: '100.100.1.2', port: 443 }],
      }),
      tailscaleInstances: [
        {
          id: EXTRA_INSTANCE_ID,
          hostname: 'extra-ts',
          routeMode: 'service',
          serviceRoutes: [{ ip: '100.100.1.2', port: 8443 }],
          acceptRoutes: true,
          udp: true,
          ephemeral: false,
          exitNodeAllowLanAccess: false,
          extraCidrs: [],
        },
      ],
    } as never);
    const parsed = parse(out) as TailscaleRender;
    expect(parsed.rules).toEqual([
      'AND,((IP-CIDR,100.100.1.2/32,no-resolve),(DST-PORT,443)),Tailscale',
      `AND,((IP-CIDR,100.100.1.2/32,no-resolve),(DST-PORT,8443)),Tailscale-${EXTRA_INSTANCE_ID}`,
      'MATCH,DIRECT',
    ]);
  });
});

describe('device Tailscale additional instance guard', () => {
  it('refuses to render an added instance that has no service route', () => {
    const issue = issueOf(() =>
      buildDeviceConfig(SHARED, {}, 'server', {
        tailscaleInstances: [
          {
            id: EXTRA_INSTANCE_ID,
            hostname: 'extra-ts',
            acceptRoutes: true,
            udp: true,
            ephemeral: false,
            exitNodeAllowLanAccess: false,
            extraCidrs: [],
          },
        ],
      } as never),
    );
    expect(issue.code).toBe('device_tailscale_service_required');
  });
});

describe('device Tailscale group references', () => {
  it('rejects removing the instance that a sub-rule still points at', () => {
    const shared = `${SHARED}sub-rules:
  home:
    - AND,((DOMAIN,service.lan),(DST-PORT,443)),Tailscale
`;
    const issue = issueOf(() => buildDeviceConfig(shared, {}, 'server', {} as never));
    // The shared sub-rule still targets the removed instance group, so the
    // final rendered-config gate refuses to serve a broken device config.
    expect(issue.code).toBe('device_patch_final_invalid');
    expect(issue.message).toMatch(/policy is missing/);
  });

  it('accepts the sub-rule while the referenced instance group exists', () => {
    const shared = `${SHARED}sub-rules:
  home:
    - AND,((DOMAIN,service.lan),(DST-PORT,443)),Tailscale
`;
    const out = buildDeviceConfig(shared, {}, 'server', {
      tailscale: tailscaleFixture({
        hostname: 'legacy-ts',
        routeMode: 'service',
        serviceRoutes: [{ ip: '100.100.1.2', port: 443 }],
      }),
    } as never);
    const parsed = parse(out) as TailscaleRender;
    expect(parsed['proxy-groups']).toContainEqual(expect.objectContaining({ name: 'Tailscale' }));
  });
});

describe('device Tailscale flclash-mesh outputMode', () => {
  const MINIMAL_NO_PROXIES = `mixed-port: 7890
mode: rule
rules:
  - MATCH,DIRECT
`;

  it('emits top-level mesh.tailscale and TAILSCALE CIDR rules without creating proxies or proxy-groups', () => {
    const out = buildDeviceConfig(MINIMAL_NO_PROXIES, {}, 'server', {
      tailscale: tailscaleFixture({
        outputMode: 'flclash-mesh',
        hostname: 'mesh-node',
        authKey: 'tskey-mesh-secret',
        controlUrl: 'https://headscale.example.com',
        stateDir: './ts-custom',
        ephemeral: true,
        acceptRoutes: true,
        udp: false,
        exitNode: '100.64.0.9',
        exitNodeAllowLanAccess: true,
        extraCidrs: ['10.23.0.0/16'],
      }),
    });

    const parsed = parse(out) as Record<string, unknown> & {
      mesh: { tailscale: Record<string, unknown> };
      rules: string[];
    };
    expect(parsed).not.toHaveProperty('proxies');
    expect(parsed).not.toHaveProperty('proxy-groups');
    expect(parsed.mesh.tailscale).toEqual({
      enable: true,
      hostname: 'mesh-node',
      'auth-key': 'tskey-mesh-secret',
      'control-url': 'https://headscale.example.com',
      'state-dir': './ts-custom',
      ephemeral: true,
      'accept-routes': true,
      'exit-node': '100.64.0.9',
      'exit-node-allow-lan-access': true,
    });
    expect(parsed.mesh.tailscale).not.toHaveProperty('udp');
    expect(parsed.mesh.tailscale).not.toHaveProperty('inbound');
    expect(parsed.mesh.tailscale).not.toHaveProperty('name');
    expect(parsed.mesh.tailscale).not.toHaveProperty('type');
    expect(parsed.rules).toEqual([
      'IP-CIDR,100.64.0.0/10,TAILSCALE,no-resolve',
      'IP-CIDR,10.23.0.0/16,TAILSCALE,no-resolve',
      'MATCH,DIRECT',
    ]);

    const redacted = redactRenderedYaml(out);
    expect(redacted).not.toContain('tskey-mesh-secret');
    expect(parse(redacted)).toMatchObject({
      mesh: { tailscale: { 'auth-key': '***' } },
    });
  });

  it('routes service-mode rules to TAILSCALE and preserves existing sibling mesh keys', () => {
    const sharedWithMesh = `${SHARED}mesh:
  keep: true
`;
    const out = buildDeviceConfig(sharedWithMesh, {}, 'server', {
      tailscale: tailscaleFixture({
        outputMode: 'flclash-mesh',
        hostname: 'mesh-svc',
        routeMode: 'service',
        serviceRoutes: [
          { ip: '100.100.1.2', port: 443 },
          { ip: 'fd7a:115c:a1e0::1', port: 8443 },
        ],
      }),
    });
    const parsed = parse(out) as TailscaleRender & {
      mesh: { keep: boolean; tailscale: Record<string, unknown> };
    };
    expect(parsed.proxies).toEqual([]);
    expect(parsed['proxy-groups']).toEqual([]);
    expect(parsed.mesh.keep).toBe(true);
    expect(parsed.mesh.tailscale.enable).toBe(true);
    expect(parsed.mesh.tailscale).not.toHaveProperty('udp');
    expect(parsed.mesh.tailscale).not.toHaveProperty('inbound');
    expect(parsed.rules).toEqual([
      'AND,((IP-CIDR,100.100.1.2/32,no-resolve),(DST-PORT,443)),TAILSCALE',
      'AND,((IP-CIDR6,fd7a:115c:a1e0::1/128,no-resolve),(DST-PORT,8443)),TAILSCALE',
      'MATCH,DIRECT',
    ]);
  });

  it('replaces a null top-level mesh key cleanly', () => {
    const out = buildDeviceConfig(`${MINIMAL_NO_PROXIES}mesh: null\n`, {}, 'server', {
      tailscale: tailscaleFixture({ outputMode: 'flclash-mesh', hostname: 'mesh-null' }),
    });
    const parsed = parse(out) as { mesh: { tailscale: Record<string, unknown> } };
    expect(parsed.mesh.tailscale).toMatchObject({ enable: true, hostname: 'mesh-null' });
  });

  it('rejects mesh.tailscale conflicts, invalid mesh type, legacy tailscale proxies, and multiple instances', () => {
    const withMeshTailscale = `${SHARED}mesh:\n  tailscale:\n    enable: true\n`;
    expect(
      issueOf(() =>
        buildDeviceConfig(withMeshTailscale, {}, 'server', {
          tailscale: tailscaleFixture({ outputMode: 'flclash-mesh' }),
        }),
      ).code,
    ).toBe('device_tailscale_mesh_conflict');

    expect(
      issueOf(() =>
        buildDeviceConfig(`${SHARED}mesh: invalid\n`, {}, 'server', {
          tailscale: tailscaleFixture({ outputMode: 'flclash-mesh' }),
        }),
      ).code,
    ).toBe('device_feature_section_invalid');

    const withLegacyProxy = SHARED.replace(
      'proxies: []',
      'proxies:\n  - {name: old-ts, type: tailscale, hostname: old}',
    );
    expect(
      issueOf(() =>
        buildDeviceConfig(withLegacyProxy, {}, 'server', {
          tailscale: tailscaleFixture({ outputMode: 'flclash-mesh' }),
        }),
      ).code,
    ).toBe('device_tailscale_legacy_conflict');

    expect(
      issueOf(() =>
        buildDeviceConfig(SHARED, {}, 'server', {
          tailscale: tailscaleFixture({ outputMode: 'flclash-mesh', hostname: 'mesh-primary' }),
          tailscaleInstances: [
            {
              id: EXTRA_INSTANCE_ID,
              hostname: 'extra-ts',
              routeMode: 'service',
              serviceRoutes: [{ ip: '100.100.1.2', port: 443 }],
              acceptRoutes: true,
              udp: true,
              ephemeral: false,
              exitNodeAllowLanAccess: false,
              extraCidrs: [],
            },
          ],
        }),
      ).code,
    ).toBe('device_tailscale_flclash_mesh_single_instance');

    expect(
      issueOf(() =>
        buildDeviceConfig(SHARED, {}, 'server', {
          tailscaleInstances: [
            {
              id: EXTRA_INSTANCE_ID,
              hostname: 'extra-ts',
              outputMode: 'flclash-mesh',
              routeMode: 'service',
              serviceRoutes: [{ ip: '100.100.1.2', port: 443 }],
              acceptRoutes: true,
              udp: true,
              ephemeral: false,
              exitNodeAllowLanAccess: false,
              extraCidrs: [],
            },
          ],
        }),
      ).code,
    ).toBe('device_tailscale_instance_output_mode_invalid');
  });

  it('keeps explicit mihomo outputMode identical to omitted outputMode', () => {
    const omitted = buildDeviceConfig(SHARED, {}, 'server', {
      tailscale: tailscaleFixture({ hostname: 'same-host' }),
    });
    const explicit = buildDeviceConfig(SHARED, {}, 'server', {
      tailscale: tailscaleFixture({ hostname: 'same-host', outputMode: 'mihomo' }),
    });
    expect(explicit).toBe(omitted);
  });
});

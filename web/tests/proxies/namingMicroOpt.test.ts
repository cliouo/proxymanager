import { describe, expect, it } from 'vitest';
import {
  applyRenameTemplate,
  formatNodeName,
  withRawIdentity,
  type RenameTemplateConfig,
} from '@/lib/proxies/naming';

function makeProxy(
  name: string,
  server: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return withRawIdentity(
    {
      name,
      type: 'ss',
      server,
      port: 443,
      cipher: 'aes-128-gcm',
      password: 'p',
      ...extra,
    },
    { key: 'airport', label: '机场A' },
  );
}

describe('naming micro-optimizations parity', () => {
  it('reuses pass-1 recognition with identical output across templates, aliases, collision suffixes and idempotent re-runs', () => {
    const configs: RenameTemplateConfig[] = [
      { template: '${emoji}${region}${?tags: ${tags}} ${index}${?rate: ${rate}}' },
      { template: '${emoji}${region} ${source}${?note: ${note}} ${index}', sourceAliases: { airport: '专线源' } },
      { template: '${emoji}${region} ${source} ${index}', sourceAliases: { airport: '香港' } },
      { template: '${emoji}${region}${?note: ${note}}' },
    ];
    const proxies = [
      makeProxy('香港 IEPL 01 1.5x', 'hk1.example.com'),
      makeProxy('🇭🇰 香港 02 #2', 'hk2.example.com'),
      makeProxy('日本 Tokyo 专线源 03', 'jp3.example.com'),
      makeProxy('🇺🇸 美国 Los Angeles 2x', 'us4.example.com'),
      makeProxy('台湾 05', 'tw5.example.com'),
    ];

    for (const config of configs) {
      const first = applyRenameTemplate(proxies, config);
      expect(first.proxies[0].name).toContain('香港');
      // Idempotence: second pass over formatted output produces identical names.
      const second = applyRenameTemplate(first.proxies, config);
      expect(second.proxies.map((p) => p.name)).toEqual(first.proxies.map((p) => p.name));

      // Direct parity check for every node: formatNodeName WITHOUT preRecognized
      // matches applyRenameTemplate (which hoists pass-1 preRecognized).
      for (const proxy of proxies) {
        const single = applyRenameTemplate([proxy], config);
        const expectedSingle = formatNodeName({
          name: String(proxy.name),
          type: 'ss',
          source: { key: 'airport', label: '机场A' },
          index: 1,
          indexWidth: 2,
          config,
        });
        expect(single.proxies[0].name).toBe(expectedSingle);
      }
    }
  });

  it('skips dialer-proxy remap passes when absent and remaps dialer-proxy accurately when present', () => {
    const config: RenameTemplateConfig = { template: '${emoji}${region} ${index}' };
    const plain = [
      makeProxy('香港 01', 'hk1.example.com'),
      makeProxy('日本 02', 'jp2.example.com'),
    ];
    const plainRes = applyRenameTemplate(plain, config);
    expect(plainRes.proxies.map((p) => p.name)).toEqual(['🇭🇰香港 01', '🇯🇵日本 02']);
    expect(plainRes.proxies.every((p) => p['dialer-proxy'] === undefined)).toBe(true);

    const chained = [
      makeProxy('香港 01', 'hk1.example.com'),
      makeProxy('日本 02', 'jp2.example.com', { 'dialer-proxy': '香港 01' }),
    ];
    const chainedRes = applyRenameTemplate(chained, config);
    expect(chainedRes.proxies.map((p) => p.name)).toEqual(['🇭🇰香港 01', '🇯🇵日本 02']);
    expect(chainedRes.proxies[1]['dialer-proxy']).toBe('🇭🇰香港 01');
  });
});

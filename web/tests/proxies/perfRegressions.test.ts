import { describe, expect, it } from 'vitest';
import { isSafeRuntimeRegex } from '@/lib/proxies/regexSafety';
import { applyOperators, type ClashProxy } from '@/lib/proxies/operators';
import { applyRenameTemplate, recognizeName } from '@/lib/proxies/naming';
import { analyzeSourceFacts } from '@/lib/proxies/namingHealth';
import { tryBase64Decode } from '@/lib/proxies/uriToClash';

describe('regexSafety LRU cache determinism', () => {
  it('keys cache by both flags and pattern and preserves fail-closed bounds', () => {
    expect(isSafeRuntimeRegex('^HK-\\d+$', 'i')).toBe(true);
    expect(isSafeRuntimeRegex('^HK-\\d+$', 'i')).toBe(true);
    expect(isSafeRuntimeRegex('^HK-\\d+$', 'iv')).toBe(false);
    expect(isSafeRuntimeRegex('(a+)+$', 'i')).toBe(false);
    expect(isSafeRuntimeRegex('(a+)+$', 'i')).toBe(false);
    expect(isSafeRuntimeRegex('a'.repeat(513), 'i')).toBe(false);
    expect(isSafeRuntimeRegex('', 'i')).toBe(false);
  });

  it('stays deterministic across LRU eviction beyond 2048 distinct patterns', () => {
    for (let i = 0; i < 2_100; i += 1) {
      expect(isSafeRuntimeRegex(`^node-${i}$`, 'i')).toBe(true);
    }
    expect(isSafeRuntimeRegex('^node-0$', 'i')).toBe(true);
    expect(isSafeRuntimeRegex('(a+)+$', 'i')).toBe(false);
  });
});

describe('operators precompiled useless regexes & collator', () => {
  it('filters built-in and extra useless patterns and rejects empty-matching extra', () => {
    const proxies: ClashProxy[] = [
      { name: '剩余流量：100 GB', type: 'ss', server: 'a.example', port: 443 },
      { name: 'CUSTOM-AD 01', type: 'ss', server: 'b.example', port: 443 },
      { name: 'HK 10', type: 'ss', server: 'c.example', port: 443 },
      { name: 'HK 2', type: 'ss', server: 'd.example', port: 443 },
    ];
    const { proxies: out } = applyOperators(proxies, [
      { id: 'u1', kind: 'filter-useless', extra: ['custom-ad'] },
      { id: 's1', kind: 'sort', by: 'name', order: 'asc' },
    ]);
    expect(out.map((p) => p.name)).toEqual(['HK 2', 'HK 10']);

    expect(() =>
      applyOperators(proxies, [{ id: 'u2', kind: 'filter-useless', extra: ['.*'] }]),
    ).toThrow(/empty string/i);
  });
});

describe('naming linear collision counter & fast recognition parity', () => {
  it('resolves large collision sets deterministically while respecting pre-existing #N names', () => {
    const proxies: Record<string, unknown>[] = [
      { name: '🇭🇰 香港 #3', type: 'ss', server: 'keep.example', port: 443 },
      ...Array.from({ length: 300 }, (_, i) => ({
        name: `HK Node ${i}`,
        type: 'ss',
        server: `s${i}.example`,
        port: 443,
      })),
    ];
    const result = applyRenameTemplate(proxies, { template: '${emoji} ${region}' });
    const names = result.proxies.map((p) => p.name as string);
    expect(new Set(names).size).toBe(301);
    expect(names[0]).toBe('🇭🇰 香港 #3');
    expect(names[1]).toBe('🇭🇰 香港');
    expect(names[2]).toBe('🇭🇰 香港 #2');
    expect(names[3]).toBe('🇭🇰 香港 #4');
    expect(result.collisionNodes).toHaveLength(1);
    expect(result.collisionNodes[0].participants).toHaveLength(300);
  });

  it('recognizeName with computeAmbiguity:false matches semantic fields exactly', () => {
    const samples = [
      '🇭🇰 香港 IEPL 中转 2x 01',
      '🇯🇵 Tokyo 落地 Nexitally 1.5x',
      '🇺🇸 US-West 直连 02',
    ];
    for (const sample of samples) {
      const full = recognizeName(sample);
      const fast = recognizeName(sample, undefined, { computeAmbiguity: false });
      expect(fast.region).toBe(full.region);
      expect(fast.route).toBe(full.route);
      expect(fast.entry).toBe(full.entry);
      expect(fast.vendor).toBe(full.vendor);
      expect(fast.rate).toBe(full.rate);
      expect(fast.tags).toEqual(full.tags);
      expect(fast.base).toBe(full.base);
    }
  });

  it('analyzeSourceFacts preserves drift detection in single pass', () => {
    const proxies = [
      { name: 'HK 1000x node', type: 'ss', server: 'a.example', port: 443 },
      { name: 'SG 隧道 01', type: 'ss', server: 'b.example', port: 443 },
      { name: '🇭🇰 香港 01', type: 'ss', server: 'c.example', port: 443 },
    ];
    const [report] = analyzeSourceFacts(proxies);
    const driftFields = report.drift.map((d) => d.field).sort();
    expect(driftFields).toEqual(['rate', 'route']);
  });
});

describe('uriToClash canonical base64 O(1) padding bit check', () => {
  it('accepts canonical padding and rejects non-zero trailing bits', () => {
    // remainder === 2: 'a' -> 'YQ==' / 'YQ' (canonical), 'YR==' / 'YR' (non-zero low 4 bits)
    expect(tryBase64Decode('YQ==')).toBe('a');
    expect(tryBase64Decode('YQ')).toBe('a');
    expect(tryBase64Decode('YR==')).toBeNull();
    expect(tryBase64Decode('YR')).toBeNull();
    // remainder === 3: 'ab' -> 'YWI=' / 'YWI' (canonical), 'YWJ=' / 'YWJ' (non-zero low 2 bits)
    expect(tryBase64Decode('YWI=')).toBe('ab');
    expect(tryBase64Decode('YWI')).toBe('ab');
    expect(tryBase64Decode('YWJ=')).toBeNull();
    expect(tryBase64Decode('YWJ')).toBeNull();
    // URL-safe variant
    expect(tryBase64Decode('YWJj')).toBe('abc');
  });
});

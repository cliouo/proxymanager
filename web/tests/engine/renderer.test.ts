import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { renderBase, renderRule } from '@/lib/engine/renderer';
import type { Rule } from '@/schemas';

const FIXTURE = readFileSync(resolve(__dirname, '../fixtures/sample-base.yaml'), 'utf8');

function makeRule(overrides: Partial<Rule>): Rule {
  return {
    id: 'test-id',
    anchor: 'manual',
    type: 'DOMAIN',
    value: 'example.com',
    policy: '香港',
    rank: 100,
    source: 'manual',
    added_at: 1716000000,
    updated_at: 1716000000,
    ...overrides,
  };
}

describe('renderRule', () => {
  it('formats DOMAIN-SUFFIX as type,value,policy', () => {
    expect(
      renderRule(makeRule({ type: 'DOMAIN-SUFFIX', value: 'emby.media', policy: '香港' })),
    ).toBe('DOMAIN-SUFFIX,emby.media,香港');
  });

  it('formats MATCH without value field', () => {
    expect(renderRule(makeRule({ type: 'MATCH', value: '', policy: '默认' }))).toBe('MATCH,默认');
  });

  it('formats RULE-SET correctly', () => {
    expect(renderRule(makeRule({ type: 'RULE-SET', value: 'cn_ip', policy: '直连' }))).toBe(
      'RULE-SET,cn_ip,直连',
    );
  });

  it('appends a single modifier after the policy', () => {
    expect(
      renderRule(makeRule({ type: 'GEOIP', value: 'lan', policy: '直连', options: ['no-resolve'] })),
    ).toBe('GEOIP,lan,直连,no-resolve');
  });

  it('appends multiple modifiers in order', () => {
    expect(
      renderRule(
        makeRule({ type: 'IP-CIDR', value: '0.0.0.0/8', policy: 'DIRECT', options: ['no-resolve', 'src'] }),
      ),
    ).toBe('IP-CIDR,0.0.0.0/8,DIRECT,no-resolve,src');
  });

  it('ignores an empty options array', () => {
    expect(
      renderRule(makeRule({ type: 'DOMAIN', value: 'x.com', policy: '香港', options: [] })),
    ).toBe('DOMAIN,x.com,香港');
  });

  it('ignores options on MATCH', () => {
    expect(
      renderRule(makeRule({ type: 'MATCH', value: '', policy: '默认', options: ['no-resolve'] })),
    ).toBe('MATCH,默认');
  });

  it('formats AND/OR/NOT logic rules as type,payload,policy', () => {
    expect(
      renderRule(
        makeRule({
          type: 'AND',
          value: '((NETWORK,UDP),(DST-PORT,3478))',
          policy: 'DIRECT',
        }),
      ),
    ).toBe('AND,((NETWORK,UDP),(DST-PORT,3478)),DIRECT');
  });
});

describe('renderBase', () => {
  it('injects rules at the matching anchor, sorted by rank', () => {
    const rules: Rule[] = [
      makeRule({ id: 'b', anchor: 'manual', value: 'b.com', rank: 20 }),
      makeRule({ id: 'a', anchor: 'manual', value: 'a.com', rank: 10 }),
      makeRule({ id: 'c', anchor: 'manual', value: 'c.com', rank: 30 }),
    ];
    const result = renderBase(FIXTURE, rules);
    const lines = result.content.split('\n');
    const idx = lines.findIndex((l) => l.includes('=== ANCHOR: manual ==='));
    expect(lines[idx + 1].trim()).toBe('- DOMAIN,a.com,香港');
    expect(lines[idx + 2].trim()).toBe('- DOMAIN,b.com,香港');
    expect(lines[idx + 3].trim()).toBe('- DOMAIN,c.com,香港');
  });

  it('keeps an active MATCH terminal when a normal late rule is appended with a higher rank', () => {
    const base = [
      'mode: rule',
      'rules:',
      '  # === ANCHOR: late ===',
    ].join('\n');
    const result = renderBase(base, [
      makeRule({
        id: 'starter-match',
        anchor: 'late',
        type: 'MATCH',
        value: '',
        policy: 'DIRECT',
        rank: 100,
      }),
      makeRule({
        id: 'later-create',
        anchor: 'late',
        type: 'DOMAIN-SUFFIX',
        value: 'example.com',
        policy: 'DIRECT',
        rank: 110,
      }),
    ]);

    expect(parse(result.content)).toMatchObject({
      rules: ['DOMAIN-SUFFIX,example.com,DIRECT', 'MATCH,DIRECT'],
    });
  });

  it('does not treat a parked MATCH as terminal', () => {
    const base = ['mode: rule', 'rules:', '  # === ANCHOR: late ==='].join('\n');
    const result = renderBase(base, [
      makeRule({
        id: 'parked-match',
        anchor: 'late',
        type: 'MATCH',
        value: '',
        policy: 'DIRECT',
        rank: 10,
        enabled: false,
      }),
      makeRule({
        id: 'active-domain',
        anchor: 'late',
        type: 'DOMAIN',
        value: 'example.com',
        policy: 'DIRECT',
        rank: 20,
      }),
    ]);

    expect(parse(result.content)).toMatchObject({ rules: ['DOMAIN,example.com,DIRECT'] });
  });

  it('preserves anchor marker line and original indentation', () => {
    const rules: Rule[] = [makeRule({ value: 'preserve.com' })];
    const result = renderBase(FIXTURE, rules);
    expect(result.content).toContain('  # === ANCHOR: manual ===');
    expect(result.content).toContain('  - DOMAIN,preserve.com,香港');
  });

  it('leaves anchor markers untouched when there are no rules for them', () => {
    const result = renderBase(FIXTURE, []);
    expect(result.content).toContain('# === ANCHOR: prelude ===');
    expect(result.content).toContain('# === ANCHOR: manual ===');
    expect(result.content).toContain('# === ANCHOR: late ===');
    expect(result.anchorsApplied.every((s) => s.ruleCount === 0)).toBe(true);
  });

  it('materialises a markers-only rules block as an empty array, not null', () => {
    const result = renderBase(
      [
        'mode: rule',
        'rules:',
        '  # === ANCHOR: prelude ===',
        '  # === ANCHOR: manual ===',
        '  # === ANCHOR: late ===',
      ].join('\n'),
      [],
    );

    expect(parse(result.content)).toMatchObject({ rules: [] });
    expect(result.content).toContain('rules: []');
    expect(result.content).toContain('# === ANCHOR: manual ===');
  });

  it('reports rules whose anchor is not present in base as unmatched', () => {
    const rules: Rule[] = [makeRule({ anchor: 'nonexistent' })];
    const result = renderBase(FIXTURE, rules);
    expect(result.unmatchedAnchors).toEqual(['nonexistent']);
  });

  it('produces a stable 8-char buildId', () => {
    const rules: Rule[] = [makeRule({})];
    const a = renderBase(FIXTURE, rules);
    const b = renderBase(FIXTURE, rules);
    expect(a.buildId).toEqual(b.buildId);
    expect(a.buildId).toMatch(/^[0-9a-f]{8}$/);
  });

  it('produces a different buildId when rules change', () => {
    const a = renderBase(FIXTURE, [makeRule({ value: 'a.com' })]);
    const b = renderBase(FIXTURE, [makeRule({ value: 'b.com' })]);
    expect(a.buildId).not.toEqual(b.buildId);
  });

  it('skips parked rules (enabled === false) but keeps active and legacy ones', () => {
    const rules: Rule[] = [
      makeRule({ id: 'on', anchor: 'manual', value: 'on.com', rank: 10 }),
      makeRule({ id: 'off', anchor: 'manual', value: 'off.com', rank: 20, enabled: false }),
      makeRule({ id: 'legacy', anchor: 'manual', value: 'legacy.com', rank: 30 }),
    ];
    const result = renderBase(FIXTURE, rules);
    expect(result.content).toContain('- DOMAIN,on.com,香港');
    expect(result.content).toContain('- DOMAIN,legacy.com,香港');
    expect(result.content).not.toContain('off.com');
    const map = Object.fromEntries(result.anchorsApplied.map((s) => [s.anchor, s.ruleCount]));
    expect(map.manual).toBe(2);
  });

  it('treats enabled === true identically to a missing enabled field', () => {
    const a = renderBase(FIXTURE, [makeRule({ value: 'x.com', enabled: true })]);
    const b = renderBase(FIXTURE, [makeRule({ value: 'x.com' })]);
    expect(a.content).toEqual(b.content);
    expect(a.buildId).toEqual(b.buildId);
  });

  it('aggregates rule counts per anchor', () => {
    const rules: Rule[] = [
      makeRule({ id: '1', anchor: 'manual', value: 'a.com' }),
      makeRule({ id: '2', anchor: 'manual', value: 'b.com' }),
      makeRule({ id: '3', anchor: 'late', value: 'c.com' }),
    ];
    const result = renderBase(FIXTURE, rules);
    const map = Object.fromEntries(result.anchorsApplied.map((s) => [s.anchor, s.ruleCount]));
    expect(map).toEqual({ prelude: 0, manual: 2, late: 1 });
  });

  it('emits rule-providers for RULE-SET references nested inside AND/OR/NOT rules', () => {
    const base = [
      'mode: rule',
      '# === RULE-PROVIDERS ===',
      'rules:',
      '  # === ANCHOR: manual ===',
    ].join('\n');
    const result = renderBase(
      base,
      [
        makeRule({
          id: 'logic-rs',
          anchor: 'manual',
          type: 'AND',
          value: '((RULE-SET,cn_domain),(NETWORK,TCP))',
          policy: 'DIRECT',
        }),
      ],
      {
        providers: [
          {
            id: 'rs-1',
            name: 'cn_domain',
            source: 'local',
            format: 'yaml',
            behavior: 'domain',
            content: 'payload:\n  - +.cn\n',
            updated_at: 1,
          },
        ],
      },
    );
    expect(result.ruleProvidersApplied).toEqual(['cn_domain']);
    expect(result.content).toContain('cn_domain:');
    expect(result.content).toContain('- AND,((RULE-SET,cn_domain),(NETWORK,TCP)),DIRECT');
  });
});

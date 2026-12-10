import type { BackendRule } from './messages';

interface IndexedRule {
  rule: BackendRule;
  order: number;
}

/**
 * O(labels) domain-covering index that preserves the exact first-match
 * precedence of the original linear scan over an anchor's rule list.
 */
export interface CoveringRuleIndex {
  readonly exactDomain: ReadonlyMap<string, IndexedRule>;
  readonly domainSuffix: ReadonlyMap<string, IndexedRule>;
}

export function buildCoveringRuleIndex(
  existing: readonly BackendRule[],
): CoveringRuleIndex {
  const exactDomain = new Map<string, IndexedRule>();
  const domainSuffix = new Map<string, IndexedRule>();

  for (let i = 0; i < existing.length; i += 1) {
    const rule = existing[i];
    if (rule.type === 'DOMAIN') {
      if (!exactDomain.has(rule.value)) {
        exactDomain.set(rule.value, { rule, order: i });
      }
    } else if (rule.type === 'DOMAIN-SUFFIX') {
      if (!domainSuffix.has(rule.value)) {
        domainSuffix.set(rule.value, { rule, order: i });
      }
    }
  }

  return { exactDomain, domainSuffix };
}

/**
 * Find the earliest existing rule (under the same anchor) that already routes
 * `value` for `type`. DOMAIN-SUFFIX rules cover their own value plus any
 * subdomain (`foo.youtube.com` is covered by `DOMAIN-SUFFIX youtube.com`).
 */
export function findCoveringRule(
  value: string,
  type: 'DOMAIN' | 'DOMAIN-SUFFIX',
  index: CoveringRuleIndex,
): BackendRule | null {
  let best: IndexedRule | undefined;

  if (type === 'DOMAIN') {
    best = index.exactDomain.get(value);
  }

  // Check exact suffix match first, then walk each parent label boundary.
  const exactSuffix = index.domainSuffix.get(value);
  if (exactSuffix && (!best || exactSuffix.order < best.order)) {
    best = exactSuffix;
  }

  let dot = value.indexOf('.');
  while (dot !== -1) {
    const parent = value.slice(dot + 1);
    if (parent) {
      const candidate = index.domainSuffix.get(parent);
      if (candidate && (!best || candidate.order < best.order)) {
        best = candidate;
      }
    }
    dot = value.indexOf('.', dot + 1);
  }

  return best?.rule ?? null;
}

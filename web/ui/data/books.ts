'use client';

import { request, withoutConditionalEtag } from './api';
import type { ProxyGroup, Rule, RulePageMeta } from './types';

export interface GroupBook {
  groups: ProxyGroup[];
  version: number;
}

export interface RuleBook {
  rules: Rule[];
  version: number;
}

const RULE_PAGE_LIMIT = 500;
const RULE_PAGE_CONCURRENCY = 4;

/** Unified fetcher shared by `useGroups` and `useGroupBook` under `p:${profileId}:groups-book`. */
export async function fetchGroupBook(profileId: string): Promise<GroupBook> {
  const res = await request<{ data: ProxyGroup[]; meta?: { configVersion?: number } }>('/proxy-groups', {
    query: { profileId },
  });
  return {
    groups: (res.data ?? []).slice().sort((a, b) => a.rank - b.rank),
    version: res.meta?.configVersion ?? 0,
  };
}

/**
 * Unified fetcher shared by `useAllRules` and `useRuleBook` under `p:${profileId}:rule-book`.
 * Page 1 discovers `meta.total`, then pages 2..P are fetched in parallel batches.
 */
export async function fetchRuleBook(profileId: string): Promise<RuleBook> {
  return withoutConditionalEtag(async () => {
    const first = await request<{ data: Rule[]; meta: RulePageMeta }>('/rules', {
      query: { profileId, limit: RULE_PAGE_LIMIT, offset: 0 },
    });
    const total = Math.min(first.meta.total, 20_000);
    let version = first.meta.configVersion;
    if (first.data.length >= total || first.data.length === 0) {
      return { rules: first.data, version };
    }
    const offsets: number[] = [];
    for (let offset = first.data.length; offset < total; offset += RULE_PAGE_LIMIT) {
      offsets.push(offset);
    }
    const pages: Rule[][] = [first.data];
    for (let i = 0; i < offsets.length; i += RULE_PAGE_CONCURRENCY) {
      const batch = offsets.slice(i, i + RULE_PAGE_CONCURRENCY);
      const results = await Promise.all(
        batch.map((offset) =>
          request<{ data: Rule[]; meta: RulePageMeta }>('/rules', {
            query: { profileId, limit: RULE_PAGE_LIMIT, offset },
          }),
        ),
      );
      for (const page of results) {
        version = page.meta.configVersion;
        pages.push(page.data);
      }
    }
    return { rules: pages.flat(), version };
  });
}

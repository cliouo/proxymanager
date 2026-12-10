'use client';

import { request, withoutConditionalEtag } from './api';
import { noteConfigVersion } from './query';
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
  const version = res.meta?.configVersion ?? 0;
  if (version > 0) noteConfigVersion(version);
  return {
    groups: (res.data ?? []).slice().sort((a, b) => a.rank - b.rank),
    version,
  };
}

/**
 * Unified fetcher shared by `useAllRules` and `useRuleBook` under `p:${profileId}:rule-book`.
 * Page 1 participates in conditional `If-None-Match`: on 304 Not Modified, `NotModifiedError`
 * short-circuits before pages 2..P so `fetchQuery` returns the cached full `RuleBook`.
 */
export async function fetchRuleBook(profileId: string): Promise<RuleBook> {
  const first = await request<{ data: Rule[]; meta: RulePageMeta }>('/rules', {
    query: { profileId, limit: RULE_PAGE_LIMIT, offset: 0 },
  });
  const total = Math.min(first.meta.total, 20_000);
  let version = first.meta.configVersion;
  if (version > 0) noteConfigVersion(version);
  if (first.data.length >= total || first.data.length === 0) {
    return { rules: first.data, version };
  }
  const offsets: number[] = [];
  for (let offset = first.data.length; offset < total; offset += RULE_PAGE_LIMIT) {
    offsets.push(offset);
  }
  const pages: Rule[][] = [first.data];
  return withoutConditionalEtag(async () => {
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
    if (version > 0) noteConfigVersion(version);
    return { rules: pages.flat(), version };
  });
}

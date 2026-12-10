'use client';

import { keys, queries, type QueryDescriptor } from '@/ui/data/hooks';
import { getQueryData, prefetchQuery } from '@/ui/data/query';
import type { Profile } from '@/ui/data/types';
import { fetchLedgerHead, LEDGER_KEY } from '@/ui/features/history/ledger';

/**
 * Intent prefetch: when a link is hovered, focused or pressed, start the
 * lightweight requests its page will make. Heavy paginated rulebooks are
 * intentionally skipped on casual hover to avoid amplification storms.
 */

type Plan = Array<QueryDescriptor<unknown>>;

const PREFETCH_STALE_MS = 30_000;

function profileSection(section: string, profile: Profile): Plan {
  const id = profile.id;
  switch (section) {
    case '':
      return [queries.dashboard(id), queries.groups(id), queries.devices(id)];
    case 'groups':
      return [queries.groups(id), queries.templates(), queries.ruleSummary(id)];
    case 'rules':
      return [
        queries.anchors(id),
        queries.policies(id),
        queries.groups(id),
        queries.ruleSets(id),
      ];
    case 'devices':
      return [queries.devices(id), queries.dashboard(id)];
    case 'chains':
      return [queries.chains(id), queries.groups(id), queries.ruleSummary(id)];
    case 'base':
      return [queries.base(id), queries.groups(id), queries.ruleSummary(id)];
    case 'output':
      return [];
    default:
      return [];
  }
}

function planFor(href: string, active: Profile | null): Plan {
  const path = href.split(/[?#]/)[0];
  const scoped = path.match(/^\/p\/([^/]+)(?:\/([^/]+))?/);
  if (scoped) {
    const name = decodeURIComponent(scoped[1]);
    const profile = getQueryData<Profile[]>(keys.profiles)?.find((p) => p.name === name);
    return profile ? profileSection(scoped[2] ?? '', profile) : [];
  }
  const detail = path.match(/^\/(sources|pools)\/([^/]+)$/);
  if (detail) {
    const id = decodeURIComponent(detail[2]);
    return detail[1] === 'sources'
      ? [queries.source(id), queries.usage('subscription', id)]
      : [queries.pool(id), queries.usage('collection', id)];
  }
  switch (path) {
    case '/sources':
    case '/pools':
      return [queries.sources(), queries.pools(), ...(active ? [queries.meta(active.id)] : [])];
    case '/rule-sets':
      return active
        ? [queries.ruleSets(active.id), queries.meta(active.id), queries.policies(active.id)]
        : [];
    case '/history':
      return [{ key: LEDGER_KEY, fetcher: () => fetchLedgerHead() }];
    default:
      return [];
  }
}

export function prefetchHref(href: string, active: Profile | null = null): void {
  for (const q of planFor(href, active)) {
    prefetchQuery(q.key, q.fetcher, Math.max(q.staleTime ?? PREFETCH_STALE_MS, PREFETCH_STALE_MS));
  }
}

/** Module-scoped timer map so inline `intentProps()` calls across re-renders never orphan hover timers. */
const hoverTimers = new Map<string, ReturnType<typeof setTimeout>>();

function clearHoverTimer(token: string): void {
  const existing = hoverTimers.get(token);
  if (existing) {
    clearTimeout(existing);
    hoverTimers.delete(token);
  }
}

/**
 * Props for a link-like element: prefetch after a short hover (so sweeping the
 * pointer across a menu doesn't fire every item), at once on focus or press.
 */
export function intentProps(href: string, active: Profile | null = null) {
  const token = `${href}|${active?.id ?? ''}`;
  const now = () => {
    clearHoverTimer(token);
    prefetchHref(href, active);
  };
  return {
    onPointerEnter: () => {
      if (!hoverTimers.has(token)) {
        hoverTimers.set(
          token,
          setTimeout(() => {
            hoverTimers.delete(token);
            prefetchHref(href, active);
          }, 180),
        );
      }
    },
    onPointerLeave: () => clearHoverTimer(token),
    onFocus: now,
    onPointerDown: now,
  };
}

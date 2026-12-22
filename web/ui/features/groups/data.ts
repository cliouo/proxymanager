'use client';

import { useMemo } from 'react';
import { api, ApiError } from '@/ui/data/api';
import { fetchGroupBook, type GroupBook } from '@/ui/data/books';
import { keys, refreshProfile, refreshShared, usePools, usePreview, useSources } from '@/ui/data/hooks';
import { getQueryData, invalidate, setQueryData, useQuery } from '@/ui/data/query';
import type { Profile, ProxyGroup, ProxyGroupTemplate, SubscriptionAdminView } from '@/ui/data/types';
import { profileSourceIds, sameDraft, toDraft, type CatalogLike } from './model';

/* ─── versioned group list ───────────────────────────────────────────── */

export type { GroupBook };

export const bookKey = (profileId: string) => keys.scoped(profileId, 'groups-book');

export const fetchBook = fetchGroupBook;

export function useGroupBook(profileId: string) {
  return useQuery<GroupBook>(bookKey(profileId), () => fetchBook(profileId), { staleTime: 30_000 });
}

/** Replace one group in the cached list right away (the refetch confirms it). */
export function putGroupLocally(profileId: string, group: ProxyGroup) {
  setQueryData<GroupBook>(bookKey(profileId), (book) =>
    book
      ? {
          ...book,
          groups: book.groups.some((g) => g.id === group.id)
            ? book.groups.map((g) => (g.id === group.id ? group : g))
            : [...book.groups, group].sort((a, b) => a.rank - b.rank),
        }
      : { groups: [group], version: 0 },
  );
}

export function afterGroupWrite(profileId: string) {
  refreshProfile(profileId);
}

/* ─── writes ─────────────────────────────────────────────────────────── */

export const groupApi = {
  create: (profileId: string, body: Record<string, unknown>) =>
    api.post<ProxyGroup>('/proxy-groups', body, { profileId }),
  patch: (profileId: string, id: string, body: Record<string, unknown>) =>
    api.patch<ProxyGroup>(`/proxy-groups/${id}`, body, { profileId }),
  remove: (profileId: string, id: string) => api.del(`/proxy-groups/${id}`, { profileId }),
};

/** The group was changed elsewhere after the form was filled in. */
export class GroupConflictError extends Error {
  constructor() {
    super('这个策略组刚刚在别处被修改过，请确认后再保存');
    this.name = 'GroupConflictError';
  }
}

/**
 * Save an edit against the version it was based on. The version is global, so
 * a 412 is retried once when this group itself is untouched; otherwise the
 * fresh list is shown and the caller decides.
 */
export async function patchGroup(
  profileId: string,
  group: ProxyGroup,
  patch: Record<string, unknown>,
): Promise<ProxyGroup> {
  const key = bookKey(profileId);
  const version = getQueryData<GroupBook>(key)?.version;
  try {
    return await groupApi.patch(profileId, group.id, {
      ...patch,
      ...(version ? { expectedVersion: version } : {}),
    });
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 412) throw error;
    const fresh = await fetchBook(profileId);
    const current = fresh.groups.find((g) => g.id === group.id);
    setQueryData<GroupBook>(key, fresh);
    if (!current || !sameDraft(toDraft(current), toDraft(group))) throw new GroupConflictError();
    return groupApi.patch(profileId, group.id, { ...patch, expectedVersion: fresh.version });
  }
}

/**
 * Persist a new order. Optimistic: the list shows it immediately; a stale
 * version (someone else wrote in between) is retried once against the fresh
 * list when the set of groups is unchanged, otherwise the order rolls back.
 */
export async function reorderGroups(profileId: string, ordered: ProxyGroup[]): Promise<void> {
  const key = bookKey(profileId);
  const before = getQueryData<GroupBook>(key);
  if (!before) return;
  const orderedIds = ordered.map((g) => g.id);
  setQueryData<GroupBook>(key, {
    version: before.version,
    groups: ordered.map((g, i) => ({ ...g, rank: (i + 1) * 10 })),
  });
  const send = (expectedVersion: number) =>
    api.post<ProxyGroup[]>('/proxy-groups/reorder', { orderedIds, expectedVersion }, { profileId });
  try {
    try {
      await send(before.version);
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 412) throw error;
      const fresh = await fetchBook(profileId);
      const sameSet =
        fresh.groups.length === orderedIds.length && fresh.groups.every((g) => orderedIds.includes(g.id));
      if (!sameSet) throw error;
      await send(fresh.version);
    }
  } catch (error) {
    setQueryData<GroupBook>(key, before);
    throw error;
  } finally {
    afterGroupWrite(profileId);
  }
}

/* ─── templates (global) ─────────────────────────────────────────────── */

export const templateApi = {
  create: (body: Record<string, unknown>) => api.post<ProxyGroupTemplate>('/proxy-group-templates', body),
  patch: (id: string, body: Record<string, unknown>) =>
    api.patch<ProxyGroupTemplate>(`/proxy-group-templates/${id}`, body),
  remove: (id: string) => api.del(`/proxy-group-templates/${id}`),
};

/** Templates are shared by every profile: refresh the list and every profile's render. */
export function afterTemplateWrite() {
  invalidate(keys.templates);
  refreshShared();
}

/* ─── node catalog ───────────────────────────────────────────────────── */

export interface NodeCatalog extends CatalogLike {
  loading: boolean;
  /** The final config failed to render; node data is unavailable. */
  error: unknown;
  /** Node data is shown but its latest refresh failed, so it may be outdated. */
  outdated: boolean;
  sources: SubscriptionAdminView[] | undefined;
  subsById: Map<string, SubscriptionAdminView>;
  /** Subscriptions feeding this profile (null while loading). */
  profileSubIds: Set<string> | null;
}

export function useNodeCatalog(profile: Profile): NodeCatalog {
  const preview = usePreview(profile, { view: 'meta' });
  const sources = useSources();
  const pools = usePools();
  return useMemo(() => {
    const types = preview.data?.node_types ? new Map(Object.entries(preview.data.node_types)) : null;
    return {
      names: preview.data?.node_names ?? null,
      bySub: preview.data?.nodes_by_sub ?? null,
      types,
      hasProviders: preview.data?.has_proxy_providers,
      loading: preview.isLoading,
      error: preview.data ? null : preview.error,
      outdated: !!preview.data && !!preview.error,
      sources: sources.data,
      subsById: new Map((sources.data ?? []).map((s) => [s.id, s])),
      profileSubIds: profileSourceIds(profile, sources.data, pools.data),
    };
  }, [preview.data, preview.error, preview.isLoading, sources.data, pools.data, profile]);
}

/** Readable reason for a failed render (first issue, else the message). */
export function renderErrorText(error: unknown): string {
  if (error instanceof ApiError) return error.issues[0]?.message ?? error.detail ?? error.title;
  if (error instanceof Error) return error.message;
  return String(error);
}

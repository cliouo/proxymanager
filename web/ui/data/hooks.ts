'use client';

import { useCallback, useMemo } from 'react';
import { api, ApiError, request, type Query } from './api';
import { fetchGroupBook, fetchRuleBook, type GroupBook, type RuleBook } from './books';
import { invalidate, noteConfigVersion, setQueryData, useQuery, type QueryOptions, type QueryResult } from './query';
import type {
  BaseData,
  ChainSummary,
  Collection,
  DashboardData,
  DevicePreview,
  HistoryPage,
  MetaData,
  ParsedConfig,
  PreviewData,
  Profile,
  ProxyGroup,
  ProxyGroupTemplate,
  PublicDevice,
  Rule,
  RulePageMeta,
  RuleSet,
  RuleSetListItem,
  RuleSummary,
  SetupApiStatus,
  SourceUsage,
  SubscriptionAdminView,
  AssistantConfig,
  WorkspaceData,
} from './types';

/* ─── keys ────────────────────────────────────────────────────────────── */

export const keys = {
  profiles: 'profiles',
  sourceLabels: 'source-labels',
  setup: 'setup',
  sources: 'sources',
  source: (id: string) => `source:${id}`,
  sourceUsage: (id: string) => `source-usage:${id}`,
  pools: 'pools',
  pool: (id: string) => `pool:${id}`,
  poolUsage: (id: string) => `pool-usage:${id}`,
  templates: 'templates',
  ruleSet: (id: string) => `rule-set:${id}`,
  history: 'history',
  assistantConfig: 'assistant-config',
  scoped: (pid: string, name: string) => `p:${pid}:${name}`,
};

const scope = (profileId: string) => ({ profileId });

/* ─── global resources ───────────────────────────────────────────────── */

export function useProfiles() {
  return useQuery<Profile[]>(keys.profiles, () => api.get<Profile[]>('/profiles'), {
    staleTime: 60_000,
  });
}

export function useSetupStatus(enabled = true) {
  return useQuery<SetupApiStatus>(
    enabled ? keys.setup : null,
    () => api.get<SetupApiStatus>('/setup/status'),
    { staleTime: 60_000 },
  );
}

export function useSources(enabled = true) {
  return useDescribed(enabled ? queries.sources() : null);
}

export function useSource(id: string | null) {
  return useDescribed(id ? queries.source(id) : null);
}

export function useSourceUsage(kind: 'subscription' | 'collection', id: string | null) {
  return useDescribed(id ? queries.usage(kind, id) : null);
}

export function usePools(enabled = true) {
  return useDescribed(enabled ? queries.pools() : null);
}

export function usePool(id: string | null) {
  return useDescribed(id ? queries.pool(id) : null);
}

export function useGroupTemplates() {
  return useDescribed(queries.templates());
}

export function useRuleSet(id: string | null) {
  return useQuery<RuleSet>(id ? keys.ruleSet(id) : null, () => api.get<RuleSet>(`/rule-sets/${id}`));
}

export function useHistory(limit = 60) {
  return useQuery<HistoryPage>(`${keys.history}:${limit}`, () =>
    request<HistoryPage>('/history', { query: { limit } }),
  );
}

export function useAssistantConfig(enabled = true) {
  return useQuery<AssistantConfig | null>(enabled ? keys.assistantConfig : null, async () => {
    try {
      return await api.get<AssistantConfig>('/assistant/config');
    } catch (error) {
      if ((error as { status?: number }).status === 404) return null;
      throw error;
    }
  });
}

/* ─── profile-scoped resources ───────────────────────────────────────── */

/**
 * Key + fetcher (+ freshness) per resource, shared by the hooks below and by
 * intent prefetch (ui/shell/prefetch.ts), so a hovered link warms exactly the
 * cache entries its page will read.
 */
export interface QueryDescriptor<T> {
  key: string;
  fetcher: () => Promise<T>;
  staleTime?: number;
  conditional?: boolean;
}

export type { GroupBook, RuleBook };
export { fetchGroupBook, fetchRuleBook };

export const groupBookKey = (profileId: string) => keys.scoped(profileId, 'groups-book');
export const ruleBookKey = (profileId: string) => keys.scoped(profileId, 'rule-book');
export const workspaceKey = (profileId: string) => keys.scoped(profileId, 'workspace');

export async function fetchWorkspace(profileId: string): Promise<WorkspaceData | null> {
  try {
    const raw = await request<{ data?: WorkspaceData } & Partial<WorkspaceData>>(
      `/profiles/${encodeURIComponent(profileId)}/workspace`,
    );
    const data = (raw && typeof raw === 'object' && 'data' in raw && raw.data ? raw.data : raw) as WorkspaceData;
    if (!data || typeof data !== 'object' || !data.dashboard) return null;
    if (typeof data.configVersion === 'number' && data.configVersion > 0) {
      noteConfigVersion(data.configVersion);
    }
    const targetId = data.profile?.id ?? profileId;
    if (Array.isArray(data.profiles)) setQueryData(keys.profiles, data.profiles);
    if (data.sourceLabels && typeof data.sourceLabels === 'object') {
      setQueryData(keys.sourceLabels, data.sourceLabels);
    }
    setQueryData(keys.scoped(targetId, 'dashboard'), data.dashboard);
    if (Array.isArray(data.proxyGroups)) {
      setQueryData<GroupBook>(groupBookKey(targetId), {
        groups: data.proxyGroups.slice().sort((a, b) => a.rank - b.rank),
        version: data.configVersion ?? 0,
      });
    }
    if (Array.isArray(data.devices)) setQueryData(keys.scoped(targetId, 'devices'), data.devices);
    if (data.ruleSummary) setQueryData(keys.scoped(targetId, 'rule-summary'), data.ruleSummary);
    return data;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

export const queries = {
  sources: (): QueryDescriptor<SubscriptionAdminView[]> => ({
    key: keys.sources,
    fetcher: () => api.get<SubscriptionAdminView[]>('/subscriptions'),
    staleTime: 30_000,
  }),
  pools: (): QueryDescriptor<Collection[]> => ({
    key: keys.pools,
    fetcher: () => api.get<Collection[]>('/collections'),
    staleTime: 30_000,
  }),
  source: (id: string): QueryDescriptor<SubscriptionAdminView> => ({
    key: keys.source(id),
    fetcher: () => api.get<SubscriptionAdminView>(`/subscriptions/${id}`),
    staleTime: 30_000,
  }),
  pool: (id: string): QueryDescriptor<Collection> => ({
    key: keys.pool(id),
    fetcher: () => api.get<Collection>(`/collections/${id}`),
    staleTime: 30_000,
  }),
  usage: (kind: 'subscription' | 'collection', id: string): QueryDescriptor<SourceUsage> => ({
    key: kind === 'subscription' ? keys.sourceUsage(id) : keys.poolUsage(id),
    fetcher: () => api.get<SourceUsage>(`/${kind === 'subscription' ? 'subscriptions' : 'collections'}/${id}/usage`),
    staleTime: 30_000,
  }),
  templates: (): QueryDescriptor<ProxyGroupTemplate[]> => ({
    key: keys.templates,
    fetcher: () => api.get<ProxyGroupTemplate[]>('/proxy-group-templates'),
    staleTime: 60_000,
  }),
  workspace: (pid: string): QueryDescriptor<WorkspaceData | null> => ({
    key: workspaceKey(pid),
    fetcher: () => fetchWorkspace(pid),
    staleTime: 30_000,
  }),
  dashboard: (pid: string): QueryDescriptor<DashboardData> => ({
    key: keys.scoped(pid, 'dashboard'),
    fetcher: () => api.get<DashboardData>('/dashboard', scope(pid)),
    staleTime: 30_000,
  }),
  meta: (pid: string): QueryDescriptor<MetaData> => ({
    key: keys.scoped(pid, 'meta'),
    fetcher: () => api.get<MetaData>('/meta', scope(pid)),
    staleTime: 60_000,
  }),
  groups: (pid: string): QueryDescriptor<GroupBook> => ({
    key: groupBookKey(pid),
    fetcher: () => fetchGroupBook(pid),
    staleTime: 30_000,
  }),
  policies: (pid: string): QueryDescriptor<string[]> => ({
    key: keys.scoped(pid, 'policies'),
    fetcher: () => api.get<string[]>('/policies', scope(pid)),
    staleTime: 60_000,
  }),
  anchors: (pid: string): QueryDescriptor<string[]> => ({
    key: keys.scoped(pid, 'anchors'),
    fetcher: () => api.get<string[]>('/anchors', scope(pid)),
    staleTime: 60_000,
  }),
  ruleSummary: (pid: string): QueryDescriptor<RuleSummary> => ({
    key: keys.scoped(pid, 'rule-summary'),
    fetcher: () => api.get<RuleSummary>('/rules/summary', scope(pid)),
    staleTime: 30_000,
  }),
  allRules: (pid: string): QueryDescriptor<RuleBook> => ({
    key: ruleBookKey(pid),
    fetcher: () => fetchRuleBook(pid),
    staleTime: 30_000,
  }),
  ruleSets: (pid: string): QueryDescriptor<RuleSetListItem[]> => ({
    key: keys.scoped(pid, 'rule-sets'),
    fetcher: () => api.get<RuleSetListItem[]>('/rule-sets', scope(pid)),
    staleTime: 30_000,
  }),
  base: (pid: string): QueryDescriptor<BaseData> => ({
    key: keys.scoped(pid, 'base'),
    fetcher: () => api.get<BaseData>('/base', scope(pid)),
    staleTime: 60_000,
  }),
  preview: (profile: Profile, view: 'full' | 'meta' = 'full'): QueryDescriptor<PreviewData> => ({
    key: keys.scoped(profile.id, view === 'meta' ? 'preview-meta' : 'preview'),
    fetcher: () =>
      api.get<PreviewData>(
        `/preview/${encodeURIComponent(profile.name)}`,
        view === 'meta' ? { ...scope(profile.id), view: 'meta' } : scope(profile.id),
      ),
    staleTime: 60_000,
  }),
  parsed: (pid: string): QueryDescriptor<ParsedConfig> => ({
    key: keys.scoped(pid, 'parsed'),
    fetcher: () => api.get<ParsedConfig>('/base/parsed', scope(pid)),
    staleTime: 60_000,
  }),
  devices: (pid: string): QueryDescriptor<PublicDevice[]> => ({
    key: keys.scoped(pid, 'devices'),
    fetcher: () => api.get<PublicDevice[]>(`/profiles/${pid}/devices`),
    staleTime: 30_000,
  }),
  chains: (pid: string): QueryDescriptor<ChainSummary> => ({
    key: keys.scoped(pid, 'chains'),
    fetcher: () => api.get<ChainSummary>('/scenarios/chained-proxy', scope(pid)),
    staleTime: 30_000,
  }),
};

/** useQuery over a descriptor; `null` disables it. */
function useDescribed<T>(descriptor: QueryDescriptor<T> | null, options?: QueryOptions) {
  return useQuery<T>(descriptor?.key ?? null, descriptor?.fetcher ?? noFetch, {
    ...(descriptor?.staleTime !== undefined ? { staleTime: descriptor.staleTime } : {}),
    ...(descriptor?.conditional !== undefined ? { conditional: descriptor.conditional } : {}),
    ...options,
  });
}

const noFetch = () => Promise.reject(new Error('disabled query'));

export function useWorkspace(profileId: string | null, options?: QueryOptions) {
  return useDescribed(profileId ? queries.workspace(profileId) : null, options);
}

export function useDashboard(profileId: string | null, options?: QueryOptions) {
  return useDescribed(profileId ? queries.dashboard(profileId) : null, options);
}

export function useMeta(profileId: string | null) {
  return useDescribed(profileId ? queries.meta(profileId) : null);
}

export function useGroups(profileId: string | null): QueryResult<ProxyGroup[]> {
  const book = useDescribed(profileId ? queries.groups(profileId) : null);
  const refetch = useCallback(async () => (await book.refetch())?.groups, [book.refetch]);
  const mutate = useCallback(
    (updater: ProxyGroup[] | ((current: ProxyGroup[] | undefined) => ProxyGroup[])) => {
      book.mutate((current) => ({
        version: current?.version ?? 0,
        groups:
          typeof updater === 'function' ? updater(current?.groups) : updater,
      }));
    },
    [book.mutate],
  );
  return useMemo(
    () => ({
      data: book.data?.groups,
      error: book.error,
      isLoading: book.isLoading,
      isValidating: book.isValidating,
      refetch,
      mutate,
    }),
    [book.data, book.error, book.isLoading, book.isValidating, refetch, mutate],
  );
}

export function usePolicies(profileId: string | null) {
  return useDescribed(profileId ? queries.policies(profileId) : null);
}

export function useAnchors(profileId: string | null) {
  return useDescribed(profileId ? queries.anchors(profileId) : null);
}

export function useRuleSummary(profileId: string | null) {
  return useDescribed(profileId ? queries.ruleSummary(profileId) : null);
}

export interface RuleQuery {
  anchor?: string;
  policy?: string;
  type?: string;
  enabled?: 'true' | 'false';
  q?: string;
  limit?: number;
  offset?: number;
  sort?: string;
}

export function useRules(profileId: string | null, query: RuleQuery) {
  const q: Query = { ...query, ...(profileId ? scope(profileId) : {}) };
  const qs = new URLSearchParams(
    Object.entries(query).flatMap(([k, v]) => (v === undefined || v === '' ? [] : [[k, String(v)]])),
  ).toString();
  return useQuery<{ data: Rule[]; meta: RulePageMeta }>(
    profileId ? keys.scoped(profileId, `rules?${qs}`) : null,
    () => request<{ data: Rule[]; meta: RulePageMeta }>('/rules', { query: q }),
    { keepPrevious: true },
  );
}

/** Every rule of a profile (unified with fetchRuleBook; pages 2..P run in parallel). */
export async function fetchAllRules(profileId: string): Promise<Rule[]> {
  return (await fetchRuleBook(profileId)).rules;
}

export function useAllRules(profileId: string | null): QueryResult<Rule[]> {
  const book = useDescribed(profileId ? queries.allRules(profileId) : null);
  const refetch = useCallback(async () => (await book.refetch())?.rules, [book.refetch]);
  const mutate = useCallback(
    (updater: Rule[] | ((current: Rule[] | undefined) => Rule[])) => {
      book.mutate((current) => ({
        version: current?.version ?? 0,
        rules: typeof updater === 'function' ? updater(current?.rules) : updater,
      }));
    },
    [book.mutate],
  );
  return useMemo(
    () => ({
      data: book.data?.rules,
      error: book.error,
      isLoading: book.isLoading,
      isValidating: book.isValidating,
      refetch,
      mutate,
    }),
    [book.data, book.error, book.isLoading, book.isValidating, refetch, mutate],
  );
}

export function useRuleSets(profileId: string | null) {
  return useDescribed(profileId ? queries.ruleSets(profileId) : null);
}

export function useBase(profileId: string | null) {
  return useDescribed(profileId ? queries.base(profileId) : null);
}

export function usePreview(profile: Profile | null, options?: QueryOptions & { view?: 'full' | 'meta' }) {
  const { view = 'full', ...queryOptions } = options ?? {};
  return useDescribed(profile ? queries.preview(profile, view) : null, queryOptions);
}

export function useParsed(profileId: string | null) {
  return useDescribed(profileId ? queries.parsed(profileId) : null);
}

export function useDevices(profileId: string | null) {
  return useDescribed(profileId ? queries.devices(profileId) : null);
}

export function useDevice(profileId: string | null, deviceId: string | null) {
  return useQuery<PublicDevice>(
    profileId && deviceId ? keys.scoped(profileId, `device:${deviceId}`) : null,
    () => api.get<PublicDevice>(`/profiles/${profileId}/devices/${deviceId}`),
  );
}

export function useDevicePreview(profileId: string | null, deviceId: string | null) {
  return useQuery<DevicePreview>(
    profileId && deviceId ? keys.scoped(profileId, `device-preview:${deviceId}`) : null,
    () => api.get<DevicePreview>(`/profiles/${profileId}/devices/${deviceId}/preview`),
  );
}

export function useChains(profileId: string | null) {
  return useDescribed(profileId ? queries.chains(profileId) : null);
}

/* ─── invalidation helpers ───────────────────────────────────────────── */

/** Anything profile-scoped changed: refresh that profile's views + history. */
export function refreshProfile(profileId: string) {
  invalidate(`p:${profileId}:`, keys.history);
}

/** A shared resource changed (source / pool / rule-set): every profile's render may differ. */
export function refreshShared() {
  invalidate(
    keys.sources,
    'source:',
    'source-usage:',
    keys.pools,
    'pool:',
    'pool-usage:',
    'rule-set:',
    keys.profiles,
    keys.sourceLabels,
    keys.history,
    (key) => key.startsWith('p:'),
  );
}

export function refreshProfiles() {
  invalidate(keys.profiles, keys.sourceLabels, keys.setup, keys.history);
}

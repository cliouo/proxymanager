import { compileGoRegex } from '@/lib/proxies/filterMatch';
import {
  adapterTypeName,
  applyMemberOrder,
  computeMinimalOrderPrefix,
  MAX_MEMBER_PREFERENCES,
  MemberPatternError,
  mergeOfflineSlots,
  resolveGroupMembers,
  type ResolvedGroupMembers,
} from '@/lib/proxies/groupMembers';
import type {
  Collection,
  Profile,
  ProxyGroup,
  ProxyGroupTemplate,
  ProxyGroupType,
  SubscriptionAdminView,
} from '@/ui/data/types';
import { BUILTIN_LABEL, BUILTIN_POLICIES, isBuiltinPolicy } from '@/ui/viz/lines';

/* ─── constants ──────────────────────────────────────────────────────── */

export const DEFAULT_TEST_URL = 'https://www.gstatic.com/generate_204';
export const GROUP_TYPE_ORDER: ProxyGroupType[] = ['select', 'url-test', 'fallback', 'load-balance'];
export const HEALTH_TYPES: ProxyGroupType[] = ['url-test', 'fallback', 'load-balance'];
export const isHealthType = (type: string) => (HEALTH_TYPES as string[]).includes(type);

export const LB_STRATEGIES = [
  { value: 'consistent-hashing', label: '一致性哈希', description: '同一个目标网站总是走同一个成员' },
  { value: 'round-robin', label: '轮询', description: '新连接依次分给每个成员' },
  { value: 'sticky-sessions', label: '粘性会话', description: '同一来源访问同一目标时，一段时间内保持同一成员' },
] as const;

/** Mihomo AdapterType names accepted by `exclude-type`, with the YAML `type:` they cover. */
export const ADAPTER_TYPES: Array<{ value: string; yaml: string }> = [
  { value: 'Shadowsocks', yaml: 'ss' },
  { value: 'ShadowsocksR', yaml: 'ssr' },
  { value: 'Vmess', yaml: 'vmess' },
  { value: 'Vless', yaml: 'vless' },
  { value: 'Trojan', yaml: 'trojan' },
  { value: 'Hysteria', yaml: 'hysteria' },
  { value: 'Hysteria2', yaml: 'hysteria2' },
  { value: 'Tuic', yaml: 'tuic' },
  { value: 'WireGuard', yaml: 'wireguard' },
  { value: 'AnyTLS', yaml: 'anytls' },
  { value: 'Snell', yaml: 'snell' },
  { value: 'Socks5', yaml: 'socks5' },
  { value: 'Http', yaml: 'http' },
  { value: 'Ssh', yaml: 'ssh' },
  { value: 'Mieru', yaml: 'mieru' },
  { value: 'Direct', yaml: 'direct' },
];

/** Quick-fill patterns for region groups. Two-letter codes are guarded so `US` never matches `RUSSIA`. */
export const REGION_PRESETS = [
  { code: 'HK', label: '香港', name: '香港节点', pattern: '(?i)港|HK|Hong ?Kong' },
  { code: 'TW', label: '台湾', name: '台湾节点', pattern: '(?i)台湾|台北|TW|Taiwan' },
  { code: 'JP', label: '日本', name: '日本节点', pattern: '(?i)日本|东京|大阪|JP|Japan|Tokyo|Osaka' },
  { code: 'SG', label: '新加坡', name: '新加坡节点', pattern: '(?i)新加坡|狮城|SG|Singapore' },
  { code: 'US', label: '美国', name: '美国节点', pattern: '(?i)美国|洛杉矶|纽约|圣何塞|(?<![A-Za-z])US(?![A-Za-z])|United States' },
  { code: 'KR', label: '韩国', name: '韩国节点', pattern: '(?i)韩国|首尔|KR|Korea|Seoul' },
  { code: 'GB', label: '英国', name: '英国节点', pattern: '(?i)英国|伦敦|(?<![A-Za-z])UK(?![A-Za-z])|United Kingdom|London' },
  { code: 'DE', label: '德国', name: '德国节点', pattern: '(?i)德国|法兰克福|(?<![A-Za-z])DE(?![A-Za-z])|Germany|Frankfurt' },
] as const;

/* ─── membership modes ───────────────────────────────────────────────── */

/** How members are sourced. Maps 1:1 to `kind` (manual / filter|all / single-sub / raw). */
export type MemberMode = 'manual' | 'auto' | 'bound' | 'raw';

export function modeOf(group: Pick<ProxyGroup, 'kind' | 'include-all-proxies'>): MemberMode {
  if (group.kind === 'single-sub') return 'bound';
  if (group.kind === 'raw') return 'raw';
  return group['include-all-proxies'] ? 'auto' : 'manual';
}

/* ─── draft (form state) ─────────────────────────────────────────────── */

export interface Draft {
  name: string;
  type: ProxyGroupType;
  hidden: boolean;
  mode: MemberMode;
  proxies: string[];
  /** include-all-proxies (only edited directly for raw groups; auto mode forces it on). */
  includeAll: boolean;
  filter: string;
  excludeFilter: string;
  excludeType: string[];
  boundSubscriptionId: string;
  /** Minimal ordered prefix of the final members; empty = default order. */
  memberOrder: string[];
  /** Exact node names left out of the dynamic/bound source. */
  excludedNodes: string[];
  url: string;
  interval: string;
  tolerance: string;
  timeout: string;
  lazy: boolean | undefined;
  expectedStatus: string;
  maxFailedTimes: string;
  strategy: string;
  templateId: string;
  emptyFallback: string;
  dialerProxy: string;
  disableUdp: boolean | undefined;
  icon: string;
  routingMark: string;
  section: string;
  notes: string;
}

const str = (value: number | undefined) => (value === undefined ? '' : String(value));

export function toDraft(g: ProxyGroup): Draft {
  return {
    name: g.name,
    type: g.type,
    hidden: !!g.hidden,
    mode: modeOf(g),
    proxies: g.proxies ?? [],
    includeAll: !!g['include-all-proxies'],
    filter: g.filter ?? '',
    excludeFilter: g['exclude-filter'] ?? '',
    excludeType: g['exclude-type'] ? g['exclude-type'].split('|').filter(Boolean) : [],
    boundSubscriptionId: g.bound_subscription_id ?? '',
    memberOrder: g.member_order ?? [],
    excludedNodes: g.excluded_nodes ?? [],
    url: g.url ?? '',
    interval: str(g.interval),
    tolerance: str(g.tolerance),
    timeout: str(g.timeout),
    lazy: g.lazy,
    expectedStatus: g['expected-status'] ?? '',
    maxFailedTimes: str(g['max-failed-times']),
    strategy: g.strategy ?? '',
    templateId: g.template_id ?? '',
    emptyFallback: g['empty-fallback'] ?? '',
    dialerProxy: g['dialer-proxy'] ?? '',
    disableUdp: g['disable-udp'],
    icon: g.icon ?? '',
    routingMark: str(g['routing-mark']),
    section: g.section ?? '',
    notes: g.notes ?? '',
  };
}

export const sameDraft = (a: Draft, b: Draft) => JSON.stringify(a) === JSON.stringify(b);

const int = (value: string): number | undefined => {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const n = Number(trimmed);
  return Number.isInteger(n) ? n : undefined;
};
const text = (value: string) => value.trim() || undefined;

type ApiRecord = Record<string, unknown>;

/** The API-level member fields a draft stands for. */
function membershipFields(d: Draft, original: ProxyGroup | null): ApiRecord {
  const excludeType = d.excludeType.length ? d.excludeType.join('|') : undefined;
  const preferences = {
    member_order: d.memberOrder.length ? d.memberOrder : undefined,
    excluded_nodes: d.excludedNodes.length ? d.excludedNodes : undefined,
  };
  switch (d.mode) {
    case 'manual':
      return {
        kind: 'manual',
        proxies: d.proxies,
        'include-all-proxies': false,
        filter: undefined,
        'exclude-filter': undefined,
        'exclude-type': undefined,
        bound_subscription_id: undefined,
        member_order: undefined,
        excluded_nodes: undefined,
      };
    case 'auto':
      return {
        kind: d.filter.trim() ? 'filter' : 'all',
        proxies: d.proxies,
        'include-all-proxies': true,
        filter: text(d.filter),
        'exclude-filter': text(d.excludeFilter),
        'exclude-type': excludeType,
        bound_subscription_id: undefined,
        ...preferences,
      };
    case 'bound':
      return {
        kind: 'single-sub',
        proxies: [],
        'include-all-proxies': false,
        filter: undefined,
        'exclude-filter': undefined,
        'exclude-type': undefined,
        bound_subscription_id: d.boundSubscriptionId || undefined,
        ...preferences,
      };
    default:
      return {
        kind: 'raw',
        proxies: d.proxies,
        'include-all-proxies': d.includeAll,
        filter: text(d.filter),
        'exclude-filter': text(d.excludeFilter),
        'exclude-type': excludeType,
        bound_subscription_id: original?.bound_subscription_id,
        ...preferences,
      };
  }
}

/** Full API representation of a draft (`undefined` = field absent). */
export function draftToApi(d: Draft, original: ProxyGroup | null): ApiRecord {
  return {
    name: d.name.trim(),
    type: d.type,
    hidden: d.hidden,
    ...membershipFields(d, original),
    url: text(d.url),
    interval: int(d.interval),
    tolerance: int(d.tolerance),
    timeout: int(d.timeout),
    lazy: d.lazy,
    'expected-status': text(d.expectedStatus),
    'max-failed-times': int(d.maxFailedTimes),
    strategy: d.strategy || undefined,
    template_id: d.templateId || undefined,
    'empty-fallback': d.emptyFallback || undefined,
    'dialer-proxy': d.dialerProxy || undefined,
    'disable-udp': d.disableUdp,
    icon: text(d.icon),
    'routing-mark': int(d.routingMark),
    section: text(d.section),
    notes: text(d.notes),
  };
}

function currentApi(g: ProxyGroup): ApiRecord {
  const record = g as unknown as ApiRecord;
  return {
    ...record,
    hidden: !!g.hidden,
    proxies: g.proxies ?? [],
    'include-all-proxies': !!g['include-all-proxies'],
  };
}

/** Fields the PATCH endpoint can clear with `null`. Anything else cannot be removed once set. */
const NULLABLE = new Set([
  'filter',
  'exclude-filter',
  'exclude-type',
  'empty-fallback',
  'dialer-proxy',
  'section',
  'notes',
  'template_id',
  'bound_subscription_id',
  'member_order',
  'excluded_nodes',
]);

const same = (a: unknown, b: unknown) =>
  Array.isArray(a) || Array.isArray(b) ? JSON.stringify(a ?? []) === JSON.stringify(b ?? []) : a === b;

/** Minimal PATCH body: only changed fields; cleared strings become `null`. */
export function buildPatch(group: ProxyGroup, d: Draft): ApiRecord {
  const target = draftToApi(d, group);
  const current = currentApi(group);
  const patch: ApiRecord = {};
  for (const [key, value] of Object.entries(target)) {
    if (same(current[key], value)) continue;
    if (value === undefined) {
      if (NULLABLE.has(key)) patch[key] = null;
      continue;
    }
    patch[key] = value;
  }
  // A new source clears stored preferences server-side unless the same request
  // carries the ones chosen for it — so send them even when they look unchanged.
  if ('bound_subscription_id' in patch) {
    for (const key of ['member_order', 'excluded_nodes']) {
      if (target[key] !== undefined) patch[key] = target[key];
    }
  }
  return patch;
}

/**
 * Order and exclusions name members of one source, so switching the source
 * starts clean; switching back to what is stored brings the stored ones back.
 */
export function sourceChange(
  d: Draft,
  next: { mode?: MemberMode; boundSubscriptionId?: string },
  original: ProxyGroup,
): Partial<Draft> {
  const sourceOf = (x: Pick<Draft, 'mode' | 'boundSubscriptionId'>) =>
    x.mode === 'bound' ? x.boundSubscriptionId : null;
  const target = { ...d, ...next };
  if (sourceOf(target) === sourceOf(d)) return next;
  const stored = toDraft(original);
  const keep = sourceOf(target) === sourceOf(stored);
  return {
    ...next,
    memberOrder: keep ? stored.memberOrder : [],
    excludedNodes: keep ? stored.excludedNodes : [],
  };
}

/** POST body for a brand-new group (copy / presets). */
export function createBody(d: Draft): ApiRecord {
  const body = draftToApi(d, null);
  const out: ApiRecord = {};
  for (const [key, value] of Object.entries(body)) {
    if (value === undefined) continue;
    if (key === 'hidden' && value === false) continue;
    if (key === 'include-all-proxies' && value === false) continue;
    if (key === 'proxies' && Array.isArray(value) && value.length === 0 && d.mode !== 'manual') continue;
    out[key] = value;
  }
  return out;
}

/* ─── validation ─────────────────────────────────────────────────────── */

export type DraftErrors = Partial<Record<keyof Draft | 'members', string>>;

const NOT_CLEARABLE = '保存后无法清空这一项，请填一个值';

export function validateDraft(
  d: Draft,
  ctx: { original: ProxyGroup | null; otherNames: Set<string>; regexError: string | null; excludeError: string | null },
): DraftErrors {
  const errors: DraftErrors = {};
  const name = d.name.trim();
  if (!name) errors.name = '名字不能为空';
  else if (ctx.otherNames.has(name)) errors.name = '已经有同名的策略组';
  else if (isBuiltinPolicy(name)) errors.name = `${name} 是内置策略，不能用作名字`;

  if (d.mode === 'manual' && d.proxies.length === 0) errors.members = '至少添加一个成员';
  if (d.mode === 'bound' && !d.boundSubscriptionId) errors.members = '请选择要绑定的订阅源';
  if ((d.mode === 'auto' || d.mode === 'raw') && ctx.regexError) errors.filter = ctx.regexError;
  if ((d.mode === 'auto' || d.mode === 'raw') && ctx.excludeError) errors.excludeFilter = ctx.excludeError;

  if (Math.max(d.memberOrder.length, d.excludedNodes.length) > MAX_MEMBER_PREFERENCES && d.mode !== 'manual') {
    errors.members = `自定义排序或排除最多记录 ${MAX_MEMBER_PREFERENCES} 个成员，请恢复默认顺序或减少排除`;
  }

  const numeric: Array<[keyof Draft, number]> = [
    ['interval', 1],
    ['tolerance', 0],
    ['timeout', 1],
    ['maxFailedTimes', 1],
  ];
  for (const [key, min] of numeric) {
    const raw = (d[key] as string).trim();
    if (!raw) continue;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min) errors[key] = min === 0 ? '请输入不小于 0 的整数' : '请输入正整数';
  }
  if (d.routingMark.trim() && !Number.isInteger(Number(d.routingMark.trim()))) errors.routingMark = '请输入整数';
  if (d.url.trim() && !/^https?:\/\//i.test(d.url.trim())) errors.url = '测速地址需要以 http:// 或 https:// 开头';

  const o = ctx.original;
  if (o) {
    const cleared: Array<[keyof Draft, unknown]> = [
      ['url', o.url],
      ['interval', o.interval],
      ['tolerance', o.tolerance],
      ['timeout', o.timeout],
      ['expectedStatus', o['expected-status']],
      ['maxFailedTimes', o['max-failed-times']],
      ['icon', o.icon],
      ['routingMark', o['routing-mark']],
    ];
    for (const [key, before] of cleared) {
      if (before !== undefined && before !== '' && !(d[key] as string).trim() && !errors[key]) errors[key] = NOT_CLEARABLE;
    }
  }
  return errors;
}

/* ─── members ────────────────────────────────────────────────────────── */

export type MemberKind = 'group' | 'node' | 'builtin' | 'missing';

export function memberKind(name: string, groupNames: Set<string>, nodeNames: Set<string> | null): MemberKind {
  if (isBuiltinPolicy(name)) return 'builtin';
  if (groupNames.has(name)) return 'group';
  if (!nodeNames || nodeNames.has(name)) return 'node';
  return 'missing';
}

export const BUILTIN_OPTIONS = BUILTIN_POLICIES.map((name) => ({ name, label: BUILTIN_LABEL[name] }));

/** Groups that (directly or through other groups) include `name` — adding them as members would loop. */
export function ancestorsOf(name: string, groups: ProxyGroup[]): Set<string> {
  const parents = new Map<string, string[]>();
  for (const g of groups) {
    for (const member of g.proxies ?? []) {
      const list = parents.get(member) ?? [];
      list.push(g.name);
      parents.set(member, list);
    }
  }
  const seen = new Set<string>();
  const queue = [name];
  while (queue.length) {
    const current = queue.shift()!;
    for (const parent of parents.get(current) ?? []) {
      if (!seen.has(parent)) {
        seen.add(parent);
        queue.push(parent);
      }
    }
  }
  return seen;
}

/** Chain front pools (groups another group dials through). Mirrors `frontPoolGroupNames` in the schema. */
export function frontPoolNames(groups: Array<{ name: string; 'dialer-proxy'?: string | null }>): Set<string> {
  const names = new Set(groups.map((g) => g.name));
  const pools = new Set<string>();
  for (const g of groups) {
    const dp = g['dialer-proxy'];
    if (dp && names.has(dp)) pools.add(dp);
  }
  return pools;
}

/** Chain wraps render as cloned nodes; they only join a group that lists them. */
export function chainCloneNames(groups: ProxyGroup[]): Set<string> {
  return new Set(groups.filter((g) => g['dialer-proxy'] && g.proxies?.length === 1).map((g) => g.name));
}

export interface AutoResult {
  matched: string[];
  error: string | null;
  excludeError: string | null;
  typeDropped: number;
}

const adapterTypesOf = (types: Map<string, string> | null, groups: ProxyGroup[] = []) =>
  new Map([
    ...groups.map((g): [string, string] => [g.name, adapterTypeName(g.type)]),
    ...[...(types ?? [])].map(([name, type]): [string, string] => [name, adapterTypeName(type)]),
  ]);

/** Nodes an include-all group keeps: regex filter, exclude-filter, then exclude-type. */
export function autoMembers(
  nodeNames: string[],
  filter: string,
  excludeFilter: string,
  excludeType: string[],
  nodeTypes: Map<string, string> | null,
): AutoResult {
  const view = tryResolve({
    group: {
      filter: text(filter),
      'exclude-filter': text(excludeFilter),
      'exclude-type': excludeType.join('|') || undefined,
    },
    source: 'auto',
    nodeNames,
    adapterTypes: adapterTypesOf(nodeTypes),
  });
  return {
    matched: view.resolved?.matchedNodes ?? [],
    error: view.error,
    excludeError: view.excludeError,
    typeDropped: view.resolved?.typeDropped ?? 0,
  };
}

type ResolveInput = Parameters<typeof resolveGroupMembers>[0];

function tryResolve(input: ResolveInput): {
  resolved: ResolvedGroupMembers | null;
  error: string | null;
  excludeError: string | null;
} {
  try {
    return { resolved: resolveGroupMembers(input), error: null, excludeError: null };
  } catch (error) {
    if (!(error instanceof MemberPatternError)) throw error;
    return error.field === 'filter'
      ? { resolved: null, error: error.message, excludeError: null }
      : { resolved: null, error: null, excludeError: error.message };
  }
}

/** The editor's view of a dynamic/bound group — same computation as the render engine. */
export interface MembersView {
  /** Candidate nodes of the current source (null while the catalog is unavailable). */
  nodeNames: string[] | null;
  resolved: ResolvedGroupMembers | null;
  error: string | null;
  excludeError: string | null;
  /** Members also come from external proxy-providers, which the server cannot order. */
  external: boolean;
}

export function membersView(d: Draft, original: ProxyGroup | null, ctx: SummaryContext): MembersView {
  const { catalog } = ctx;
  const template = ctx.templates?.find((t) => t.id === d.templateId);
  const own = draftToApi(d, original);
  // Group wins, template fills gaps (mergeWithTemplate); filter/proxies are group-only.
  const field = <T,>(key: keyof ProxyGroupTemplate & keyof ProxyGroup): T | undefined =>
    (own[key] ?? original?.[key] ?? template?.[key]) as T | undefined;
  const inherited = (key: 'exclude-filter' | 'exclude-type' | 'empty-fallback') =>
    (own[key] ?? template?.[key]) as string | undefined;
  const external =
    !!original?.use?.length ||
    (!!catalog.hasProviders &&
      (field<boolean>('include-all') === true || field<boolean>('include-all-providers') === true));

  const clones = chainCloneNames(ctx.groups);
  const bound = d.mode === 'bound';
  const sub = bound ? ctx.subsById.get(d.boundSubscriptionId) : undefined;
  const nodeNames = bound
    ? sub && catalog.bySub
      ? (catalog.bySub[sub.name] ?? [])
      : null
    : (catalog.names?.filter((name) => !clones.has(name)) ?? null);
  const attempt = tryResolve({
    group: {
      proxies: own.proxies as string[],
      filter: own.filter as string | undefined,
      'exclude-filter': inherited('exclude-filter'),
      'exclude-type': inherited('exclude-type'),
      'empty-fallback': inherited('empty-fallback'),
    },
    source: bound ? 'bound' : 'auto',
    nodeNames: (bound ? nodeNames : catalog.names) ?? [],
    adapterTypes: adapterTypesOf(catalog.types, ctx.groups),
    chainCloneNames: clones,
    memberOrder: d.memberOrder,
    excludedNodes: d.excludedNodes,
  });
  return { ...attempt, resolved: nodeNames ? attempt.resolved : null, nodeNames, external };
}

/* ─── member order ───────────────────────────────────────────────────── */

/** Store `desired` (a permutation of the visible members), keeping offline records in their slots. */
export function orderFrom(desired: string[], baseMembers: string[], stored: string[]): string[] {
  const present = new Set(baseMembers);
  return computeMinimalOrderPrefix(
    mergeOfflineSlots(desired, stored),
    baseMembers,
    stored.filter((name) => !present.has(name)),
  );
}

/** Move one member to where another currently sits, by name in the complete list. */
export function moveMember(members: string[], name: string, target: string): string[] {
  const from = members.indexOf(name);
  const to = members.indexOf(target);
  if (from < 0 || to < 0 || from === to) return members;
  const next = members.filter((member) => member !== name);
  next.splice(to, 0, name);
  return next;
}

/**
 * Pin to the top. Consecutive pins stack in click order (A then B → A, B);
 * pinning something already in the run moves it to the very first place.
 */
export function pinMember(
  members: string[],
  name: string,
  run: string[],
): { members: string[]; run: string[] } {
  // The run only counts while it is still exactly the head of the list.
  const active = run.every((pinned, index) => members[index] === pinned) ? run : [];
  const next = active.includes(name)
    ? [name, ...active.filter((pinned) => pinned !== name)]
    : [...active, name];
  const head = new Set(next);
  return { members: [...next, ...members.filter((member) => !head.has(member))], run: next };
}

/** Preferences that name nothing in the current source: offline, renamed or deleted. */
export function staleRecords(d: Draft, view: MembersView, groupNames: Set<string>): Set<string> {
  if (!view.nodeNames) return new Set();
  const nodes = new Set(view.nodeNames);
  const known = (name: string) =>
    nodes.has(name) || groupNames.has(name) || isBuiltinPolicy(name) || d.proxies.includes(name);
  return new Set([...d.memberOrder, ...d.excludedNodes].filter((name) => !known(name)));
}

/** Explicit clean-up requested by the user; never run on save. */
export function dropRecords(d: Draft, stale: Set<string>, baseMembers: string[]): Partial<Draft> {
  const order = d.memberOrder.filter((name) => !stale.has(name));
  return {
    memberOrder: orderFrom(applyMemberOrder(baseMembers, order), baseMembers, order),
    excludedNodes: d.excludedNodes.filter((name) => !stale.has(name)),
  };
}

/** Change the fixed members; removed ones that no longer belong lose their order record too. */
export function setFixedMembers(d: Draft, proxies: string[], view: MembersView): Partial<Draft> {
  const kept = new Set([...proxies, ...(view.resolved?.matchedNodes ?? [])]);
  const removed = new Set(d.proxies.filter((name) => !kept.has(name)));
  return {
    proxies,
    ...(view.resolved ? { memberOrder: d.memberOrder.filter((name) => !removed.has(name)) } : {}),
  };
}

export function adapterOfYaml(yaml: string): string | undefined {
  return ADAPTER_TYPES.find((t) => t.yaml === yaml.toLowerCase())?.value;
}

export function manualMembersEmptyHint(dynamic: boolean, matched: number | null): string {
  if (!dynamic) return '还没有成员。点「添加成员」挑选节点、其他策略组，或直连 DIRECT。';
  if (matched === null) return '手动成员为空；动态成员正在加载或暂不可用。';
  return matched > 0 ? `手动成员为空；已有 ${matched} 个节点来自筛选。` : '手动成员为空；当前筛选没有匹配节点。';
}

/** Character ranges of `label` matched by any backtick-separated pattern (best effort, for highlighting). */
export function highlightRanges(label: string, filter: string): Array<[number, number]> {
  if (!filter.trim()) return [];
  const ranges: Array<[number, number]> = [];
  for (const pattern of filter.split('`')) {
    try {
      const re = compileGoRegex(pattern);
      const m = re.exec(label);
      if (m && m[0].length > 0) ranges.push([m.index, m.index + m[0].length]);
    } catch {
      /* invalid pattern: no highlight */
    }
  }
  return ranges.sort((a, b) => a[0] - b[0]);
}

/** `(?i)港|HK|Hong` → `港|HK|Hong` for compact display. */
export function prettyPattern(pattern: string): string {
  return pattern.replace(/^\(\?[a-z]+\)/i, '').trim();
}

/* ─── list helpers ───────────────────────────────────────────────────── */

export interface Bucket {
  section: string;
  groups: ProxyGroup[];
}

/** Sections in order of first appearance (by rank); ungrouped last. */
export function bucketBySection(groups: ProxyGroup[]): Bucket[] {
  const sorted = groups.slice().sort((a, b) => a.rank - b.rank);
  const map = new Map<string, ProxyGroup[]>();
  for (const g of sorted) {
    const key = g.section?.trim() ?? '';
    const list = map.get(key) ?? [];
    list.push(g);
    map.set(key, list);
  }
  const named = [...map.entries()].filter(([k]) => k);
  const rest = map.get('');
  return [...named.map(([section, list]) => ({ section, groups: list })), ...(rest ? [{ section: '', groups: rest }] : [])];
}

export interface CatalogLike {
  /** Every node in rendered order, chain clones included. */
  names: string[] | null;
  bySub: Record<string, string[]> | null;
  types: Map<string, string> | null;
  hasProviders?: boolean;
}

export interface SummaryContext {
  catalog: CatalogLike;
  groupNames: Set<string>;
  subsById: Map<string, SubscriptionAdminView>;
  groups: ProxyGroup[];
  templates: ProxyGroupTemplate[] | undefined;
}

export function sourceLabel(sub: Pick<SubscriptionAdminView, 'display_name' | 'name'> | undefined): string {
  return sub ? sub.display_name || sub.name : '未知订阅源';
}

/** Node members an include-all / bound group ends up with, in order (null = unknown). */
export function resolvedNodes(g: ProxyGroup, ctx: SummaryContext): string[] | null {
  if (g.kind !== 'single-sub' && !g['include-all-proxies']) return null;
  const view = membersView(toDraft(g), g, ctx);
  if (!view.nodeNames) return null;
  const nodes = new Set(view.nodeNames);
  return view.resolved?.emptied ? [] : (view.resolved?.members.filter((name) => nodes.has(name)) ?? []);
}

/** One-line member description for list rows. */
export function memberSummary(g: ProxyGroup, ctx: SummaryContext): string {
  if (g.kind === 'single-sub') {
    return `绑定 · ${sourceLabel(g.bound_subscription_id ? ctx.subsById.get(g.bound_subscription_id) : undefined)}`;
  }
  if (g.kind === 'raw') return '原始写法';
  if (g['include-all-proxies']) {
    if (g.filter) return `正则 ${prettyPattern(g.filter)}`;
    const nodes = resolvedNodes(g, ctx);
    return nodes ? `${nodes.length} 个节点` : '全部节点';
  }
  const members = g.proxies ?? [];
  const nodeCount = members.filter((m) => !ctx.groupNames.has(m) && !isBuiltinPolicy(m)).length;
  if (members.length > 0 && nodeCount === members.length) return `${members.length} 个节点`;
  return `${members.length} 个成员`;
}

/* ─── profile sources ────────────────────────────────────────────────── */

/** Subscription ids that feed a profile's nodes (null while loading). */
export function profileSourceIds(
  profile: Profile,
  sources: SubscriptionAdminView[] | undefined,
  pools: Collection[] | undefined,
): Set<string> | null {
  const source = profile.source;
  if (!source || source.type === 'none') return new Set();
  if (source.type === 'subscription') return new Set(source.id ? [source.id] : []);
  if (!sources || !pools) return null;
  const pool = pools.find((p) => p.id === source.id);
  if (!pool) return new Set();
  const ids = new Set(pool.subscription_ids);
  for (const sub of sources) {
    if (sub.tags.some((t) => pool.subscription_tags.includes(t))) ids.add(sub.id);
  }
  return ids;
}

/* ─── naming ─────────────────────────────────────────────────────────── */

export function uniqueName(base: string, taken: Set<string>): string {
  if (!taken.has(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base} ${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base} ${Date.now()}`;
}

/* ─── templates ──────────────────────────────────────────────────────── */

export const TEMPLATE_FIELD_LABELS: Record<string, string> = {
  type: '类型',
  url: '测速地址',
  interval: '间隔',
  tolerance: '容差',
  lazy: '懒测速',
  'expected-status': '期望状态码',
  'max-failed-times': '失败次数',
  timeout: '超时',
  'disable-udp': '禁用 UDP',
  hidden: '隐藏',
  'include-all-providers': '全部代理集',
  'include-all-proxies': '全部节点',
  'include-all': '全部',
  'exclude-filter': '排除',
  'exclude-type': '排除类型',
  'empty-fallback': '空成员兜底',
  strategy: '策略',
  'dialer-proxy': '前置代理',
  'routing-mark': 'routing-mark',
  icon: '图标',
};

export function templateFieldText(key: string, value: unknown): string {
  if (typeof value === 'boolean') return value ? '开' : '关';
  if (key === 'interval') return `${value} 秒`;
  if (key === 'tolerance' || key === 'timeout') return `${value} 毫秒`;
  if (key === 'url' && typeof value === 'string') {
    try {
      return new URL(value).host;
    } catch {
      return value;
    }
  }
  return String(value);
}

/** Template fields that would apply to a group (the group leaves them unset). */
export function inheritedFields(template: ProxyGroupTemplate | undefined, d: Draft): Array<[string, unknown]> {
  if (!template) return [];
  const api = draftToApi(d, null);
  return Object.keys(TEMPLATE_FIELD_LABELS)
    .filter((key) => key !== 'type')
    .flatMap((key): Array<[string, unknown]> => {
      const value = (template as unknown as ApiRecord)[key];
      if (value === undefined) return [];
      const own = api[key];
      if (own !== undefined && own !== false) return [];
      return [[key, value]];
    });
}

import { compileGoRegex } from './filterMatch';
import { assertSafeRuntimeRegexInput } from './regexSafety';

/**
 * The single source of truth for "which members does a managed proxy-group end
 * up with, and in which order". Pure and free of server dependencies: the
 * render engine, the delivery-time materializer and the group editor all call
 * it, so the editor list and the served config cannot drift apart.
 */

export const MAX_MEMBER_PREFERENCES = 5000;
const MAX_PATTERN_LENGTH = 4_096;
const MAX_PATTERN_SEGMENTS = 32;

/** Mihomo built-in outbounds and the AdapterType `exclude-type` compares. */
export const BUILTIN_ADAPTER_TYPES: ReadonlyMap<string, string> = new Map([
  ['DIRECT', 'direct'],
  ['REJECT', 'reject'],
  ['REJECT-DROP', 'rejectdrop'],
  ['COMPATIBLE', 'compatible'],
  ['PASS', 'pass'],
  ['PASS-RULE', 'passrule'],
]);

/** YAML `type:` → lower-case Mihomo AdapterType name. */
export function adapterTypeName(yamlType: string): string {
  switch (yamlType) {
    case 'ss':
      return 'shadowsocks';
    case 'ssr':
      return 'shadowsocksr';
    case 'select':
      return 'selector';
    default:
      return yamlType.toLowerCase().replaceAll('-', '');
  }
}

/** Keep the first occurrence of every name. */
export function uniqueNames(names: Iterable<string>): string[] {
  return [...new Set(names)];
}

/* ─── filters ────────────────────────────────────────────────────────── */

export type MemberPatternField = 'filter' | 'exclude-filter';

export class MemberPatternError extends Error {
  constructor(
    readonly field: MemberPatternField,
    message: string,
  ) {
    super(message);
    this.name = 'MemberPatternError';
  }
}

/**
 * Compile a backtick-separated pattern list under the final validator's limits.
 * Absent/empty means "no filter"; a whitespace-only value is rejected rather
 * than being mistaken for one.
 */
export function compileMemberPatterns(
  value: string | undefined,
  field: MemberPatternField,
): RegExp[] {
  if (value === undefined || value === '') return [];
  if (value.trim() === '') throw new MemberPatternError(field, '正则不能只含空白');
  if (value.length > MAX_PATTERN_LENGTH) {
    throw new MemberPatternError(field, `正则过长（最多 ${MAX_PATTERN_LENGTH} 个字符）`);
  }
  const patterns = value.split('`');
  if (patterns.length > MAX_PATTERN_SEGMENTS) {
    throw new MemberPatternError(field, `正则段数过多（最多 ${MAX_PATTERN_SEGMENTS} 段）`);
  }
  if (patterns.some((pattern) => pattern === '')) {
    throw new MemberPatternError(field, '正则包含空段，请检查多余的反引号');
  }
  try {
    return patterns.map((pattern) => compileGoRegex(pattern));
  } catch (error) {
    throw new MemberPatternError(field, error instanceof Error ? error.message : '正则无效');
  }
}

/* ─── order ──────────────────────────────────────────────────────────── */

/** Preferred names first (absent ones ignored), everything else in base order. */
export function applyMemberOrder(
  baseMembers: readonly string[],
  memberOrder: readonly string[] | undefined,
): string[] {
  if (!memberOrder || memberOrder.length === 0) return uniqueNames(baseMembers);
  const available = new Set(baseMembers);
  return uniqueNames([...memberOrder.filter((name) => available.has(name)), ...baseMembers]);
}

/**
 * Put preferences that match no current member back into their slot: right
 * after the entry that preceded them in the stored order.
 */
export function mergeOfflineSlots(
  desired: readonly string[],
  storedOrder: readonly string[] | undefined,
): string[] {
  const present = new Set(desired);
  const leading: string[] = [];
  const following = new Map<string, string[]>();
  let anchor: string | undefined;
  for (const name of uniqueNames(storedOrder ?? [])) {
    if (present.has(name)) {
      anchor = name;
    } else if (anchor === undefined) {
      leading.push(name);
    } else {
      following.set(anchor, [...(following.get(anchor) ?? []), name]);
    }
  }
  return [...leading, ...desired.flatMap((name) => [name, ...(following.get(name) ?? [])])];
}

/**
 * Shortest prefix of `desiredWithOffline` that still reproduces it through
 * {@link applyMemberOrder}: the longest tail already in baseline order and free
 * of offline entries is dropped. Empty result = the default order.
 */
export function computeMinimalOrderPrefix(
  desiredWithOffline: readonly string[],
  baseline: readonly string[],
  preservedOfflineNames: Iterable<string> = [],
): string[] {
  const baseIndex = new Map(uniqueNames(baseline).map((name, index) => [name, index]));
  const offline = new Set(preservedOfflineNames);
  // Names the caller left out would be appended in base order when rendering.
  const desired = uniqueNames([...desiredWithOffline, ...baseIndex.keys()]);
  let cut = desired.length;
  let next = Number.POSITIVE_INFINITY;
  while (cut > 0) {
    const name = desired[cut - 1];
    const index = baseIndex.get(name);
    if (index === undefined || offline.has(name) || index >= next) break;
    next = index;
    cut -= 1;
  }
  return desired.slice(0, cut);
}

/* ─── membership ─────────────────────────────────────────────────────── */

export interface GroupMemberFields {
  proxies?: readonly string[];
  filter?: string;
  'exclude-filter'?: string;
  'exclude-type'?: string;
  'empty-fallback'?: string;
}

export interface ResolveGroupMembersInput {
  /** The group's member fields AFTER template merging. */
  group: GroupMemberFields;
  /** `auto`: fixed `proxies` + filtered nodes. `bound`: one source's nodes. */
  source: 'auto' | 'bound';
  /** Candidate nodes in rendered order: top-level `proxies:` / the bound source. */
  nodeNames: readonly string[];
  /** AdapterType (see {@link adapterTypeName}) by node/group name; built-ins are implied. */
  adapterTypes?: ReadonlyMap<string, string> | null;
  /** Chain clones never enter dynamically — only when listed explicitly. */
  chainCloneNames?: ReadonlySet<string>;
  memberOrder?: readonly string[];
  excludedNodes?: readonly string[];
}

export interface ResolvedGroupMembers {
  /** What gets rendered, never empty. Always a fresh array. */
  members: string[];
  /** Members in default order, before `memberOrder`. Empty when nothing is left. */
  baseMembers: string[];
  /** Fixed members that survived the exclude filters. */
  fixedMembers: string[];
  /** Dynamic nodes the filters keep, including those `excludedNodes` removes. */
  matchedNodes: string[];
  /** `excludedNodes` entries absent from the current source. */
  unmatchedExcluded: string[];
  /** Candidates dropped only because of `exclude-type`. */
  typeDropped: number;
  /** `members` is the empty-fallback, not a real member list. */
  emptied: boolean;
}

/** @throws {MemberPatternError} for an unusable filter; never treats it as empty. */
export function resolveGroupMembers(input: ResolveGroupMembersInput): ResolvedGroupMembers {
  const { group, source, nodeNames, adapterTypes } = input;
  const include = source === 'auto' ? compileMemberPatterns(group.filter, 'filter') : [];
  const exclude = compileMemberPatterns(group['exclude-filter'], 'exclude-filter');
  const bannedTypes = new Set((group['exclude-type'] ?? '').toLowerCase().split('|').filter(Boolean));

  const test = (patterns: RegExp[], field: MemberPatternField, name: string): boolean => {
    if (patterns.length === 0) return false;
    try {
      assertSafeRuntimeRegexInput(name);
    } catch (error) {
      throw new MemberPatternError(field, error instanceof Error ? error.message : '节点名无法匹配');
    }
    return patterns.some((pattern) => pattern.test(name));
  };
  const typeBanned = (name: string): boolean => {
    if (bannedTypes.size === 0) return false;
    const type = adapterTypes?.get(name) ?? BUILTIN_ADAPTER_TYPES.get(name);
    return type !== undefined && bannedTypes.has(type);
  };

  // Mihomo applies exclude-filter/exclude-type, but not filter, to fixed members.
  const listed = source === 'auto' ? uniqueNames(group.proxies ?? []) : [];
  const fixedMembers = listed.filter(
    (name) => !test(exclude, 'exclude-filter', name) && !typeBanned(name),
  );

  const listedNames = new Set(listed);
  let typeDropped = 0;
  const matchedNodes = uniqueNames(nodeNames).filter((name) => {
    if (input.chainCloneNames?.has(name) && !listedNames.has(name)) return false;
    if (include.length > 0 && !test(include, 'filter', name)) return false;
    if (test(exclude, 'exclude-filter', name)) return false;
    if (typeBanned(name)) {
      typeDropped += 1;
      return false;
    }
    return true;
  });

  const excluded = new Set(input.excludedNodes ?? []);
  const baseMembers = uniqueNames([
    ...fixedMembers,
    ...matchedNodes.filter((name) => !excluded.has(name)),
  ]);
  const emptied = baseMembers.length === 0;
  const fallback = group['empty-fallback'];
  const known = new Set(nodeNames);
  return {
    members: emptied
      ? [fallback && !excluded.has(fallback) ? fallback : 'REJECT']
      : applyMemberOrder(baseMembers, input.memberOrder),
    baseMembers,
    fixedMembers,
    matchedNodes,
    unmatchedExcluded: [...excluded].filter((name) => !known.has(name)),
    typeDropped,
    emptied,
  };
}

/* ─── renames ────────────────────────────────────────────────────────── */

/**
 * Rewrite a preference list with every rename applied at once, so `01→02, 02→03`
 * never cascades. Returns the input reference when nothing changed.
 */
export function renameMemberPreferences(
  names: readonly string[],
  renames: ReadonlyMap<string, string>,
): string[] {
  if (!names.some((name) => renames.has(name))) return names as string[];
  return uniqueNames(names.map((name) => renames.get(name) ?? name));
}

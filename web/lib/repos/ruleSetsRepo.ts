import { evalConfigMutation } from './auditedMutation';
import { contentEtag } from '@/lib/http/etag';
import { getRedis } from '@/lib/redis/client';
import { REDIS_KEYS } from '@/lib/redis/keys';
import { readL1CachedEntity } from '@/lib/redis/l1EntityCache';
import type { Rule } from '@/schemas/rule';
import type { RuleSet } from '@/schemas/ruleSet';

/**
 * Storage layout (since the content split):
 *   - hash `rule-sets`            field=id → meta record, `content` always ''
 *   - key  `rule-set-content:{id}` → the full content string
 *
 * The split keeps HGETALL (the render path's listRuleSets) from dragging
 * every rule-set body across the wire — rendering only needs the meta fields.
 * Legacy fields written before the split still embed `content` in the hash
 * value; readers fall back to it, but the read path never writes (migration
 * is scripts/migrate-rule-set-content.ts).
 */

/** Read-side meta view: strips any legacy embedded body without mutating ETag metadata. */
function stripContent(set: RuleSet): RuleSet {
  return { ...set, content: '' };
}

/** Hash value to store: meta record with body stripped and fresh `content_etag` for local sets. */
function toStoredMeta(set: RuleSet): RuleSet {
  const meta: RuleSet = { ...set, content: '' };
  if (meta.source === 'remote') {
    delete meta.content_etag;
    return meta;
  }
  meta.content_etag = contentEtag(set.content ?? '');
  return meta;
}

/**
 * Meta-only listing — `content` is always '' in the returned records (legacy
 * hash values that still embed content get it stripped here, without writing
 * back). Callers that need the body must go through getRuleSet /
 * getRuleSetContent / getRuleSetByName.
 */
export async function listRuleSets(options?: { knownVersion?: number }): Promise<RuleSet[]> {
  const redis = getRedis();
  const key = REDIS_KEYS.ruleSets;
  return readL1CachedEntity<RuleSet[], Record<string, RuleSet> | null>({
    redis,
    cacheKey: key,
    knownVersion: options?.knownVersion,
    pipelineCommand: 'hgetall',
    enqueuePipeline: (pipe) => pipe.hgetall!(key),
    directRead: () => redis.hgetall<Record<string, RuleSet>>(key),
    parse: (all) => {
      if (!all) return [];
      return Object.values(all)
        .map(stripContent)
        .sort((a, b) => a.name.localeCompare(b.name));
    },
  });
}

/** Read meta + standalone content atomically via MULTI/EXEC when available. */
async function readMetaAndContentAtomic(
  id: string,
): Promise<[RuleSet | null, string | null]> {
  const redis = getRedis();
  const tx = typeof redis.multi === 'function' ? redis.multi() : null;
  if (
    tx &&
    typeof (tx as { hget?: unknown }).hget === 'function' &&
    typeof (tx as { get?: unknown }).get === 'function'
  ) {
    return tx
      .hget(REDIS_KEYS.ruleSets, id)
      .get(REDIS_KEYS.ruleSetContent(id))
      .exec<[RuleSet | null, string | null]>();
  }
  return Promise.all([
    redis.hget<RuleSet>(REDIS_KEYS.ruleSets, id),
    redis.get<string>(REDIS_KEYS.ruleSetContent(id)),
  ]);
}

/** Full record: meta from the hash + content from its standalone key. */
export async function getRuleSet(id: string): Promise<RuleSet | null> {
  const [meta, stored] = await readMetaAndContentAtomic(id);
  if (!meta) return null;
  // Unmigrated legacy field → content key absent → use the embedded body.
  return { ...meta, content: stored ?? meta.content ?? '' };
}

/** Just the body. null = rule-set doesn't exist (an empty body returns ''). */
export async function getRuleSetContent(id: string): Promise<string | null> {
  const [meta, stored] = await readMetaAndContentAtomic(id);
  if (stored !== null) return stored;
  if (!meta) return null;
  return meta.content ?? '';
}

/**
 * Full record by name. Stays HGETALL+find — the library is small (dozens),
 * a name index isn't worth the bookkeeping; only the hit's content is fetched.
 */
export async function getRuleSetByName(name: string): Promise<RuleSet | null> {
  const all = await getRedis().hgetall<Record<string, RuleSet>>(REDIS_KEYS.ruleSets);
  if (!all) return null;
  const raw = Object.values(all).find((s) => s.name === name);
  if (!raw) return null;
  const stored = await getRedis().get<string>(REDIS_KEYS.ruleSetContent(raw.id));
  return { ...raw, content: stored ?? raw.content ?? '' };
}

// Writes bump config:version in the same multi() — rule-sets are emitted
// into the rendered config, so the render cache must be invalidated.

export async function upsertRuleSet(set: RuleSet): Promise<void> {
  await getRedis()
    .multi()
    .hset(REDIS_KEYS.ruleSets, { [set.id]: toStoredMeta(set) })
    .set(REDIS_KEYS.ruleSetContent(set.id), set.content ?? '')
    .incr(REDIS_KEYS.configVersion)
    .exec();
}

export async function deleteRuleSet(id: string): Promise<boolean> {
  const [removed] = await getRedis()
    .multi()
    .hdel(REDIS_KEYS.ruleSets, id)
    .del(REDIS_KEYS.ruleSetContent(id))
    .incr(REDIS_KEYS.configVersion)
    .exec<[number, number, number]>();
  return removed > 0;
}

/**
 * Atomically compare config:version, apply one rule-set write-or-delete plus any
 * rename-cascaded rule writes, and bump the generation exactly once.
 *
 * Rule-sets are a SHARED library: a behavior/url/name change alters the rendered
 * config of every profile that references it (and, transitively, every device of
 * those profiles). The commit therefore has to land under the same generation the
 * preflight validated — otherwise a concurrent shared-layer write could turn the
 * checked candidate into a state nobody validated.
 *
 * The cascaded rule writes ride along in the same script because a rename that
 * updated the library but not the referencing rules would leave every one of
 * those profiles pointing at a name that no longer exists — mihomo aborts the
 * whole config with `not found rule-set`.
 */
const CAS_RULE_SET_CHANGE = `
local currentRaw = redis.call('GET', KEYS[1])
local current = tonumber(currentRaw or '0')
local expected = tonumber(ARGV[1])
if not current or current ~= expected then
  return {0, currentRaw or ''}
end

local mode = ARGV[2]
if mode == 'write' then
  redis.call('HSET', KEYS[2], ARGV[3], ARGV[4])
  redis.call('SET', KEYS[3], ARGV[5])
elseif mode == 'delete' then
  redis.call('HDEL', KEYS[2], ARGV[3])
  redis.call('DEL', KEYS[3])
end

local groupCount = tonumber(ARGV[6])
local argIndex = 7
for group = 1, groupCount do
  local ruleKey = KEYS[3 + group]
  local ruleCount = tonumber(ARGV[argIndex])
  argIndex = argIndex + 1
  for _ = 1, ruleCount do
    redis.call('HSET', ruleKey, ARGV[argIndex], ARGV[argIndex + 1])
    argIndex = argIndex + 2
  end
end

local nextVersion = redis.call('INCR', KEYS[1])
return {1, tostring(nextVersion)}
`.trim();

export interface RuleSetCommit {
  /** Upsert this record (meta into the hash, body into its own key). */
  write?: RuleSet;
  /** Remove this id (meta + body). Mutually exclusive with `write`. */
  deleteId?: string;
  /** Rename cascade: rules to rewrite, grouped by owning profile. */
  ruleWrites?: readonly { profileId: string; rules: readonly Rule[] }[];
}

export interface RuleSetCommitResult {
  ok: boolean;
  currentVersion: number | null;
}

export async function commitRuleSetChange(
  change: RuleSetCommit,
  expectedVersion: number,
): Promise<RuleSetCommitResult> {
  const targetId = change.write?.id ?? change.deleteId;
  if (!targetId) {
    throw new Error('commitRuleSetChange requires either `write` or `deleteId`.');
  }
  for (const group of change.ruleWrites ?? [])
    for (const rule of group.rules) rule.revision = expectedVersion + 1;
  const groups = (change.ruleWrites ?? []).filter((g) => g.rules.length > 0);

  const keys = [
    REDIS_KEYS.configVersion,
    REDIS_KEYS.ruleSets,
    REDIS_KEYS.ruleSetContent(targetId),
    ...groups.map((g) => REDIS_KEYS.rules(g.profileId)),
  ];
  const args: string[] = [
    String(expectedVersion),
    change.write ? 'write' : 'delete',
    targetId,
    change.write ? JSON.stringify(toStoredMeta(change.write)) : '',
    change.write?.content ?? '',
    String(groups.length),
  ];
  for (const group of groups) {
    args.push(String(group.rules.length));
    for (const rule of group.rules) args.push(rule.id, JSON.stringify(rule));
  }

  const result = (await evalConfigMutation(CAS_RULE_SET_CHANGE, keys, args)) as [number, string];
  const parsedVersion = Number(Array.isArray(result) ? result[1] : '');
  return {
    ok: Array.isArray(result) && result[0] === 1,
    currentVersion:
      Number.isSafeInteger(parsedVersion) && parsedVersion >= 0 ? parsedVersion : null,
  };
}

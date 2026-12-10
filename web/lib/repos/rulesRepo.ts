import { getConfigVersion } from './configVersionRepo';
import { commitProfileConfigChanges } from './profileConfigMutationRepo';
import { ProblemDetailsError } from '@/lib/http/problem';
import { getRedis } from '@/lib/redis/client';
import { REDIS_KEYS } from '@/lib/redis/keys';
import { readL1CachedEntity } from '@/lib/redis/l1EntityCache';
import { RuleSchema, type Rule } from '@/schemas/rule';

// Writes change config:version atomically; upserts assign that committed generation
// as the entity revision, including script/clone callers outside the save service.

function normaliseRule(raw: unknown): Rule | null {
  const parsed = RuleSchema.safeParse(raw);
  if (!parsed.success) {
    console.warn(
      `[rulesRepo] skipping unparseable rule: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
    );
    return null;
  }
  return parsed.data;
}

export async function listRules(
  profileId: string,
  options?: { knownVersion?: number },
): Promise<Rule[]> {
  const redis = getRedis();
  const key = REDIS_KEYS.rules(profileId);
  return readL1CachedEntity<Rule[], Record<string, unknown> | null>({
    redis,
    cacheKey: key,
    knownVersion: options?.knownVersion,
    pipelineCommand: 'hgetall',
    enqueuePipeline: (pipe) => pipe.hgetall!(key),
    directRead: () => redis.hgetall<Record<string, unknown>>(key),
    parse: (all) => {
      if (!all) return [];
      const out: Rule[] = [];
      for (const raw of Object.values(all)) {
        const rule = normaliseRule(raw);
        if (rule) out.push(rule);
      }
      return out;
    },
  });
}

export async function getRule(profileId: string, id: string): Promise<Rule | null> {
  const value = await getRedis().hget<Rule>(REDIS_KEYS.rules(profileId), id);
  return value ?? null;
}

export async function upsertRule(profileId: string, rule: Rule): Promise<void> {
  await batchUpsertAndDelete(profileId, [rule], []);
}
export async function upsertRules(profileId: string, rules: Rule[]): Promise<void> {
  await batchUpsertAndDelete(profileId, rules, []);
}

export async function deleteRule(profileId: string, id: string): Promise<boolean> {
  const [removed] = await getRedis()
    .multi()
    .hdel(REDIS_KEYS.rules(profileId), id)
    .incr(REDIS_KEYS.configVersion)
    .exec<[number, number]>();
  return removed > 0;
}

export async function deleteRules(profileId: string, ids: string[]): Promise<number> {
  if (ids.length === 0) return 0;
  const [removed] = await getRedis()
    .multi()
    .hdel(REDIS_KEYS.rules(profileId), ...ids)
    .incr(REDIS_KEYS.configVersion)
    .exec<[number, number]>();
  return removed;
}

export async function clearRules(profileId: string): Promise<void> {
  await getRedis().multi().del(REDIS_KEYS.rules(profileId)).incr(REDIS_KEYS.configVersion).exec();
}

export async function batchUpsertAndDelete(
  profileId: string,
  writes: Rule[],
  removes: string[],
): Promise<void> {
  if (writes.length === 0 && removes.length === 0) return;
  const version = await getConfigVersion();
  for (const rule of writes) rule.revision = version + 1;
  const result = await commitProfileConfigChanges(
    profileId,
    { ruleWrites: writes, ruleDeletes: removes },
    version,
  );
  if (!result.ok) throw ProblemDetailsError.preconditionFailed('规则在写入期间发生变化，请重试。');
}

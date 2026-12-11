import { getRedis } from '@/lib/redis/client';
import { REDIS_KEYS } from '@/lib/redis/keys';
import {
  getKnownConfigVersion,
  getL1EntityCacheStore,
  readL1CachedEntity,
} from '@/lib/redis/l1EntityCache';
import type { BaseMeta } from '@/lib/repos/baseRepo';
import type { GroupTag } from '@/lib/scenarios/_shared/types';
import type { Device } from '@/schemas/device';
import { ProfileSchema, type Profile } from '@/schemas/profile';
import type { ProxyGroup } from '@/schemas/proxyGroup';
import type { Rule } from '@/schemas/rule';

function normalise(raw: unknown): Profile | null {
  const parsed = ProfileSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** All profiles, sorted by `name` for determinism. */
export async function listProfiles(options?: { knownVersion?: number }): Promise<Profile[]> {
  const redis = getRedis();
  const key = REDIS_KEYS.profiles;
  return readL1CachedEntity<Profile[], Record<string, unknown> | null>({
    redis,
    cacheKey: key,
    knownVersion: options?.knownVersion,
    pipelineCommand: 'hgetall',
    enqueuePipeline: (pipe) => pipe.hgetall!(key),
    directRead: () => redis.hgetall<Record<string, unknown>>(key),
    parse: (all) => {
      if (!all) return [];
      const out: Profile[] = [];
      for (const raw of Object.values(all)) {
        const p = normalise(raw);
        if (p) out.push(p);
      }
      return out.sort((a, b) => a.name.localeCompare(b.name));
    },
  });
}

export async function getProfile(id: string): Promise<Profile | null> {
  const redis = getRedis();
  const knownVersion = getKnownConfigVersion();
  if (knownVersion !== undefined && knownVersion > 0) {
    const cached = getL1EntityCacheStore(redis).get<Profile[]>(REDIS_KEYS.profiles, knownVersion);
    if (cached !== undefined) {
      return cached.find((p) => p.id === id) ?? null;
    }
  }
  const raw = await redis.hget<unknown>(REDIS_KEYS.profiles, id);
  return normalise(raw);
}

/** Look up a profile by its kebab-case name (preview route uses this). */
export async function getProfileByName(name: string): Promise<Profile | null> {
  const all = await listProfiles();
  return all.find((p) => p.name === name) ?? null;
}

// Writes bump config:version in the same multi() — a profile's boundSource
// decides which subscriptions get injected, so rebinding must invalidate
// the render cache.

export async function upsertProfile(profile: Profile): Promise<void> {
  await getRedis()
    .multi()
    .hset(REDIS_KEYS.profiles, { [profile.id]: profile })
    .incr(REDIS_KEYS.configVersion)
    .exec();
}

export async function deleteProfile(id: string): Promise<boolean> {
  const [removed] = await getRedis()
    .multi()
    .hdel(REDIS_KEYS.profiles, id)
    // Devices are a child entity of the profile: drop them in the SAME multi so
    // a deleted profile can never leave orphaned device records behind (whose
    // sub links would 404 anyway, but which preflight would still iterate).
    .del(REDIS_KEYS.devices(id))
    .incr(REDIS_KEYS.configVersion)
    .exec<[number, number, number]>();
  return removed > 0;
}

/**
 * Atomic profile creation + optional full/blank config clone in ONE Lua 5.1 script:
 * - Prevents concurrent duplicate-name races (atomic HGETALL name scan before write).
 * - Validates bound subscription/collection existence via HEXISTS atomically.
 * - Writes profile + base + proxy-groups + rules + taxonomy + devices in one commit
 *   (eliminating N+1 taxonomy writes and 5x config:version bumps).
 * - Never re-encodes entity JSON through Lua cjson (JS-serialized strings written verbatim).
 */
export const CAS_CREATE_PROFILE = `
local profileId = ARGV[1]
local profileName = ARGV[2]
local profileJson = ARGV[3]
local sourceType = ARGV[4]
local sourceId = ARGV[5]

local allProfiles = redis.call('HGETALL', KEYS[2])
local i = 1
while i <= #allProfiles do
  local ok, decoded = pcall(cjson.decode, allProfiles[i + 1])
  if ok and type(decoded) == 'table' and decoded.name == profileName then
    return {0, 'duplicate-name'}
  end
  i = i + 2
end

if sourceType ~= 'none' then
  if redis.call('HEXISTS', KEYS[9], sourceId) == 0 then
    return {0, 'source-missing'}
  end
end

redis.call('HSET', KEYS[2], profileId, profileJson)

if ARGV[6] == '1' then
  redis.call('SET', KEYS[3], ARGV[7])
  redis.call('SET', KEYS[4], ARGV[8])
end

local idx = 9
local groupCount = tonumber(ARGV[idx])
idx = idx + 1
for _ = 1, groupCount do
  redis.call('HSET', KEYS[5], ARGV[idx], ARGV[idx + 1])
  idx = idx + 2
end

local ruleCount = tonumber(ARGV[idx])
idx = idx + 1
for _ = 1, ruleCount do
  redis.call('HSET', KEYS[6], ARGV[idx], ARGV[idx + 1])
  idx = idx + 2
end

local taxCount = tonumber(ARGV[idx])
idx = idx + 1
for _ = 1, taxCount do
  redis.call('HSET', KEYS[7], ARGV[idx], ARGV[idx + 1])
  idx = idx + 2
end

local deviceCount = tonumber(ARGV[idx])
idx = idx + 1
for _ = 1, deviceCount do
  redis.call('HSET', KEYS[8], ARGV[idx], ARGV[idx + 1])
  idx = idx + 2
end

local nextVersion = redis.call('INCR', KEYS[1])
return {1, tostring(nextVersion)}
`.trim();

/**
 * Atomic profile patch CAS (Lua 5.1):
 * - Compares `config:version` to prevent lost updates on concurrent patches.
 * - Verifies profile still exists (prevents resurrecting a concurrently deleted profile).
 * - Enforces default-profile rename guard and duplicate-name uniqueness atomically.
 * - Verifies bound subscription/collection existence via HEXISTS atomically.
 */
export const CAS_PATCH_PROFILE = `
local currentRaw = redis.call('GET', KEYS[1]) or '0'
local current = tonumber(currentRaw)
local expected = tonumber(ARGV[1])
if not current or current ~= expected then
  return {0, 'version-conflict'}
end

local profileId = ARGV[2]
local nextName = ARGV[3]
local nextJson = ARGV[4]
local defaultName = ARGV[5]
local sourceType = ARGV[6]
local sourceId = ARGV[7]

local existingRaw = redis.call('HGET', KEYS[2], profileId)
if not existingRaw then
  return {-1, 'not-found'}
end

local existingName = nil
local okExisting, decodedExisting = pcall(cjson.decode, existingRaw)
if okExisting and type(decodedExisting) == 'table' then
  existingName = decodedExisting.name
end

if existingName == defaultName and nextName ~= defaultName then
  return {-2, 'default-rename'}
end

if nextName ~= existingName then
  local allProfiles = redis.call('HGETALL', KEYS[2])
  local i = 1
  while i <= #allProfiles do
    local field = allProfiles[i]
    if field ~= profileId then
      local ok, decoded = pcall(cjson.decode, allProfiles[i + 1])
      if ok and type(decoded) == 'table' and decoded.name == nextName then
        return {-3, 'duplicate-name'}
      end
    end
    i = i + 2
  end
end

if sourceType ~= 'none' then
  if redis.call('HEXISTS', KEYS[3], sourceId) == 0 then
    return {-4, 'source-missing'}
  end
end

redis.call('HSET', KEYS[2], profileId, nextJson)
local nextVersion = redis.call('INCR', KEYS[1])
return {1, tostring(nextVersion)}
`.trim();

/**
 * Atomic profile delete + owned-config cleanup CAS (Lua 5.1):
 * - Enforces existence, default-profile guard, and last-profile (`HLEN <= 1`) guard atomically.
 * - Removes the profile, all owned config keys (base, rules, proxy-groups, taxonomy, devices),
 *   and its resolved snapshot entry in one commit with a single `config:version` bump.
 */
export const CAS_DELETE_PROFILE = `
local profileId = ARGV[1]
local defaultName = ARGV[2]

local existingRaw = redis.call('HGET', KEYS[2], profileId)
if not existingRaw then
  return {0, 'not-found'}
end

local ok, decoded = pcall(cjson.decode, existingRaw)
if ok and type(decoded) == 'table' and decoded.name == defaultName then
  return {-1, 'default-profile'}
end

if redis.call('HLEN', KEYS[2]) <= 1 then
  return {-2, 'last-profile'}
end

redis.call('HDEL', KEYS[2], profileId)
for k = 3, 8 do
  redis.call('DEL', KEYS[k])
end
redis.call('HDEL', KEYS[9], profileId)
local nextVersion = redis.call('INCR', KEYS[1])
return {1, tostring(nextVersion)}
`.trim();

export interface ProfileCreateCommitPlan {
  profile: Profile;
  base?: { content: string; meta: BaseMeta } | null;
  proxyGroups?: readonly ProxyGroup[];
  rules?: readonly Rule[];
  taxonomy?: Readonly<Record<string, GroupTag>>;
  devices?: readonly Device[];
}

export type ProfileCreateCommitResult =
  | { ok: true; nextVersion: number }
  | { ok: false; conflict: 'duplicate-name' | 'source-missing' };

export async function commitProfileCreate(
  plan: ProfileCreateCommitPlan,
): Promise<ProfileCreateCommitResult> {
  const { profile, base, proxyGroups = [], rules = [], taxonomy = {}, devices = [] } = plan;
  const sourceHashKey =
    profile.source.type === 'subscription'
      ? REDIS_KEYS.subscriptions
      : profile.source.type === 'collection'
        ? REDIS_KEYS.collections
        : REDIS_KEYS.profiles;
  const sourceId = profile.source.type === 'none' ? '' : profile.source.id;
  const taxEntries = Object.entries(taxonomy);

  const args: string[] = [
    profile.id,
    profile.name,
    JSON.stringify(profile),
    profile.source.type,
    sourceId,
    base ? '1' : '0',
    base ? base.content : '',
    base ? JSON.stringify(base.meta) : '',
    String(proxyGroups.length),
  ];
  for (const g of proxyGroups) args.push(g.id, JSON.stringify(g));
  args.push(String(rules.length));
  for (const r of rules) args.push(r.id, JSON.stringify(r));
  args.push(String(taxEntries.length));
  for (const [name, tag] of taxEntries) args.push(name, JSON.stringify(tag));
  args.push(String(devices.length));
  for (const d of devices) args.push(d.id, JSON.stringify(d));

  const res = (await getRedis().eval(
    CAS_CREATE_PROFILE,
    [
      REDIS_KEYS.configVersion,
      REDIS_KEYS.profiles,
      REDIS_KEYS.base.content(profile.id),
      REDIS_KEYS.base.meta(profile.id),
      REDIS_KEYS.proxyGroups(profile.id),
      REDIS_KEYS.rules(profile.id),
      REDIS_KEYS.taxonomy.groups(profile.id),
      REDIS_KEYS.devices(profile.id),
      sourceHashKey,
    ],
    args,
  )) as [number, string];

  if (Array.isArray(res) && res[0] === 1) {
    return { ok: true, nextVersion: Number(res[1]) };
  }
  const reason = Array.isArray(res) ? res[1] : '';
  return {
    ok: false,
    conflict: reason === 'source-missing' ? 'source-missing' : 'duplicate-name',
  };
}

export type ProfilePatchCommitResult =
  | { ok: true; nextVersion: number }
  | {
      ok: false;
      conflict:
        | 'version-conflict'
        | 'not-found'
        | 'default-rename'
        | 'duplicate-name'
        | 'source-missing';
    };

export async function commitProfilePatch(
  next: Profile,
  expectedVersion: number,
  defaultProfileName: string,
): Promise<ProfilePatchCommitResult> {
  const sourceHashKey =
    next.source.type === 'subscription'
      ? REDIS_KEYS.subscriptions
      : next.source.type === 'collection'
        ? REDIS_KEYS.collections
        : REDIS_KEYS.profiles;
  const sourceId = next.source.type === 'none' ? '' : next.source.id;

  const res = (await getRedis().eval(
    CAS_PATCH_PROFILE,
    [REDIS_KEYS.configVersion, REDIS_KEYS.profiles, sourceHashKey],
    [
      String(expectedVersion),
      next.id,
      next.name,
      JSON.stringify(next),
      defaultProfileName,
      next.source.type,
      sourceId,
    ],
  )) as [number, string];

  if (Array.isArray(res) && res[0] === 1) {
    return { ok: true, nextVersion: Number(res[1]) };
  }
  const code = Array.isArray(res) ? res[0] : 0;
  if (code === -1) return { ok: false, conflict: 'not-found' };
  if (code === -2) return { ok: false, conflict: 'default-rename' };
  if (code === -3) return { ok: false, conflict: 'duplicate-name' };
  if (code === -4) return { ok: false, conflict: 'source-missing' };
  return { ok: false, conflict: 'version-conflict' };
}

export type ProfileDeleteCommitResult =
  | { ok: true; removed: true; nextVersion: number }
  | { ok: true; removed: false }
  | { ok: false; conflict: 'default-profile' | 'last-profile' };

export async function commitProfileDelete(
  id: string,
  defaultProfileName: string,
): Promise<ProfileDeleteCommitResult> {
  const res = (await getRedis().eval(
    CAS_DELETE_PROFILE,
    [
      REDIS_KEYS.configVersion,
      REDIS_KEYS.profiles,
      REDIS_KEYS.base.content(id),
      REDIS_KEYS.base.meta(id),
      REDIS_KEYS.rules(id),
      REDIS_KEYS.proxyGroups(id),
      REDIS_KEYS.taxonomy.groups(id),
      REDIS_KEYS.devices(id),
      REDIS_KEYS.resolvedSnapshot,
    ],
    [id, defaultProfileName],
  )) as [number, string];

  if (Array.isArray(res) && res[0] === 1) {
    return { ok: true, removed: true, nextVersion: Number(res[1]) };
  }
  const code = Array.isArray(res) ? res[0] : 0;
  if (code === -1) return { ok: false, conflict: 'default-profile' };
  if (code === -2) return { ok: false, conflict: 'last-profile' };
  return { ok: true, removed: false };
}

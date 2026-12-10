import { evalConfigMutation } from './auditedMutation';
import { getRedis } from '@/lib/redis/client';
import { REDIS_KEYS } from '@/lib/redis/keys';
import { readL1CachedEntity } from '@/lib/redis/l1EntityCache';
import type { BaseConfig } from '@/schemas/base';

export type BaseMeta = Omit<BaseConfig, 'content'>;

export interface BaseRecord extends BaseMeta {
  content: string;
}

export interface SetBaseResult {
  ok: boolean;
  conflict?: 'etag' | 'config-version' | 'exists';
  currentEtag?: string | null;
  currentConfigVersion?: number | null;
}

export type SetBasePrecondition =
  | { type: 'none' }
  | { type: 'etag'; etag: string }
  | { type: 'must-not-exist' };

export async function getBase(
  profileId: string,
  options?: { knownVersion?: number },
): Promise<BaseRecord | null> {
  // P2-1: single MGET, not two independent GETs — two GETs can interleave with
  // a concurrent write and read a torn "old content + new etag" combination.
  const redis = getRedis();
  const contentKey = REDIS_KEYS.base.content(profileId);
  const metaKey = REDIS_KEYS.base.meta(profileId);
  return readL1CachedEntity<BaseRecord | null, [string | null, BaseMeta | null]>({
    redis,
    cacheKey: `base:${profileId}`,
    knownVersion: options?.knownVersion,
    pipelineCommand: 'mget',
    enqueuePipeline: (pipe) => pipe.mget!(contentKey, metaKey),
    directRead: () => redis.mget<[string | null, BaseMeta | null]>(contentKey, metaKey),
    parse: (pair) => {
      if (!Array.isArray(pair)) return null;
      const [content, meta] = pair;
      if (content === null || meta === null || content === undefined || meta === undefined) {
        return null;
      }
      return { content, ...meta };
    },
  });
}

/**
 * Atomic compare-and-set for the base skeleton (P2-1). The old code did a GET
 * to check the etag and a separate MULTI to write — two concurrent PUTs with
 * the same expected etag both passed the check, then both wrote (last-write
 * wins), which is exactly the lost update If-Match is supposed to prevent. This
 * Lua script reads the stored etag, compares it, and only then writes content +
 * meta + bumps config:version — all in one atomic server-side step.
 *
 * Returns `{1, ''}` on success, `{0, currentEtag}` for an etag mismatch,
 * `{2, currentVersion}` for a stale preflight, or `{3, currentEtag}` when a
 * create-only write finds either base key already present.
 * Storage stays identical to the client's own .set: meta is written as the same
 * JSON string, and content as the raw string (get()'s parse-with-fallback reads
 * either form back identically).
 */
const CAS_SET_BASE = `
if ARGV[5] == '1' then
  local currentVersion = tonumber(redis.call('GET', KEYS[3]) or '0')
  local expectedVersion = tonumber(ARGV[6])
  if not currentVersion or currentVersion ~= expectedVersion then
    return {2, tostring(currentVersion or '')}
  end
end
if ARGV[1] == 'must-not-exist' then
  if redis.call('EXISTS', KEYS[1], KEYS[2]) ~= 0 then
    local cur = redis.call('GET', KEYS[1])
    local curEtag = ''
    if cur then
      local ok, m = pcall(cjson.decode, cur)
      if ok and type(m) == 'table' and m.etag ~= nil then curEtag = m.etag end
    end
    return {3, curEtag}
  end
elseif ARGV[1] == 'etag' then
  local cur = redis.call('GET', KEYS[1])
  local curEtag = ''
  if cur then
    local ok, m = pcall(cjson.decode, cur)
    if ok and type(m) == 'table' and m.etag ~= nil then curEtag = m.etag end
  end
  if curEtag ~= ARGV[2] then
    return {0, curEtag}
  end
end
redis.call('SET', KEYS[2], ARGV[3])
redis.call('SET', KEYS[1], ARGV[4])
redis.call('HDEL', KEYS[4], ARGV[7])
redis.call('INCR', KEYS[3])
return {1, ''}
`.trim();

export async function getBaseEtag(profileId: string): Promise<string | null> {
  const meta = await getRedis().get<BaseMeta>(REDIS_KEYS.base.meta(profileId));
  return meta?.etag ?? null;
}

export async function setBase(
  profileId: string,
  content: string,
  meta: BaseMeta,
  precondition: SetBasePrecondition,
  expectedConfigVersion?: number,
): Promise<SetBaseResult> {
  // Atomic existence/etag + config-version CAS + write + version bump. INCR
  // rides the same script so the render
  // cache can never see new content under the old version (漏 bump = 保存后仍
  // 读到旧渲染).
  const result = (await evalConfigMutation(
    CAS_SET_BASE,
    [
      REDIS_KEYS.base.meta(profileId),
      REDIS_KEYS.base.content(profileId),
      REDIS_KEYS.configVersion,
      REDIS_KEYS.resolvedSnapshot,
    ],
    [
      precondition.type,
      precondition.type === 'etag' ? precondition.etag : '',
      content,
      JSON.stringify(meta),
      expectedConfigVersion === undefined ? '0' : '1',
      expectedConfigVersion === undefined ? '' : String(expectedConfigVersion),
      profileId,
    ],
  )) as [number, string];

  if (Array.isArray(result) && result[0] === 1) {
    return { ok: true };
  }
  if (Array.isArray(result) && result[0] === 2) {
    const parsed = Number(result[1]);
    return {
      ok: false,
      conflict: 'config-version',
      currentConfigVersion: Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null,
    };
  }
  if (Array.isArray(result) && result[0] === 3) {
    return {
      ok: false,
      conflict: 'exists',
      currentEtag: result[1] || null,
    };
  }
  return {
    ok: false,
    conflict: 'etag',
    currentEtag: (Array.isArray(result) ? result[1] : '') || null,
  };
}

/** Metadata and body existence from one atomic read; never transfers base content. */
export async function getBaseMeta(profileId: string): Promise<BaseMeta | null> {
  const raw = await getRedis().eval(
    `
if redis.call('EXISTS', KEYS[1]) == 0 then return false end
return redis.call('GET', KEYS[2])
`,
    [REDIS_KEYS.base.content(profileId), REDIS_KEYS.base.meta(profileId)],
    [],
  );
  return typeof raw === 'string' ? JSON.parse(raw) : (raw as BaseMeta | null);
}

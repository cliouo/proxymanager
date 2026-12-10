import { getRedis } from '@/lib/redis/client';
import { REDIS_KEYS } from '@/lib/redis/keys';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface DistributionIdentity {
  id: string;
  token_version?: number;
  source?: string;
  content_etag?: string;
  name?: string;
  slug?: string;
}

const FIND_BY_NAME_LUA = `
for _, raw in ipairs(redis.call('HVALS', KEYS[1])) do
  local ok, row = pcall(cjson.decode, raw)
  if ok and type(row) == 'table' and row.name == ARGV[1] then
    return cjson.encode({
      id = row.id,
      token_version = row.token_version,
      source = row.source,
      content_etag = row.content_etag
    })
  end
end
return false
`;

const FIND_COLLECTION_LUA = `
local slugHit = nil
local idHit = nil
local nameHit = nil
local matchId = ARGV[2] == '1'
for _, raw in ipairs(redis.call('HVALS', KEYS[1])) do
  local ok, row = pcall(cjson.decode, raw)
  if ok and type(row) == 'table' and type(row.id) == 'string' then
    if not slugHit and row.slug == ARGV[1] then
      slugHit = row
      break
    end
    if matchId and not idHit and row.id == ARGV[1] then
      idHit = row
    end
    if not nameHit and row.name == ARGV[1] then
      nameHit = row
    end
  end
end
local hit = slugHit or idHit or nameHit
if hit then
  return cjson.encode({
    id = hit.id,
    token_version = hit.token_version,
    name = hit.name,
    slug = hit.slug
  })
end
return false
`;

/** Even legacy inline bodies stay inside Redis during unauthenticated name resolution. */
export async function findDistributionIdentity(
  kind: 'subscription' | 'rule-set' | 'collection',
  name: string,
): Promise<DistributionIdentity | null> {
  const result =
    kind === 'collection'
      ? await getRedis().eval(
          FIND_COLLECTION_LUA,
          [REDIS_KEYS.collections],
          [name, UUID_RE.test(name) ? '1' : '0'],
        )
      : await getRedis().eval(
          FIND_BY_NAME_LUA,
          [kind === 'subscription' ? REDIS_KEYS.subscriptions : REDIS_KEYS.ruleSets],
          [name],
        );
  const identity = typeof result === 'string' ? JSON.parse(result) : result;
  return identity && typeof identity.id === 'string' ? identity : null;
}

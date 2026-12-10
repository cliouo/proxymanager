/**
 * Fetch cache for remote subscription bodies.
 *
 * Sub-Store style — keyed by `sha256(url + ua + headers)[:16]`, persisted in
 * Redis with EX TTL so entries auto-expire. Subscriptions reuse this when
 * `noCache` isn't explicitly set and the entry is still within ttl_ms,
 * skipping the upstream HTTP request entirely.
 *
 * Optimistic-cache style (return-stale-while-refreshing) is intentionally
 * deferred — the on-render auto-refresh flow blocks on a single fetch, which
 * matches user expectations for a tool they trigger themselves.
 */

import { createHash } from 'node:crypto';
import { stringify } from 'yaml';
import { getRedis } from '@/lib/redis/client';
import { REDIS_KEYS } from '@/lib/redis/keys';
import { SubscriptionTrafficSchema, type SubscriptionTraffic } from '@/schemas/subscription';

export interface FetchCacheEntry {
  /**
   * In-value format discriminator (never bumps FETCH_CACHE_EPOCH):
   *   - omitted / 1: legacy provider-YAML string (`content`)
   *   - 2: structured JSON proxy array (`proxies`), with `content` materialized
   *     lazily on access so hot object-pipeline reads skip `yaml.parse` and
   *     `yaml.stringify` while legacy YAML consumers still work seamlessly.
   */
  v?: 1 | 2;
  /** Stored verbatim on v1; lazily serialized Clash provider YAML on v2. */
  content: string;
  /** Structured parsed proxy objects (present on v2 entries). */
  proxies?: Record<string, unknown>[];
  /** Traffic and expiry parsed during the previous fetch. */
  traffic?: SubscriptionTraffic;
  /** When the original fetch landed, ms epoch. */
  fetched_at: number;
  /** Number of proxies parsed at fetch time; surfaced in status badges. */
  proxy_count: number;
}

export type FetchCacheWriteEntry =
  | FetchCacheEntry
  | {
      v: 2;
      proxies: Record<string, unknown>[];
      content?: string;
      traffic?: SubscriptionTraffic;
      fetched_at: number;
      proxy_count: number;
    };

/**
 * Construct a v2 structured FetchCacheEntry whose `content` YAML view is
 * materialized lazily (non-enumerable getter) so JSON serialization and hot
 * object-pipeline paths never pay for `yaml.stringify()`.
 */
export function createFetchCacheEntryV2(
  proxies: Record<string, unknown>[],
  meta: {
    fetched_at: number;
    proxy_count: number;
    traffic?: SubscriptionTraffic;
    getYaml?: () => string;
  },
): FetchCacheEntry {
  let lazyContent: string | undefined;
  const entry = {
    v: 2 as const,
    proxies,
    fetched_at: meta.fetched_at,
    proxy_count: meta.proxy_count,
    ...(meta.traffic !== undefined ? { traffic: meta.traffic } : {}),
  } as FetchCacheEntry;
  Object.defineProperty(entry, 'content', {
    get(): string {
      return (lazyContent ??= meta.getYaml
        ? meta.getYaml()
        : stringify({ proxies }, { lineWidth: 0 }));
    },
    enumerable: false,
    configurable: true,
  });
  return entry;
}

export interface CacheKeyParts {
  url: string;
  userAgent?: string;
  headers?: Record<string, string>;
  keepInfoNodes?: boolean;
}

/** Server-side fetches retain their historical 10 MiB response contract. */
export const MAX_REMOTE_SUBSCRIPTION_BODY_BYTES = 10 * 1024 * 1024;
/** Retain a validated last-known-good entry for stale-on-error fallback. */
export const FETCH_CACHE_STALE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** Small tolerance for host skew; farther-future entries cannot be trusted as fresh. */
const MAX_CACHE_CLOCK_SKEW_MS = 5 * 60 * 1000;

/**
 * Parsed provider YAML is the cache payload, so parser/normaliser semantics are
 * part of the cache identity. Bump this whenever those semantics change; an
 * unversioned key is treated as epoch 1.
 *
 * 19 → honor named UTC and GMT offsets on expiry labels.
 *
 * 18 → recognize decorated traffic and expiry labels.
 *
 * 17 → preserve label expiry timestamps and inferred traffic provenance.
 *
 * 16 → preserve real nodes with an informational suffix.
 *
 * 15 → drop upstream info nodes by default, with distinct keep/drop entries.
 *
 * 14 → accept WireGuard PSK query aliases presharedkey and psk, so previously
 *       rejected links are re-fetched into normalized provider YAML.
 *
 * 13 → accept inert Hysteria 2 hop intervals on single-port endpoints in
 *       both provider YAML and URI input. Previously rejected URI nodes must
 *       be re-fetched instead of remaining absent from cached node sets.
 *
 * 12 → placeholder-template naming (rename-template DSL): operator-executed
 *       node names changed shape (flag+region visual block, optional segments,
 *       identity-based dedup, persisted stable ordinals), and the pre-operator
 *       uniqueness check may now be deferred when managed naming is active —
 *       cached normalized lists with duplicate names are only legal under the
 *       new semantics.
 */
export const FETCH_CACHE_EPOCH = 19;

export function buildCacheKey({ url, userAgent, headers, keepInfoNodes }: CacheKeyParts): string {
  const headerStr = headers ? JSON.stringify(sortRecord(headers)) : '';
  const ua = userAgent ?? '';
  return createHash('sha256')
    .update(`proxy-parser-v${FETCH_CACHE_EPOCH}\x00${url}\x00${ua}\x00${headerStr}\x00${keepInfoNodes === true ? 'keep' : 'drop'}`)
    .digest('hex')
    .slice(0, 16);
}

function sortRecord(record: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of Object.keys(record).sort()) out[k] = record[k];
  return out;
}

export async function getFetchCache(cacheKey: string): Promise<FetchCacheEntry | null> {
  const value = await getRedis().get<unknown>(REDIS_KEYS.fetchCache(cacheKey));
  return parseFetchCacheEntry(value);
}

function parseFetchCacheEntry(value: unknown): FetchCacheEntry | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate.fetched_at !== 'number' ||
    !Number.isSafeInteger(candidate.fetched_at) ||
    candidate.fetched_at < 0 ||
    candidate.fetched_at > Date.now() + MAX_CACHE_CLOCK_SKEW_MS
  ) {
    return null;
  }
  if (
    typeof candidate.proxy_count !== 'number' ||
    !Number.isSafeInteger(candidate.proxy_count) ||
    candidate.proxy_count < 0
  ) {
    return null;
  }
  const traffic =
    candidate.traffic === undefined
      ? undefined
      : SubscriptionTrafficSchema.safeParse(candidate.traffic);
  if (traffic !== undefined && !traffic.success) return null;

  if (candidate.v === 2) {
    if (!Array.isArray(candidate.proxies)) return null;
    const storedContent = typeof candidate.content === 'string' ? candidate.content : undefined;
    return createFetchCacheEntryV2(candidate.proxies as Record<string, unknown>[], {
      fetched_at: candidate.fetched_at,
      proxy_count: candidate.proxy_count,
      traffic: traffic?.data,
      getYaml: storedContent !== undefined ? () => storedContent : undefined,
    });
  }

  if (candidate.v !== undefined && candidate.v !== 1) return null;
  if (typeof candidate.content !== 'string') return null;
  return {
    content: candidate.content,
    fetched_at: candidate.fetched_at,
    proxy_count: candidate.proxy_count,
    traffic: traffic?.data,
  };
}

export async function setFetchCache(
  cacheKey: string,
  entry: FetchCacheWriteEntry,
  ttlMs: number,
): Promise<void> {
  const ttlSeconds = Math.max(1, Math.ceil(ttlMs / 1000));
  const payload =
    entry.v === 2 && Array.isArray(entry.proxies)
      ? {
          v: 2 as const,
          proxies: entry.proxies,
          ...(entry.traffic !== undefined ? { traffic: entry.traffic } : {}),
          fetched_at: entry.fetched_at,
          proxy_count: entry.proxy_count,
        }
      : {
          content: entry.content,
          ...(entry.traffic !== undefined ? { traffic: entry.traffic } : {}),
          fetched_at: entry.fetched_at,
          proxy_count: entry.proxy_count,
        };
  await getRedis().set(REDIS_KEYS.fetchCache(cacheKey), payload, { ex: ttlSeconds });
}

export async function deleteFetchCache(cacheKey: string): Promise<void> {
  await getRedis().del(REDIS_KEYS.fetchCache(cacheKey));
}

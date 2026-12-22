/**
 * Dependency-stamped render artifact cache + 1-RTT pre-render 304 gate.
 *
 * Security & freshness invariants (see `web/AGENTS.md`):
 *   - Callers MUST run `guardSubToken`, profile identity binding (`profileId`),
 *     and template gating BEFORE calling `lookupRenderArtifact`.
 *   - Every hit (L1 200, L1 304, L2 200, L2 304) validates live Redis
 *     `config:version`, `node-ordinal-generation`, deploy/env stamp
 *     (`VERCEL_DEPLOYMENT_ID` / `NEXT_BUILD_ID` + schema/format versions +
 *     keyed `SUB_TOKEN` HMAC), `origin`, full variant tuple, and EVERY bound
 *     remote `server-auto` subscription's atomic `fetch-cache-meta:{k}`
 *     (`fetched_at`, `content_sha256`, `nowMs - fetched_at < ttl_ms`; absent
 *     meta = miss).
 *   - Warm L1 hit / 304 takes exactly 1 Redis `MGET` RTT (explicitly declared
 *     keys, 100% compatible with Upstash REST & Redis Cluster, zero Lua cjson).
 *   - `?noCache=1` always bypasses artifact reads.
 *   - `DISABLE_RENDER_ARTIFACT_CACHE=1` (or `'true'`) instantly disables all
 *     artifact reads and writes without redeploy.
 *   - `Cache-Control: no-store` is enforced on every response returned here.
 */

import { createHash, createHmac } from 'node:crypto';
import type { Redis } from '@upstash/redis';
import type { DeferFn } from '@/lib/http/defer';
import { etagMatches } from '@/lib/http/etag';
import { SHARE_URI_FORMAT_VERSION } from '@/lib/proxies/clashToUri';
import { getRedis } from '@/lib/redis/client';
import { REDIS_KEYS } from '@/lib/redis/keys';
import { FETCH_CACHE_EPOCH, parseFetchCacheMeta } from '@/lib/repos/fetchCacheRepo';

/** Bump whenever the persisted artifact schema or the rendered output changes. */
export const ARTIFACT_SCHEMA_VERSION = 2;

/** 24-hour Redis GC safety-net TTL (correctness never relies on TTL alone). */
export const RENDER_ARTIFACT_TTL_SECONDS = 24 * 60 * 60;

/** Fluid Compute per-isolate L1 artifact cache byte budget (32 MiB). */
export const DEFAULT_ARTIFACT_L1_MAX_BYTES = 32 * 1024 * 1024;

/** Clock-skew tolerance matching fetchCacheRepo (5 minutes). */
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;

export interface RenderArtifactVariant {
  /** Authenticated stable Profile ID (never mutable profile name alone). */
  profileId: string;
  /** Device name on `/api/sub/[token]/[profile]/[device]`, empty on profile route. */
  device?: string;
  format: 'clash' | 'base64' | 'shadowrocket';
  materialize?: boolean;
  client?: 'shadowrocket' | '';
  strict?: boolean;
  /** Request origin (baked into rule-provider URLs). */
  origin: string;
}

export interface RenderArtifactDep {
  /** Full Redis key `fetch-cache-meta:{cacheKey}`. */
  metaKey: string;
  fetched_at: number;
  content_sha256: string;
  ttl_ms: number;
}

export interface RenderArtifactStamp {
  configVersion: number;
  ordinalGen: number;
  deps: RenderArtifactDep[];
}

export interface RenderArtifactManifest {
  v: number;
  deployStamp: string;
  profileId: string;
  variantHash: string;
  configVersion: number;
  ordinalGen: number;
  origin: string;
  etag: string;
  buildId: string;
  headers: Record<string, string>;
  notModifiedHeaders?: Record<string, string>;
  deps: RenderArtifactDep[];
}

export interface RenderArtifactBodyPayload {
  v: number;
  etag: string;
  body: string;
  headers: Record<string, string>;
}

export interface StoreRenderArtifactInput {
  etag: string;
  buildId: string;
  body: string;
  headers: Record<string, string>;
  notModifiedHeaders?: Record<string, string>;
}

export type ArtifactLookupResult =
  | {
      status: 'not-modified';
      etag: string;
      headers: Record<string, string>;
      source: 'l1' | 'l2';
    }
  | {
      status: 'hit';
      etag: string;
      body: string;
      headers: Record<string, string>;
      source: 'l1' | 'l2';
    }
  | {
      status: 'miss';
    };

/** Instant env kill-switch — disables all artifact reads and writes. */
export function isRenderArtifactCacheDisabled(): boolean {
  const raw = process.env.DISABLE_RENDER_ARTIFACT_CACHE;
  return raw === '1' || raw === 'true';
}

/**
 * Automatic deployment + env + format stamp.
 * Uses a keyed HMAC of `SUB_TOKEN` (never an unsalted hash) so both Vercel
 * deployments and local/test `SUB_TOKEN` rotations invalidate immediately.
 */
export function computeDeployStamp(): string {
  const deployId =
    process.env.VERCEL_DEPLOYMENT_ID ??
    process.env.NEXT_BUILD_ID ??
    'local';
  const subToken = process.env.SUB_TOKEN ?? '';
  const tokenHmac = createHmac('sha256', 'pm-artifact-token-v1')
    .update(subToken, 'utf8')
    .digest('hex')
    .slice(0, 12);
  return `v${ARTIFACT_SCHEMA_VERSION}:uri${SHARE_URI_FORMAT_VERSION}:ep${FETCH_CACHE_EPOCH}:${deployId}:${tokenHmac}`;
}

/** Deterministic variant key covering the complete response-affecting tuple. */
export function computeVariantHash(variant: RenderArtifactVariant): string {
  const tuple = [
    variant.profileId,
    variant.device ?? '',
    variant.format,
    variant.materialize ? '1' : '0',
    variant.client ?? '',
    variant.strict ? '1' : '0',
    variant.origin,
  ].join('\0');
  return createHash('sha256').update(tuple, 'utf8').digest('hex').slice(0, 20);
}

export function cleanEtagKeyPart(etag: string): string {
  return etag.replace(/^W\//, '').replace(/^"|"$/g, '');
}

export function parseNonNegativeInt(raw: unknown): number | null {
  if (raw === null || raw === undefined) return 0;
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
  }
  if (typeof raw === 'string' && /^(0|[1-9][0-9]*)$/.test(raw)) {
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

interface L1ArtifactEntry {
  manifest: RenderArtifactManifest;
  body: string;
  bytes: number;
}

/**
 * Byte-bounded LRU cache for warm Fluid Compute isolates.
 * Every hit is STILL live-validated against Redis via 1 single `MGET`.
 */
export class L1ArtifactCache {
  private readonly maxBytes: number;
  private readonly entries = new Map<string, L1ArtifactEntry>();
  private totalBytes = 0;

  constructor(maxBytes: number = DEFAULT_ARTIFACT_L1_MAX_BYTES) {
    this.maxBytes = Math.max(1, Math.floor(maxBytes));
  }

  get size(): number {
    return this.entries.size;
  }

  get byteLength(): number {
    return this.totalBytes;
  }

  get(key: string): { manifest: RenderArtifactManifest; body: string } | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    // Refresh LRU recency.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return { manifest: entry.manifest, body: entry.body };
  }

  set(key: string, manifest: RenderArtifactManifest, body: string): boolean {
    const bytes =
      Buffer.byteLength(key, 'utf8') +
      Buffer.byteLength(body, 'utf8') +
      Buffer.byteLength(JSON.stringify(manifest), 'utf8');
    if (bytes > this.maxBytes) {
      this.delete(key);
      return false;
    }
    const existing = this.entries.get(key);
    if (existing) {
      this.totalBytes -= existing.bytes;
      this.entries.delete(key);
    }
    while (this.totalBytes + bytes > this.maxBytes && this.entries.size > 0) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest) this.totalBytes -= oldest.bytes;
    }
    this.entries.set(key, { manifest: structuredClone(manifest), body, bytes });
    this.totalBytes += bytes;
    return true;
  }

  delete(key: string): boolean {
    const existing = this.entries.get(key);
    if (!existing) return false;
    this.totalBytes -= existing.bytes;
    return this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }
}

const l1ByClient = new WeakMap<object, L1ArtifactCache>();

export function getL1ArtifactCache(redisClient: object): L1ArtifactCache {
  let cache = l1ByClient.get(redisClient);
  if (!cache) {
    cache = new L1ArtifactCache(DEFAULT_ARTIFACT_L1_MAX_BYTES);
    l1ByClient.set(redisClient, cache);
  }
  return cache;
}

export function resetL1ArtifactCache(redisClient?: object): void {
  if (redisClient) {
    l1ByClient.get(redisClient)?.clear();
    return;
  }
  const client = tryGetRedis();
  if (client) l1ByClient.get(client)?.clear();
}

function tryGetRedis(): Redis | null {
  try {
    return getRedis();
  } catch {
    return null;
  }
}

async function mgetCompat(redis: Redis, keys: string[]): Promise<unknown[]> {
  if (keys.length === 0) return [];
  if (typeof redis.mget === 'function') {
    return (await redis.mget<unknown[]>(...keys)) ?? [];
  }
  return Promise.all(keys.map((k) => redis.get<unknown>(k)));
}

function parseMaybeJsonObject(raw: unknown): Record<string, unknown> | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw);
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  return null;
}

function isStringRecord(value: unknown): value is Record<string, string> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  for (const v of Object.values(value as Record<string, unknown>)) {
    if (typeof v !== 'string') return false;
  }
  return true;
}

function parseManifest(raw: unknown): RenderArtifactManifest | null {
  const obj = parseMaybeJsonObject(raw);
  if (!obj) return null;
  if (obj.v !== ARTIFACT_SCHEMA_VERSION) return null;
  if (
    typeof obj.deployStamp !== 'string' ||
    typeof obj.profileId !== 'string' ||
    typeof obj.variantHash !== 'string' ||
    typeof obj.origin !== 'string' ||
    typeof obj.etag !== 'string' ||
    typeof obj.buildId !== 'string'
  ) {
    return null;
  }
  if (
    typeof obj.configVersion !== 'number' ||
    !Number.isSafeInteger(obj.configVersion) ||
    obj.configVersion < 0
  ) {
    return null;
  }
  if (
    typeof obj.ordinalGen !== 'number' ||
    !Number.isSafeInteger(obj.ordinalGen) ||
    obj.ordinalGen < 0
  ) {
    return null;
  }
  if (!isStringRecord(obj.headers)) return null;
  if (obj.notModifiedHeaders !== undefined && !isStringRecord(obj.notModifiedHeaders)) return null;
  if (!Array.isArray(obj.deps)) return null;

  const deps: RenderArtifactDep[] = [];
  for (const item of obj.deps) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return null;
    const dep = item as Record<string, unknown>;
    if (
      typeof dep.metaKey !== 'string' ||
      !dep.metaKey.startsWith('fetch-cache-meta:') ||
      typeof dep.fetched_at !== 'number' ||
      !Number.isSafeInteger(dep.fetched_at) ||
      dep.fetched_at < 0 ||
      typeof dep.content_sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(dep.content_sha256) ||
      typeof dep.ttl_ms !== 'number' ||
      !Number.isSafeInteger(dep.ttl_ms) ||
      dep.ttl_ms <= 0
    ) {
      return null;
    }
    deps.push({
      metaKey: dep.metaKey,
      fetched_at: dep.fetched_at,
      content_sha256: dep.content_sha256,
      ttl_ms: dep.ttl_ms,
    });
  }

  return {
    v: obj.v,
    deployStamp: obj.deployStamp,
    profileId: obj.profileId,
    variantHash: obj.variantHash,
    configVersion: obj.configVersion,
    ordinalGen: obj.ordinalGen,
    origin: obj.origin,
    etag: obj.etag,
    buildId: obj.buildId,
    headers: { ...obj.headers },
    ...(obj.notModifiedHeaders ? { notModifiedHeaders: { ...obj.notModifiedHeaders } } : {}),
    deps,
  };
}

function parseBodyPayload(raw: unknown): RenderArtifactBodyPayload | null {
  const obj = parseMaybeJsonObject(raw);
  if (!obj) return null;
  if (obj.v !== ARTIFACT_SCHEMA_VERSION) return null;
  if (typeof obj.etag !== 'string' || typeof obj.body !== 'string') return null;
  if (!isStringRecord(obj.headers)) return null;
  return {
    v: obj.v,
    etag: obj.etag,
    body: obj.body,
    headers: { ...obj.headers },
  };
}

function localManifestChecksPass(
  manifest: RenderArtifactManifest,
  expectedDeployStamp: string,
  expectedProfileId: string,
  expectedVariantHash: string,
  expectedOrigin: string,
  nowMs: number,
): boolean {
  if (manifest.v !== ARTIFACT_SCHEMA_VERSION) return false;
  if (manifest.deployStamp !== expectedDeployStamp) return false;
  if (manifest.profileId !== expectedProfileId) return false;
  if (manifest.variantHash !== expectedVariantHash) return false;
  if (manifest.origin !== expectedOrigin) return false;
  for (const dep of manifest.deps) {
    if (dep.fetched_at > nowMs + MAX_CLOCK_SKEW_MS) return false;
    if (nowMs - dep.fetched_at >= dep.ttl_ms) return false;
  }
  return true;
}

/**
 * Validate a candidate manifest against live Redis state in 1 single `MGET` RTT
 * with every key explicitly listed (`config:version`, `node-ordinal-generation`,
 * and every bound remote subscription's `fetch-cache-meta:{k}`).
 */
async function validateManifestLive(
  redis: Redis,
  manifest: RenderArtifactManifest,
  nowMs: number,
): Promise<boolean> {
  const keys = [
    REDIS_KEYS.configVersion,
    REDIS_KEYS.nodeOrdinalGeneration,
    ...manifest.deps.map((d) => d.metaKey),
  ];
  const values = await mgetCompat(redis, keys);
  if (values.length < keys.length) return false;

  const liveConfigVersion = parseNonNegativeInt(values[0]);
  if (liveConfigVersion === null || liveConfigVersion !== manifest.configVersion) return false;

  const liveOrdinalGen = parseNonNegativeInt(values[1]);
  if (liveOrdinalGen === null || liveOrdinalGen !== manifest.ordinalGen) return false;

  for (let i = 0; i < manifest.deps.length; i += 1) {
    const dep = manifest.deps[i];
    const liveMeta = parseFetchCacheMeta(values[2 + i]);
    if (!liveMeta) return false;
    if (liveMeta.fetched_at !== dep.fetched_at) return false;
    if (liveMeta.content_sha256 !== dep.content_sha256) return false;
    if (nowMs - liveMeta.fetched_at >= dep.ttl_ms) return false;
  }

  return true;
}

function buildNotModifiedHeaders(manifest: RenderArtifactManifest): Record<string, string> {
  return {
    ETag: manifest.etag,
    'Cache-Control': 'no-store',
    ...(manifest.notModifiedHeaders ?? {}),
    'X-Render-Cache': 'hit',
  };
}

function buildHitHeaders(manifest: RenderArtifactManifest): Record<string, string> {
  return {
    ...manifest.headers,
    'Cache-Control': 'no-store',
    'X-Render-Cache': 'hit',
  };
}

/**
 * Pre-render lookup with 1-RTT L1 validation & 304 short-circuit.
 * Always fails closed to `{ status: 'miss' }` on any Redis error, missing
 * metadata, expiry, version drift, or kill-switch.
 */
export async function lookupRenderArtifact(
  variant: RenderArtifactVariant,
  opts: { ifNoneMatch?: string | null; noCache?: boolean; nowMs?: number } = {},
): Promise<ArtifactLookupResult> {
  if (opts.noCache || isRenderArtifactCacheDisabled()) {
    return { status: 'miss' };
  }

  const redis = tryGetRedis();
  if (!redis) return { status: 'miss' };

  const variantHash = computeVariantHash(variant);
  const deployStamp = computeDeployStamp();
  const nowMs = opts.nowMs ?? Date.now();
  const l1 = getL1ArtifactCache(redis);
  const l1Key = `${variant.profileId}:${variantHash}`;

  try {
    // 1. Warm Fluid L1 path: 1 single MGET RTT for both 304 and 200!
    const l1Hit = l1.get(l1Key);
    if (l1Hit) {
      const localOk = localManifestChecksPass(
        l1Hit.manifest,
        deployStamp,
        variant.profileId,
        variantHash,
        variant.origin,
        nowMs,
      );
      if (localOk && (await validateManifestLive(redis, l1Hit.manifest, nowMs))) {
        if (opts.ifNoneMatch && etagMatches(opts.ifNoneMatch, l1Hit.manifest.etag)) {
          return {
            status: 'not-modified',
            etag: l1Hit.manifest.etag,
            headers: buildNotModifiedHeaders(l1Hit.manifest),
            source: 'l1',
          };
        }
        return {
          status: 'hit',
          etag: l1Hit.manifest.etag,
          body: l1Hit.body,
          headers: buildHitHeaders(l1Hit.manifest),
          source: 'l1',
        };
      }
      // Stale / invalidated L1 entry — evict and fall through to live render.
      l1.delete(l1Key);
      return { status: 'miss' };
    }

    // 2. Cold L1 / Warm L2 path: GET manifest -> 1 MGET validation -> 304 (0 body fetch) or GET body.
    const rawManifest = await redis.get<unknown>(
      REDIS_KEYS.renderManifest(variant.profileId, variantHash),
    );
    const manifest = parseManifest(rawManifest);
    if (!manifest) return { status: 'miss' };

    if (
      !localManifestChecksPass(
        manifest,
        deployStamp,
        variant.profileId,
        variantHash,
        variant.origin,
        nowMs,
      )
    ) {
      return { status: 'miss' };
    }

    if (!(await validateManifestLive(redis, manifest, nowMs))) {
      return { status: 'miss' };
    }

    if (opts.ifNoneMatch && etagMatches(opts.ifNoneMatch, manifest.etag)) {
      return {
        status: 'not-modified',
        etag: manifest.etag,
        headers: buildNotModifiedHeaders(manifest),
        source: 'l2',
      };
    }

    const rawBody = await redis.get<unknown>(
      REDIS_KEYS.renderArtifact(variant.profileId, variantHash, cleanEtagKeyPart(manifest.etag)),
    );
    const bodyPayload = parseBodyPayload(rawBody);
    if (!bodyPayload || bodyPayload.etag !== manifest.etag) {
      return { status: 'miss' };
    }

    l1.set(l1Key, manifest, bodyPayload.body);
    return {
      status: 'hit',
      etag: manifest.etag,
      body: bodyPayload.body,
      headers: buildHitHeaders(manifest),
      source: 'l2',
    };
  } catch {
    // Fail closed to live rendering on any transient cache read error.
    return { status: 'miss' };
  }
}

/**
 * Persist a verified rendered artifact to L1 and L2.
 * Always writes `render-artifact` body BEFORE (or atomically with) `render-manifest`
 * so a live manifest never points to a missing body.
 */
export async function storeRenderArtifact(
  variant: RenderArtifactVariant,
  stamp: RenderArtifactStamp,
  artifact: StoreRenderArtifactInput,
  opts: { defer?: DeferFn } = {},
): Promise<void> {
  if (isRenderArtifactCacheDisabled()) return;

  const redis = tryGetRedis();
  if (!redis) return;

  const variantHash = computeVariantHash(variant);
  const deployStamp = computeDeployStamp();
  const cleanHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(artifact.headers)) {
    if (k.toLowerCase() === 'x-render-cache') continue;
    cleanHeaders[k] = v;
  }
  cleanHeaders['Cache-Control'] = 'no-store';

  const manifest: RenderArtifactManifest = {
    v: ARTIFACT_SCHEMA_VERSION,
    deployStamp,
    profileId: variant.profileId,
    variantHash,
    configVersion: stamp.configVersion,
    ordinalGen: stamp.ordinalGen,
    origin: variant.origin,
    etag: artifact.etag,
    buildId: artifact.buildId,
    headers: cleanHeaders,
    ...(artifact.notModifiedHeaders ? { notModifiedHeaders: { ...artifact.notModifiedHeaders } } : {}),
    deps: stamp.deps.map((d) => ({ ...d })),
  };

  const bodyPayload: RenderArtifactBodyPayload = {
    v: ARTIFACT_SCHEMA_VERSION,
    etag: artifact.etag,
    body: artifact.body,
    headers: cleanHeaders,
  };

  const l1 = getL1ArtifactCache(redis);
  l1.set(`${variant.profileId}:${variantHash}`, manifest, artifact.body);

  const bodyKey = REDIS_KEYS.renderArtifact(
    variant.profileId,
    variantHash,
    cleanEtagKeyPart(artifact.etag),
  );
  const manifestKey = REDIS_KEYS.renderManifest(variant.profileId, variantHash);

  const persistL2 = async (): Promise<void> => {
    try {
      if (typeof redis.multi === 'function') {
        const tx = redis.multi();
        tx.set(bodyKey, bodyPayload, { ex: RENDER_ARTIFACT_TTL_SECONDS });
        tx.set(manifestKey, manifest, { ex: RENDER_ARTIFACT_TTL_SECONDS });
        await tx.exec();
      } else {
        // Strict ordering: body BEFORE manifest so manifest never dangles.
        await redis.set(bodyKey, bodyPayload, { ex: RENDER_ARTIFACT_TTL_SECONDS });
        await redis.set(manifestKey, manifest, { ex: RENDER_ARTIFACT_TTL_SECONDS });
      }
    } catch {
      // Advisory cache write failure must never fail a successful render response.
    }
  };

  if (opts.defer) {
    opts.defer(persistL2);
  } else {
    await persistL2();
  }
}

/** Build the HTTP Response for a validated L1/L2 artifact hit or 304 short-circuit. */
export function buildArtifactResponse(
  result: Exclude<ArtifactLookupResult, { status: 'miss' }>,
): Response {
  if (result.status === 'not-modified') {
    return new Response(null, {
      status: 304,
      headers: result.headers,
    });
  }
  return new Response(result.body, {
    status: 200,
    headers: result.headers,
  });
}

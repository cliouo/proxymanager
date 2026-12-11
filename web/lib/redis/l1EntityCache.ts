import { AsyncLocalStorage } from 'node:async_hooks';
import type { Redis } from '@upstash/redis';
import { REDIS_KEYS } from '@/lib/redis/keys';

/** Default memory budget per L1 store: 32 MiB estimated UTF-8/JSON bytes. */
export const DEFAULT_L1_MAX_BYTES = 32 * 1024 * 1024;

interface CacheEntry<T = unknown> {
  value: T;
  version: number;
  bytes: number;
}

export interface L1EntityCacheOptions {
  /** Maximum estimated byte footprint before LRU eviction triggers. Default: 32 MiB. */
  maxBytes?: number;
  /**
   * Deep-freeze stored values to catch accidental in-place mutation in non-production
   * environments. Defaults to `process.env.NODE_ENV !== 'production'`.
   */
  freezeValues?: boolean;
}

export interface KnownVersionScope {
  version: number;
  l1Hits: number;
  pipelineVerifiedReads: number;
  versionDrifted: boolean;
  hasUntrackedRead: boolean;
}

const knownVersionContext = new AsyncLocalStorage<KnownVersionScope>();

/** Execute `fn` with an already-fetched `config:version` shared across nested repo reads. */
export async function runWithKnownConfigVersion<T>(
  version: number,
  fn: () => Promise<T>,
): Promise<{ data: T; scope: KnownVersionScope }> {
  const scope: KnownVersionScope = {
    version,
    l1Hits: 0,
    pipelineVerifiedReads: 0,
    versionDrifted: false,
    hasUntrackedRead: false,
  };
  const data = await knownVersionContext.run(scope, fn);
  return { data, scope };
}

/** Current request-scoped `config:version` if executing inside `versionedRead`. */
export function getKnownConfigVersion(): number | undefined {
  return knownVersionContext.getStore()?.version;
}

/** Mark that a read inside `versionedRead` bypassed L1/pipeline version verification. */
export function markUntrackedVersionedRead(): void {
  const scope = knownVersionContext.getStore();
  if (scope) scope.hasUntrackedRead = true;
}

/** Recursively freeze plain objects and arrays in place (dev/test mutation guard). */
export function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (value === null || typeof value !== 'object') return value;
  const obj = value as object;
  if (seen.has(obj)) return value;
  seen.add(obj);
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item, seen);
  } else {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key], seen);
    }
  }
  return Object.freeze(value);
}

/**
 * Estimate UTF-8 / JSON serialized footprint without allocating a giant JSON string.
 * Accurate enough for LRU byte-budget enforcement while staying O(nodes) with zero large allocs.
 */
export function estimateValueBytes(value: unknown, seen = new WeakSet<object>()): number {
  if (value === null || value === undefined) return 4;
  switch (typeof value) {
    case 'boolean':
      return 5;
    case 'number':
      return 8;
    case 'string':
      return Buffer.byteLength(value, 'utf8') + 2;
    case 'bigint':
      return 16;
    case 'object': {
      const obj = value as object;
      if (seen.has(obj)) return 8;
      seen.add(obj);
      if (Array.isArray(value)) {
        let sum = 2;
        for (let i = 0; i < value.length; i += 1) {
          sum += estimateValueBytes(value[i], seen) + 1;
        }
        return sum;
      }
      let sum = 2;
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (v === undefined) continue;
        sum += Buffer.byteLength(k, 'utf8') + 4 + estimateValueBytes(v, seen);
      }
      return sum;
    }
    default:
      return 8;
  }
}

export function parseConfigVersion(raw: unknown): number | null {
  if (raw === null || raw === undefined) return 0;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

interface PendingColdBatch<T> {
  promise: Promise<{ value: T; verified: boolean; version: number | null }>;
}

/**
 * Global `config:version`-gated, byte-bounded LRU L1 entity cache with in-process
 * singleflight deduplication and strict cross-request mutation isolation.
 *
 * Invariants:
 * - Strictly keyed & validated against global `config:version` (never scoped versions
 *   and never blind TTLs — guarantees linearizable RYOW across multi-instance Vercel).
 * - Stored snapshots are private clones (deep-frozen outside production) and every read
 *   returns a fresh `structuredClone`, so callers that mutate arrays/objects can never
 *   corrupt shared L1 state across concurrent Fluid Compute requests.
 * - Version rollback (`version < highWaterVersion`, e.g. Redis FLUSHDB or test resets)
 *   immediately clears all cached entries.
 */
export class L1EntityCacheStore {
  private readonly maxBytes: number;
  private readonly freezeValues: boolean;
  private readonly entries = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<unknown>>();
  private readonly pendingCold = new Map<string, PendingColdBatch<unknown>>();
  private totalBytes = 0;
  private highWaterVersion = 0;

  constructor(options: L1EntityCacheOptions = {}) {
    this.maxBytes = Math.max(1, Math.floor(options.maxBytes ?? DEFAULT_L1_MAX_BYTES));
    this.freezeValues = options.freezeValues ?? process.env.NODE_ENV !== 'production';
  }

  get byteLength(): number {
    return this.totalBytes;
  }

  get size(): number {
    return this.entries.size;
  }

  get maxByteBudget(): number {
    return this.maxBytes;
  }

  get highestVersion(): number {
    return this.highWaterVersion;
  }

  /** Clear cache if a Redis reset / test counter reset rolled `config:version` backwards. */
  observeVersion(version: number): void {
    if (version < this.highWaterVersion) {
      this.clear();
    }
    if (version > this.highWaterVersion) {
      this.highWaterVersion = version;
    }
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  /**
   * Look up `key` at the exact live `version`. Returns `undefined` on miss or version
   * mismatch, or a fresh `structuredClone` of the cached value on hit.
   */
  get<T>(key: string, version: number): T | undefined {
    if (version < this.highWaterVersion) {
      this.clear();
      return undefined;
    }
    if (version > this.highWaterVersion) {
      this.highWaterVersion = version;
    }
    const entry = this.entries.get(key);
    if (!entry || entry.version !== version) return undefined;
    // Refresh LRU order: Map iterates oldest -> newest.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return structuredClone(entry.value) as T;
  }

  /**
   * Store a private snapshot of `value` at `version`, evicting LRU entries as needed
   * to stay within `maxBytes`. Returns false if the single entry exceeds `maxBytes`.
   */
  set<T>(key: string, version: number, value: T): boolean {
    if (version < this.highWaterVersion) {
      this.clear();
    }
    if (version > this.highWaterVersion) {
      this.highWaterVersion = version;
    }

    const cloned = structuredClone(value);
    const bytes = Buffer.byteLength(key, 'utf8') + estimateValueBytes(cloned);
    if (bytes > this.maxBytes) {
      // Never flush the entire cache for a single oversized payload.
      this.delete(key);
      return false;
    }

    if (this.freezeValues) {
      deepFreeze(cloned);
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

    this.entries.set(key, { value: cloned, version, bytes });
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
    this.highWaterVersion = 0;
  }

  /**
   * Read from L1 at `version`, coalescing concurrent misses for `(key, version)`
   * through in-process singleflight. Every caller receives its own `structuredClone`.
   */
  async getOrLoad<T>(key: string, version: number, load: () => Promise<T>): Promise<T> {
    const hit = this.get<T>(key, version);
    if (hit !== undefined) return hit;

    const flightKey = `${key}@${version}`;
    let pending = this.inflight.get(flightKey) as Promise<T> | undefined;
    if (!pending) {
      pending = (async () => {
        const value = await load();
        const snapshot = structuredClone(value);
        this.set(key, version, snapshot);
        return snapshot;
      })().finally(() => {
        if (this.inflight.get(flightKey) === pending) {
          this.inflight.delete(flightKey);
        }
      });
      this.inflight.set(flightKey, pending);
    }
    const resolved = await pending;
    return structuredClone(resolved);
  }

  /**
   * Internal singleflight helper keyed by `(key, version)` for version-verified fills.
   * Callers receive independent clones so shared flight results can never alias.
   */
  async coalesceVersioned<T>(
    key: string,
    version: number,
    run: () => Promise<{ value: T; verified: boolean; drifted: boolean; observedVersion?: number | null }>,
  ): Promise<{ value: T; verified: boolean; drifted: boolean; observedVersion?: number | null }> {
    const flightKey = `${key}@${version}`;
    let pending = this.inflight.get(flightKey) as
      | Promise<{ value: T; verified: boolean; drifted: boolean; observedVersion?: number | null }>
      | undefined;
    if (!pending) {
      pending = run().finally(() => {
        if (this.inflight.get(flightKey) === pending) {
          this.inflight.delete(flightKey);
        }
      });
      this.inflight.set(flightKey, pending);
    }
    const result = await pending;
    return {
      value: structuredClone(result.value),
      verified: result.verified,
      drifted: result.drifted,
      observedVersion: result.observedVersion,
    };
  }

  /**
   * Same-tick microtask coalescing for cold-start 1-RTT pipelines (`!store.has(key)`).
   * Because the Redis command is dispatched on the next microtask AFTER all coalesced
   * callers invoked, every coalesced caller is strictly linearizable (no caller can ever
   * join a command that was already sent before that caller started).
   */
  async coalesceColdStart<T>(
    key: string,
    dispatch: () => Promise<{ value: T; verified: boolean; version: number | null }>,
  ): Promise<{ value: T; verified: boolean; version: number | null }> {
    let batch = this.pendingCold.get(key) as PendingColdBatch<T> | undefined;
    if (!batch) {
      const promise = new Promise<{ value: T; verified: boolean; version: number | null }>(
        (resolve, reject) => {
          queueMicrotask(() => {
            // Remove BEFORE dispatching so later callers never join an already-sent read.
            if (this.pendingCold.get(key) === batch) {
              this.pendingCold.delete(key);
            }
            dispatch().then(resolve, reject);
          });
        },
      );
      batch = { promise };
      this.pendingCold.set(key, batch);
    }
    const result = await batch.promise;
    return {
      value: structuredClone(result.value),
      verified: result.verified,
      version: result.version,
    };
  }
}

let storesByClient = new WeakMap<object, L1EntityCacheStore>();

/**
 * Return the L1 cache store weakly tied to `redis`.
 * Whenever a test constructs a fresh mock Redis client, it automatically gets an
 * isolated L1 store with zero cross-test pollution and zero memory leaks.
 */
export function getL1EntityCacheStore(redis: object): L1EntityCacheStore {
  let store = storesByClient.get(redis);
  if (!store) {
    store = new L1EntityCacheStore();
    storesByClient.set(redis, store);
  }
  return store;
}

/** Clear L1 cache for a specific Redis client, or reset all client stores when omitted. */
export function clearL1EntityCache(redis?: object): void {
  if (redis) {
    storesByClient.get(redis)?.clear();
    return;
  }
  storesByClient = new WeakMap<object, L1EntityCacheStore>();
}

export type L1PipelineCommand = 'hgetall' | 'mget' | 'get';

export interface L1ReadPipeline {
  get: (key: string) => unknown;
  hgetall?: (key: string) => unknown;
  mget?: (...keys: string[]) => unknown;
  exec: <T extends unknown[] = unknown[]>() => Promise<T>;
}

function createVerifiedReadPipeline(
  redis: Redis,
  requiredCommand: L1PipelineCommand,
): L1ReadPipeline | null {
  if (typeof (redis as { pipeline?: unknown }).pipeline !== 'function') return null;
  const pipe = redis.pipeline() as unknown as L1ReadPipeline;
  if (
    !pipe ||
    typeof pipe.get !== 'function' ||
    typeof pipe.exec !== 'function' ||
    typeof pipe[requiredCommand] !== 'function'
  ) {
    return null;
  }
  return pipe;
}

export interface ReadL1CachedEntityOptions<T, TRaw> {
  redis: Redis;
  cacheKey: string;
  /** Optional pre-fetched `config:version` (reused to avoid an extra RTT). */
  knownVersion?: number;
  /** Optional explicit store override (e.g. for multi-instance tests sharing one Redis). */
  store?: L1EntityCacheStore;
  /** Primary Redis read command needed on the pipeline for cold fills. */
  pipelineCommand: L1PipelineCommand;
  /** Enqueue the raw entity read onto an explicit `redis.pipeline()`. */
  enqueuePipeline: (pipe: L1ReadPipeline) => void;
  /** Fallback single-command read when `redis.pipeline()` is unavailable in minimal mocks. */
  directRead: () => Promise<TRaw>;
  /** Cold-miss parser / Zod validator. Never invoked on warm L1 hits. */
  parse: (raw: TRaw) => T;
}

/**
 * Linearizable `config:version`-gated entity read with:
 * 1. L1 warm hit: 1 RTT (`GET config:version`), 0 `HGETALL`/`MGET`, 0ms Zod CPU
 *    (or 0 RTTs when `knownVersion` is supplied / inside `versionedRead`).
 * 2. Cold start (`!store.has(key)`): 1 RTT explicit `redis.pipeline()`
 *    `[GET config:version, <read>, GET config:version]`.
 * 3. Stale L1 miss (version advanced): 2 RTTs (`GET config:version` ->
 *    explicit `redis.pipeline([<read>, GET config:version])`).
 *
 * Note: Version `0` (uninitialized Redis / unversioned test fixtures) is never stored
 * in L1 so direct test seeding at version `0` always reads fresh, while every configured
 * deployment (which bumps `config:version >= 1` on bootstrap/writes) gets full L1 caching.
 */
export async function readL1CachedEntity<T, TRaw>(
  options: ReadL1CachedEntityOptions<T, TRaw>,
): Promise<T> {
  const { redis, cacheKey, pipelineCommand, enqueuePipeline, directRead, parse } = options;
  const scope = knownVersionContext.getStore();

  // Minimal test doubles that omit `redis.get` or read pipelines bypass L1 transparently
  // (unless an explicit `store` was passed by a caller/test). Real `@upstash/redis`
  // clients always expose `pipeline()` with `get`/`hgetall`/`mget`/`exec`.
  const hasGet = typeof (redis as { get?: unknown }).get === 'function';
  const hasPipeline = createVerifiedReadPipeline(redis, pipelineCommand) !== null;
  if (!hasGet || (!options.store && !hasPipeline)) {
    if (scope) scope.hasUntrackedRead = true;
    return parse(await directRead());
  }

  const store = options.store ?? getL1EntityCacheStore(redis);
  const effectiveKnownVersion = options.knownVersion ?? scope?.version;

  // Path A: Caller already fetched `config:version` (e.g. `versionedRead` or batch caller).
  if (effectiveKnownVersion !== undefined) {
    if (effectiveKnownVersion > 0) {
      const hit = store.get<T>(cacheKey, effectiveKnownVersion);
      if (hit !== undefined) {
        if (scope) scope.l1Hits += 1;
        return hit;
      }
    } else {
      store.observeVersion(0);
    }

    const res = await store.coalesceVersioned(cacheKey, effectiveKnownVersion, async () => {
      const pipe = createVerifiedReadPipeline(redis, pipelineCommand);
      let raw: TRaw;
      let vAfter: number | null;
      if (pipe) {
        enqueuePipeline(pipe);
        pipe.get(REDIS_KEYS.configVersion);
        const [rawRes, vAfterRaw] = await pipe.exec<[TRaw, unknown]>();
        raw = rawRes;
        vAfter = parseConfigVersion(vAfterRaw);
      } else {
        raw = await directRead();
        vAfter = parseConfigVersion(await redis.get<unknown>(REDIS_KEYS.configVersion));
      }
      const value = parse(raw);
      if (vAfter !== null && vAfter === effectiveKnownVersion) {
        if (effectiveKnownVersion > 0) {
          store.set(cacheKey, effectiveKnownVersion, value);
        }
        return { value, verified: true, drifted: false };
      }
      return { value, verified: false, drifted: true };
    });

    if (scope) {
      if (res.drifted) scope.versionDrifted = true;
      else if (res.verified) scope.pipelineVerifiedReads += 1;
      else scope.hasUntrackedRead = true;
    }
    return res.value;
  }

  // Path B1: Cold start (`!store.has(cacheKey)`) with explicit pipeline -> 1 RTT total!
  if (!store.has(cacheKey)) {
    const probePipe = createVerifiedReadPipeline(redis, pipelineCommand);
    if (probePipe) {
      const cold = await store.coalesceColdStart(cacheKey, async () => {
        const pipe = createVerifiedReadPipeline(redis, pipelineCommand)!;
        pipe.get(REDIS_KEYS.configVersion);
        enqueuePipeline(pipe);
        pipe.get(REDIS_KEYS.configVersion);
        const [vBeforeRaw, raw, vAfterRaw] = await pipe.exec<[unknown, TRaw, unknown]>();
        let vBefore = parseConfigVersion(vBeforeRaw);
        let vAfter = parseConfigVersion(vAfterRaw);
        let currentRaw = raw;

        if (vBefore !== null && vAfter !== null && vBefore === vAfter) {
          const value = parse(currentRaw);
          if (vBefore > 0) store.set(cacheKey, vBefore, value);
          else store.observeVersion(0);
          return { value, verified: true, version: vBefore };
        }

        // Concurrent write occurred mid-read: retry up to 2 times using vAfter as next vBefore.
        for (let retry = 0; retry < 2 && vAfter !== null; retry += 1) {
          vBefore = vAfter;
          const retryPipe = createVerifiedReadPipeline(redis, pipelineCommand)!;
          enqueuePipeline(retryPipe);
          retryPipe.get(REDIS_KEYS.configVersion);
          const [retryRaw, retryAfterRaw] = await retryPipe.exec<[TRaw, unknown]>();
          currentRaw = retryRaw;
          vAfter = parseConfigVersion(retryAfterRaw);
          if (vAfter !== null && vAfter === vBefore) {
            const value = parse(currentRaw);
            if (vBefore > 0) store.set(cacheKey, vBefore, value);
            else store.observeVersion(0);
            return { value, verified: true, version: vBefore };
          }
        }

        return { value: parse(currentRaw), verified: false, version: null };
      });
      return cold.value;
    }
  }

  // Path B2: Warm key exists (check live `config:version` first) or non-pipeline mock Redis.
  const initialVersion = parseConfigVersion(await redis.get<unknown>(REDIS_KEYS.configVersion));
  if (initialVersion === null) {
    return parse(await directRead());
  }
  let attemptVersion: number = initialVersion;

  if (attemptVersion > 0) {
    const hit = store.get<T>(cacheKey, attemptVersion);
    if (hit !== undefined) return hit;
  } else {
    store.observeVersion(0);
  }

  let lastValue: T | undefined;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const versionForAttempt: number = attemptVersion;
    const res = await store.coalesceVersioned<T>(cacheKey, versionForAttempt, async () => {
      const pipe = createVerifiedReadPipeline(redis, pipelineCommand);
      let raw: TRaw;
      let vAfter: number | null;
      if (pipe) {
        enqueuePipeline(pipe);
        pipe.get(REDIS_KEYS.configVersion);
        const [rawRes, vAfterRaw] = await pipe.exec<[TRaw, unknown]>();
        raw = rawRes;
        vAfter = parseConfigVersion(vAfterRaw);
      } else {
        raw = await directRead();
        vAfter = parseConfigVersion(await redis.get<unknown>(REDIS_KEYS.configVersion));
      }
      const value = parse(raw);
      if (vAfter !== null && vAfter === versionForAttempt) {
        if (versionForAttempt > 0) {
          store.set(cacheKey, versionForAttempt, value);
        }
        return { value, verified: true, drifted: false };
      }
      return { value, verified: false, drifted: true, observedVersion: vAfter };
    });

    lastValue = res.value;
    if (res.verified) return res.value;
    if (res.observedVersion !== undefined && res.observedVersion !== null) {
      attemptVersion = res.observedVersion;
    } else {
      const refreshed = parseConfigVersion(await redis.get<unknown>(REDIS_KEYS.configVersion));
      if (refreshed === null) break;
      attemptVersion = refreshed;
    }
    if (attemptVersion > 0) {
      const retryHit = store.get<T>(cacheKey, attemptVersion);
      if (retryHit !== undefined) return retryHit;
    }
  }

  return lastValue as T;
}

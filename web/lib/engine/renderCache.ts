/**
 * Fresh profile/device rendering. Only subscription bodies are cached.
 * The module path and response status fields are retained for callers; legacy
 * render:* entries are neither read nor written and expire naturally.
 */

import { deriveSubToken } from '@/lib/auth';
import { createHash } from 'node:crypto';
import { buildDeviceConfig } from '@/lib/engine/devicePatch';
import { resolveConfig, type ResolveResult } from '@/lib/engine/resolve';
import type { DeferFn } from '@/lib/http/defer';
import { ProblemDetailsError } from '@/lib/http/problem';
import { getRedis } from '@/lib/redis/client';
import { REDIS_KEYS } from '@/lib/redis/keys';
import { runWithKnownConfigVersion } from '@/lib/redis/l1EntityCache';
import { getBase } from '@/lib/repos/baseRepo';
import { listCollections } from '@/lib/repos/collectionsRepo';
import { getDeviceByName } from '@/lib/repos/devicesRepo';
import {
  buildCacheKey,
  parseFetchCacheMeta,
  runWithFetchCacheTracker,
  type ObservedFetchCacheDep,
} from '@/lib/repos/fetchCacheRepo';
import { getProfileByName } from '@/lib/repos/profilesRepo';
import { listProxyGroups } from '@/lib/repos/proxyGroupsRepo';
import { listProxyGroupTemplates } from '@/lib/repos/proxyGroupTemplatesRepo';
import {
  parseNonNegativeInt,
  type RenderArtifactDep,
  type RenderArtifactStamp,
} from '@/lib/repos/renderArtifactRepo';
import { listRules } from '@/lib/repos/rulesRepo';
import { listRuleSets } from '@/lib/repos/ruleSetsRepo';
import { listSubscriptions, type SubscriptionFilter } from '@/lib/repos/subscriptionsRepo';
import { resolveSubscriptionProxies } from '@/lib/services/subscriptionFetcher';
import type { Profile } from '@/schemas/profile';
import {
  effectiveSubscriptionCustomHeaders,
  effectiveSubscriptionRefreshMode,
  subscriptionUserAgent,
  type Subscription,
} from '@/schemas/subscription';

/**
 * Non-enumerable handoff symbol so routes that already fetched the profile
 * record for auth/template gating can pass it to renderProfileConfig /
 * renderDeviceConfig without changing the enumerable options shape.
 */
const PRELOADED_PROFILE = Symbol.for('proxymanager.preloadedProfile');

function getPreloadedProfile(opts: RenderProfileOptions): Profile | undefined {
  const candidate = (opts as Record<PropertyKey, unknown>)[PRELOADED_PROFILE];
  return candidate && typeof candidate === 'object' ? (candidate as Profile) : undefined;
}

function jitteredRetryDelay(): Promise<void> {
  const delayMs = 15 + Math.floor(Math.random() * 31);
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

const REPAIR_INVALID_CONFIG_VERSION = `
local current = redis.call('GET', KEYS[1])
local canonical = current == '0' or (current and string.match(current, '^[1-9]%d*$'))
if canonical then
  local parsed = tonumber(current)
  if parsed and parsed <= 9007199254740991 then return 0 end
end
redis.call('SET', KEYS[1], ARGV[1])
return 1
`.trim();

export type CachedResolveOutput = Pick<
  ResolveResult,
  | 'content'
  | 'buildId'
  | 'anchorsApplied'
  | 'unmatchedAnchors'
  | 'ruleProvidersApplied'
  | 'subscriptions'
  | 'collisions'
  | 'nodeNames'
  | 'nodesBySub'
  | 'warnings'
  | 'inlinedProxyCount'
  | 'proxyGroupCount'
>;

export type RenderCacheStatus = 'hit' | 'miss' | 'bypass';

export interface RenderProfileOptions {
  /** Identity already authenticated by the route; names can change owners. */
  expectedProfileId?: string;
  providerUrlBase?: string;
  /** Force upstream refresh; ordinary renders still use subscription caches. */
  noCache?: boolean;
  /** Public distribution records fetch health; previews opt out. */
  recordFetchHealth?: boolean;
  /** Optional route-injected defer callback for advisory post-response work. */
  defer?: DeferFn;
  /** See ResolveOptions.materializeDynamicGroups; only the .conf export passes false. */
  materializeDynamicGroups?: boolean;
  missingBaseError?: () => ProblemDetailsError;
}

export interface RenderProfileResult {
  resolved: CachedResolveOutput;
  baseEtag: string;
  baseUpdatedAt: number;
  displayName: string | null;
  renderedAt: number;
  /** Compatibility header: hit for artifact cache, miss for fresh render, bypass for noCache. */
  cache: RenderCacheStatus;
  /**
   * Live-verified dependency stamp captured atomically with the trailing
   * `config:version` check. Undefined when any bound remote subscription was
   * stale/skipped/missing-meta/raced (fail-closed: routes must not cache).
   */
  artifactStamp?: RenderArtifactStamp;
}

export interface RenderDeviceResult extends RenderProfileResult {
  deviceDisplayName: string | null;
  sharedCache: RenderCacheStatus;
}

const RENDER_SNAPSHOT_ATTEMPTS = 3;

function readConfigVersion(value: unknown): number | null {
  if (value === null) return 0;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Repair corrupt generations without overwriting a concurrent valid INCR. */
async function captureVersion(): Promise<number> {
  const redis = getRedis();
  let version = readConfigVersion(await redis.get<unknown>(REDIS_KEYS.configVersion));
  if (version === null) {
    await redis.eval(
      REPAIR_INVALID_CONFIG_VERSION,
      [REDIS_KEYS.configVersion],
      [String(Date.now())],
    );
    version = readConfigVersion(await redis.get<unknown>(REDIS_KEYS.configVersion));
  }
  if (version === null) throw ProblemDetailsError.preconditionFailed('配置版本无效，请稍后重试。');
  return version;
}

interface RemoteAutoSubRef {
  cacheKey: string;
  metaKey: string;
  ttl_ms: number;
}

interface ProfileSnapshotOutput {
  result: RenderProfileResult;
  remoteAutoSubs: RemoteAutoSubRef[];
  observedFetchCache: Map<string, ObservedFetchCacheDep>;
}

function collectRemoteAutoSubs(subscriptions: readonly Subscription[]): RemoteAutoSubRef[] {
  const byMetaKey = new Map<string, RemoteAutoSubRef>();
  for (const sub of subscriptions) {
    if (
      sub.enabled === false ||
      sub.kind !== 'remote' ||
      !sub.url ||
      effectiveSubscriptionRefreshMode(sub) !== 'server-auto'
    ) {
      continue;
    }
    const cacheKey = buildCacheKey({
      url: sub.url,
      userAgent: subscriptionUserAgent(sub),
      headers: effectiveSubscriptionCustomHeaders(sub),
      keepInfoNodes: sub.keep_info_nodes,
    });
    const metaKey = REDIS_KEYS.fetchCacheMeta(cacheKey);
    const existing = byMetaKey.get(metaKey);
    if (existing) {
      existing.ttl_ms = Math.min(existing.ttl_ms, sub.ttl_ms);
    } else {
      byMetaKey.set(metaKey, { cacheKey, metaKey, ttl_ms: sub.ttl_ms });
    }
  }
  return [...byMetaKey.values()];
}

async function mgetCompat(keys: string[]): Promise<unknown[]> {
  const redis = getRedis();
  if (typeof redis.mget === 'function') {
    return (await redis.mget<unknown[]>(...keys)) ?? [];
  }
  return Promise.all(keys.map((k) => redis.get<unknown>(k)));
}

/**
 * Single trailing `MGET` that both checks the version bracket
 * (`config:version === version`) and captures a verified dependency stamp
 * (`node-ordinal-generation` + every bound remote `fetch-cache-meta:{k}`).
 */
async function verifyVersionAndBuildStamp(
  version: number,
  resolved: CachedResolveOutput,
  remoteAutoSubs: readonly RemoteAutoSubRef[],
  observedFetchCache: ReadonlyMap<string, ObservedFetchCacheDep>,
): Promise<{ current: boolean; stamp?: RenderArtifactStamp }> {
  const keys = [
    REDIS_KEYS.configVersion,
    REDIS_KEYS.nodeOrdinalGeneration,
    ...remoteAutoSubs.map((sub) => sub.metaKey),
  ];
  const values = await mgetCompat(keys);
  if (readConfigVersion(values[0]) !== version) {
    return { current: false };
  }

  const ordinalGen = parseNonNegativeInt(values[1]);
  if (ordinalGen === null) {
    return { current: true };
  }

  // Never cache degraded renders (stale fallback or skipped collection member).
  if (resolved.subscriptions.some((sub) => sub.stale || sub.error)) {
    return { current: true };
  }

  const nowMs = Date.now();
  const deps: RenderArtifactDep[] = [];
  for (let i = 0; i < remoteAutoSubs.length; i += 1) {
    const sub = remoteAutoSubs[i];
    const liveMeta = parseFetchCacheMeta(values[2 + i]);
    if (!liveMeta) {
      // Absent or corrupt meta -> fail closed (do not cache artifact).
      return { current: true };
    }
    if (nowMs - liveMeta.fetched_at >= sub.ttl_ms) {
      // Already expired -> fail closed.
      return { current: true };
    }
    const observed = observedFetchCache.get(sub.cacheKey);
    if (observed) {
      if (
        observed.fetched_at !== liveMeta.fetched_at ||
        observed.getContentSha256() !== liveMeta.content_sha256
      ) {
        // Concurrent subscription refresh raced with this render -> fail closed.
        return { current: true };
      }
    }
    deps.push({
      metaKey: sub.metaKey,
      fetched_at: liveMeta.fetched_at,
      content_sha256: liveMeta.content_sha256,
      ttl_ms: sub.ttl_ms,
    });
  }

  return {
    current: true,
    stamp: {
      configVersion: version,
      ordinalGen,
      deps,
    },
  };
}

function defaultMissingBaseError(): ProblemDetailsError {
  return ProblemDetailsError.notFound('Base config has not been initialized yet.');
}

export async function renderProfileConfig(
  profileName: string,
  opts: RenderProfileOptions = {},
): Promise<RenderProfileResult> {
  const preloaded = getPreloadedProfile(opts);
  for (let attempt = 0; attempt < RENDER_SNAPSHOT_ATTEMPTS; attempt++) {
    const version = await captureVersion();
    const initialProfile =
      attempt === 0 &&
      preloaded &&
      preloaded.name === profileName &&
      (opts.expectedProfileId === undefined || preloaded.id === opts.expectedProfileId)
        ? preloaded
        : undefined;
    const { result, remoteAutoSubs, observedFetchCache } = await renderProfileSnapshot(
      profileName,
      opts,
      version,
      initialProfile,
    );
    const verified = await verifyVersionAndBuildStamp(
      version,
      result.resolved,
      remoteAutoSubs,
      observedFetchCache,
    );
    if (verified.current) {
      return verified.stamp ? { ...result, artifactStamp: verified.stamp } : result;
    }
    if (attempt + 1 < RENDER_SNAPSHOT_ATTEMPTS) await jitteredRetryDelay();
  }
  throw ProblemDetailsError.preconditionFailed('配置正在更新，请稍后重试。');
}

/** Caller owns the version bracket, including device reads when applicable. */
async function renderProfileSnapshot(
  profileName: string,
  opts: RenderProfileOptions,
  version: number,
  knownProfile?: Profile,
): Promise<ProfileSnapshotOutput> {
  const { data: inputs } = await runWithKnownConfigVersion(version, async () => {
    const profileRecord = knownProfile ?? (await getProfileByName(profileName));
    if (!profileRecord) {
      if (profileName === 'default') {
        throw (opts.missingBaseError ?? defaultMissingBaseError)();
      }
      throw ProblemDetailsError.notFound(`Profile "${profileName}" 不存在。`);
    }

    if (opts.expectedProfileId !== undefined && profileRecord.id !== opts.expectedProfileId) {
      throw ProblemDetailsError.notFound('Profile identity changed during the request.');
    }

    const source = profileRecord.source;
    const directSubPromise =
      source.type === 'subscription'
        ? listSubscriptions({ ids: new Set([source.id]) })
        : Promise.resolve(null);

    const [base, rules, providers, proxyGroups, templates, collections, directSubs] =
      await Promise.all([
        getBase(profileRecord.id),
        listRules(profileRecord.id),
        listRuleSets(),
        listProxyGroups(profileRecord.id),
        listProxyGroupTemplates(),
        listCollections(),
        directSubPromise,
      ]);
    if (!base) {
      throw (opts.missingBaseError ?? defaultMissingBaseError)();
    }

    // Lazy-load only subscriptions actually referenced by this profile's bound
    // source/collection or group bindings (avoids Zod+ReDoS parsing and MGETting
    // unbound workspace subscriptions).
    const neededIds = new Set<string>();
    const neededTags = new Set<string>();
    const addCollectionRefs = (collectionId: string) => {
      const col = collections.find((c) => c.id === collectionId);
      if (!col) return;
      for (const id of col.subscription_ids) neededIds.add(id);
      for (const tag of col.subscription_tags) neededTags.add(tag);
    };
    if (source.type === 'subscription') {
      neededIds.add(source.id);
    } else if (source.type === 'collection') {
      addCollectionRefs(source.id);
    }
    for (const group of proxyGroups) {
      if (group.kind === 'single-sub' && group.bound_subscription_id) {
        neededIds.add(group.bound_subscription_id);
      }
      if (group.bound_collection_id) {
        addCollectionRefs(group.bound_collection_id);
      }
    }

    let subscriptions;
    if (neededIds.size === 0 && neededTags.size === 0) {
      subscriptions = [] as Awaited<ReturnType<typeof listSubscriptions>>;
    } else if (
      directSubs !== null &&
      source.type === 'subscription' &&
      neededTags.size === 0 &&
      neededIds.size === 1 &&
      neededIds.has(source.id)
    ) {
      subscriptions = directSubs;
    } else {
      const filter: SubscriptionFilter = { ids: neededIds, tags: neededTags };
      subscriptions = await listSubscriptions(filter);
    }

    return {
      profileRecord,
      base,
      rules,
      providers,
      proxyGroups,
      templates,
      collections,
      subscriptions,
    };
  });

  const {
    profileRecord,
    base,
    rules,
    providers,
    proxyGroups,
    templates,
    collections,
    subscriptions,
  } = inputs;

  const remoteAutoSubs = collectRemoteAutoSubs(subscriptions);

  const { data: resolved, observed: observedFetchCache } = await runWithFetchCacheTracker(() =>
    resolveConfig(base.content, rules, subscriptions, proxyGroups, templates, {
      providers,
      providerUrlBase: opts.providerUrlBase,
      providerUrl: opts.providerUrlBase
        ? (provider) => {
            const origin = new URL(opts.providerUrlBase!).origin;
            const token = deriveSubToken({
              type: 'rule-set',
              id: provider.id,
              tokenVersion: provider.token_version,
            });
            return `${origin}/api/rule-providers/${token}/${encodeURIComponent(provider.name)}`;
          }
        : undefined,
      // Keep the existing source failure policy and final-config validation.
      ignoreFailedSubs: false,
      noCache: opts.noCache,
      materializeDynamicGroups: opts.materializeDynamicGroups,
      // P-FFP v1: health is recorded only by real serving attempts; preview/
      // preflight callers disable it at this boundary.
      recordFetchHealth: opts.recordFetchHealth !== false,
      ...(opts.defer
        ? {
            defer: opts.defer,
            subscriptionResolver: (sub, resolveOpts) =>
              resolveSubscriptionProxies(sub, { ...resolveOpts, defer: opts.defer }),
          }
        : {}),
      collections,
      // Profile binding — which subscription(s) this profile injects.
      boundSource: profileRecord.source,
      // Bind serving ordinal writes to the generation captured before any
      // config record was loaded. A superseded render then cannot publish.
      ordinalConfigVersion: version,
      // Key the resolved-snapshot by this profile so concurrent renders of other
      // profiles don't overwrite its node list (P2-5).
      snapshotProfileId: profileRecord.id,
    }),
  );

  return {
    result: {
      resolved,
      baseEtag: base.etag,
      baseUpdatedAt: base.updated_at,
      displayName: profileRecord.display_name ?? null,
      cache: opts.noCache ? 'bypass' : 'miss',
      renderedAt: Date.now(),
    },
    remoteAutoSubs,
    observedFetchCache,
  };
}

/** One version bracket covers both shared config and the device patch. */
export async function renderDeviceConfig(
  profileName: string,
  deviceName: string,
  opts: RenderProfileOptions = {},
): Promise<RenderDeviceResult> {
  const preloaded = getPreloadedProfile(opts);
  for (let attempt = 0; attempt < RENDER_SNAPSHOT_ATTEMPTS; attempt++) {
    // Read the generation before any profile/device/config records.
    const version = await captureVersion();
    const { data: deviceLookup } = await runWithKnownConfigVersion(version, async () => {
      const profile =
        attempt === 0 &&
        preloaded &&
        preloaded.name === profileName &&
        (opts.expectedProfileId === undefined || preloaded.id === opts.expectedProfileId)
          ? preloaded
          : await getProfileByName(profileName);
      if (!profile) throw ProblemDetailsError.notFound(`Profile "${profileName}" 不存在。`);
      if (opts.expectedProfileId !== undefined && profile.id !== opts.expectedProfileId) {
        throw ProblemDetailsError.notFound('Profile identity changed during the request.');
      }
      const device = await getDeviceByName(profile.id, deviceName);
      if (!device) throw ProblemDetailsError.notFound(`设备 "${deviceName}" 不存在。`);
      return { profile, device };
    });
    const { profile, device } = deviceLookup;

    const { result: shared, remoteAutoSubs, observedFetchCache } = await renderProfileSnapshot(
      profileName,
      {
        ...opts,
        expectedProfileId: profile.id,
      },
      version,
      profile,
    );
    const content = buildDeviceConfig(
      shared.resolved.content,
      device.base_patch,
      device.name,
      device.features,
    );
    const verified = await verifyVersionAndBuildStamp(
      version,
      shared.resolved,
      remoteAutoSubs,
      observedFetchCache,
    );
    if (!verified.current) {
      if (attempt + 1 < RENDER_SNAPSHOT_ATTEMPTS) await jitteredRetryDelay();
      continue;
    }

    return {
      ...shared,
      resolved: {
        ...shared.resolved,
        content,
        // Each device's actual content determines its ETag.
        buildId: createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 8),
      },
      deviceDisplayName: device.display_name ?? null,
      sharedCache: shared.cache,
      ...(verified.stamp ? { artifactStamp: verified.stamp } : {}),
    };
  }
  throw ProblemDetailsError.preconditionFailed('配置正在更新，请稍后重试。');
}

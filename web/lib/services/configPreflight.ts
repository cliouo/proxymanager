import { createHash } from 'node:crypto';
import { parseDocument } from 'yaml';
import {
  ConfigMissingError,
  ConfigPreflightUnavailableError,
  ConfigValidationError,
} from '@/lib/config/errors';
import { assertValidDevicePatch, buildDeviceConfig } from '@/lib/engine/devicePatch';
import { resolveConfig } from '@/lib/engine/resolve';
import { runWithKnownConfigVersion } from '@/lib/redis/l1EntityCache';
import { getBase } from '@/lib/repos/baseRepo';
import { listCollections } from '@/lib/repos/collectionsRepo';
import { getConfigVersion } from '@/lib/repos/configVersionRepo';
import { getOrdinalGeneration } from '@/lib/repos/nodeOrdinalRepo';
import {
  type OrdinalPlanningSession,
  type OrdinalReservationPlan,
} from '@/lib/services/nodeOrdinalService';
import { listDevices } from '@/lib/repos/devicesRepo';
import { getProfile } from '@/lib/repos/profilesRepo';
import { listProxyGroups } from '@/lib/repos/proxyGroupsRepo';
import { listProxyGroupTemplates } from '@/lib/repos/proxyGroupTemplatesRepo';
import { listRules } from '@/lib/repos/rulesRepo';
import { listRuleSets } from '@/lib/repos/ruleSetsRepo';
import { listSubscriptions } from '@/lib/repos/subscriptionsRepo';
import {
  describeSubscriptionContentIssue,
  describeSubscriptionFetchFailureCategory,
  RemoteFetchAttemptError,
  SubscriptionResolutionValidationError,
} from '@/lib/services/subscriptionResolutionErrors';
import { resolveSubscriptionProxies } from '@/lib/services/subscriptionFetcher';
import type { FetchSubscriptionProxiesResult, SubscriptionRawSnapshot } from '@/lib/services/subscriptionFetcher';
import { safeJsonStringify } from '@/lib/security/safeJson';
import type { Collection } from '@/schemas/collection';
import type { Device } from '@/schemas/device';
import type { Profile } from '@/schemas/profile';
import type { ProxyGroup, ProxyGroupTemplate } from '@/schemas/proxyGroup';
import type { Rule } from '@/schemas/rule';
import type { RuleSet } from '@/schemas/ruleSet';
import type { Subscription } from '@/schemas/subscription';

/** A complete, storage-independent view of one profile's render inputs. */
export interface ProfileConfigState {
  profile: Profile;
  baseContent: string;
  rules: Rule[];
  subscriptions: Subscription[];
  proxyGroups: ProxyGroup[];
  templates: ProxyGroupTemplate[];
  ruleSets: RuleSet[];
  collections: Collection[];
  /**
   * The profile's devices. Not a render input for the SHARED config — the
   * shared render never sees them — but every device's patch must still be
   * valid against whatever the candidate renders to, so they belong in the
   * state a preflight brackets and validates.
   *
   * A device mutation replaces this array in its candidate; a shared-layer
   * mutation leaves it alone and thereby re-validates every stored device.
   */
  devices: Device[];
}

export type ProfileConfigCandidate = Partial<ProfileConfigState>;

export interface ConfigPreflightResult {
  /** Global generation that the returned candidate was built from. */
  configVersion: number;
  /** Stable node-ordinal allocation generation bracketing this exact render. */
  ordinalGeneration: number;
  /** New stable ordinals that must commit atomically with the candidate. */
  ordinalPlan: OrdinalReservationPlan;
  /** Whether this stable snapshot contained the profile record. */
  profileExisted: boolean;
  /** Whether this stable snapshot contained a complete stored base record. */
  baseExisted: boolean;
  /** Exact in-memory state that passed the final render validator. */
  candidate: ProfileConfigState;
  /** Content-addressed id of that exact final rendered candidate. */
  buildId: string;
}

type SharedLibraryBase = Pick<
  ProfileConfigState,
  'templates' | 'ruleSets' | 'collections'
>;
interface SharedLibraryCacheEntry {
  base: Promise<SharedLibraryBase>;
  allSubscriptions?: Promise<Subscription[]>;
  filteredSubscriptions: Map<string, Promise<Subscription[]>>;
}
export type SharedLibrarySnapshot = Map<number, SharedLibraryCacheEntry>;

function cloneLibrary<T>(value: T): T {
  if (Array.isArray(value)) return value.map(cloneLibrary) as T;
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Reflect.ownKeys(value).map((key) => [
        key,
        cloneLibrary((value as Record<PropertyKey, unknown>)[key]),
      ]),
    ) as T;
  return value;
}

function collectNeededSubscriptionRefs(
  source: Profile['source'] | undefined,
  collections: readonly Collection[],
  proxyGroups: readonly ProxyGroup[],
): { ids: Set<string>; tags: Set<string> } {
  const ids = new Set<string>();
  const tags = new Set<string>();
  const addCollectionRefs = (collectionId: string) => {
    const col = collections.find((c) => c.id === collectionId);
    if (!col) return;
    for (const id of col.subscription_ids) ids.add(id);
    for (const tag of col.subscription_tags) tags.add(tag);
  };
  if (source?.type === 'subscription') {
    ids.add(source.id);
  } else if (source?.type === 'collection') {
    addCollectionRefs(source.id);
  }
  for (const group of proxyGroups) {
    if (group.kind === 'single-sub' && group.bound_subscription_id) {
      ids.add(group.bound_subscription_id);
    }
    if (group.bound_collection_id) {
      addCollectionRefs(group.bound_collection_id);
    }
  }
  return { ids, tags };
}

function subscriptionFilterCacheKey(ids: ReadonlySet<string>, tags: ReadonlySet<string>): string {
  const sortedIds = [...ids].sort().join(',');
  const sortedTags = [...tags].sort().join(',');
  return `ids:${sortedIds}|tags:${sortedTags}`;
}

function getOrCreateCacheEntry(
  version: number,
  cache?: SharedLibrarySnapshot,
): SharedLibraryCacheEntry | undefined {
  if (!cache) return undefined;
  let entry = cache.get(version);
  if (!entry) {
    entry = {
      base: Promise.all([
        listProxyGroupTemplates(),
        listRuleSets(),
        listCollections(),
      ]).then(([templates, ruleSets, collections]) => ({
        templates,
        ruleSets,
        collections,
      })),
      filteredSubscriptions: new Map(),
    };
    cache.set(version, entry);
  }
  return entry;
}

async function loadSharedLibraryBase(
  version: number,
  cache?: SharedLibrarySnapshot,
): Promise<SharedLibraryBase> {
  const entry = getOrCreateCacheEntry(version, cache);
  if (entry) return cloneLibrary(await entry.base);
  const [templates, ruleSets, collections] = await Promise.all([
    listProxyGroupTemplates(),
    listRuleSets(),
    listCollections(),
  ]);
  return { templates, ruleSets, collections };
}

async function loadSubscriptionsForVersion(
  version: number,
  filter: { ids: ReadonlySet<string>; tags: ReadonlySet<string> } | 'all',
  cache?: SharedLibrarySnapshot,
): Promise<Subscription[]> {
  if (filter !== 'all' && filter.ids.size === 0 && filter.tags.size === 0) {
    return [];
  }
  const entry = getOrCreateCacheEntry(version, cache);
  if (filter === 'all') {
    if (entry) {
      entry.allSubscriptions ??= listSubscriptions();
      return cloneLibrary(await entry.allSubscriptions);
    }
    return listSubscriptions();
  }
  if (entry) {
    if (entry.allSubscriptions) {
      const all = await entry.allSubscriptions;
      return cloneLibrary(
        all.filter(
          (sub) =>
            filter.ids.has(sub.id) || sub.tags.some((tag) => filter.tags.has(tag)),
        ),
      );
    }
    const key = subscriptionFilterCacheKey(filter.ids, filter.tags);
    let pending = entry.filteredSubscriptions.get(key);
    if (!pending) {
      pending = listSubscriptions({ ids: filter.ids, tags: filter.tags });
      entry.filteredSubscriptions.set(key, pending);
    }
    return cloneLibrary(await pending);
  }
  return listSubscriptions({ ids: filter.ids, tags: filter.tags });
}

export interface ConfigPreflightOptions {
  sharedLibraries?: SharedLibrarySnapshot;
  /** Load all workspace subscriptions (used by shared subscription mutations). */
  loadAllSubscriptions?: boolean;
  /** Shared by every affected profile in one outer save. */
  ordinalPlanningSession?: OrdinalPlanningSession;
  /**
   * One immutable source-resolution snapshot shared by every affected profile
   * in the same outer save. Without it, an expired cache would re-fetch the
   * same upstream once per profile; a harmless upstream reorder could then
   * make those profiles plan against different raw domains.
   */
  subscriptionSnapshot?: SubscriptionPreflightSnapshot;
  /** One operation-local raw-content override shared by every affected profile. */
  contentOverrides?: ReadonlyMap<string, string>;
  /**
   * Candidate profile to use only when the stable storage snapshot has no
   * profile record. Atomic bootstrap is the sole intended caller.
   */
  initializeProfile?: Profile;
  /**
   * Candidate base to use only when the stable storage snapshot has no base.
   *
   * This is the first-PUT path: callers still supply the exact candidate via
   * buildCandidate, while this seed lets preflight construct the current state
   * without first demanding an old base that cannot exist yet. All other
   * mutation paths omit it and continue to fail on an uninitialised base.
   */
  initializeBaseContent?: string;
}

export type ConfigCandidateBuilder = (
  current: Readonly<ProfileConfigState>,
) => ProfileConfigCandidate | Promise<ProfileConfigCandidate>;

const SNAPSHOT_READ_ATTEMPTS = 3;

/** Operation-local, never persisted and never logged (keys are hashed). */
export type SubscriptionPreflightSnapshot = Map<string, Promise<FetchSubscriptionProxiesResult>>;

const rawSnapshots = new WeakMap<SubscriptionPreflightSnapshot, SubscriptionRawSnapshot>();

function subscriptionSnapshotKey(subscription: Subscription, raw = false): string {
  // Runtime sync/error fields and raw snapshot bytes do not belong here. The
  // bounded definition metadata/checksum identifies manual candidates without
  // copying secret content into the memoization key.
  const definition = {
    id: subscription.id,
    name: subscription.name,
    display_name: subscription.display_name,
    enabled: subscription.enabled,
    kind: subscription.kind,
    url: subscription.url,
    ua_override: subscription.ua_override,
    custom_headers: subscription.custom_headers
      ? Object.fromEntries(
          Object.entries(subscription.custom_headers).sort(([a], [b]) => a.localeCompare(b)),
        )
      : undefined,
    ttl_ms: subscription.ttl_ms,
    content: subscription.content,
    tags: subscription.tags,
    operators: raw ? undefined : subscription.operators,
    fetch_failure_policy: subscription.fetch_failure_policy,
    keep_info_nodes: subscription.keep_info_nodes === true,
    refresh_mode: subscription.refresh_mode,
    fetch_identity_revision: subscription.fetch_identity_revision,
    manual_snapshot_meta: subscription.manual_snapshot_meta,
  };
  return createHash('sha256').update(safeJsonStringify(definition)).digest('base64url');
}

/** Side-effect-free, fresh-only subscription boundary shared by all preflights. */
export async function resolveSubscriptionForPreflight(
  subscription: Subscription,
  options?: {
    ordinalPlanningSession?: OrdinalPlanningSession;
    subscriptionSnapshot?: SubscriptionPreflightSnapshot;
    contentOverrides?: ReadonlyMap<string, string>;
    managedCollection?: boolean;
  },
): Promise<FetchSubscriptionProxiesResult> {
  try {
    const snapshot = options?.subscriptionSnapshot;
    const definitionKey = subscriptionSnapshotKey(subscription);
    if (snapshot && !rawSnapshots.has(snapshot)) rawSnapshots.set(snapshot, new Map());
    const resolve = () =>
      resolveSubscriptionProxies(subscription, {
        writeCache: false,
        recordHealth: false,
        ordinalPlanningSession: options?.ordinalPlanningSession,
        contentOverrides: options?.contentOverrides,
        managedCollection: options?.managedCollection,
        ...(snapshot ? { rawSnapshot: { key: subscriptionSnapshotKey(subscription, true), entries: rawSnapshots.get(snapshot)! } } : {}),
      });
    if (!snapshot) return await resolve();

    const key = `${definitionKey}:${options?.managedCollection === true}`;
    let pending = snapshot.get(key);
    if (!pending) {
      pending = resolve();
      snapshot.set(key, pending);
    }
    return await pending;
  } catch (error) {
    // P-FFP v1: TYPED attempt errors pass through UNTOUCHED — resolveConfig
    // must see the exact typed error to authorize a collection skip. Only
    // AFTER resolve (in preflightProfileConfig) do remaining typed errors map
    // to fixed 422/503.
    if (error instanceof RemoteFetchAttemptError) throw error;
    if (error instanceof SubscriptionResolutionValidationError) {
      const rootPath = `subscriptions[${subscription.name}]`;
      const issue =
        error.stage === 'operators'
          ? {
              message: 'A subscription operator pipeline is invalid.',
              path: `${rootPath}.operators`,
            }
          : error.stage === 'definition'
            ? {
                message: 'A subscription definition is invalid.',
                path: rootPath,
              }
            : {
                message: 'A subscription contains invalid proxy nodes.',
                path: `${rootPath}.content`,
              };
      if (error.nodeIssue && error.stage !== 'definition') {
        const { index, field, reason } = error.nodeIssue;
        const nodePath = `${issue.path}.proxies[${index}]`;
        const subject =
          error.stage === 'operators'
            ? 'A subscription operator pipeline produced an invalid proxy node'
            : 'A subscription contains an invalid proxy node';
        issue.message = `${subject}: ${field === '<entry>' ? reason : `field "${field}" ${reason}`}.`;
        issue.path = field === '<entry>' ? nodePath : `${nodePath}.${field}`;
      } else if (error.contentIssue && error.stage === 'content') {
        issue.message = describeSubscriptionContentIssue(error.contentIssue);
        if (error.contentIssue.kind === 'proxy_node_limit_exceeded') {
          issue.path = `${rootPath}.content.proxies`;
        } else if (error.contentIssue.kind === 'uri_list_invalid') {
          const firstLine = error.contentIssue.samples[0]?.line;
          if (firstLine !== null && firstLine !== undefined) {
            issue.path = `${rootPath}.content.lines[${firstLine}]`;
          }
        }
      }
      throw new ConfigValidationError({
        code: error.code,
        message: issue.message,
        section: 'subscriptions',
        path: issue.path,
        resource: 'subscription',
      });
    }
    throw error;
  }
}

/**
 * Validate the exact final Mihomo document a mutation would produce, before
 * any storage write occurs.
 *
 * Reads are bracketed by config:version so a mixed snapshot is retried. The
 * final version is returned to the commit layer for an atomic compare-and-set;
 * this closes the remaining race between a successful preflight and commit.
 *
 * Preflight may read a fresh fetch-cache entry, but it never writes the fetch
 * cache, resolved snapshot, or render cache. An expired entry is not accepted
 * as proof: if its remote source cannot refresh, validation is reported as
 * temporarily unavailable rather than valid or invalid.
 */
export async function preflightProfileConfig(
  profileId: string,
  buildCandidate: ConfigCandidateBuilder,
  options: ConfigPreflightOptions = {},
): Promise<ConfigPreflightResult> {
  const {
    version,
    state,
    profileExisted,
    baseExisted,
    loadedAllSubscriptions,
    loadedRefs,
  } = await loadStableProfileState(
    profileId,
    options.initializeProfile,
    options.initializeBaseContent,
    options.sharedLibraries,
    options.loadAllSubscriptions,
  );
  const patch = await buildCandidate(state);
  const candidate: ProfileConfigState = { ...state, ...patch };
  if (!loadedAllSubscriptions && patch.subscriptions === undefined) {
    const candidateRefs = collectNeededSubscriptionRefs(
      candidate.profile.source,
      candidate.collections,
      candidate.proxyGroups,
    );
    const missingIds = new Set<string>();
    const missingTags = new Set<string>();
    for (const id of candidateRefs.ids) {
      if (!loadedRefs.ids.has(id)) missingIds.add(id);
    }
    for (const tag of candidateRefs.tags) {
      if (!loadedRefs.tags.has(tag)) missingTags.add(tag);
    }
    if (missingIds.size > 0 || missingTags.size > 0) {
      const extra = await loadSubscriptionsForVersion(
        version,
        { ids: missingIds, tags: missingTags },
        options.sharedLibraries,
      );
      if ((await getConfigVersion()) !== version) {
        throw new ConfigPreflightUnavailableError();
      }
      if (extra.length > 0) {
        const byId = new Map(candidate.subscriptions.map((sub) => [sub.id, sub]));
        for (const sub of extra) byId.set(sub.id, sub);
        candidate.subscriptions = [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
      }
    }
  }
  // Only node-pipeline saves supply a shared session and consume its sealed
  // reservation plan in the same CAS. Ordinary base/rule/device preflights
  // validate names read-only but must not become dependent on ordinal-store
  // availability when they cannot commit reservations themselves.
  const ordinalPlanningSession = options.ordinalPlanningSession;
  let buildId: string;
  let ordinalPlan: OrdinalReservationPlan = {
    expectedGeneration: 0,
    expectedGlobalSize: 0,
    sources: [],
  };
  let ordinalBefore = 0;
  if (ordinalPlanningSession) {
    const observed = await getOrdinalGeneration();
    if (observed === null) throw new ConfigPreflightUnavailableError();
    ordinalBefore = observed;
  }

  try {
    const resolved = await resolveConfig(
      candidate.baseContent,
      candidate.rules,
      candidate.subscriptions,
      candidate.proxyGroups,
      candidate.templates,
      {
        providers: candidate.ruleSets,
        collections: candidate.collections,
        boundSource: candidate.profile.source,
        ignoreFailedSubs: false,
        persistSnapshot: false,
        // Side-effect boundary: preflight never writes fetch/render caches,
        // snapshots, OR persisted node-ordinal assignments.
        persistOrdinals: false,
        ordinalPlanningSession,
        // The injected resolver is the SIDE-EFFECT boundary: preflight never
        // writes the fetch cache, health, snapshots, or ordinal assignments
        // (writeCache false + recordHealth false inside
        // resolveSubscriptionForPreflight). v2 I11: preflight MAY read a
        // fresh or retained validated cache and MAY authorize v1 stale-serve
        // or collection skip through the shared policy path — it simply never
        // writes any serving state.
        subscriptionResolver: (subscription, resolverOptions) =>
          resolveSubscriptionForPreflight(subscription, {
            managedCollection: resolverOptions?.managedCollection,
            ...(resolverOptions?.ordinalPlanningSession || ordinalPlanningSession
              ? {
                  ordinalPlanningSession:
                    resolverOptions?.ordinalPlanningSession ?? ordinalPlanningSession,
                }
              : {}),
            ...(options.subscriptionSnapshot
              ? { subscriptionSnapshot: options.subscriptionSnapshot }
              : {}),
            ...(options.contentOverrides ? { contentOverrides: options.contentOverrides } : {}),
          }),
      },
    );
    buildId = resolved.buildId;
    // The single device gate. Every write path in the app already funnels
    // through this function, so extending it here — and ONLY here — means no
    // entry point can mutate the shared layer into a state that breaks a
    // device, and no device patch can be stored without being checked against
    // the exact document it will be applied to. N ≤ 16 in-memory
    // patch+validate rounds over one already-computed render.
    assertDevicePatchesValid(resolved.content, candidate.devices);
    if (ordinalPlanningSession) {
      const ordinalAfter = await getOrdinalGeneration();
      if (ordinalAfter === null || ordinalAfter !== ordinalBefore) {
        throw new ConfigPreflightUnavailableError();
      }
      ordinalPlan = ordinalPlanningSession.seal();
      if (ordinalPlan.expectedGeneration !== ordinalBefore) {
        throw new ConfigPreflightUnavailableError();
      }
    }
  } catch (error) {
    if (
      error instanceof ConfigValidationError ||
      error instanceof ConfigPreflightUnavailableError
    ) {
      throw error;
    }
    // P-FFP v1 response partition: a typed attempt error that survived
    // resolveConfig (no collection skip was authorized) maps AFTER resolve to
    // its fixed outcome — transport categories (network/timeout/http carry
    // problem status 503) become temporarily unavailable; response-content
    // categories become a fixed 422 at subscriptions[safe-name].content.
    if (error instanceof RemoteFetchAttemptError) {
      if (error.problem.status === 503) {
        // Never echo the upstream error: it can contain credentials or a URL.
        throw new ConfigPreflightUnavailableError();
      }
      throw new ConfigValidationError({
        code: 'subscription_upstream_response_invalid',
        message: describeSubscriptionFetchFailureCategory(error.category),
        section: 'subscriptions',
        path: `subscriptions[${error.sourceName ?? 'source'}].content`,
        resource: 'subscription',
      });
    }
    // Unknown failures are programming/infrastructure errors, not proof that
    // the user's candidate is invalid. Let the central handler keep them a
    // generic 500 instead of manufacturing a misleading 422.
    throw error;
  }

  return {
    configVersion: version,
    ordinalGeneration: ordinalBefore,
    ordinalPlan,
    profileExisted,
    baseExisted,
    candidate,
    buildId,
  };
}

/**
 * Validate every device's patch against the candidate's rendered output.
 *
 * Failures are aggregated so one save reports ALL broken devices rather than
 * making the user fix them one round-trip at a time; the thrown issue names the
 * offending device(s), because "your save was rejected" without a device name
 * is unactionable when the conflict lives in a patch the user isn't looking at.
 */
function hasEnabledDeviceFeatures(features: Device['features']): boolean {
  return Boolean(features?.tailscale) || (features?.tailscaleInstances?.length ?? 0) > 0;
}

function isEmptyPlainPatch(patch: unknown): boolean {
  return (
    patch !== null &&
    typeof patch === 'object' &&
    !Array.isArray(patch) &&
    Object.keys(patch).length === 0
  );
}

function assertDevicePatchesValid(sharedContent: string, devices: readonly Device[]): void {
  if (devices.length === 0) return;

  const failures: { name: string; issue: ConfigValidationError }[] = [];
  let sharedDoc: ReturnType<typeof parseDocument> | undefined;
  for (const device of devices) {
    try {
      // Preflight-only skip: `sharedContent` just passed `parseBaseDocument` +
      // `validateFinalRenderedConfig` inside `resolveConfig`. A device with an
      // empty patch and no enabled features produces an identical validated
      // document (serving path still runs `buildDeviceConfig` untouched).
      if (isEmptyPlainPatch(device.base_patch) && !hasEnabledDeviceFeatures(device.features)) {
        assertValidDevicePatch(device.base_patch, device.name);
        continue;
      }
      sharedDoc ??= parseDocument(sharedContent);
      buildDeviceConfig(sharedContent, device.base_patch, device.name, device.features, {
        sharedDoc,
      });
    } catch (error) {
      if (error instanceof ConfigValidationError) {
        failures.push({ name: device.name, issue: error });
        continue;
      }
      throw error;
    }
  }
  if (failures.length === 0) return;

  const first = failures[0];
  const others =
    failures.length > 1
      ? `（另有 ${failures.length - 1} 台设备也受影响：${failures
          .slice(1)
          .map((f) => f.name)
          .join('、')}）`
      : '';
  throw new ConfigValidationError({
    code: first.issue.issue.code,
    message: `${first.issue.message}${others} —— 请先修改该设备的差异或设备功能，再保存共享层改动。`,
    section: 'devices',
    path: `devices[${first.name}].${first.issue.issue.path}`,
    resource: 'device',
  });
}

/** Apply id-keyed upserts/deletes without mutating the loaded snapshot. */
export function applyConfigEntityChanges<T extends { id: string }>(
  current: readonly T[],
  writes: readonly T[],
  removes: readonly string[],
): T[] {
  const removed = new Set(removes);
  const writesById = new Map(writes.map((item) => [item.id, item]));
  // The atomic Redis commit applies writes before deletes, so a conflicting
  // id is absent in the persisted result. Mirror that exact delete-wins
  // ordering in the candidate sent to the validator.
  for (const id of removed) writesById.delete(id);
  const out: T[] = [];
  for (const item of current) {
    if (removed.has(item.id)) continue;
    out.push(writesById.get(item.id) ?? item);
    writesById.delete(item.id);
  }
  out.push(...writesById.values());
  return out;
}

async function loadStableProfileState(
  profileId: string,
  initializeProfile?: Profile,
  initializeBaseContent?: string,
  sharedLibraries?: SharedLibrarySnapshot,
  loadAllSubscriptions = false,
): Promise<{
  version: number;
  state: ProfileConfigState;
  profileExisted: boolean;
  baseExisted: boolean;
  loadedAllSubscriptions: boolean;
  loadedRefs: { ids: Set<string>; tags: Set<string> };
}> {
  if (initializeProfile && initializeProfile.id !== profileId) {
    throw new Error('Initial profile id must match the preflight profile id.');
  }
  for (let attempt = 0; attempt < SNAPSHOT_READ_ATTEMPTS; attempt += 1) {
    const version = await getConfigVersion();
    const { data: snapshot, scope } = await runWithKnownConfigVersion(version, async () => {
      const [profile, base, rules, proxyGroups, devices, sharedBase] = await Promise.all([
        getProfile(profileId),
        getBase(profileId),
        listRules(profileId),
        listProxyGroups(profileId),
        listDevices(profileId),
        loadSharedLibraryBase(version, sharedLibraries),
      ]);
      const { templates, ruleSets, collections } = sharedBase;
      const effectiveProfile = profile ?? initializeProfile;
      let subscriptions: Subscription[] = [];
      let loadedAll = loadAllSubscriptions;
      let loadedRefs = { ids: new Set<string>(), tags: new Set<string>() };
      if (effectiveProfile) {
        if (loadAllSubscriptions || !effectiveProfile.source) {
          loadedAll = true;
          subscriptions = await loadSubscriptionsForVersion(version, 'all', sharedLibraries);
        } else {
          loadedRefs = collectNeededSubscriptionRefs(
            effectiveProfile.source,
            collections,
            proxyGroups,
          );
          subscriptions = await loadSubscriptionsForVersion(version, loadedRefs, sharedLibraries);
        }
      }
      return {
        profile,
        base,
        rules,
        proxyGroups,
        devices,
        templates,
        ruleSets,
        collections,
        effectiveProfile,
        subscriptions,
        loadedAll,
        loadedRefs,
      };
    });
    if (scope.versionDrifted) continue;
    const after = await getConfigVersion();
    if (version !== after) continue;
    const {
      profile,
      base,
      rules,
      proxyGroups,
      devices,
      templates,
      ruleSets,
      collections,
      effectiveProfile,
      subscriptions,
      loadedAll,
      loadedRefs,
    } = snapshot;
    if (!effectiveProfile) throw new ConfigMissingError('profile');
    if (!base && initializeBaseContent === undefined) throw new ConfigMissingError('base');
    return {
      version,
      profileExisted: profile !== null,
      baseExisted: base !== null,
      loadedAllSubscriptions: loadedAll,
      loadedRefs,
      state: {
        profile: effectiveProfile,
        baseContent: base?.content ?? initializeBaseContent!,
        rules,
        subscriptions,
        proxyGroups,
        templates,
        ruleSets,
        collections,
        devices,
      },
    };
  }
  throw new ConfigPreflightUnavailableError();
}

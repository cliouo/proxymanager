import { parse, stringify } from 'yaml';
import type { DeferFn } from '@/lib/http/defer';
import { ProblemDetailsError } from '@/lib/http/problem';
import { readCapped } from '@/lib/net/readCapped';
import { applyOperators, type ClashProxy } from '@/lib/proxies/operators';
import { isSubscriptionInfoNodeName, subscriptionTrafficFromNodes } from '@/lib/proxies/infoNodes';
import { withRawIdentity, type OrdinalResolver, type RecognitionRule } from '@/lib/proxies/naming';
import { isActiveCurrentRenameTemplateOperator, isExecutableOperator } from '@/schemas/operator';
import { fingerprintOf, mergeEnvelope, stripSource } from '@/lib/proxies/provenance';
import { collectionMemberExecution } from '@/lib/proxies/collectionNaming';
import {
  resolveOrdinalsFor,
  type OrdinalDomainRegistry,
  type OrdinalPlanningSession,
} from '@/lib/services/nodeOrdinalService';
import {
  MihomoProxyLimitError,
  MihomoProxyValidationError,
  validateMihomoProxyList,
} from '@/lib/proxies/mihomoProxyValidator';
import {
  MAX_PROXY_URI_LINES,
  looksLikeProxyUriList,
  parseProxyUriList,
  tryBase64Decode,
} from '@/lib/proxies/uriToClash';
import {
  buildCacheKey,
  createFetchCacheEntryV2,
  FETCH_CACHE_STALE_RETENTION_MS,
  getFetchCache,
  MAX_REMOTE_SUBSCRIPTION_BODY_BYTES,
  setFetchCache,
  type FetchCacheEntry,
} from '@/lib/repos/fetchCacheRepo';
import {
  ManualSnapshotIntegrityError,
  parseSubscriptionManualSnapshotMeta,
  readVerifiedSubscriptionManualSnapshot,
} from '@/lib/repos/subscriptionManualSnapshotRepo';
import {
  asSubscriptionValidationError,
  describeSubscriptionFetchFailureCategory,
  isEligibleFetchFailure,
  RemoteFetchAttemptError,
  SubscriptionContentValidationError,
  SubscriptionResolutionValidationError,
} from '@/lib/services/subscriptionResolutionErrors';
import { MAX_SUBSCRIPTION_CONTENT } from '@/schemas/base';
import { SubscriptionTrafficSchema, effectiveFetchFailurePolicy, effectiveSubscriptionCustomHeaders, effectiveSubscriptionRefreshMode, subscriptionUserAgent, type Subscription, type SubscriptionFetchHealth, type SubscriptionTraffic } from '@/schemas/subscription';
import {
  computeSubscriptionDefinitionFingerprint,
  recordSubscriptionFetchHealth,
} from '@/lib/repos/subscriptionFetchHealthRepo';

const FETCH_TIMEOUT_MS = 15_000;
const MAX_SUBSCRIPTION_REDIRECTS = 5;
/** Browser/manual uploads are capped separately at 4 MiB by their input boundary. */
const MAX_SUBSCRIPTION_BODY_BYTES = MAX_REMOTE_SUBSCRIPTION_BODY_BYTES;
/**
 * Warm-isolate singleflight map for ordinary serving fetches (`!noCache && writeCache`).
 * Preflight/preview calls (`writeCache: false`), `noCache=1`, `rawSnapshot`, and
 * custom-timeout fetches NEVER join or populate this map so side-effect-free
 * preflights can never leak into serving cache state.
 */
const inflightRemoteFetches = new Map<string, Promise<RawResolved>>();
/** Quick structural pre-check before attempting a full YAML parse on URI/base64 blobs. */
const MAY_HAVE_YAML_PROXIES_KEY = /(?:^|[\s{,?])['"]?proxies['"]?(?:\s*:|\s*\r?\n\s*:)/m;

export interface FetchSubscriptionResult {
  /** Normalised Clash provider YAML: `proxies:` block only. */
  yaml: string;
  traffic?: SubscriptionTraffic;
  proxyCount: number;
  /**
   * True when this result came from a stale cache entry because the upstream
   * fetch failed. Callers surface this in summaries so users know the data
   * may be out of date.
   */
  stale?: boolean;
  /** When `stale`, the error message that caused the fallback. */
  staleReason?: string;
}

/** Object-level twin of {@link FetchSubscriptionResult} — proxies as parsed objects, no YAML string. */
export interface FetchSubscriptionProxiesResult {
  /**
   * Parsed Clash proxy objects. For {@link resolveSubscriptionProxies} the
   * sub's operators are already applied; for
   * {@link resolveSubscriptionProxiesRaw} they are the raw pre-operator list.
   */
  proxies: Record<string, unknown>[];
  traffic?: SubscriptionTraffic;
  proxyCount: number;
  stale?: boolean;
  staleReason?: string;
}

export interface SubscriptionResolveOptions {
  noCache?: boolean;
  timeoutMs?: number;
  /**
   * Persist a successful remote response into the fetch cache. Preflight
   * callers set this to false so validating an in-memory candidate has no
   * storage side effects. Defaults to true for normal render/refresh paths.
   * Also gates persisted node-ordinal assignments: side-effect-free callers
   * never publish numbering state either.
   */
  writeCache?: boolean;
  /**
   * Record actual-attempt runtime fetch health (P-FFP v1). Defaults to
   * `writeCache is not false`, so preview/preflight callers (writeCache
   * false) automatically disable health; public distribution and refresh
   * keep it on. Health is a separate advisory value — never a definition
   * row write, never a config:version bump.
   */
  recordHealth?: boolean;
  /**
   * Defer the pre-operator list-level name-uniqueness check to managed
   * naming. Preview endpoints pass the CANDIDATE pipeline's state (an
   * active rename-template in the draft being previewed); the default is
   * the stored pipeline's state. Ambiguous raw references (dialer-proxy →
   * duplicated name) always stay fail-closed.
   */
  deferUniqueNames?: boolean;
  /** Collection owns naming; member corrections travel in the node envelope. */
  managedCollection?: boolean;
  /** Share fresh attempts, not context-specific validation/fallback decisions. */
  rawSnapshot?: { key: string; entries: SubscriptionRawSnapshot };
  /** Config generation captured before the caller read render inputs. */
  ordinalConfigVersion?: number;
  /** Operation-local read-only ordinal plan shared across every pipeline stage. */
  ordinalPlanningSession?: OrdinalPlanningSession;
  /** Complete raw domains shared by serving collection stages. */
  ordinalDomainRegistry?: OrdinalDomainRegistry;
  /**
   * Operation-local raw bytes keyed by subscription id. Import and the
   * manual→auto transition pass one immutable map through every affected
   * profile so validation never rereads the network or uncommitted storage.
   */
  contentOverrides?: ReadonlyMap<string, string>;
  /**
   * Optional route-injected defer callback (e.g. Next.js `after()` wrapper).
   * When provided by public `/api/sub/*` routes, advisory fetch-health writes
   * are scheduled asynchronously instead of blocking the response; fetch-cache
   * writes and interactive refresh callers remain synchronous.
   */
  defer?: DeferFn;
}

/**
 * Internal dual-view of a raw (pre-operator) subscription resolution.
 *
 * 为什么不直接返回字符串:渲染主链路(resolve.ts)只需要对象数组,而
 * sub-provider 输出端点只需要 YAML 字符串。让两侧各自惰性求值,谁都不为
 * 对方多付一次 parse / stringify(800 节点一轮 parse ≈35ms,曾经三轮全浪费)。
 *
 *   - 来源是对象(local 内容 / 新鲜 fetch 刚 normalise 完)→ yaml 惰性 stringify
 *   - 来源是缓存字符串(命中 / stale 回退)→ 先严格 parse + validate；yaml 原样复用
 *
 * Both getters memoise, so repeated access costs nothing extra.
 */
interface RawResolved {
  getYaml(): string;
  getProxies(): Record<string, unknown>[];
  traffic?: SubscriptionTraffic;
  proxyCount: number;
  stale?: boolean;
  staleReason?: string;
}

export type SubscriptionRawSnapshot = Map<string, Promise<RawResolved>>;
const retainedSnapshots = new WeakMap<SubscriptionRawSnapshot, Map<string, Promise<FetchCacheEntry | null>>>();

function readRetainedCache(cacheKey: string, snapshot?: SubscriptionResolveOptions['rawSnapshot']) {
  if (!snapshot) return getFetchCache(cacheKey);
  let retained = retainedSnapshots.get(snapshot.entries);
  if (!retained) {
    retained = new Map();
    retainedSnapshots.set(snapshot.entries, retained);
  }
  let pending = retained.get(cacheKey);
  if (!pending) {
    pending = getFetchCache(cacheKey);
    retained.set(cacheKey, pending);
  }
  return pending;
}

interface RawMeta {
  traffic?: SubscriptionTraffic;
  proxyCount: number;
  stale?: boolean;
  staleReason?: string;
}

/**
 * Whether a pipeline contains an ACTIVE managed-naming step. Only then may
 * the pre-operator validation defer the list-level name-uniqueness check —
 * the rename-template deterministically repairs name collisions. Ambiguous
 * raw references stay fail-closed regardless (validator).
 */
function hasActiveManagedNaming(operators: Subscription['operators'] | undefined): boolean {
  return (operators ?? []).some(isActiveCurrentRenameTemplateOperator);
}

/** The active managed template (ordinal parity with the executor). */
function activeManagedTemplate(operators: Subscription['operators'] | undefined): string | null {
  const op = (operators ?? []).find(isActiveCurrentRenameTemplateOperator);
  return op?.template ?? null;
}

/** The active managed recognition rules (ordinal parity with the executor). */
function activeManagedRules(
  operators: Subscription['operators'] | undefined,
): RecognitionRule[] | undefined {
  const op = (operators ?? []).find(isActiveCurrentRenameTemplateOperator);
  return op?.recognitionRules ?? undefined;
}

/** Build a {@link RawResolved} whose source of truth is a parsed proxy list. */
function rawFromProxies(list: unknown[], meta: RawMeta, deferUniqueNames = false): RawResolved {
  let yaml: string | undefined;
  const objects = validateProviderProxyList(list, deferUniqueNames);
  return {
    // lineWidth: 0 keeps long vmess/ssr lines unwrapped — same bytes the old
    // normaliseToClashProviderYaml produced.
    getYaml: () => (yaml ??= stringify({ proxies: objects }, { lineWidth: 0 })),
    getProxies: () => objects,
    ...meta,
    // Validated payload is authoritative for every downstream count (including
    // v2 structured cache entries whose stored proxy_count may be stale).
    proxyCount: objects.length,
  };
}

/** Build a {@link RawResolved} from a v2 structured or legacy v1 YAML cache entry. */
function rawFromCacheEntry(cached: FetchCacheEntry, deferUniqueNames = false): RawResolved {
  const meta: RawMeta = {
    traffic: cached.traffic,
    proxyCount: cached.proxy_count,
  };
  if (cached.v === 2 && Array.isArray(cached.proxies)) {
    return rawFromProxies(cached.proxies, meta, deferUniqueNames);
  }
  return rawFromYaml(cached.content, meta, deferUniqueNames);
}

async function persistFetchHealth(
  sub: Subscription,
  health: SubscriptionFetchHealth,
  defer?: DeferFn,
): Promise<void> {
  if (defer) {
    defer(() => recordSubscriptionFetchHealth(sub, health));
    return;
  }
  await recordSubscriptionFetchHealth(sub, health);
}

/** Build a {@link RawResolved} whose source of truth is a provider-YAML string (cache entries). */
function rawFromYaml(yamlText: string, meta: RawMeta, deferUniqueNames = false): RawResolved {
  // Cache bytes are an optimisation, not a trust boundary. Validate eagerly so
  // the string endpoint cannot serve a corrupt entry that the object endpoint
  // would reject only later.
  const objects = extractProxyObjects(yamlText, deferUniqueNames);
  return {
    getYaml: () => yamlText,
    getProxies: () => objects,
    ...meta,
    // Cache metadata is an optimisation and may be stale or corrupt. The
    // validated payload is authoritative for every downstream count.
    proxyCount: objects.length,
  };
}

function extractProxyObjects(
  yamlText: string,
  deferUniqueNames = false,
): Record<string, unknown>[] {
  let parsed: unknown;
  try {
    parsed = parse(yamlText);
  } catch {
    throw ProblemDetailsError.badRequest('Cached proxy provider YAML is invalid');
  }
  if (!parsed || typeof parsed !== 'object') {
    throw ProblemDetailsError.badRequest('Cached proxy provider YAML has no proxies array');
  }
  const proxies = (parsed as { proxies?: unknown }).proxies;
  if (!Array.isArray(proxies)) {
    throw ProblemDetailsError.badRequest('Cached proxy provider YAML has no proxies array');
  }
  return validateProviderProxyList(proxies, deferUniqueNames);
}

function applySubscriptionOperators(
  input: Record<string, unknown>[],
  operators: Subscription['operators'],
  identity?: { key: string; label: string },
  options: { ordinals?: OrdinalResolver; keepEnvelope?: boolean; deferUniqueNames?: boolean } = {},
): Record<string, unknown>[] {
  try {
    const executable = (operators ?? []).filter(isExecutableOperator);
    // Single-subscription provenance: the rename-template operator's
    // source-alias + per-source index placeholders read it. Attached as an
    // enumerable Symbol so it can never be serialised into a Clash/Mihomo
    // document (see lib/proxies/provenance.ts). The envelope is attached ONLY
    // when managed naming runs — it also carries the node's RAW identity
    // fingerprint (computed HERE, at the fetch boundary, before any operator
    // can change the config) and its raw name, the same immutable identity
    // later stages reuse. Stripped again at the serialisation boundary (or
    // kept for object consumers whose symbols can never leak into YAML/JSON).
    // Single-subscription provenance: attached whenever an identity exists —
    // ALWAYS for real sources, not just managed-naming pipelines. The
    // envelope carries the node's RAW identity fingerprint, computed HERE at
    // the fetch boundary BEFORE any operator (set-prop / flag / rename) can
    // change the canonical config, plus the raw name. Every later stage
    // (collection pipeline, preview, export, preflight, serving render) reads
    // the SAME immutable fingerprint, so a node's identity can never depend on
    // which stage or what order transforms ran. The enumerable Symbol is
    // stripped at serialisation boundaries and never appears in YAML/JSON.
    const inputWithEnvelope = identity ? input.map((p) => withRawIdentity(p, identity)) : input;
    const { proxies: operated } = applyOperators(
      inputWithEnvelope as ClashProxy[],
      executable,
      options.ordinals,
    );
    const processed = options.keepEnvelope ? operated : operated.map((p) => stripSource(p));
    return validateProviderProxyList(processed, options.deferUniqueNames);
  } catch (error) {
    throw asSubscriptionValidationError(
      error,
      'operators',
      'subscription_operators_invalid',
      'Subscription operator pipeline is invalid.',
    );
  }
}

/** Source identity a single subscription's own pipeline sees. */
function subscriptionIdentity(sub: Subscription): { key: string; label: string } {
  return { key: sub.name, label: sub.display_name?.trim() || sub.name };
}

/**
 * Resolve a subscription's current content — the single entry point used by
 * every other caller. Returns proxies with the sub's node-processing
 * pipeline (`operators`) already applied, so the sub-provider endpoint,
 * collection expansion, and refresh all see the same processed list.
 *
 * The fetch cache stores the *raw* (pre-operator) provider YAML, so editing
 * operators never forces a re-fetch — only the cheap pipeline re-runs.
 */
export async function resolveSubscriptionContent(
  sub: Subscription,
  options: SubscriptionResolveOptions = {},
): Promise<FetchSubscriptionResult> {
  const raw = await resolveSubscriptionRaw(sub, options);
  (options.ordinalPlanningSession ?? options.ordinalDomainRegistry)?.registerSourceDomain(
    raw.getProxies(),
    () => subscriptionIdentity(sub),
  );
  if (!sub.operators || sub.operators.length === 0) {
    return {
      yaml: raw.getYaml(),
      traffic: raw.traffic,
      proxyCount: raw.proxyCount,
      stale: raw.stale,
      staleReason: raw.staleReason,
    };
  }
  // Object-level pipeline, then one stringify at the boundary — the old
  // applyOperatorsToProviderYaml round-trip (parse→ops→stringify) parsed a
  // string we had just produced ourselves.
  const ordinals = hasActiveManagedNaming(sub.operators)
    ? await resolveOrdinalsFor(raw.getProxies(), () => subscriptionIdentity(sub), {
        persist: options.writeCache !== false,
        template: activeManagedTemplate(sub.operators) ?? undefined,
        recognitionRules: activeManagedRules(sub.operators),
        configVersion: options.ordinalConfigVersion,
        planningSession: options.ordinalPlanningSession,
        domainRegistry: options.ordinalPlanningSession ?? options.ordinalDomainRegistry,
      })
    : undefined;
  const proxies = applySubscriptionOperators(
    raw.getProxies(),
    sub.operators,
    subscriptionIdentity(sub),
    { ordinals, keepEnvelope: false },
  );
  return {
    yaml: stringify({ proxies }, { lineWidth: 0 }),
    traffic: raw.traffic,
    proxyCount: proxies.length,
    stale: raw.stale,
    staleReason: raw.staleReason,
  };
}

/**
 * Object-level entry point: same fetch/cache/operator semantics as
 * {@link resolveSubscriptionContent}, but returns parsed proxy objects and
 * never serialises to YAML. The render pipeline (engine/resolve.ts) consumes
 * objects directly, so going through the string version would just be a
 * stringify+parse round-trip per subscription per render.
 */
export async function resolveSubscriptionProxies(
  sub: Subscription,
  options: SubscriptionResolveOptions = {},
): Promise<FetchSubscriptionProxiesResult> {
  const execution = options.managedCollection ? collectionMemberExecution(sub.operators ?? []) : undefined;
  const operators = execution?.operators ?? sub.operators;
  const raw = await resolveSubscriptionRaw(sub, {
    ...options,
    ...(options.managedCollection ? { deferUniqueNames: true } : {}),
  });
  const base = raw.getProxies();
  const identity = subscriptionIdentity(sub);
  (options.ordinalPlanningSession ?? options.ordinalDomainRegistry)?.registerSourceDomain(
    base,
    () => identity,
  );
  // Raw identity is attached at the ingestion boundary BEFORE any early
  // return — even for sources with ZERO operators. Later stages (collection
  // pipeline, preview, export, preflight, serving render) always read the
  // SAME immutable fingerprint from the envelope, never a post-transform
  // recomputation. The YAML boundary strips it; object consumers keep it.
  if (!sub.operators || sub.operators.length === 0) {
    return {
      proxies: base.map((p) => withRawIdentity(p, identity)),
      traffic: raw.traffic,
      proxyCount: base.length,
      stale: raw.stale,
      staleReason: raw.staleReason,
    };
  }
  const ordinals = hasActiveManagedNaming(operators)
    ? await resolveOrdinalsFor(base, () => subscriptionIdentity(sub), {
        persist: options.writeCache !== false,
        template: activeManagedTemplate(operators) ?? undefined,
        recognitionRules: activeManagedRules(operators),
        configVersion: options.ordinalConfigVersion,
        planningSession: options.ordinalPlanningSession,
        domainRegistry: options.ordinalPlanningSession ?? options.ordinalDomainRegistry,
      })
    : undefined;
  const operated = applySubscriptionOperators(base, operators, subscriptionIdentity(sub), {
    ordinals,
    keepEnvelope: true,
    deferUniqueNames: options.managedCollection,
  });
  const managed = execution?.managed;
  const proxies = managed ? operated.map((proxy) => mergeEnvelope(proxy, {
    memberNaming: {
      facts: managed.nodeFacts?.[fingerprintOf(proxy) ?? ''],
      recognitionRules: managed.recognitionRules,
      sourceAlias: managed.sourceAliases?.[identity.key],
    },
  })) : operated;
  return {
    proxies: proxies as Record<string, unknown>[],
    traffic: raw.traffic,
    proxyCount: proxies.length,
    stale: raw.stale,
    staleReason: raw.staleReason,
  };
}

/**
 * Resolve a subscription's *raw* content — fetch/normalise only, no
 * operator pipeline. Used by {@link resolveSubscriptionContent} and by the
 * preview endpoint (which applies an unsaved pipeline to these raw proxies).
 * String-shaped wrapper over {@link resolveSubscriptionRaw}.
 */
export async function resolveSubscriptionContentRaw(
  sub: Subscription,
  options: SubscriptionResolveOptions = {},
): Promise<FetchSubscriptionResult> {
  const raw = await resolveSubscriptionRaw(sub, options);
  return {
    yaml: raw.getYaml(),
    traffic: raw.traffic,
    proxyCount: raw.proxyCount,
    stale: raw.stale,
    staleReason: raw.staleReason,
  };
}

/**
 * Object-level twin of {@link resolveSubscriptionContentRaw}: same raw
 * (pre-operator, `sub.operators` NOT applied) resolution, but returns parsed
 * proxy objects. The preview endpoint applies its *unsaved* pipeline to these
 * raw proxies — going through the string version meant re-parsing a YAML
 * string we had just produced (or had cached) ourselves.
 *
 * Note: unlike {@link resolveSubscriptionProxies}, `proxies` here is the raw
 * pre-operator list. Every entry is already strictly validated, and
 * `proxyCount` is derived from that same list on every source/cache path.
 */
export async function resolveSubscriptionProxiesRaw(
  sub: Subscription,
  options: SubscriptionResolveOptions = {},
): Promise<FetchSubscriptionProxiesResult> {
  const raw = await resolveSubscriptionRaw(sub, options);
  return {
    proxies: raw.getProxies(),
    traffic: raw.traffic,
    proxyCount: raw.proxyCount,
    stale: raw.stale,
    staleReason: raw.staleReason,
  };
}

function resolveRawText(
  text: string,
  deferUniqueNames: boolean,
  requireNonEmpty: boolean,
): RawResolved {
  try {
    const { proxies, proxyCount } = normaliseToClashProxies(text, deferUniqueNames);
    if (requireNonEmpty && proxyCount === 0) {
      throw ProblemDetailsError.unprocessable(
        'A manual subscription must contain at least one node.',
      );
    }
    return rawFromProxies(proxies, { proxyCount }, deferUniqueNames);
  } catch (error) {
    throw asSubscriptionValidationError(
      error,
      'content',
      'subscription_content_invalid',
      'Subscription content is invalid.',
    );
  }
}

/** Manual-only parser boundary: existing formats, plus the non-empty invariant. */
export function validateManualSubscriptionContent(
  content: string,
  deferUniqueNames = false,
): FetchSubscriptionProxiesResult & { infoProxyCount: number } {
  const raw = resolveRawText(content, deferUniqueNames, true);
  const proxies = raw.getProxies();
  const names = proxyNames(proxies);
  return {
    proxies,
    proxyCount: raw.proxyCount,
    infoProxyCount: names.filter(isSubscriptionInfoNodeName).length,
    traffic: subscriptionTrafficFromNodes(names),
  };
}

function proxyNames(proxies: readonly unknown[]): string[] {
  return proxies.flatMap((proxy) => {
    const name = (proxy as { name?: unknown } | null | undefined)?.name;
    return typeof name === 'string' ? [name] : [];
  });
}

function withoutInfoNodes(proxies: unknown[]): unknown[] {
  return proxies.filter((proxy) => {
    const name = (proxy as { name?: unknown } | null | undefined)?.name;
    return typeof name !== 'string' || !isSubscriptionInfoNodeName(name);
  });
}

function projectStoredText(
  raw: RawResolved,
  keepInfoNodes: boolean,
  deferUniqueNames: boolean,
  storedTraffic?: SubscriptionTraffic,
): RawResolved {
  const all = raw.getProxies();
  const traffic = storedTraffic ?? subscriptionTrafficFromNodes(proxyNames(all));
  const proxies = keepInfoNodes ? all : withoutInfoNodes(all);
  return rawFromProxies(proxies, { traffic, proxyCount: proxies.length }, deferUniqueNames);
}

/**
 * Core raw resolver (dual-view result, see {@link RawResolved}).
 *
 *   - kind=local → returns the normalised inline content after info-node selection
 *   - kind=remote + !noCache + cache fresh (within ttl_ms) → returns cache
 *   - kind=remote + (noCache OR stale) → HTTP fetch; on failure with a
 *     cached entry still present, falls back to that entry tagged
 *     `stale: true` (unless `noCache` — the caller explicitly asked for
 *     fresh, so we surface the error).
 *
 * Cache entries are shared by upstream URL, UA, headers and info-node policy.
 * Entries persist in Redis for `max(ttl_ms, STALE_TTL_MS)`
 * so the stale-on-error fallback has something to serve past expiry.
 */
async function resolveSubscriptionRaw(
  sub: Subscription,
  options: SubscriptionResolveOptions = {},
): Promise<RawResolved> {
  const raw = await resolveUnmarkedSubscriptionRaw(sub, options);
  if (!sub.keep_info_nodes) return raw;
  let marked: Record<string, unknown>[] | undefined;
  return {
    ...raw,
    getProxies: () => (marked ??= raw.getProxies().map((proxy) =>
      typeof proxy.name === 'string' && isSubscriptionInfoNodeName(proxy.name)
        ? mergeEnvelope(proxy, { subscriptionInfo: true })
        : proxy,
    )),
  };
}

async function resolveUnmarkedSubscriptionRaw(
  sub: Subscription,
  options: SubscriptionResolveOptions = {},
): Promise<RawResolved> {
  const deferUniqueNames = options.deferUniqueNames ?? hasActiveManagedNaming(sub.operators);
  const refreshMode = effectiveSubscriptionRefreshMode(sub);
  const isSnapshotMode =
    sub.kind === 'remote' && (refreshMode === 'manual' || refreshMode === 'server-manual');
  const overridePresent = options.contentOverrides?.has(sub.id) === true;
  if (overridePresent) {
    const raw = resolveRawText(
      options.contentOverrides!.get(sub.id)!,
      deferUniqueNames,
      isSnapshotMode,
    );
    const meta = isSnapshotMode ? parseSubscriptionManualSnapshotMeta(sub) : null;
    if (isSnapshotMode && meta && meta.proxy_count !== raw.proxyCount) {
      throw asSubscriptionValidationError(
        ProblemDetailsError.unprocessable('Manual subscription snapshot metadata is invalid.'),
        'definition',
        'subscription_manual_snapshot_invalid',
        'Manual subscription snapshot metadata is invalid.',
      );
    }
    return projectStoredText(raw, sub.keep_info_nodes === true, deferUniqueNames, meta?.traffic);
  }

  if (sub.kind === 'local') {
    if (!sub.content) {
      throw asSubscriptionValidationError(
        ProblemDetailsError.unprocessable('A local subscription has no content.'),
        'definition',
        'subscription_content_missing',
        'A local subscription has no content.',
      );
    }
    const raw = resolveRawText(sub.content, deferUniqueNames, false);
    return projectStoredText(raw, sub.keep_info_nodes === true, deferUniqueNames);
  }

  if (isSnapshotMode) {
    let content: string;
    try {
      content = await readVerifiedSubscriptionManualSnapshot(sub);
    } catch (error) {
      if (!(error instanceof ManualSnapshotIntegrityError)) throw error;
      const missingInitial =
        refreshMode === 'server-manual' && error.code === 'metadata-missing';
      const message = missingInitial
        ? '该订阅源已设为仅手动刷新，尚未拉取缓存，请先手动点击刷新。'
        : 'Manual subscription snapshot is unavailable.';
      throw asSubscriptionValidationError(
        ProblemDetailsError.unprocessable(message),
        'definition',
        'subscription_manual_snapshot_invalid',
        message,
      );
    }
    const raw = resolveRawText(content, deferUniqueNames, true);
    const meta = parseSubscriptionManualSnapshotMeta(sub);
    if (!meta || meta.proxy_count !== raw.proxyCount) {
      throw asSubscriptionValidationError(
        ProblemDetailsError.unprocessable('Manual subscription snapshot metadata is invalid.'),
        'definition',
        'subscription_manual_snapshot_invalid',
        'Manual subscription snapshot metadata is invalid.',
      );
    }
    return projectStoredText(raw, sub.keep_info_nodes === true, deferUniqueNames, meta.traffic);
  }

  if (!sub.url) {
    throw asSubscriptionValidationError(
      ProblemDetailsError.unprocessable(
        `Subscription "${sub.name}" is kind=remote but has no url.`,
      ),
      'definition',
      'subscription_url_missing',
      'A remote subscription has no URL.',
    );
  }

  const customHeaders = effectiveSubscriptionCustomHeaders(sub);
  const cacheKey = buildCacheKey({
    url: sub.url,
    userAgent: subscriptionUserAgent(sub),
    headers: customHeaders,
    keepInfoNodes: sub.keep_info_nodes,
  });

  // Read once up front — we may use it as fresh, or as the stale fallback.
  // Only parse/validate eagerly when within ttl_ms; an expired cache entry is
  // parsed lazily ONLY if the upstream fetch actually fails and needs LKG
  // fallback (or failure-disposition classification).
  const cached = options.noCache ? null : await readRetainedCache(cacheKey, options.rawSnapshot);
  let cachedRawParsed = false;
  let cachedRaw: RawResolved | null = null;
  const parseCachedRaw = (): RawResolved | null => {
    if (cachedRawParsed) return cachedRaw;
    cachedRawParsed = true;
    if (!cached) return null;
    try {
      cachedRaw = rawFromCacheEntry(cached, deferUniqueNames);
    } catch (error) {
      if (!(error instanceof ProblemDetailsError)) throw error;
      // A corrupt payload is a cache miss. Continue to the network path and
      // never let these bytes qualify for stale-on-error fallback.
      cachedRaw = null;
    }
    return cachedRaw;
  };
  if (cached && Date.now() - cached.fetched_at < sub.ttl_ms) {
    const freshCached = parseCachedRaw();
    if (freshCached) return freshCached;
  }

  // P-FFP v1 fetch partition (remote path):
  //   - a valid fresh cache serves with NO attempt and NO health;
  //   - an attempt success serves latest, caches when writeCache ≠ false,
  //     records runtime fresh health;
  //   - only a TYPED eligible attempt error may fall back / be skipped;
  //     ineligible and unexpected errors fail unchanged with no receipt;
  //   - noCache=1 bypasses cache reads, stale and skip for EITHER policy,
  //     performs the fresh attempt, records bypassed health on failure;
  //   - tolerant + validated retained cache → stale-serve (LKG), stale-served
  //     health; strict → fail with policy-blocked/unavailable/invalid health;
  //   - tolerant + no usable cache → typed failure (a collection stage may
  //     skip this member; direct/unbound resolution fails).
  const recordHealth = options.recordHealth ?? options.writeCache !== false;
  const attemptedAt = Date.now();
  const useSingleflight =
    !options.noCache &&
    options.writeCache !== false &&
    !options.rawSnapshot &&
    options.timeoutMs === undefined;
  const singleflightKey = useSingleflight ? `${cacheKey}\0${deferUniqueNames ? '1' : '0'}` : null;
  try {
    const fetchFresh = () => fetchSubscriptionInternal(sub.url!, {
      userAgent: subscriptionUserAgent(sub),
      timeoutMs: options.timeoutMs ?? FETCH_TIMEOUT_MS,
      customHeaders,
      deferUniqueNames: options.rawSnapshot ? true : deferUniqueNames,
      keepInfoNodes: sub.keep_info_nodes,
    });
    let pending: Promise<RawResolved> | undefined;
    let joinedSingleflight = false;
    if (options.rawSnapshot) {
      pending = options.rawSnapshot.entries.get(options.rawSnapshot.key);
      if (!pending) {
        pending = fetchFresh();
        options.rawSnapshot.entries.set(options.rawSnapshot.key, pending);
      }
    } else if (singleflightKey !== null) {
      pending = inflightRemoteFetches.get(singleflightKey);
      if (pending) {
        joinedSingleflight = true;
      } else {
        const created = fetchFresh().finally(() => {
          if (inflightRemoteFetches.get(singleflightKey) === created) {
            inflightRemoteFetches.delete(singleflightKey);
          }
        });
        inflightRemoteFetches.set(singleflightKey, created);
        pending = created;
      }
    } else {
      pending = fetchFresh();
    }
    const fresh = await pending;
    if (options.rawSnapshot && !deferUniqueNames) {
      try {
        validateProviderProxyList(fresh.getProxies());
      } catch (error) {
        throw classifyFreshContentError(error);
      }
    }

    const entry = createFetchCacheEntryV2(fresh.getProxies(), {
      traffic: fresh.traffic,
      proxy_count: fresh.proxyCount,
      fetched_at: Date.now(),
      getYaml: () => fresh.getYaml(),
    });
    // Keep the entry around long enough to back stale-on-error reads.
    // Coalesced singleflight followers skip the duplicate Redis write since the
    // leader writes the exact same payload.
    if (options.writeCache !== false && !joinedSingleflight) {
      await setFetchCache(
        cacheKey,
        entry,
        Math.max(sub.ttl_ms, FETCH_CACHE_STALE_RETENTION_MS),
      ).catch(() => undefined);
    }
    if (recordHealth) {
      const health: SubscriptionFetchHealth = {
        definition_fingerprint: computeSubscriptionDefinitionFingerprint(sub),
        state: 'fresh',
        attempted_at: attemptedAt,
        observed_at: Date.now(),
        fresh_at: Date.now(),
        proxy_count: fresh.proxyCount,
        ...(fresh.traffic ? { traffic: fresh.traffic } : {}),
      };
      await persistFetchHealth(sub, health, options.defer);
    }
    return fresh;
  } catch (err) {
    // Ineligible/unexpected attempt-path errors: fail unchanged, no
    // fallback, no skip authorization, no fetch-failure health receipt.
    if (!isEligibleFetchFailure(err)) throw err;
    const typed = err as RemoteFetchAttemptError;
    // Contextualize with the safe source slug so preflight can build its
    // structured path AFTER resolveConfig had its chance to authorize a
    // collection skip. The public problem payload is category-fixed, so
    // reconstruction is lossless.
    const attemptError =
      typed.sourceName !== undefined
        ? typed
        : new RemoteFetchAttemptError(typed.category, { sourceName: sub.name });

    // Cache state of THIS attempt: missing key / invalid bytes / validated LKG.
    // Parse/validate an expired cache entry lazily now that upstream failed.
    const fallbackRaw = parseCachedRaw();
    const cacheState: 'unavailable' | 'invalid' | 'valid' = !cached
      ? 'unavailable'
      : fallbackRaw
        ? 'valid'
        : 'invalid';
    const noCache = options.noCache === true;
    const policy = effectiveFetchFailurePolicy(sub);
    const staleServe = !noCache && policy !== 'fail-closed' && cacheState === 'valid';
    // failed-no-cache disposition: NEVER 'served'. When the stale path is not
    // taken, a tolerant policy with a valid cache is impossible (it would be
    // staleServe), so the tolerant branch maps a (type-only) 'valid' cache
    // state to 'unavailable' — unreachable for the health write, but it lets
    // TypeScript collapse the union onto the four non-served values.
    const failedDisposition: 'unavailable' | 'invalid' | 'policy-blocked' | 'bypassed' = noCache
      ? 'bypassed'
      : policy === 'fail-closed'
        ? cacheState === 'valid'
          ? 'policy-blocked'
          : cacheState
        : cacheState === 'valid'
          ? 'unavailable'
          : cacheState;

    if (recordHealth) {
      const base = {
        definition_fingerprint: computeSubscriptionDefinitionFingerprint(sub),
        attempted_at: attemptedAt,
        observed_at: Date.now(),
        failure_category: attemptError.category,
      };
      if (staleServe) {
        const health: SubscriptionFetchHealth = {
          ...base,
          state: 'stale-served',
          fresh_at: cached!.fetched_at,
          cache_disposition: 'served',
          proxy_count: fallbackRaw!.proxyCount,
          ...(cached!.traffic ? { traffic: cached!.traffic } : {}),
        };
        await persistFetchHealth(sub, health, options.defer);
      } else {
        const health: SubscriptionFetchHealth = {
          ...base,
          state: 'failed-no-cache',
          cache_disposition: failedDisposition,
        };
        await persistFetchHealth(sub, health, options.defer);
      }
    }
    if (staleServe) {
      // Only the still-retained, strictly validated LKG may be served; the
      // reason is the fixed category sentence, never the raw diagnostic.
      return {
        ...fallbackRaw!,
        stale: true,
        staleReason: describeSubscriptionFetchFailureCategory(attemptError.category),
      };
    }
    throw attemptError;
  }
}

/** Fetch + normalise an upstream subscription URL into a Clash provider YAML. */
export async function fetchSubscription(
  url: string,
  options: { userAgent?: string; timeoutMs?: number; keepInfoNodes?: boolean } = {},
): Promise<FetchSubscriptionResult> {
  const raw = await fetchSubscriptionInternal(url, options);
  return { yaml: raw.getYaml(), traffic: raw.traffic, proxyCount: raw.proxyCount };
}

function mergeUpstreamTraffic(
  headerTraffic: SubscriptionTraffic | undefined,
  trafficHeader: string | null,
  nodeNames: readonly string[],
): SubscriptionTraffic | undefined {
  const inferred = subscriptionTrafficFromNodes(nodeNames);
  if (!headerTraffic) return inferred;
  if (!inferred) return headerTraffic;
  const hasHeaderUsage = /(?:^|;)\s*(?:upload|download|total)\s*=/.test(trafficHeader ?? '');
  return {
    ...(hasHeaderUsage ? headerTraffic : inferred),
    expire: headerTraffic.expire || inferred.expire,
  };
}

async function fetchUpstreamSubscriptionText(
  url: string,
  options: {
    userAgent?: string;
    timeoutMs?: number;
    customHeaders?: Record<string, string>;
  } = {},
): Promise<{
  text: string;
  traffic: SubscriptionTraffic | undefined;
  trafficHeader: string | null;
}> {
  const upstreamUrl = parseSubscriptionUrl(url);
  const userAgent = options.userAgent ?? subscriptionUserAgent({ ua_override: undefined });
  const timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS;
  const customHeaders = effectiveSubscriptionCustomHeaders({
    custom_headers: options.customHeaders,
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let text: string;
  let traffic: SubscriptionTraffic | undefined;
  let trafficHeader: string | null;
  try {
    let currentUrl = upstreamUrl;
    let response: Response | undefined;
    for (let hop = 0; hop <= MAX_SUBSCRIPTION_REDIRECTS; hop++) {
      try {
        response = await fetch(currentUrl, {
          headers: { ...(customHeaders ?? {}), 'User-Agent': userAgent },
          // Undici strips standard credential headers on a cross-origin redirect,
          // but forwards arbitrary custom token headers. Handle redirects here so
          // admin-supplied subscription credentials can never cross an origin.
          redirect: 'manual',
          cache: 'no-store',
          signal: controller.signal,
        });
      } catch (err) {
        // P-FFP v1 invariant 4: ONLY the fetch rejection classifies here —
        // AbortError is timeout, every other fetch rejection is network
        // (transport). Fetch implementations routinely include the complete
        // URL (userinfo, path and query) in their error text; the fixed
        // category sentence is the only public text, so never forward the
        // underlying diagnostic.
        if (err instanceof DOMException && err.name === 'AbortError') {
          throw new RemoteFetchAttemptError('timeout');
        }
        throw new RemoteFetchAttemptError('network');
      }
      if (response.status < 300 || response.status >= 400) break;

      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => undefined);
      if (!location) {
        // Redirect protocol rejection → http category (fixed public text).
        throw new RemoteFetchAttemptError('http');
      }
      if (hop === MAX_SUBSCRIPTION_REDIRECTS) {
        throw new RemoteFetchAttemptError('http');
      }

      let nextUrl: URL;
      try {
        nextUrl = parseSubscriptionUrl(new URL(location, currentUrl).toString());
      } catch {
        throw new RemoteFetchAttemptError('http');
      }
      if (nextUrl.origin !== currentUrl.origin) {
        throw new RemoteFetchAttemptError('http');
      }
      currentUrl = nextUrl;
    }

    // Everything below is response PROCESSING: unexpected faults here are
    // programming errors and must propagate generic (never network/timeout,
    // never stale/skip/health-eligible). Only the explicit categories below
    // are typed.
    if (!response) {
      throw new RemoteFetchAttemptError('network');
    }
    if (!response.ok) {
      throw new RemoteFetchAttemptError('http');
    }
    trafficHeader = response.headers.get('subscription-userinfo');
    traffic = parseTrafficHeader(trafficHeader);
    const declaredLength = Number(response.headers.get('content-length') ?? '');
    if (Number.isFinite(declaredLength) && declaredLength > MAX_SUBSCRIPTION_BODY_BYTES) {
      await response.body?.cancel().catch(() => undefined);
      throw new RemoteFetchAttemptError('response-content-format');
    }
    // P2-6: the body read stays INSIDE the same timeout window (don't clear
    // the timer until it's consumed — a slow-drip upstream could otherwise
    // hang the render past the platform function limit). Reuse safeFetch's
    // capped reader (size-capped so a huge upstream can't OOM the worker).
    // v2 I3-I4: ONLY the promise-rejection callback maps body transport —
    // AbortError becomes timeout, every other actual body-promise rejection
    // becomes network. Synchronous body/getReader/read faults and
    // post-resolution chunk/assembly faults are NOT caught here: they keep
    // their exact identity as generic programming faults (no stale, no skip,
    // no health).
    const { buf, truncated } = await readCapped(
      response,
      MAX_SUBSCRIPTION_BODY_BYTES,
      mapBodyTransportRejection,
    );
    if (truncated) {
      throw new RemoteFetchAttemptError('response-content-format');
    }
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch {
      // Fatal decode of newly fetched bytes → response-encoding category.
      throw new RemoteFetchAttemptError('response-encoding');
    }
  } finally {
    clearTimeout(timer);
  }
  return { text, traffic, trafficHeader };
}

export interface ServerManualSnapshotFetchResult {
  content: string;
  proxyCount: number;
  infoProxyCount: number;
  traffic?: SubscriptionTraffic;
}

/**
 * Explicitly fetch upstream bytes for a `server-manual` subscription so they
 * can be persisted in the permanent no-TTL snapshot. Never touches fetch-cache
 * or fetch-health; on any transport/content failure throws the same typed
 * RemoteFetchAttemptError as normal refreshes while leaving existing cache intact.
 */
export async function fetchSubscriptionForManualSnapshot(
  sub: Subscription,
  options: { timeoutMs?: number } = {},
): Promise<ServerManualSnapshotFetchResult> {
  if (sub.kind !== 'remote' || !sub.url) {
    throw asSubscriptionValidationError(
      ProblemDetailsError.unprocessable(`Subscription "${sub.name}" is kind=remote but has no url.`),
      'definition',
      'subscription_url_missing',
      'A remote subscription has no URL.',
    );
  }
  const { text, traffic: headerTraffic, trafficHeader } = await fetchUpstreamSubscriptionText(
    sub.url,
    {
      userAgent: subscriptionUserAgent(sub),
      timeoutMs: options.timeoutMs ?? FETCH_TIMEOUT_MS,
      customHeaders: effectiveSubscriptionCustomHeaders(sub),
    },
  );
  const deferUniqueNames = hasActiveManagedNaming(sub.operators);
  let proxies: Record<string, unknown>[];
  let proxyCount: number;
  try {
    ({ proxies, proxyCount } = normaliseToClashProxies(text, deferUniqueNames));
  } catch (error) {
    throw classifyFreshContentError(error);
  }
  if (proxyCount === 0) {
    throw new RemoteFetchAttemptError('response-content-format', { sourceName: sub.name });
  }
  const names = proxyNames(proxies);
  const infoProxyCount = names.filter(isSubscriptionInfoNodeName).length;
  const traffic = mergeUpstreamTraffic(headerTraffic, trafficHeader, names);

  let content = text;
  if (Buffer.byteLength(content, 'utf8') > MAX_SUBSCRIPTION_CONTENT) {
    content = stringify({ proxies }, { lineWidth: 0 });
    if (Buffer.byteLength(content, 'utf8') > MAX_SUBSCRIPTION_CONTENT) {
      throw ProblemDetailsError.payloadTooLarge('订阅内容过大，最大支持 4 MiB。');
    }
  }
  return { content, proxyCount, infoProxyCount, traffic };
}

async function fetchSubscriptionInternal(
  url: string,
  options: {
    userAgent?: string;
    timeoutMs?: number;
    customHeaders?: Record<string, string>;
    deferUniqueNames?: boolean;
    keepInfoNodes?: boolean;
  } = {},
): Promise<RawResolved> {
  const { text, traffic: headerTraffic, trafficHeader } = await fetchUpstreamSubscriptionText(
    url,
    options,
  );
  let traffic: SubscriptionTraffic | undefined = headerTraffic;

  let proxies: Record<string, unknown>[];
  let proxyCount: number;
  try {
    ({ proxies, proxyCount } = normaliseToClashProxies(text, options.deferUniqueNames ?? false, (list) => {
      traffic = mergeUpstreamTraffic(headerTraffic, trafficHeader, proxyNames(list));
      return options.keepInfoNodes === true ? list : withoutInfoNodes(list);
    }));
  } catch (error) {
    // Whitelist (P-FFP v1): structured content/format failures and proxy-node
    // rejections of NEWLY FETCHED bytes become typed eligible categories;
    // unstructured unknown content errors stay ineligible.
    throw classifyFreshContentError(error);
  }
  return rawFromProxies(proxies, { traffic, proxyCount }, options.deferUniqueNames ?? false);
}

function parseSubscriptionUrl(raw: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw asSubscriptionValidationError(
      ProblemDetailsError.badRequest('Invalid upstream subscription URL'),
      'definition',
      'subscription_url_invalid',
      'Subscription URL is invalid.',
    );
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw asSubscriptionValidationError(
      ProblemDetailsError.badRequest('Upstream subscription URL must use http(s)'),
      'definition',
      'subscription_url_protocol_invalid',
      'Subscription URL must use HTTP or HTTPS.',
    );
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw asSubscriptionValidationError(
      ProblemDetailsError.badRequest('Upstream subscription URL must not contain userinfo'),
      'definition',
      'subscription_url_credentials_forbidden',
      'Subscription URL must not contain credentials.',
    );
  }
  return parsed;
}

/**
 * v2 I3-I4: the EXCLUSIVE mapper for readCapped's promise-rejection-only
 * transport callback. A DOMException whose name is exactly AbortError is
 * timeout; every other actual body-read promise rejection is network. This
 * function is only ever invoked with a rejected body promise — synchronous
 * and post-resolution faults never reach it and keep their identity.
 */
function mapBodyTransportRejection(error: unknown): never {
  if (error instanceof DOMException && error.name === 'AbortError') {
    throw new RemoteFetchAttemptError('timeout');
  }
  // Fetch implementations routinely include the complete URL (userinfo,
  // path and query) in their error text; the fixed category sentence is the
  // only public text, so never forward the underlying diagnostic.
  throw new RemoteFetchAttemptError('network');
}

/**
 * Whitelist classification of a normaliser error raised over NEWLY FETCHED
 * bytes (P-FFP v1 invariant 4):
 *
 *   - structured `uri_list_invalid` and Mihomo node validation issues →
 *     `proxy-node`;
 *   - `content_empty`, `content_format_unrecognised`,
 *     `proxy_node_limit_exceeded`, `uri_input_line_limit_exceeded` and
 *     `subscription_content_too_large` → `response-content-format`;
 *   - ANYTHING ELSE stays untouched (ineligible): unstructured unknown
 *     content errors, operator-stage errors, and programming faults never
 *     become eligible fetch failures.
 */
function classifyFreshContentError(error: unknown): unknown {
  if (error instanceof SubscriptionContentValidationError) {
    return new RemoteFetchAttemptError(
      error.contentIssue.kind === 'uri_list_invalid' ? 'proxy-node' : 'response-content-format',
    );
  }
  if (error instanceof MihomoProxyValidationError) {
    // The strict validator throws raw (pre-wrap) from the URI and YAML paths.
    return new RemoteFetchAttemptError('proxy-node');
  }
  if (error instanceof MihomoProxyLimitError) {
    return new RemoteFetchAttemptError('response-content-format');
  }
  if (
    error instanceof SubscriptionResolutionValidationError &&
    error.stage === 'content' &&
    error.nodeIssue !== undefined
  ) {
    return new RemoteFetchAttemptError('proxy-node');
  }
  return error;
}

export function parseTrafficHeader(value: string | null): SubscriptionTraffic | undefined {
  if (!value) return undefined;
  const fields: SubscriptionTraffic = { upload: 0, download: 0, total: 0, expire: 0 };
  type HeaderField = 'upload' | 'download' | 'total' | 'expire';
  const acceptedKeys = new Set<HeaderField>([
    'upload',
    'download',
    'total',
    'expire',
  ]);
  let recognised = false;
  for (const part of value.split(';')) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    if (!acceptedKeys.has(key as HeaderField)) continue;
    recognised = true;
    const raw = trimmed.slice(eq + 1).trim();
    fields[key as HeaderField] = raw === '' ? Number.NaN : Number(raw);
  }
  if (!recognised) return undefined;
  const parsed = SubscriptionTrafficSchema.safeParse(fields);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Accepts any of:
 *   - Full Clash YAML config (extracts the `proxies:` array)
 *   - Clash provider YAML (a single `proxies:` block)
 *   - Multi-line block of proxy URIs (ss:// vmess:// vless:// trojan:// …)
 *   - Base64-encoded variant of the above (V2RayN airport convention)
 *
 * Returns a minimal provider YAML containing only `proxies:`. Throws
 * ProblemDetailsError when no proxies can be recognised.
 *
 * Thin string wrapper over {@link normaliseToClashProxies} — kept for
 * callers that genuinely need the YAML text.
 */
export function normaliseToClashProviderYaml(text: string): { yaml: string; proxyCount: number } {
  const { proxies, proxyCount } = normaliseToClashProxies(text);
  return { yaml: stringify({ proxies }, { lineWidth: 0 }), proxyCount };
}

/**
 * Parse a local subscription's `content` into its proxy objects, accepting
 * the same shapes as the resolver (Clash `proxies:` YAML / URI list / base64).
 * URI-list entries that fail to parse are skipped as long as at least one
 * usable node remains; YAML proxy entries stay strict. Used by the assistant's
 * local-node tools to list + rename source nodes; the editor re-serialises the
 * result back through {@link serialiseLocalProxies}, normalising the stored
 * content to a `proxies:` YAML block (fields preserved, formatting may change).
 */
export function parseLocalProxies(content: string): Record<string, unknown>[] {
  const { proxies } = normaliseToClashProxies(content);
  return proxies;
}

/** Serialise proxy objects back into local-subscription content (provider YAML). */
export function serialiseLocalProxies(proxies: Record<string, unknown>[]): string {
  return stringify({ proxies }, { lineWidth: 0 });
}

/**
 * Object-level normaliser: same recognition rules as
 * {@link normaliseToClashProviderYaml} but stops at the parsed proxy list —
 * no stringify. YAML proxy entries stay strict; a URI-list input with a few
 * malformed lines keeps every usable node and only an all-invalid list rejects.
 */
function normaliseToClashProxies(
  text: string,
  deferUniqueNames = false,
  select: (list: unknown[]) => unknown[] = (list) => list,
): {
  proxies: Record<string, unknown>[];
  proxyCount: number;
} {
  const cleaned = stripBom(text).trim();
  if (!cleaned) {
    throw new SubscriptionContentValidationError({ kind: 'content_empty' });
  }

  // 1) Clash YAML with a `proxies:` array — pre-check for a `proxies` key
  //    so raw base64 and URI-list bodies skip wasted full YAML parses.
  if (MAY_HAVE_YAML_PROXIES_KEY.test(cleaned)) {
    const fromYaml = tryExtractProxiesFromYaml(cleaned);
    if (fromYaml) {
      const proxies = validateProviderProxyList(select(fromYaml), deferUniqueNames);
      return { proxies, proxyCount: proxies.length };
    }
  }

  // 2) Plain line-delimited proxy URIs — sniff BEFORE base64 decoding so
  //    plain URI lists skip both YAML parsing and base64 scanning.
  let uriText: string | null = looksLikeProxyUriList(cleaned) ? cleaned : null;

  // P3-12: the body may itself be base64 of a FULL Clash YAML (`proxies:`
  // block) or of a URI list — decode once and reuse it for both paths.
  if (uriText === null) {
    const decoded = tryBase64Decode(cleaned);
    if (decoded) {
      if (MAY_HAVE_YAML_PROXIES_KEY.test(decoded)) {
        const fromDecodedYaml = tryExtractProxiesFromYaml(decoded);
        if (fromDecodedYaml) {
          const proxies = validateProviderProxyList(select(fromDecodedYaml), deferUniqueNames);
          return { proxies, proxyCount: proxies.length };
        }
      }
      if (looksLikeProxyUriList(decoded)) {
        uriText = decoded;
      }
    }
  }

  if (uriText !== null) {
    const { proxies, errors } = parseProxyUriList(uriText);
    // P-FFP v1 tolerant URI-list policy: a handful of broken/unknown lines is
    // common exporter noise. Keep every parsable node and only fail closed
    // when the response contains no usable node at all.
    if (proxies.length > 0) {
      const validated = validateProviderProxyList(select(proxies), deferUniqueNames);
      return { proxies: validated, proxyCount: validated.length };
    }
    if (errors.length > 0) {
      if (errors.length === 1 && errors[0].issue.category === 'input_line_limit') {
        throw new SubscriptionContentValidationError({
          kind: 'uri_input_line_limit_exceeded',
          limit: MAX_PROXY_URI_LINES,
        });
      }
      throw new SubscriptionContentValidationError({
        kind: 'uri_list_invalid',
        failed: errors.length,
        total: errors.length,
        samples: errors.slice(0, 3).map(({ issue }) => issue),
      });
    }
  }

  throw new SubscriptionContentValidationError({ kind: 'content_format_unrecognised' });
}

/**
 * A provider is intentionally context-free: `dialer-proxy` may name a group
 * owned by the consuming full config. Validate all node-local structure and
 * in-provider cycles here, then resolve the external name at final render.
 * `deferUniqueNames` defers ONLY the list-level name-uniqueness check to an
 * active managed-naming stage; ambiguous raw references stay fail-closed.
 */
function validateProviderProxyList(
  list: unknown[],
  deferUniqueNames = false,
): Record<string, unknown>[] {
  return validateMihomoProxyList(list.map(canonicalizeLegacyProviderProxy), {
    allowExternalDialerProxy: true,
    deferUniqueNames,
  });
}

/**
 * Canonicalise a deliberately tiny set of historical provider encodings that
 * are provably no-ops for the fixed Mihomo target. Unknown values and fields
 * remain untouched so the strict validator still rejects semantic ambiguity.
 */
function canonicalizeLegacyProviderProxy(entry: unknown): unknown {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
  const proxy = { ...(entry as Record<string, unknown>) };
  if (proxy.type === 'ss' && proxy.network === 'tcp') delete proxy.network;
  if (proxy.type === 'hysteria2') {
    for (const field of ['up', 'down'] as const) {
      const value = proxy[field];
      if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
        proxy[field] = String(value);
      }
    }
  }
  if (proxy.type === 'vless') {
    if (typeof proxy.alterId === 'number' && Number.isSafeInteger(proxy.alterId)) {
      delete proxy.alterId;
    }
    if (typeof proxy.cipher === 'string') delete proxy.cipher;
  }
  return proxy;
}

function tryExtractProxiesFromYaml(text: string): unknown[] | null {
  let data: unknown;
  try {
    data = parse(text);
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object') return null;
  const proxies = (data as { proxies?: unknown }).proxies;
  if (!Array.isArray(proxies)) return null;
  return proxies;
}

function stripBom(s: string): string {
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

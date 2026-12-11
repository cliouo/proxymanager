import {
  getAnchorRulesCacheEntry,
  getHttpEtagEntry,
  invalidateAnchorRulesEtags,
  saveAnchorRulesCacheEntry,
  setHttpEtagEntry,
  type RulePageEtagMeta,
} from "./cache";
import { runWithConcurrency } from "./domain-tracker";
import type {
  BackendProfile,
  BackendRule,
  BackendTarget,
  ExtensionBootstrap,
} from "./messages";
import type { Settings } from "./settings";
import { isUuid, isValidUrl } from "./validation";

export type { ExtensionBootstrap };

const BACKEND_TIMEOUT_MS = 10_000;
const MAX_GET_RETRIES = 2;
const RETRY_BASE_DELAY_MS = 150;
export const MAX_RETRY_AFTER_MS = 10_000;
export const RULES_PAGE_CONCURRENCY = 4;
const RETRYABLE_GET_STATUSES = new Set([429, 502, 503, 504]);

const SCOPED_PATH_RE = /^\/api\/v1\/(?:rules|policies|anchors)(?:[/?]|$)/;
const ETAG_CACHEABLE_PATH_RE =
  /^\/api\/v1\/(?:profiles|policies|anchors)(?:[/?]|$)/;

export class BackendError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    public readonly detail?: string,
  ) {
    super(message);
    this.name = "BackendError";
  }
}

/**
 * In-memory-only per-session capability cache keyed by `(fetchImpl, origin)`.
 *
 * SECURITY / DOWNGRADE INVARIANT:
 * - NEVER persisted to chrome.storage.local: if the server rolls back or the
 *   MV3 service worker restarts, capabilities are re-verified fail-closed.
 * - Keying by `globalThis.fetch` isolates test mocks automatically while
 *   deduplicating concurrent and sequential calls within a single SW session.
 */
const metaCapabilitiesByFetch = new WeakMap<
  typeof fetch,
  Map<string, Promise<boolean>>
>();

export function clearBackendCapabilityCache(): void {
  metaCapabilitiesByFetch.delete(globalThis.fetch);
}

function getOriginCapabilityMap(): Map<string, Promise<boolean>> {
  const fn = globalThis.fetch;
  let map = metaCapabilitiesByFetch.get(fn);
  if (!map) {
    map = new Map();
    metaCapabilitiesByFetch.set(fn, map);
  }
  return map;
}

function ensureBackend(settings: Settings): { url: string; key: string } {
  if (!settings.backendUrl) {
    throw new BackendError(
      "Backend URL is not configured. Open the options page.",
    );
  }
  if (!settings.adminKey) {
    throw new BackendError(
      "ADMIN_KEY is not configured. Open the options page.",
    );
  }
  return {
    url: new URL(settings.backendUrl).origin,
    key: settings.adminKey,
  };
}

function buildTimeoutSignal(
  existing: AbortSignal | null | undefined,
  timeoutMs: number,
): AbortSignal | undefined {
  if (
    typeof AbortSignal === "undefined" ||
    typeof AbortSignal.timeout !== "function"
  ) {
    return existing ?? undefined;
  }
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!existing) return timeoutSignal;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([existing, timeoutSignal]);
  }
  return existing;
}

/**
 * Parse an HTTP `Retry-After` header (RFC 9110 §10.2.3) supporting both
 * non-negative integer seconds and HTTP-date formats, capped for popup UX.
 * Returns `null` when missing or unparseable so callers fall back to backoff.
 */
export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs: number = Date.now(),
  maxDelayMs: number = MAX_RETRY_AFTER_MS,
): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;

  if (/^\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    if (!Number.isFinite(seconds)) return null;
    return Math.min(maxDelayMs, Math.max(0, seconds * 1000));
  }

  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    return Math.min(maxDelayMs, Math.max(0, parsedDate - nowMs));
  }
  return null;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => globalThis.setTimeout(resolve, ms));
}

function sleepWithJitter(attempt: number): Promise<void> {
  const base = RETRY_BASE_DELAY_MS * 2 ** attempt;
  const jitter = Math.floor(Math.random() * Math.max(25, base * 0.4));
  return sleepMs(base + jitter);
}

function isAbortOrTimeoutError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "AbortError" || error.name === "TimeoutError")
  );
}

async function fetchWithTimeoutAndRetry(
  url: string,
  init: RequestInit,
  method: string,
): Promise<Response> {
  const canRetry = method === "GET";
  const maxAttempts = canRetry ? 1 + MAX_GET_RETRIES : 1;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const signal = buildTimeoutSignal(init.signal, BACKEND_TIMEOUT_MS);
    try {
      const res = await fetch(url, { ...init, signal });
      if (
        canRetry &&
        attempt + 1 < maxAttempts &&
        RETRYABLE_GET_STATUSES.has(res.status)
      ) {
        const retryAfterMs =
          res.status === 429
            ? parseRetryAfterMs(res.headers?.get?.("retry-after") ?? null)
            : null;
        await res.body?.cancel().catch(() => undefined);
        if (retryAfterMs !== null) {
          await sleepMs(retryAfterMs);
        } else {
          await sleepWithJitter(attempt);
        }
        continue;
      }
      return res;
    } catch (error) {
      if (isAbortOrTimeoutError(error)) {
        if (init.signal?.aborted) throw error;
        throw new BackendError(
          `Backend request timed out after ${BACKEND_TIMEOUT_MS}ms`,
        );
      }
      if (canRetry && attempt + 1 < maxAttempts) {
        await sleepWithJitter(attempt);
        continue;
      }
      throw error;
    }
  }
  throw new BackendError("Backend request failed");
}

async function ensureProfileIdScopeCapability(
  settings: Settings,
  origin: string,
): Promise<void> {
  const map = getOriginCapabilityMap();
  let check = map.get(origin);
  if (!check) {
    check = rawCall<{ data?: { capabilities?: { profileIdScope?: boolean } } }>(
      settings,
      "/api/v1/meta",
      { cache: "no-store" },
    )
      .then((meta) => {
        const supported = meta?.data?.capabilities?.profileIdScope === true;
        if (!supported) map.delete(origin);
        return supported;
      })
      .catch((error) => {
        map.delete(origin);
        throw error;
      });
    map.set(origin, check);
  }
  const supported = await check;
  if (!supported) {
    throw new BackendError(
      "服务器不支持 Profile ID 作用域，请先升级服务器。已停止规则写回。",
    );
  }
}

async function parseJsonOrTextResponse(res: Response): Promise<unknown> {
  const text = await res.text();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function throwForFailedResponse(res: Response, body: unknown): never {
  const problem = (body as { detail?: string; title?: string }) ?? {};
  throw new BackendError(
    problem.detail ?? problem.title ?? `HTTP ${res.status}`,
    res.status,
    problem.detail,
  );
}

async function rawCall<T>(
  settings: Settings,
  path: string,
  init?: RequestInit,
): Promise<T> {
  const { url, key } = ensureBackend(settings);
  const method = (init?.method ?? "GET").toUpperCase();
  const useEtagCache =
    method === "GET" &&
    init?.cache !== "no-store" &&
    ETAG_CACHEABLE_PATH_RE.test(path);

  const cached = useEtagCache ? await getHttpEtagEntry<T>(url, path) : null;

  const headers: Record<string, string> = {
    Authorization: `Bearer ${key}`,
    "X-Source": "extension",
    ...((init?.headers as Record<string, string> | undefined) ?? {}),
  };
  if (cached?.etag && !("If-None-Match" in headers)) {
    headers["If-None-Match"] = cached.etag;
  }
  if (init?.body && !("Content-Type" in headers)) {
    headers["Content-Type"] = "application/json";
  }

  const res = await fetchWithTimeoutAndRetry(
    `${url}${path}`,
    { ...init, credentials: "omit", headers },
    method,
  );

  if (res.status === 304 && cached) {
    return cached.body;
  }

  const body = await parseJsonOrTextResponse(res);
  if (!res.ok) {
    throwForFailedResponse(res, body);
  }

  if (useEtagCache) {
    const etag = res.headers?.get?.("etag");
    if (etag) {
      await setHttpEtagEntry(url, path, etag, body as T);
    }
  }

  return body as T;
}

async function call<T>(
  settings: Settings,
  path: string,
  init?: RequestInit,
): Promise<T> {
  const { url } = ensureBackend(settings);
  if (SCOPED_PATH_RE.test(path)) {
    if (!isUuid(settings.profileId)) {
      throw new BackendError("请选择目标 Profile。");
    }
    await ensureProfileIdScopeCapability(settings, url);
    const scoped = new URL(path, url);
    scoped.searchParams.set("profileId", settings.profileId);
    path = scoped.pathname + scoped.search;
  }
  return rawCall<T>(settings, path, init);
}

export function targetFromSettings(settings: Settings): BackendTarget {
  if (!settings.profileId) throw new BackendError("请选择目标 Profile。");
  return {
    origin: ensureBackend(settings).url,
    profileId: settings.profileId,
    profileName: settings.profileName,
  };
}

export function bindBackendTarget(
  settings: Settings,
  target: BackendTarget,
): Settings {
  if (
    !target ||
    typeof target !== "object" ||
    !isValidUrl(target.origin) ||
    !isUuid(target.profileId) ||
    typeof target.profileName !== "string"
  ) {
    throw new BackendError("原始写入目标未记录，无法安全执行。");
  }
  const current = ensureBackend(settings).url;
  if (target.origin !== current) {
    throw new BackendError("请先连接原始后端实例，再执行此操作。");
  }
  return {
    ...settings,
    profileId: target.profileId,
    profileName: target.profileName,
  };
}

type PersistedBootstrapBody = Omit<ExtensionBootstrap, "capabilities">;

function unwrapBootstrapPayload(raw: unknown): ExtensionBootstrap | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const candidate =
    obj.data && typeof obj.data === "object" && !Array.isArray(obj.data)
      ? (obj.data as Record<string, unknown>)
      : obj;
  if (!Array.isArray(candidate.profiles)) return null;
  return {
    capabilities:
      candidate.capabilities &&
      typeof candidate.capabilities === "object" &&
      !Array.isArray(candidate.capabilities)
        ? (candidate.capabilities as ExtensionBootstrap["capabilities"])
        : {},
    profiles: candidate.profiles as BackendProfile[],
    activeProfileId:
      typeof candidate.activeProfileId === "string"
        ? candidate.activeProfileId
        : null,
    policies: Array.isArray(candidate.policies)
      ? (candidate.policies as string[])
      : [],
    anchors: Array.isArray(candidate.anchors)
      ? (candidate.anchors as string[])
      : [],
    configVersion:
      typeof candidate.configVersion === "number" ? candidate.configVersion : 0,
  };
}

async function legacyExtensionBootstrap(
  settings: Settings,
  requestedProfileId?: string,
): Promise<ExtensionBootstrap> {
  const profiles = await backendProfiles(settings);
  const matched = requestedProfileId
    ? profiles.find(
        (p) => p.id === requestedProfileId || p.name === requestedProfileId,
      )
    : profiles.find((p) => p.name === "default");

  if (!matched) {
    return {
      capabilities: { profileIdScope: true },
      profiles,
      activeProfileId: null,
      policies: [],
      anchors: [],
      configVersion: 0,
    };
  }

  const scopedSettings: Settings = {
    ...settings,
    profileId: matched.id,
    profileName: matched.name,
  };
  const [policies, anchors] = await Promise.all([
    backendPolicies(scopedSettings),
    backendAnchors(scopedSettings),
  ]);
  return {
    capabilities: { profileIdScope: true },
    profiles,
    activeProfileId: matched.id,
    policies,
    anchors,
    configVersion: 0,
  };
}

/**
 * Fetch capabilities, profiles, activeProfileId, policies, and anchors in a
 * single conditional GET (`GET /api/v1/extension/bootstrap`).
 *
 * - Sends `If-None-Match` when a cached ETag exists; handles `304 Not Modified`.
 * - NEVER persists `capabilities` into `chrome.storage.local` (fail-closed
 *   downgrade protection).
 * - Automatically falls back to the legacy `/meta -> /profiles -> /policies + /anchors`
 *   chain when the server returns `404` (older backend compatibility).
 */
export async function getExtensionBootstrap(
  settings: Settings,
  profileId?: string,
): Promise<ExtensionBootstrap> {
  const { url, key } = ensureBackend(settings);
  const requestedProfileId =
    profileId !== undefined ? profileId || undefined : settings.profileId || undefined;
  const path = requestedProfileId
    ? `/api/v1/extension/bootstrap?profileId=${encodeURIComponent(requestedProfileId)}`
    : "/api/v1/extension/bootstrap";

  const cached = await getHttpEtagEntry<PersistedBootstrapBody>(url, path);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${key}`,
    "X-Source": "extension",
  };
  if (cached?.etag) {
    headers["If-None-Match"] = cached.etag;
  }

  const res = await fetchWithTimeoutAndRetry(
    `${url}${path}`,
    { credentials: "omit", headers },
    "GET",
  );

  if (res.status === 404) {
    await res.body?.cancel().catch(() => undefined);
    return legacyExtensionBootstrap(settings, requestedProfileId);
  }

  const capMap = getOriginCapabilityMap();

  if (res.status === 304 && cached) {
    // Only bootstrap-capable servers return 304 for `/api/v1/extension/bootstrap`,
    // and we only persist ETags for responses where `profileIdScope === true`.
    capMap.set(url, Promise.resolve(true));
    return {
      capabilities: { profileIdScope: true },
      ...cached.body,
    };
  }

  const body = await parseJsonOrTextResponse(res);
  if (!res.ok) {
    throwForFailedResponse(res, body);
  }

  const parsed = unwrapBootstrapPayload(body);
  if (!parsed) {
    throw new BackendError("Invalid bootstrap payload from backend.");
  }

  const supported = parsed.capabilities?.profileIdScope === true;
  if (!supported) {
    capMap.delete(url);
    throw new BackendError(
      "服务器不支持 Profile ID 作用域，请先升级服务器。已停止规则写回。",
    );
  }
  capMap.set(url, Promise.resolve(true));

  const etag = res.headers?.get?.("etag");
  if (etag) {
    // Strip `capabilities` before writing to chrome.storage.local (security invariant).
    const { capabilities: _stripped, ...persistable } = parsed;
    await setHttpEtagEntry<PersistedBootstrapBody>(url, path, etag, persistable);
  }

  return parsed;
}

export async function backendProfiles(
  settings: Settings,
): Promise<BackendProfile[]> {
  const { url } = ensureBackend(settings);
  await ensureProfileIdScopeCapability(settings, url);
  const res = await rawCall<{ data: BackendProfile[] }>(
    settings,
    "/api/v1/profiles",
  );
  return res.data;
}

export async function backendHealth(settings: Settings): Promise<unknown> {
  const { url } = ensureBackend(settings);
  const res = await fetchWithTimeoutAndRetry(
    `${url}/api/v1/health`,
    { credentials: "omit", cache: "no-store" },
    "GET",
  );
  if (!res.ok) {
    throw new BackendError(`Backend health HTTP ${res.status}`, res.status);
  }
  return res.json();
}

export async function backendAnchors(settings: Settings): Promise<string[]> {
  const res = await call<{ data: string[] }>(settings, "/api/v1/anchors");
  return res.data;
}

export async function backendPolicies(settings: Settings): Promise<string[]> {
  const res = await call<{ data: string[] }>(settings, "/api/v1/policies");
  return res.data;
}

export interface SubscriptionLocalFetchSpec {
  subscriptionId: string;
  url: string;
  userAgent: string;
  customHeaders: Record<string, string>;
  updatedAt: number;
  fetchIdentityRevision: number;
}

export interface ManualSubscriptionRefreshResult {
  data: {
    proxyCount: number;
    updatedAt: number;
  };
}

export async function backendSubscriptionLocalFetchSpec(
  settings: Settings,
  subscriptionId: string,
): Promise<SubscriptionLocalFetchSpec> {
  const res = await call<{ data: SubscriptionLocalFetchSpec }>(
    settings,
    `/api/v1/subscriptions/${encodeURIComponent(subscriptionId)}/local-fetch-spec`,
    { cache: "no-store" },
  );
  return res.data;
}

export async function backendImportManualSubscription(
  settings: Settings,
  spec: SubscriptionLocalFetchSpec,
  content: string,
): Promise<ManualSubscriptionRefreshResult> {
  return call<ManualSubscriptionRefreshResult>(
    settings,
    `/api/v1/subscriptions/${encodeURIComponent(spec.subscriptionId)}/manual-refresh`,
    {
      method: "POST",
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "If-Match": String(spec.updatedAt),
        "X-Fetch-Identity-Revision": String(spec.fetchIdentityRevision),
      },
      body: content,
    },
  );
}

interface RulePageResponse {
  data: BackendRule[];
  meta: { total: number; configVersion: number };
}

interface FetchedRulePage {
  offset: number;
  body: RulePageResponse;
  etag: string | null;
  notModified: boolean;
}

export async function backendListRulesByAnchor(
  settings: Settings,
  anchor: string,
): Promise<BackendRule[]> {
  const { url, key } = ensureBackend(settings);
  if (!isUuid(settings.profileId)) {
    throw new BackendError("请选择目标 Profile。");
  }
  await ensureProfileIdScopeCapability(settings, url);

  const pageSize = 500;
  const cachedEntry = await getAnchorRulesCacheEntry(
    url,
    settings.profileId,
    anchor,
  );

  async function fetchRulesPage(
    offset: number,
    allowConditional: boolean,
  ): Promise<FetchedRulePage> {
    const qs = new URLSearchParams({
      anchor,
      limit: String(pageSize),
      offset: String(offset),
      profileId: settings.profileId,
    });
    const path = `/api/v1/rules?${qs}`;
    const pageMeta = allowConditional
      ? cachedEntry?.pages?.[String(offset)]
      : undefined;
    const canReuseCachedSlice = Boolean(
      pageMeta &&
        pageMeta.limit === pageSize &&
        cachedEntry &&
        cachedEntry.rules.length >= pageMeta.start + pageMeta.count,
    );

    const headers: Record<string, string> = {
      Authorization: `Bearer ${key}`,
      "X-Source": "extension",
    };
    if (canReuseCachedSlice && pageMeta?.etag) {
      headers["If-None-Match"] = pageMeta.etag;
    }

    const res = await fetchWithTimeoutAndRetry(
      `${url}${path}`,
      { credentials: "omit", headers },
      "GET",
    );

    if (res.status === 304 && canReuseCachedSlice && pageMeta && cachedEntry) {
      return {
        offset,
        body: {
          data: cachedEntry.rules.slice(
            pageMeta.start,
            pageMeta.start + pageMeta.count,
          ),
          meta: {
            total: pageMeta.total,
            configVersion: pageMeta.configVersion,
          },
        },
        etag: pageMeta.etag,
        notModified: true,
      };
    }

    const body = await parseJsonOrTextResponse(res);
    if (!res.ok) {
      throwForFailedResponse(res, body);
    }

    return {
      offset,
      body: body as RulePageResponse,
      etag: res.headers?.get?.("etag") ?? null,
      notModified: false,
    };
  }

  const first = await fetchRulesPage(0, true);
  const version = first.body.meta.configVersion;
  const allPages: FetchedRulePage[] = [first];

  if (
    first.body.data.length < first.body.meta.total &&
    first.body.data.length > 0
  ) {
    const remainingOffsets: number[] = [];
    for (
      let offset = pageSize;
      offset < first.body.meta.total;
      offset += pageSize
    ) {
      remainingOffsets.push(offset);
    }

    const cachedVersionMatches =
      cachedEntry?.pages?.["0"]?.configVersion === version;
    const restPages = await runWithConcurrency(
      remainingOffsets,
      RULES_PAGE_CONCURRENCY,
      (offset) => fetchRulesPage(offset, cachedVersionMatches),
    );
    allPages.push(...restPages);
  }

  const rules: BackendRule[] = [];
  const nextPages: Record<string, RulePageEtagMeta> = {};
  let anyModified = false;

  for (const page of allPages) {
    if (page.body.meta.configVersion !== version) {
      throw new BackendError("规则在读取期间发生变化，请重试。");
    }
    if (!page.notModified) anyModified = true;
    const start = rules.length;
    rules.push(...page.body.data);
    if (page.etag) {
      nextPages[String(page.offset)] = {
        etag: page.etag,
        offset: page.offset,
        limit: pageSize,
        start,
        count: page.body.data.length,
        total: page.body.meta.total,
        configVersion: page.body.meta.configVersion,
      };
    }
  }

  // Persist ONE canonical copy under `pm.rules.v2:<origin>:<profileId>:<anchor>`
  // with compact per-page ETag metadata (zero duplication with `pm.etag.v2:*`).
  if (anyModified || !cachedEntry) {
    await saveAnchorRulesCacheEntry(
      url,
      settings.profileId,
      anchor,
      rules,
      nextPages,
    );
  }

  return rules;
}

export async function backendDeleteRule(
  settings: Settings,
  ruleId: string,
): Promise<void> {
  await call<unknown>(settings, `/api/v1/rules/${encodeURIComponent(ruleId)}`, {
    method: "DELETE",
  });
  await invalidateAnchorRulesEtags(
    ensureBackend(settings).url,
    settings.profileId,
  );
}

export async function backendCreateRule(
  settings: Settings,
  rule: {
    anchor: string;
    type: "DOMAIN" | "DOMAIN-SUFFIX";
    value: string;
    policy: string;
    source: "speedtest" | "manual";
    note?: string;
  },
): Promise<{ id: string }> {
  const res = await call<{ data: { id: string } }>(settings, "/api/v1/rules", {
    method: "POST",
    body: JSON.stringify(rule),
  });
  await invalidateAnchorRulesEtags(
    ensureBackend(settings).url,
    settings.profileId,
  );
  return res.data;
}

export interface NewRuleInput {
  anchor: string;
  type: "DOMAIN" | "DOMAIN-SUFFIX";
  value: string;
  policy: string;
  source: "speedtest" | "manual";
  note?: string;
}

export interface BatchCreateResult {
  /** Per-input outcome — index matches the input array order. */
  outcomes: Array<
    { status: "ok"; ruleId: string } | { status: "err"; message: string }
  >;
}

export async function backendCreateRulesBatch(
  settings: Settings,
  rules: NewRuleInput[],
): Promise<BatchCreateResult> {
  const ops = rules.map((rule) => ({ op: "create" as const, rule }));
  const res = await call<{
    results: Array<{
      status: number;
      data?: { id: string };
      error?: { title: string; detail?: string };
    }>;
  }>(settings, "/api/v1/rules/batch", {
    method: "POST",
    body: JSON.stringify({ ops }),
  });
  await invalidateAnchorRulesEtags(
    ensureBackend(settings).url,
    settings.profileId,
  );
  const outcomes = res.results.map((r) => {
    if (r.status >= 200 && r.status < 300 && r.data?.id) {
      return { status: "ok" as const, ruleId: r.data.id };
    }
    return {
      status: "err" as const,
      message: r.error?.detail ?? r.error?.title ?? `HTTP ${r.status}`,
    };
  });
  return { outcomes };
}

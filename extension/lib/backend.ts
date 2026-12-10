import {
  getHttpEtagEntry,
  invalidateHttpEtagPrefix,
  setHttpEtagEntry,
} from "./cache";
import type { BackendTarget, BackendProfile, BackendRule } from "./messages";
import type { Settings } from "./settings";
import { isUuid, isValidUrl } from "./validation";

const BACKEND_TIMEOUT_MS = 10_000;
const MAX_GET_RETRIES = 2;
const RETRY_BASE_DELAY_MS = 150;
const RETRYABLE_GET_STATUSES = new Set([429, 502, 503, 504]);

const SCOPED_PATH_RE = /^\/api\/v1\/(?:rules|policies|anchors)(?:[/?]|$)/;
const ETAG_CACHEABLE_PATH_RE =
  /^\/api\/v1\/(?:profiles|policies|anchors|rules)(?:[/?]|$)/;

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

function sleepWithJitter(attempt: number): Promise<void> {
  const base = RETRY_BASE_DELAY_MS * 2 ** attempt;
  const jitter = Math.floor(Math.random() * Math.max(25, base * 0.4));
  return new Promise((resolve) => globalThis.setTimeout(resolve, base + jitter));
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
        await res.body?.cancel().catch(() => undefined);
        await sleepWithJitter(attempt);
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

  const text = await res.text();
  let body: unknown = undefined;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  if (!res.ok) {
    const problem = (body as { detail?: string; title?: string }) ?? {};
    throw new BackendError(
      problem.detail ?? problem.title ?? `HTTP ${res.status}`,
      res.status,
      problem.detail,
    );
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

export async function backendListRulesByAnchor(
  settings: Settings,
  anchor: string,
): Promise<BackendRule[]> {
  const pageSize = 500;
  const firstQs = new URLSearchParams({
    anchor,
    limit: String(pageSize),
    offset: "0",
  });
  const first = await call<RulePageResponse>(settings, `/api/v1/rules?${firstQs}`);
  const rules: BackendRule[] = [...first.data];
  const version = first.meta.configVersion;
  if (rules.length >= first.meta.total || first.data.length === 0) {
    return rules;
  }

  const remainingOffsets: number[] = [];
  for (let offset = pageSize; offset < first.meta.total; offset += pageSize) {
    remainingOffsets.push(offset);
  }
  const restPages = await Promise.all(
    remainingOffsets.map((offset) => {
      const qs = new URLSearchParams({
        anchor,
        limit: String(pageSize),
        offset: String(offset),
      });
      return call<RulePageResponse>(settings, `/api/v1/rules?${qs}`);
    }),
  );

  for (const page of restPages) {
    if (page.meta.configVersion !== version) {
      throw new BackendError("规则在读取期间发生变化，请重试。");
    }
    rules.push(...page.data);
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
  await invalidateHttpEtagPrefix(ensureBackend(settings).url, "/api/v1/rules");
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
  await invalidateHttpEtagPrefix(ensureBackend(settings).url, "/api/v1/rules");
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
  await invalidateHttpEtagPrefix(ensureBackend(settings).url, "/api/v1/rules");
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

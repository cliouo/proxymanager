'use client';

/**
 * Thin fetch client for the admin API (`/api/v1/*`, Bearer ADMIN_KEY).
 * Errors are normalised from RFC 7807 problem documents into `ApiError`, which
 * keeps the structured `errors` array (config preflight issues, zod issues,
 * orphaned rules …) so the UI can render them precisely instead of a blob.
 */

import { trackRequest } from './activity';

const KEY_STORAGE = 'pm.admin-key';
export const UNAUTHORIZED_EVENT = 'pm:unauthorized';

export function getAdminKey(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(KEY_STORAGE);
  } catch {
    return null;
  }
}

export function setAdminKey(key: string): void {
  window.localStorage.setItem(KEY_STORAGE, key);
}

export function clearAdminKey(): void {
  try {
    window.localStorage.removeItem(KEY_STORAGE);
  } catch {
    /* storage unavailable */
  }
}

export interface ConfigIssue {
  code?: string;
  message: string;
  path?: string | (string | number)[];
  section?: string;
  resource?: string;
}

export class ApiError extends Error {
  readonly status: number;
  readonly title: string;
  readonly detail?: string;
  readonly issues: ConfigIssue[];
  readonly raw: unknown;

  constructor(status: number, title: string, detail: string | undefined, issues: ConfigIssue[], raw: unknown) {
    super(detail || title);
    this.name = 'ApiError';
    this.status = status;
    this.title = title;
    this.detail = detail;
    this.issues = issues;
    this.raw = raw;
  }
}

function normaliseIssues(errors: unknown): ConfigIssue[] {
  if (!Array.isArray(errors)) return [];
  return errors.flatMap((item): ConfigIssue[] => {
    if (!item || typeof item !== 'object') {
      return typeof item === 'string' ? [{ message: item }] : [];
    }
    const record = item as Record<string, unknown>;
    const message =
      (typeof record.message === 'string' && record.message) ||
      (typeof record.reason === 'string' && record.reason) ||
      (typeof record.detail === 'string' && record.detail) ||
      '';
    if (!message) return [];
    return [
      {
        message,
        code: typeof record.code === 'string' ? record.code : undefined,
        path: Array.isArray(record.path)
          ? (record.path as (string | number)[])
          : typeof record.path === 'string'
            ? record.path
            : typeof record.rule_id === 'string'
              ? `rule ${record.rule_id}`
              : undefined,
        section: typeof record.section === 'string' ? record.section : undefined,
        resource: typeof record.resource === 'string' ? record.resource : undefined,
      },
    ];
  });
}

export type Query = Record<string, string | number | boolean | null | undefined>;

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  query?: Query;
  body?: unknown;
  /** Send `body` verbatim as text/plain instead of JSON. */
  text?: boolean;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /** Max automatic retries on transient GET failures (502/503/504/429). Defaults to 2 for GET, 0 otherwise. */
  retries?: number;
}

export function buildUrl(path: string, query?: Query): string {
  const url = path.startsWith('/api/') ? path : `/api/v1${path.startsWith('/') ? '' : '/'}${path}`;
  if (!query) return url;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === '') continue;
    params.set(key, String(value));
  }
  const qs = params.toString();
  return qs ? `${url}${url.includes('?') ? '&' : '?'}${qs}` : url;
}

/** Set while a speculative (prefetch) call starts its requests; see withLowPriority. */
let lowPriority = false;

interface ConditionalCapture {
  etag?: string;
  requestCount: number;
  responseEtag?: string;
}

let activeConditional: ConditionalCapture | null = null;

export class NotModifiedError extends Error {
  readonly etag?: string;
  constructor(etag?: string) {
    super('Not Modified');
    this.name = 'NotModifiedError';
    this.etag = etag;
  }
}

export async function withConditionalEtag<T>(
  etag: string | undefined,
  start: () => Promise<T>,
): Promise<{ notModified: true; etag?: string } | { notModified: false; value: T; etag?: string }> {
  const capture: ConditionalCapture = { etag, requestCount: 0 };
  const previous = activeConditional;
  activeConditional = capture;
  let promise: Promise<T>;
  try {
    promise = start();
  } finally {
    activeConditional = previous;
  }
  try {
    const value = await promise;
    return {
      notModified: false,
      value,
      etag: capture.requestCount === 1 ? capture.responseEtag : undefined,
    };
  } catch (error) {
    if (error instanceof NotModifiedError) {
      return { notModified: true, etag: error.etag ?? etag };
    }
    throw error;
  }
}

export function withoutConditionalEtag<T>(start: () => T): T {
  const previous = activeConditional;
  activeConditional = null;
  try {
    return start();
  } finally {
    activeConditional = previous;
  }
}

const sourceStack: string[] = [];
let transientSource: { value: string; timer: ReturnType<typeof setTimeout>; cleanup: () => void } | null = null;

function clearTransientSource() {
  if (!transientSource) return;
  clearTimeout(transientSource.timer);
  transientSource.cleanup();
  transientSource = null;
}

export function getActiveRequestSource(): string | null {
  if (sourceStack.length > 0) return sourceStack[sourceStack.length - 1];
  return transientSource?.value ?? null;
}

export function withRequestSource<T>(source: string, run: () => T): T {
  sourceStack.push(source);
  let popped = false;
  const pop = () => {
    if (popped) return;
    popped = true;
    const idx = sourceStack.lastIndexOf(source);
    if (idx !== -1) sourceStack.splice(idx, 1);
  };
  try {
    const result = run();
    if (result !== null && (typeof result === 'object' || typeof result === 'function')) {
      const maybeThenable = result as unknown as { then?: unknown };
      if (typeof maybeThenable.then === 'function') {
        return Promise.resolve(result).finally(pop) as unknown as T;
      }
    }
    pop();
    return result;
  } catch (error) {
    pop();
    throw error;
  }
}

// Marks requests started right after a WebMCP step allow; clears on trusted user input.
export function pulseRequestSource(source: string, durationMs = 2000): () => void {
  clearTransientSource();
  const onUserInput = (event: Event) => {
    if (event.isTrusted) clearTransientSource();
  };
  const cleanup = () => {
    if (typeof window !== 'undefined') {
      window.removeEventListener('pointerdown', onUserInput, true);
      window.removeEventListener('keydown', onUserInput, true);
    }
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('pointerdown', onUserInput, true);
    window.addEventListener('keydown', onUserInput, true);
  }
  const timer = setTimeout(clearTransientSource, durationMs);
  transientSource = { value: source, timer, cleanup };
  return () => {
    if (transientSource?.timer === timer) clearTransientSource();
  };
}

/**
 * Run `start` so every request it begins synchronously is sent with fetch
 * `priority: 'low'` — prefetches shouldn't compete with what the user is
 * waiting for. Browsers without fetch priority ignore the hint.
 */
export function withLowPriority<T>(start: () => T): T {
  const previous = lowPriority;
  lowPriority = true;
  try {
    return start();
  } finally {
    lowPriority = previous;
  }
}

const RETRYABLE_GET_STATUSES = new Set([429, 502, 503, 504]);

function parseRetryAfterMs(header: string | null | undefined): number | null {
  if (!header) return null;
  const seconds = Number(header.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(2000, Math.round(seconds * 1000));
  return null;
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function request<T = unknown>(path: string, options: RequestOptions = {}): Promise<T> {
  return trackRequest(send<T>(path, options, lowPriority ? 'low' : undefined, activeConditional));
}

async function send<T>(
  path: string,
  options: RequestOptions,
  priority?: RequestPriority,
  conditional?: ConditionalCapture | null,
): Promise<T> {
  const key = getAdminKey();
  const headers: Record<string, string> = { Accept: 'application/json', ...options.headers };
  const source = getActiveRequestSource();
  if (source && !Object.keys(headers).some((k) => k.toLowerCase() === 'x-source')) {
    headers['X-Source'] = source;
  }
  if (key) headers.Authorization = `Bearer ${key}`;
  let body: BodyInit | undefined;
  if (options.body !== undefined) {
    if (options.text) {
      headers['Content-Type'] = 'text/plain; charset=utf-8';
      body = String(options.body);
    } else {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
  }

  const method = options.method ?? (body === undefined ? 'GET' : 'POST');
  const isConditionalGet = Boolean(conditional && method === 'GET');
  let conditionalSlot = 0;
  if (isConditionalGet && conditional) {
    conditional.requestCount += 1;
    conditionalSlot = conditional.requestCount;
    if (
      conditionalSlot === 1 &&
      conditional.etag &&
      !Object.keys(headers).some((k) => k.toLowerCase() === 'if-none-match')
    ) {
      headers['If-None-Match'] = conditional.etag;
    }
  }

  const url = buildUrl(path, options.query);
  const maxRetries =
    options.retries !== undefined
      ? Math.max(0, options.retries)
      : method === 'GET' && path !== '/health' && path !== '/api/v1/health'
        ? 2
        : 0;

  let response!: Response;
  for (let attempt = 0; ; attempt++) {
    try {
      response = await fetch(url, {
        method,
        headers,
        body,
        signal: options.signal,
        cache: 'no-store',
        ...(priority ? { priority } : {}),
      });
    } catch (error) {
      if ((error as Error)?.name === 'AbortError') throw error;
      if (attempt < maxRetries && !options.signal?.aborted) {
        const base = 250 * 2 ** attempt;
        const delay = Math.round(base * (0.75 + Math.random() * 0.5));
        await sleepWithSignal(delay, options.signal);
        continue;
      }
      throw new ApiError(0, '网络连接失败', '无法连接到服务器，请检查网络后重试。', [], error);
    }

    if (
      attempt < maxRetries &&
      !options.signal?.aborted &&
      RETRYABLE_GET_STATUSES.has(response.status)
    ) {
      const retryAfter = parseRetryAfterMs(response.headers?.get?.('retry-after'));
      const base = 250 * 2 ** attempt;
      const delay = retryAfter ?? Math.round(base * (0.75 + Math.random() * 0.5));
      await response.body?.cancel?.().catch(() => undefined);
      await sleepWithSignal(delay, options.signal);
      continue;
    }
    break;
  }

  const responseEtag = response.headers?.get?.('etag') ?? undefined;
  if (response.status === 304) {
    if (conditional && conditionalSlot === 1) {
      conditional.responseEtag = responseEtag ?? conditional.etag;
    }
    throw new NotModifiedError(responseEtag ?? conditional?.etag);
  }

  if (response.status === 204) return null as T;
  const text = await response.text();
  let json: unknown = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
  }

  if (!response.ok) {
    if (response.status === 401 && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT));
    }
    const problem = (json && typeof json === 'object' ? json : {}) as Record<string, unknown>;
    const title =
      typeof problem.title === 'string' ? problem.title : `请求失败（${response.status}）`;
    const detail = typeof problem.detail === 'string' ? problem.detail : undefined;
    throw new ApiError(response.status, title, detail, normaliseIssues(problem.errors), json);
  }
  if (conditional) {
    if (conditionalSlot === 1 && conditional.requestCount === 1) {
      conditional.responseEtag = responseEtag;
    } else {
      conditional.responseEtag = undefined;
    }
  }
  return json as T;
}

/** Convenience verbs that unwrap the `{ data }` envelope most routes use. */
export const api = {
  get: <T>(path: string, query?: Query, signal?: AbortSignal) =>
    request<{ data: T }>(path, { query, signal }).then((r) => r.data),
  raw: <T>(path: string, options?: RequestOptions) => request<T>(path, options),
  post: <T>(path: string, body?: unknown, query?: Query) =>
    request<{ data: T }>(path, { method: 'POST', body: body ?? {}, query }).then((r) => r?.data as T),
  put: <T>(path: string, body: unknown, query?: Query, headers?: Record<string, string>) =>
    request<{ data: T }>(path, { method: 'PUT', body, query, headers }).then((r) => r?.data as T),
  patch: <T>(path: string, body: unknown, query?: Query, headers?: Record<string, string>) =>
    request<{ data: T }>(path, { method: 'PATCH', body, query, headers }).then((r) => r?.data as T),
  del: <T = null>(path: string, query?: Query) =>
    request<{ data?: T } | null>(path, { method: 'DELETE', query }).then((r) => (r?.data ?? null) as T | null),
};

/** Human-readable one-liner for any thrown value. */
export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.issues.length > 0) return error.issues[0].message;
    return error.detail || error.title;
  }
  if (error instanceof Error) return error.message;
  return String(error);
}

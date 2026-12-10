import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REDIS_REQUEST_TIMEOUT_MS, getRedis, resetRedisClient } from '@/lib/redis/client';

function okUpstashResponse(
  input: RequestInfo | URL,
  results: unknown[],
  headers?: Record<string, string>,
): Response {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const encoded = results.map((result) => ({
    result: typeof result === 'string' ? Buffer.from(result).toString('base64') : result,
  }));
  // With `enableAutoPipelining: true`, `@upstash/redis` posts batches to `/pipeline`
  // and expects an array of `{ result }` envelopes.
  const payload = url.endsWith('/pipeline') ? encoded : encoded[0];
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: {
      'content-type': 'application/json',
      ...headers,
    },
  });
}

describe('getRedis client resilience and invariants', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    resetRedisClient();
    vi.stubEnv('KV_REST_API_URL', 'https://example-redis.upstash.io');
    vi.stubEnv('KV_REST_API_TOKEN', 'test-upstash-token');
  });

  afterEach(() => {
    resetRedisClient();
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('returns a single shared client instance and preserves readYourWrites sync token', async () => {
    let call = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      call++;
      if (call === 1) {
        return okUpstashResponse(input, ['OK'], { 'upstash-sync-token': 'sync-tok-42' });
      }
      return okUpstashResponse(input, ['fresh-value']);
    });
    globalThis.fetch = fetchMock as typeof fetch;

    const a = getRedis();
    const b = getRedis();
    expect(a).toBe(b);

    expect(await a.set('k', 'fresh-value')).toBe('OK');
    // Single shared client preserves readYourWrites sync token across callers.
    expect(a.readYourWritesSyncToken).toBe('sync-tok-42');
    expect(b.readYourWritesSyncToken).toBe('sync-tok-42');

    expect(await b.get('k')).toBe('fresh-value');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('executes strictly 1 attempt (0 retries) when a command fails with a network error', async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    globalThis.fetch = fetchMock as typeof fetch;

    const redis = getRedis();
    await expect(redis.ping()).rejects.toThrow('fetch failed');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('aborts after per-request timeout with 0 retries and does NOT poison subsequent commands on the same client', async () => {
    const observedTimeoutArgs: number[] = [];
    const origTimeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
      observedTimeoutArgs.push(ms);
      // Fast real AbortSignal.timeout so the test verifies actual abort mechanics quickly.
      return origTimeout(25);
    });

    const signalsSeen: Array<AbortSignal | null | undefined> = [];
    let callIndex = 0;
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      callIndex++;
      signalsSeen.push(init?.signal);
      if (callIndex === 1) {
        // Hang until the request's AbortSignal fires.
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) {
            reject(new Error('Expected per-request AbortSignal'));
            return;
          }
          if (signal.aborted) {
            reject(signal.reason);
            return;
          }
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }
      // Second call on the SAME client must get a fresh non-aborted signal and succeed.
      expect(init?.signal?.aborted).toBe(false);
      return Promise.resolve(okUpstashResponse(input, ['PONG']));
    });
    globalThis.fetch = fetchMock as typeof fetch;

    const redis = getRedis();

    // 1) First command times out: must reject (NOT resolve to "Aborted") and must NOT retry.
    await expect(redis.ping()).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(signalsSeen[0]?.aborted).toBe(true);

    // 2) Subsequent command on the SAME client instance succeeds cleanly.
    const pong = await redis.ping();
    expect(pong).toBe('PONG');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(signalsSeen[1]).toBeDefined();
    expect(signalsSeen[1]).not.toBe(signalsSeen[0]);
    expect(signalsSeen[1]?.aborted).toBe(false);

    // Factory called once per request with the configured 5000ms timeout.
    expect(observedTimeoutArgs).toEqual([REDIS_REQUEST_TIMEOUT_MS, REDIS_REQUEST_TIMEOUT_MS]);
    expect(REDIS_REQUEST_TIMEOUT_MS).toBe(5000);
  });
});

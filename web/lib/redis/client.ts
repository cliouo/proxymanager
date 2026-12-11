import { instrumentRedis } from '@/lib/http/timing';
import { Redis } from '@upstash/redis';

function readEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `Missing required environment variable: ${name}. ` +
        `Set it in .env.local for local development, or in Vercel project env vars for production. ` +
        `See .env.local.example for guidance.`,
    );
  }
  return value;
}

/** Per-request timeout for Upstash REST commands (milliseconds). */
export const REDIS_REQUEST_TIMEOUT_MS = 5_000;

let cached: Redis | null = null;

/**
 * Return the single process-wide `@upstash/redis` client instance.
 *
 * CRITICAL invariants (verified against `@upstash/redis@1.38.0`):
 * 1. Keep ONE client instance — never split into read/write clients, because
 *    `readYourWrites` (enabled by default) tracks `upstash-sync-token` per
 *    client instance.
 * 2. Use `retry: { retries: 0, backoff: () => 0 }`, NEVER `retry: false` —
 *    SDK 1.38 maps `retry: false` to `{ attempts: 1 }` and loops `i <= 1`
 *    (2 attempts!).
 * 3. Pass `signal` as a factory function `() => AbortSignal.timeout(...)`,
 *    NEVER a static `AbortSignal` — once a static signal aborts, SDK 1.38
 *    resolves every subsequent command on the warm isolate to synthetic
 *    HTTP 200 `{"result":"Aborted"}`.
 */
export function getRedis(): Redis {
  if (!cached) {
    cached = instrumentRedis(
      new Redis({
        url: readEnv('KV_REST_API_URL'),
        token: readEnv('KV_REST_API_TOKEN'),
        // Pin auto-pipelining explicitly (already SDK 1.38 default; batches
        // concurrent same-tick Promise.all reads into one /pipeline HTTP call
        // and composes cleanly under instrumentRedis).
        enableAutoPipelining: true,
        retry: { retries: 0, backoff: () => 0 },
        signal: () => AbortSignal.timeout(REDIS_REQUEST_TIMEOUT_MS),
      }),
    );
  }
  return cached;
}

/** Test hook to clear the cached singleton between isolated test cases. */
export function resetRedisClient(): void {
  cached = null;
}

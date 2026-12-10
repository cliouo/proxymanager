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

let cached: Redis | null = null;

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
      }),
    );
  }
  return cached;
}

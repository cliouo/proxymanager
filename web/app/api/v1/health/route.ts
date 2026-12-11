import { getRedis } from '@/lib/redis/client';

export const dynamic = 'force-dynamic';

interface CheckResult {
  ok: boolean;
  error?: string;
}

interface HealthResponse {
  status: 'ok' | 'degraded';
  checks: {
    redis: CheckResult;
  };
  region: string | null;
  redis_rtt_ms: number;
  uptime_seconds: number;
  timestamp: string;
  build_id: string | null;
}

async function checkRedis(): Promise<{ check: CheckResult; rttMs: number }> {
  const started = performance.now();
  try {
    const pong = await getRedis().ping();
    const rttMs = Math.round((performance.now() - started) * 10) / 10;
    if (pong !== 'PONG') {
      console.error('[health] unexpected redis ping response:', pong);
      return { check: { ok: false, error: 'unavailable' }, rttMs };
    }
    return { check: { ok: true }, rttMs };
  } catch (err) {
    const rttMs = Math.round((performance.now() - started) * 10) / 10;
    // P3-15: /api/v1/health is a PUBLIC endpoint. The raw error can carry a
    // Redis hostname / connection string, so log it server-side and expose only
    // a generic marker to the caller.
    console.error('[health] redis check failed:', err);
    return { check: { ok: false, error: 'unavailable' }, rttMs };
  }
}

export async function GET() {
  const { check: redis, rttMs } = await checkRedis();
  const allOk = redis.ok;
  const body: HealthResponse = {
    status: allOk ? 'ok' : 'degraded',
    checks: { redis },
    region: process.env.VERCEL_REGION ?? null,
    redis_rtt_ms: rttMs,
    uptime_seconds: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
    build_id: process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 8) ?? null,
  };
  return Response.json(body, { status: allOk ? 200 : 503 });
}

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  ping: vi.fn(),
}));

vi.mock('@/lib/redis/client', () => ({
  getRedis: () => ({ ping: mocks.ping }),
}));

import { GET } from '@/app/api/v1/health/route';

describe('GET /api/v1/health', () => {
  beforeEach(() => {
    mocks.ping.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('returns 200 with region, redis_rtt_ms, and existing contract fields when Redis is healthy', async () => {
    vi.stubEnv('VERCEL_REGION', 'hnd1');
    vi.stubEnv('VERCEL_GIT_COMMIT_SHA', 'abcdef1234567890');
    const nowSpy = vi.spyOn(performance, 'now');
    nowSpy.mockReturnValueOnce(1000).mockReturnValueOnce(1014.37);
    mocks.ping.mockResolvedValueOnce('PONG');

    const res = await GET();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      status: 'ok',
      checks: { redis: { ok: true } },
      region: 'hnd1',
      redis_rtt_ms: 14.4,
      build_id: 'abcdef12',
    });
    expect(typeof body.uptime_seconds).toBe('number');
    expect(typeof body.timestamp).toBe('string');
  });

  it('returns region: null when VERCEL_REGION is unset', async () => {
    vi.stubEnv('VERCEL_REGION', undefined as unknown as string);
    delete process.env.VERCEL_REGION;
    mocks.ping.mockResolvedValueOnce('PONG');

    const res = await GET();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.region).toBeNull();
    expect(typeof body.redis_rtt_ms).toBe('number');
    expect(body.redis_rtt_ms).toBeGreaterThanOrEqual(0);
  });

  it('returns 503 degraded with generic error and numeric redis_rtt_ms when ping throws', async () => {
    vi.stubEnv('VERCEL_REGION', 'sin1');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const nowSpy = vi.spyOn(performance, 'now');
    nowSpy.mockReturnValueOnce(2000).mockReturnValueOnce(2052.84);
    mocks.ping.mockRejectedValueOnce(new Error('connect failed https://secret.upstash.io'));

    const res = await GET();
    const body = await res.json();

    expect(res.status).toBe(503);
    expect(body).toMatchObject({
      status: 'degraded',
      checks: { redis: { ok: false, error: 'unavailable' } },
      region: 'sin1',
      redis_rtt_ms: 52.8,
    });
    expect(JSON.stringify(body)).not.toContain('secret.upstash.io');
  });

  it('returns 503 degraded on unexpected ping reply while preserving telemetry fields', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mocks.ping.mockResolvedValueOnce('NOT_PONG');

    const res = await GET();
    const body = await res.json();

    expect(res.status).toBe(503);
    expect(body.status).toBe('degraded');
    expect(body.checks.redis).toEqual({ ok: false, error: 'unavailable' });
    expect(typeof body.redis_rtt_ms).toBe('number');
  });
});

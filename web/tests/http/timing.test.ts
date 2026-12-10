import { afterEach, describe, expect, it, vi } from 'vitest';
import { instrumentRedis, timeRequest } from '@/lib/http/timing';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function parseServerTiming(header: string | null): Record<string, { dur?: number; desc?: string }> {
  expect(header).toBeTruthy();
  const out: Record<string, { dur?: number; desc?: string }> = {};
  for (const part of header!.split(',').map((s) => s.trim())) {
    const [name, ...params] = part.split(';').map((s) => s.trim());
    const entry: { dur?: number; desc?: string } = {};
    for (const param of params) {
      if (param.startsWith('dur=')) entry.dur = Number(param.slice(4));
      if (param.startsWith('desc=')) entry.desc = param.slice(5).replace(/^"|"$/g, '');
    }
    out[name] = entry;
  }
  return out;
}

describe('Server-Timing wall-clock storage accounting', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does not double-count concurrent Promise.all calls into storage wall time', async () => {
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);

    const d1 = deferred<string>();
    const d2 = deferred<string>();
    const d3 = deferred<string>();
    const d4 = deferred<string>();
    const pending = [d1, d2, d3, d4];
    let idx = 0;

    const fakeRedis = instrumentRedis({
      get: () => pending[idx++].promise,
    });

    const responsePromise = timeRequest(async () => {
      now = 1010;
      const p1 = fakeRedis.get();
      const p2 = fakeRedis.get();
      now = 1020;
      const p3 = fakeRedis.get();
      now = 1030;
      const p4 = fakeRedis.get();

      const all = Promise.all([p1, p2, p3, p4]);
      await all;
      now = 1100;
      return new Response('ok');
    });

    // Resolve overlapping intervals: [1010,1050], [1010,1060], [1020,1040], [1030,1080]
    // Summed await time would have been 40+50+20+50 = 160ms (> 100ms total!).
    // True wall-clock storage span is union [1010,1080] = 70ms in 1 wave across 4 calls.
    await Promise.resolve();
    now = 1040;
    d3.resolve('c');
    await Promise.resolve();
    now = 1050;
    d1.resolve('a');
    await Promise.resolve();
    now = 1060;
    d2.resolve('b');
    await Promise.resolve();
    now = 1080;
    d4.resolve('d');

    const res = await responsePromise;
    const metrics = parseServerTiming(res.headers.get('Server-Timing'));

    expect(metrics.total.dur).toBe(100);
    expect(metrics.storage.dur).toBe(70);
    expect(metrics.storage.dur!).toBeLessThanOrEqual(metrics.total.dur!);
    expect(metrics.storage_waves.desc).toBe('1');
    expect(metrics.storage_calls.desc).toBe('4');
  });

  it('tracks sequential waves separately and excludes CPU gaps between waves', async () => {
    let now = 2000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);

    const w1a = deferred<string>();
    const w1b = deferred<string>();
    const w2 = deferred<string>();
    const queue = [w1a, w1b, w2];
    let idx = 0;

    const fakeRedis = instrumentRedis({
      get: () => queue[idx++].promise,
    });

    const responsePromise = timeRequest(async () => {
      // Wave 1: [2010, 2050] (40ms span across 2 concurrent calls)
      now = 2010;
      const wave1 = Promise.all([fakeRedis.get(), fakeRedis.get()]);
      await wave1;

      // CPU gap: [2050, 2075] (25ms, must NOT be counted as storage)
      now = 2075;
      // Wave 2: [2075, 2095] (20ms span)
      await fakeRedis.get();

      now = 2100;
      return new Response('ok');
    });

    await Promise.resolve();
    now = 2040;
    w1a.resolve('v1');
    await Promise.resolve();
    now = 2050;
    w1b.resolve('v2');
    // Flush microtasks so wave 1 settles and wave 2 begins
    for (let i = 0; i < 6; i++) await Promise.resolve();
    now = 2095;
    w2.resolve('v3');

    const res = await responsePromise;
    const metrics = parseServerTiming(res.headers.get('Server-Timing'));

    expect(metrics.total.dur).toBe(100);
    expect(metrics.storage.dur).toBe(60);
    expect(metrics.storage_waves.desc).toBe('2');
    expect(metrics.storage_calls.desc).toBe('3');
  });

  it('handles fluent pipelines and rejected storage commands without leaking in-flight state', async () => {
    let now = 3000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);

    const failOp = deferred<string>();
    const pipeOp = deferred<unknown[]>();

    const pipelineTarget = {
      get() {
        return this;
      },
      exec() {
        return pipeOp.promise;
      },
    };
    const fakeRedis = instrumentRedis({
      get: () => failOp.promise,
      pipeline: () => pipelineTarget,
    });

    const responsePromise = timeRequest(async () => {
      now = 3010;
      await fakeRedis.get().catch(() => null);
      now = 3050;
      await fakeRedis.pipeline().get().get().exec();
      now = 3090;
      return new Response('ok');
    });

    await Promise.resolve();
    now = 3030;
    failOp.reject(new Error('boom'));
    for (let i = 0; i < 6; i++) await Promise.resolve();
    now = 3080;
    pipeOp.resolve(['a', 'b']);

    const res = await responsePromise;
    const metrics = parseServerTiming(res.headers.get('Server-Timing'));

    expect(metrics.total.dur).toBe(90);
    // Wave 1 (failed): 20ms + Wave 2 (pipeline exec): 30ms = 50ms
    expect(metrics.storage.dur).toBe(50);
    expect(metrics.storage_waves.desc).toBe('2');
    expect(metrics.storage_calls.desc).toBe('2');
  });
});

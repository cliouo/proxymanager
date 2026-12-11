import { AsyncLocalStorage } from 'node:async_hooks';

interface Metrics {
  started: number;
  /** Wall-clock union of active storage operation spans (non-overlapping). */
  storageMs: number;
  /** Number of currently in-flight storage promises. */
  storageInFlight: number;
  /** Start timestamp of the current contiguous active storage wave. */
  storageSpanStarted: number;
  /** Count of contiguous active storage waves (concurrent bursts count as 1). */
  storageWaves: number;
  /** Total logical Redis command / pipeline exec calls. */
  storageCalls: number;
}

const timing = new AsyncLocalStorage<Metrics>();

export async function timeRequest(work: () => Promise<Response>): Promise<Response> {
  const metrics: Metrics = {
    started: performance.now(),
    storageMs: 0,
    storageInFlight: 0,
    storageSpanStarted: 0,
    storageWaves: 0,
    storageCalls: 0,
  };
  return timing.run(metrics, async () => {
    const response = await work();
    const now = performance.now();
    const totalMs = now - metrics.started;
    const wallStorageMs =
      metrics.storageMs + (metrics.storageInFlight > 0 ? now - metrics.storageSpanStarted : 0);
    response.headers.set(
      'Server-Timing',
      `total;dur=${totalMs.toFixed(1)}, storage;dur=${wallStorageMs.toFixed(1)};desc="Wall-clock storage span", storage_waves;desc="${metrics.storageWaves}", storage_calls;desc="${metrics.storageCalls}"`,
    );
    return response;
  });
}

/** Instrument SDK promise-returning operations, including pipeline exec. No keys/values logged. */
export function instrumentRedis<T extends object>(target: T): T {
  return new Proxy(target, {
    get(object, prop) {
      const value = Reflect.get(object, prop, object);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        if (prop === 'multi' || prop === 'pipeline')
          return instrumentRedis(value.apply(object, args));
        const started = performance.now();
        const result = value.apply(object, args);
        if (result && typeof result.then === 'function') {
          const metrics = timing.getStore();
          if (!metrics) return result;
          metrics.storageCalls++;
          if (metrics.storageInFlight === 0) {
            metrics.storageSpanStarted = started;
            metrics.storageWaves++;
          }
          metrics.storageInFlight++;
          return Promise.resolve(result).finally(() => {
            metrics.storageInFlight--;
            if (metrics.storageInFlight === 0) {
              metrics.storageMs += performance.now() - metrics.storageSpanStarted;
            }
          });
        }
        // Fluent pipeline command methods return this.
        return result === object ? instrumentRedis(object) : result;
      };
    },
  });
}

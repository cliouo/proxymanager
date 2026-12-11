import { after } from 'next/server';

/**
 * Schedules a non-critical background task to run after the HTTP response is
 * sent. Must NEVER be used for correctness-critical writes (e.g. fetch-cache,
 * config mutations, or interactive UI refresh endpoints).
 */
export type DeferFn = (task: () => Promise<void>) => void;

function runSafely(task: () => Promise<void>): Promise<void> {
  try {
    return Promise.resolve(task()).catch((error) => {
      console.error('[defer] background task failed:', error);
    });
  } catch (error) {
    console.error('[defer] background task failed:', error);
    return Promise.resolve();
  }
}

/**
 * Creates a route-level {@link DeferFn} backed by Next.js `after()`.
 *
 * Outside a Next.js request scope (e.g. Vitest unit tests invoking route
 * handlers directly, scripts, or CLI runs), `after()` throws synchronously.
 * In that case we fall back to launching the task detached with error
 * suppression so tests never crash and no unhandled rejection escapes.
 */
export function createRouteDefer(): DeferFn {
  return (task) => {
    try {
      after(() => runSafely(task));
    } catch {
      void runSafely(task);
    }
  };
}

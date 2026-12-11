import { clashDelay } from './clash';
import { AsyncSemaphore, runWithConcurrency } from './domain-tracker';
import type { SpeedtestEntry, SpeedtestForDomain } from './messages';
import type { Settings } from './settings';

export const SPEEDTEST_TARGET_CONCURRENCY = 5;
/**
 * Global ceiling on concurrent Clash `/proxies/:name/delay` HTTP probes across
 * ALL simultaneous targets, groups, and overlapping `speedtestBatch` calls.
 * Prevents `SPEEDTEST_TARGET_CONCURRENCY × G` probe storms against Clash.
 */
export const CLASH_PROBE_CONCURRENCY = 8;

const globalClashProbeSemaphore = new AsyncSemaphore(CLASH_PROBE_CONCURRENCY);

export interface SpeedtestTarget {
  label: string;
  url: string;
}

export type ClashDelayProbe = (
  settings: Settings,
  group: string,
  probedUrl: string,
  timeoutMs: number,
) => Promise<number | null>;

export interface SpeedtestRunOptions {
  semaphore?: AsyncSemaphore;
  probe?: ClashDelayProbe;
}

export async function runOneSpeedtest(
  settings: Settings,
  label: string,
  probedUrl: string,
  groups: string[],
  options?: SpeedtestRunOptions,
): Promise<SpeedtestForDomain> {
  const semaphore = options?.semaphore ?? globalClashProbeSemaphore;
  const probe = options?.probe ?? clashDelay;

  const entries: SpeedtestEntry[] = await Promise.all(
    groups.map((group) =>
      semaphore.run(async (): Promise<SpeedtestEntry> => {
        try {
          const delayMs = await probe(
            settings,
            group,
            probedUrl,
            settings.speedtestTimeoutMs,
          );
          return { group, delayMs };
        } catch (err) {
          return {
            group,
            delayMs: null,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }),
    ),
  );

  const reachable = entries.filter((e) => e.delayMs !== null && e.delayMs > 0);
  reachable.sort((a, b) => (a.delayMs ?? 0) - (b.delayMs ?? 0));
  return { domain: label, probedUrl, entries, best: reachable[0] };
}

export async function runSpeedtestBatch(
  settings: Settings,
  targets: readonly SpeedtestTarget[],
  groups: string[],
  options?: SpeedtestRunOptions,
): Promise<SpeedtestForDomain[]> {
  return runWithConcurrency(
    targets,
    SPEEDTEST_TARGET_CONCURRENCY,
    (target) =>
      runOneSpeedtest(settings, target.label, target.url, groups, options),
  );
}

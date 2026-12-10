import { getConfigVersion } from '@/lib/repos/configVersionRepo';
import { runWithKnownConfigVersion } from '@/lib/redis/l1EntityCache';
import { ProblemDetailsError } from '@/lib/http/problem';

/**
 * Only label data with a version that brackets its complete read.
 *
 * Shares the fetched `config:version` via AsyncLocalStorage so nested L1-cached
 * repo reads reuse it with zero extra RTTs:
 * - Warm L1 hit: 1 RTT total (`GET config:version`), 0 `HGETALL`s.
 * - Cold L1 miss: 2 RTTs (`GET config:version` -> explicit `redis.pipeline([read, GET config:version])`).
 * - Uncached / mocked reads: keeps the trailing `GET config:version` bracket check.
 */
export async function versionedRead<T>(
  read: () => Promise<T>,
): Promise<{ data: T; configVersion: number }> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const configVersion = await getConfigVersion();
    const { data, scope } = await runWithKnownConfigVersion(configVersion, read);
    if (scope.versionDrifted) continue;
    const allReadsVerified =
      !scope.hasUntrackedRead && (scope.l1Hits > 0 || scope.pipelineVerifiedReads > 0);
    if (allReadsVerified) return { data, configVersion };
    if (configVersion === (await getConfigVersion())) return { data, configVersion };
  }
  throw ProblemDetailsError.preconditionFailed('配置正在变化，请重新读取后重试。');
}

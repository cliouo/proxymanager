import { weakEtagMatches } from '@/lib/http/etag';
import { withProblemDetails } from '@/lib/http/handler';
import { resolveScopeProfile } from '@/lib/profileScope';
import { runWithKnownConfigVersion } from '@/lib/redis/l1EntityCache';
import { getConfigVersion } from '@/lib/repos/configVersionRepo';
import { listRules } from '@/lib/repos/rulesRepo';
import { summarizeRules } from '@/lib/services/ruleSummary';
import { versionedRead } from '@/lib/services/versionedRead';

export const GET = withProblemDetails(async (request: Request) => {
  const [{ id: profileId }, initialVersion] = await Promise.all([
    resolveScopeProfile(request),
    getConfigVersion(),
  ]);
  const ifNoneMatch = request.headers.get('if-none-match');
  const initialEtag = `W/"v${initialVersion}-rules-summary-${profileId}"`;
  if (ifNoneMatch && weakEtagMatches(ifNoneMatch, initialEtag)) {
    return new Response(null, {
      status: 304,
      headers: { ETag: initialEtag, 'Cache-Control': 'private, no-cache' },
    });
  }

  let rules;
  let configVersion = initialVersion;
  const { data: initialRules, scope } = await runWithKnownConfigVersion(initialVersion, () =>
    listRules(profileId),
  );
  const verified =
    !scope.versionDrifted &&
    ((!scope.hasUntrackedRead && (scope.l1Hits > 0 || scope.pipelineVerifiedReads > 0)) ||
      (await getConfigVersion()) === initialVersion);
  if (verified) {
    rules = initialRules;
  } else {
    const reread = await versionedRead(() => listRules(profileId));
    rules = reread.data;
    configVersion = reread.configVersion;
  }

  const summary = summarizeRules(rules);
  const etag = `W/"v${configVersion}-rules-summary-${profileId}"`;
  return Response.json(
    {
      data: summary,
      meta: { profileId, configVersion },
    },
    { headers: { ETag: etag, 'Cache-Control': 'private, no-cache' } },
  );
});

import { weakEtagMatches } from '@/lib/http/etag';
import { withProblemDetails } from '@/lib/http/handler';
import { ProblemDetailsError } from '@/lib/http/problem';
import { resolveScopeProfile } from '@/lib/profileScope';
import { runWithKnownConfigVersion } from '@/lib/redis/l1EntityCache';
import { getConfigVersion } from '@/lib/repos/configVersionRepo';
import { createProxyGroup, listProxyGroups } from '@/lib/services/proxyGroupService';
import { versionedRead } from '@/lib/services/versionedRead';
import { ProxyGroupCreateSchema } from '@/schemas/proxyGroup';

export const dynamic = 'force-dynamic';

export const GET = withProblemDetails(async (request: Request) => {
  const [{ id: profileId }, initialVersion] = await Promise.all([
    resolveScopeProfile(request),
    getConfigVersion(),
  ]);
  const ifNoneMatch = request.headers.get('if-none-match');
  const initialEtag = `W/"v${initialVersion}-proxy-groups-${profileId}"`;
  if (ifNoneMatch && weakEtagMatches(ifNoneMatch, initialEtag)) {
    return new Response(null, {
      status: 304,
      headers: { ETag: initialEtag, 'Cache-Control': 'private, no-cache' },
    });
  }

  let data;
  let configVersion = initialVersion;
  const { data: initialData, scope } = await runWithKnownConfigVersion(initialVersion, () =>
    listProxyGroups(profileId),
  );
  const verified =
    !scope.versionDrifted &&
    ((!scope.hasUntrackedRead && (scope.l1Hits > 0 || scope.pipelineVerifiedReads > 0)) ||
      (await getConfigVersion()) === initialVersion);
  if (verified) {
    data = initialData;
  } else {
    const reread = await versionedRead(() => listProxyGroups(profileId));
    data = reread.data;
    configVersion = reread.configVersion;
  }

  const etag = `W/"v${configVersion}-proxy-groups-${profileId}"`;
  return Response.json(
    { data, meta: { total: data.length, configVersion, profileId } },
    { headers: { ETag: etag, 'Cache-Control': 'private, no-cache' } },
  );
});

export const POST = withProblemDetails(async (request: Request) => {
  const { id: profileId } = await resolveScopeProfile(request);
  const raw = await request.json().catch(() => {
    throw ProblemDetailsError.badRequest('Request body must be valid JSON.');
  });
  const input = ProxyGroupCreateSchema.parse(raw);
  const created = await createProxyGroup(profileId, input);
  return Response.json(
    { data: created },
    { status: 201, headers: { Location: `/api/v1/proxy-groups/${created.id}` } },
  );
});

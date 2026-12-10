import { weakEtagMatches } from '@/lib/http/etag';
import { withProblemDetails } from '@/lib/http/handler';
import { ProblemDetailsError } from '@/lib/http/problem';
import { runWithKnownConfigVersion } from '@/lib/redis/l1EntityCache';
import { getBaseMeta } from '@/lib/repos/baseRepo';
import { getConfigVersion } from '@/lib/repos/configVersionRepo';
import { resolveScopeProfile } from '@/lib/profileScope';

export const dynamic = 'force-dynamic';

export const GET = withProblemDetails(async (request: Request) => {
  const [{ id: profileId }, version] = await Promise.all([
    resolveScopeProfile(request),
    getConfigVersion(),
  ]);
  const etag = `W/"v${version}-anchors-${profileId}"`;
  if (weakEtagMatches(request.headers.get('if-none-match'), etag)) {
    return new Response(null, {
      status: 304,
      headers: { ETag: etag, 'Cache-Control': 'private, no-cache' },
    });
  }
  const { data: base } = await runWithKnownConfigVersion(version, () => getBaseMeta(profileId));
  if (!base) {
    throw ProblemDetailsError.notFound('Base config has not been initialized yet.');
  }
  return Response.json(
    { data: base.anchors },
    { headers: { ETag: etag, 'Cache-Control': 'private, no-cache' } },
  );
});

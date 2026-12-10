import { withProblemDetails } from '@/lib/http/handler';
import { ProblemDetailsError } from '@/lib/http/problem';
import { getBaseMeta } from '@/lib/repos/baseRepo';
import { getConfigVersion } from '@/lib/repos/configVersionRepo';
import { resolveScopeProfile } from '@/lib/profileScope';

export const dynamic = 'force-dynamic';

function weakEtagMatches(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const target = etag.replace(/^W\//, '');
  return ifNoneMatch.split(',').some((part) => part.trim().replace(/^W\//, '') === target);
}

export const GET = withProblemDetails(async (request: Request) => {
  const { id: profileId } = await resolveScopeProfile(request);
  const ifNoneMatch = request.headers.get('if-none-match');
  if (ifNoneMatch) {
    const version = await getConfigVersion();
    const etag = `W/"v${version}-anchors-${profileId}"`;
    if (weakEtagMatches(ifNoneMatch, etag)) {
      return new Response(null, {
        status: 304,
        headers: { ETag: etag, 'Cache-Control': 'private, no-cache' },
      });
    }
  }
  const [base, version] = await Promise.all([getBaseMeta(profileId), getConfigVersion()]);
  if (!base) {
    throw ProblemDetailsError.notFound('Base config has not been initialized yet.');
  }
  const etag = `W/"v${version}-anchors-${profileId}"`;
  return Response.json(
    { data: base.anchors },
    { headers: { ETag: etag, 'Cache-Control': 'private, no-cache' } },
  );
});

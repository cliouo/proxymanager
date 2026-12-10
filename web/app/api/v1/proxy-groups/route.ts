import { withProblemDetails } from '@/lib/http/handler';
import { ProblemDetailsError } from '@/lib/http/problem';
import { resolveScopeProfile } from '@/lib/profileScope';
import { getConfigVersion } from '@/lib/repos/configVersionRepo';
import { createProxyGroup, listProxyGroups } from '@/lib/services/proxyGroupService';
import { versionedRead } from '@/lib/services/versionedRead';
import { ProxyGroupCreateSchema } from '@/schemas/proxyGroup';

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
    const etag = `W/"v${version}-proxy-groups-${profileId}"`;
    if (weakEtagMatches(ifNoneMatch, etag)) {
      return new Response(null, {
        status: 304,
        headers: { ETag: etag, 'Cache-Control': 'private, no-cache' },
      });
    }
  }
  const { data, configVersion } = await versionedRead(() => listProxyGroups(profileId));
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

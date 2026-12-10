import { withProblemDetails } from '@/lib/http/handler';
import { ProblemDetailsError } from '@/lib/http/problem';
import { getConfigVersion } from '@/lib/repos/configVersionRepo';
import { createProfile, listProfiles } from '@/lib/services/profileService';
import { ProfileCreateSchema } from '@/schemas/profile';

export const dynamic = 'force-dynamic';

function weakEtagMatches(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const target = etag.replace(/^W\//, '');
  return ifNoneMatch.split(',').some((part) => part.trim().replace(/^W\//, '') === target);
}

export const GET = withProblemDetails(async (request: Request) => {
  const ifNoneMatch = request?.headers.get('if-none-match') ?? null;
  if (ifNoneMatch) {
    const version = await getConfigVersion();
    const etag = `W/"v${version}-profiles"`;
    if (weakEtagMatches(ifNoneMatch, etag)) {
      return new Response(null, {
        status: 304,
        headers: { ETag: etag, 'Cache-Control': 'private, no-cache' },
      });
    }
  }
  const [data, version] = await Promise.all([listProfiles(), getConfigVersion()]);
  const etag = `W/"v${version}-profiles"`;
  return Response.json(
    { data, meta: { total: data.length } },
    { headers: { ETag: etag, 'Cache-Control': 'private, no-cache' } },
  );
});

export const POST = withProblemDetails(async (request: Request) => {
  const raw = await request.json().catch(() => {
    throw ProblemDetailsError.badRequest('Request body must be valid JSON.');
  });
  const input = ProfileCreateSchema.parse(raw);
  const created = await createProfile(input);
  return Response.json(
    { data: created },
    { status: 201, headers: { Location: `/api/v1/profiles/${created.id}` } },
  );
});

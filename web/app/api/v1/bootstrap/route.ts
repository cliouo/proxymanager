import { weakEtagMatches } from '@/lib/http/etag';
import { withProblemDetails } from '@/lib/http/handler';
import { getConfigVersion } from '@/lib/repos/configVersionRepo';
import { getWorkspaceBootstrap } from '@/lib/services/setupService';

export const dynamic = 'force-dynamic';

export const GET = withProblemDetails(async (request?: Request) => {
  const ifNoneMatch = request?.headers.get('if-none-match') ?? null;
  if (ifNoneMatch) {
    const version = await getConfigVersion();
    if (version > 0) {
      const etag = `W/"v${version}-bootstrap"`;
      if (weakEtagMatches(ifNoneMatch, etag)) {
        return new Response(null, {
          status: 304,
          headers: { ETag: etag, 'Cache-Control': 'no-store' },
        });
      }
    }
  }
  const data = await getWorkspaceBootstrap();
  const etag = `W/"v${data.status.revision}-bootstrap"`;
  if (weakEtagMatches(ifNoneMatch, etag)) {
    return new Response(null, {
      status: 304,
      headers: { ETag: etag, 'Cache-Control': 'no-store' },
    });
  }
  return Response.json(
    { data },
    { headers: { ETag: etag, 'Cache-Control': 'no-store' } },
  );
});

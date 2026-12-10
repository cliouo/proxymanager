import { weakEtagMatches } from '@/lib/http/etag';
import { withProblemDetails } from '@/lib/http/handler';
import { getConfigVersion } from '@/lib/repos/configVersionRepo';

export const dynamic = 'force-dynamic';

/**
 * Ultra-light config version heartbeat (`GET config:version` = 1 RTT).
 * Clients send `If-None-Match: W/"v<N>"` on tab focus / revalidation to receive
 * a zero-body `304 Not Modified` when nothing changed.
 */
export const GET = withProblemDetails(async (request?: Request) => {
  const version = await getConfigVersion();
  const etag = `W/"v${version}"`;
  if (weakEtagMatches(request?.headers.get('if-none-match') ?? null, etag)) {
    return new Response(null, {
      status: 304,
      headers: { ETag: etag, 'Cache-Control': 'private, no-cache' },
    });
  }
  return Response.json(
    { data: { configVersion: version } },
    { headers: { ETag: etag, 'Cache-Control': 'private, no-cache' } },
  );
});

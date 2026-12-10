import { withProblemDetails } from '@/lib/http/handler';
import { projectAliasKeysToHandles } from '@/lib/services/sourceAliasResolver';
import { enabledCollectionMemberSubs } from '@/lib/engine/resolve';
import { getConfigVersion } from '@/lib/repos/configVersionRepo';
import { listSubscriptions } from '@/lib/services/subscriptionService';
import { ProblemDetailsError } from '@/lib/http/problem';
import { createCollection, listCollections } from '@/lib/services/collectionService';
import { CollectionCreateSchema } from '@/schemas/collection';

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
    const etag = `W/"v${version}-collections"`;
    if (weakEtagMatches(ifNoneMatch, etag)) {
      return new Response(null, {
        status: 304,
        headers: { ETag: etag, 'Cache-Control': 'private, no-cache' },
      });
    }
  }
  const [cols, subs, version] = await Promise.all([
    listCollections(),
    listSubscriptions(),
    getConfigVersion(),
  ]);
  const data = cols.map((col) => {
    // pass-10 blocker 1: alias projection uses the ENABLED authoritative set
    const members = enabledCollectionMemberSubs(col, subs).map((m) => m.name);
    return {
      ...col,
      operators: (col.operators ?? []).map((op) => {
        if ((op as { kind?: string }).kind !== 'rename-template') return op;
        const aliases = (op as { sourceAliases?: Record<string, string> }).sourceAliases;
        if (aliases === undefined) return op;
        return { ...op, sourceAliases: projectAliasKeysToHandles(aliases, members) };
      }),
    };
  });
  const etag = `W/"v${version}-collections"`;
  return Response.json(
    { data, meta: { total: data.length } },
    { headers: { ETag: etag, 'Cache-Control': 'private, no-cache' } },
  );
});

export const POST = withProblemDetails(async (request: Request) => {
  const raw = await request.json().catch(() => {
    throw ProblemDetailsError.badRequest('Request body must be valid JSON.');
  });
  const input = CollectionCreateSchema.parse(raw);
  const created = await createCollection(input);
  return Response.json(
    { data: created },
    { status: 201, headers: { Location: `/api/v1/collections/${created.id}` } },
  );
});

import { weakEtagMatches } from '@/lib/http/etag';
import { withProblemDetails } from '@/lib/http/handler';
import { ProblemDetailsError } from '@/lib/http/problem';
import { runWithKnownConfigVersion } from '@/lib/redis/l1EntityCache';
import { getConfigVersion } from '@/lib/repos/configVersionRepo';
import {
  createProxyGroupTemplate,
  listProxyGroupTemplates,
} from '@/lib/services/proxyGroupTemplateService';
import { versionedRead } from '@/lib/services/versionedRead';
import { ProxyGroupTemplateCreateSchema } from '@/schemas/proxyGroup';

export const dynamic = 'force-dynamic';

export const GET = withProblemDetails(async (request?: Request) => {
  const ifNoneMatch = request?.headers.get('if-none-match') ?? null;
  const version = await getConfigVersion();
  const initialEtag = `W/"v${version}-proxy-group-templates"`;
  if (ifNoneMatch && weakEtagMatches(ifNoneMatch, initialEtag)) {
    return new Response(null, {
      status: 304,
      headers: { ETag: initialEtag, 'Cache-Control': 'private, no-cache' },
    });
  }
  const { data: initial, scope } = await runWithKnownConfigVersion(version, () =>
    listProxyGroupTemplates(),
  );
  if (!scope.versionDrifted) {
    return Response.json(
      { data: initial, meta: { total: initial.length } },
      { headers: { ETag: initialEtag, 'Cache-Control': 'private, no-cache' } },
    );
  }
  const { data, configVersion } = await versionedRead(() => listProxyGroupTemplates());
  const etag = `W/"v${configVersion}-proxy-group-templates"`;
  return Response.json(
    { data, meta: { total: data.length } },
    { headers: { ETag: etag, 'Cache-Control': 'private, no-cache' } },
  );
});

export const POST = withProblemDetails(async (request: Request) => {
  const raw = await request.json().catch(() => {
    throw ProblemDetailsError.badRequest('Request body must be valid JSON.');
  });
  const input = ProxyGroupTemplateCreateSchema.parse(raw);
  const created = await createProxyGroupTemplate(input);
  return Response.json(
    { data: created },
    { status: 201, headers: { Location: `/api/v1/proxy-group-templates/${created.id}` } },
  );
});

import { withProblemDetails } from '@/lib/http/handler';
import { resolveScopeProfile } from '@/lib/profileScope';
import { getConfigVersion } from '@/lib/repos/configVersionRepo';
import { listRules } from '@/lib/repos/rulesRepo';
import { versionedRead } from '@/lib/services/versionedRead';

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
    const etag = `W/"v${version}-rules-summary-${profileId}"`;
    if (weakEtagMatches(ifNoneMatch, etag)) {
      return new Response(null, {
        status: 304,
        headers: { ETag: etag, 'Cache-Control': 'private, no-cache' },
      });
    }
  }
  const { data: rules, configVersion } = await versionedRead(() => listRules(profileId));
  const anchors: Record<string, { total: number; active: number }> = Object.create(null);
  const policies: Record<string, number> = Object.create(null);
  const ruleSets: Record<string, number> = Object.create(null);
  let active = 0;
  for (const r of rules) {
    const enabled = r.enabled !== false;
    if (enabled) active++;
    const anchor = (anchors[r.anchor] ??= { total: 0, active: 0 });
    anchor.total++;
    if (enabled) anchor.active++;
    policies[r.policy] = (policies[r.policy] ?? 0) + 1;
    if (r.type === 'RULE-SET') ruleSets[r.value] = (ruleSets[r.value] ?? 0) + 1;
  }
  const etag = `W/"v${configVersion}-rules-summary-${profileId}"`;
  return Response.json(
    {
      data: {
        total: rules.length,
        active,
        disabled: rules.length - active,
        anchors,
        policies,
        ruleSets,
      },
      meta: { profileId, configVersion },
    },
    { headers: { ETag: etag, 'Cache-Control': 'private, no-cache' } },
  );
});

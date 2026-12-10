import { mergePolicyUniverse } from '@/lib/engine/parser';
import { weakEtagMatches } from '@/lib/http/etag';
import { withProblemDetails } from '@/lib/http/handler';
import { ProblemDetailsError } from '@/lib/http/problem';
import { runWithKnownConfigVersion } from '@/lib/redis/l1EntityCache';
import { getBaseMeta } from '@/lib/repos/baseRepo';
import { getConfigVersion } from '@/lib/repos/configVersionRepo';
import { listProfiles } from '@/lib/repos/profilesRepo';
import { listProxyGroups } from '@/lib/repos/proxyGroupsRepo';
import { DEFAULT_PROFILE_NAME } from '@/schemas/profile';
import { frontPoolGroupNames } from '@/schemas/proxyGroup';

export const dynamic = 'force-dynamic';

/**
 * Unified Chrome Extension bootstrap endpoint.
 * Replaces the serial `/meta -> /profiles -> /policies + /anchors` chain with
 * one ETag-gated request backed by L1-cached reads under a single `config:version`.
 *
 * Security / no-fallback invariant: when `?profileId=` is supplied and does not
 * match any existing profile (by id or name), `activeProfileId` is `null` with
 * empty `policies` and `anchors` — never silently falling back to `default`.
 */
export const GET = withProblemDetails(async (request: Request) => {
  const requestedProfile = new URL(request.url).searchParams.get('profileId')?.trim() || null;
  const ifNoneMatch = request.headers.get('if-none-match');

  for (let attempt = 0; attempt < 3; attempt++) {
    const version = await getConfigVersion();
    const { data, scope } = await runWithKnownConfigVersion(version, async () => {
      const profiles = await listProfiles({ knownVersion: version });
      const activeProfile = requestedProfile
        ? (profiles.find((p) => p.id === requestedProfile) ??
          profiles.find((p) => p.name === requestedProfile) ??
          null)
        : (profiles.find((p) => p.name === DEFAULT_PROFILE_NAME) ?? null);

      const activeProfileId = activeProfile?.id ?? null;
      const etag = `W/"ext-boot-v${version}-${activeProfileId ?? 'none'}"`;

      if (weakEtagMatches(ifNoneMatch, etag)) {
        return { notModified: true as const, etag };
      }

      let policies: string[] = [];
      let anchors: string[] = [];
      if (activeProfile) {
        const [base, groups] = await Promise.all([
          getBaseMeta(activeProfile.id),
          listProxyGroups(activeProfile.id),
        ]);
        if (base) {
          const pools = frontPoolGroupNames(groups);
          policies = mergePolicyUniverse(
            groups.filter((g) => !pools.has(g.name)).map((g) => g.name),
            base.policies,
          );
          anchors = base.anchors;
        }
      }

      return {
        notModified: false as const,
        etag,
        payload: {
          capabilities: { profileIdScope: true },
          profiles,
          activeProfileId,
          policies,
          anchors,
          configVersion: version,
        },
      };
    });

    if (scope.versionDrifted) continue;

    if (data.notModified) {
      return new Response(null, {
        status: 304,
        headers: { ETag: data.etag, 'Cache-Control': 'private, no-cache' },
      });
    }

    return Response.json(
      { data: data.payload },
      { headers: { ETag: data.etag, 'Cache-Control': 'private, no-cache' } },
    );
  }

  throw ProblemDetailsError.preconditionFailed('配置正在变化，请重新读取后重试。');
});

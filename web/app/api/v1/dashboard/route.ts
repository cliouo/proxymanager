import { createHash } from 'node:crypto';
import { weakEtagMatches } from '@/lib/http/etag';
import { withProblemDetails } from '@/lib/http/handler';
import { resolveScopeProfile } from '@/lib/profileScope';
import { runWithKnownConfigVersion } from '@/lib/redis/l1EntityCache';
import { getConfigVersion } from '@/lib/repos/configVersionRepo';
import { getDashboardSummary } from '@/lib/repos/dashboardRepo';
import { deriveSubToken } from '@/lib/auth';
import { getSubscriptionFetchHealthMany } from '@/lib/repos/subscriptionFetchHealthRepo';
import { projectSubscriptionAdminView } from '@/lib/services/subscriptionService';
import { effectiveSubscriptionRefreshMode, SubscriptionSchema, type Subscription } from '@/schemas/subscription';

export const GET = withProblemDetails(async (request: Request) => {
  const [profile, version] = await Promise.all([
    resolveScopeProfile(request),
    getConfigVersion(),
  ]);
  const { data: summary } = await runWithKnownConfigVersion(version, async () => {
    const rawSummary = await getDashboardSummary(profile.id);
    const subscriptions: Subscription[] = (
      Array.isArray(rawSummary.subscriptions) ? rawSummary.subscriptions : []
    ).flatMap((raw: unknown) => {
      const parsed = SubscriptionSchema.safeParse(raw);
      return parsed.success ? [parsed.data] : [];
    });
    const remoteIds = subscriptions
      .filter((sub) => sub.kind !== 'local' && effectiveSubscriptionRefreshMode(sub) === 'server-auto')
      .map((sub) => sub.id);
    const health = remoteIds.length ? await getSubscriptionFetchHealthMany(remoteIds) : [];
    const byId = new Map(remoteIds.map((id, i) => [id, health[i]]));
    rawSummary.subscriptionHealthSummary = subscriptions.map((sub) => {
      const view = projectSubscriptionAdminView(sub, byId.get(sub.id));
      return { name: sub.name, display_name: sub.display_name, fetch_health: view.fetch_health };
    });
    delete rawSummary.subscriptions;
    if (rawSummary.lastRenderSummary) {
      for (const key of ['subscriptions', 'warnings', 'unmatchedAnchors']) {
        if (!Array.isArray(rawSummary.lastRenderSummary[key])) rawSummary.lastRenderSummary[key] = [];
      }
    }
    if (!Array.isArray(rawSummary.recentEventSummaries)) rawSummary.recentEventSummaries = [];
    rawSummary.meta = {
      hasBase: rawSummary.hasBase,
      buildId: rawSummary.buildId ?? null,
      subscriptionUrl: `${new URL(request.url).origin}/api/sub/${deriveSubToken({ type: 'profile', id: profile.id, tokenVersion: profile.token_version })}/${encodeURIComponent(profile.name)}`,
    };
    return rawSummary;
  });
  // Include a content hash alongside configVersion because fetch_health and
  // lastRenderSummary update independently of config:version.
  const body = JSON.stringify({ data: summary });
  const digest = createHash('sha256').update(body, 'utf8').digest('hex').slice(0, 16);
  const etag = `W/"v${version}-dashboard-${profile.id}-${digest}"`;
  if (weakEtagMatches(request.headers.get('if-none-match'), etag)) {
    return new Response(null, {
      status: 304,
      headers: { ETag: etag, 'Cache-Control': 'private, no-cache' },
    });
  }
  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      ETag: etag,
      'Cache-Control': 'private, no-cache',
    },
  });
});

import { createHash } from 'node:crypto';
import { deriveSubToken } from '@/lib/auth';
import { weakEtagMatches } from '@/lib/http/etag';
import { withProblemDetails } from '@/lib/http/handler';
import { ProblemDetailsError } from '@/lib/http/problem';
import { runWithKnownConfigVersion } from '@/lib/redis/l1EntityCache';
import { listCollections } from '@/lib/repos/collectionsRepo';
import { getConfigVersion } from '@/lib/repos/configVersionRepo';
import { getDashboardSummary } from '@/lib/repos/dashboardRepo';
import { listDevices } from '@/lib/repos/devicesRepo';
import { listProfiles } from '@/lib/repos/profilesRepo';
import { listProxyGroups } from '@/lib/repos/proxyGroupsRepo';
import { listRules } from '@/lib/repos/rulesRepo';
import { getSubscriptionFetchHealthMany } from '@/lib/repos/subscriptionFetchHealthRepo';
import { publicDevice } from '@/lib/services/deviceService';
import { summarizeRules } from '@/lib/services/ruleSummary';
import { projectSubscriptionAdminView } from '@/lib/services/subscriptionService';
import type { Profile } from '@/schemas/profile';
import type { Rule } from '@/schemas/rule';
import {
  effectiveSubscriptionRefreshMode,
  SubscriptionSchema,
  type Subscription,
} from '@/schemas/subscription';

export const dynamic = 'force-dynamic';

type Ctx = { params: Promise<{ id: string }> };

const FLOW_CATEGORY: Record<string, { id: string; label: string }> = {
  DOMAIN: { id: 'cat:domain', label: '域名' },
  'DOMAIN-SUFFIX': { id: 'cat:domain', label: '域名' },
  'DOMAIN-KEYWORD': { id: 'cat:domain', label: '域名' },
  'DOMAIN-REGEX': { id: 'cat:domain', label: '域名' },
  'IP-CIDR': { id: 'cat:ip', label: 'IP 段' },
  'IP-CIDR6': { id: 'cat:ip', label: 'IP 段' },
  'IP-ASN': { id: 'cat:ip', label: 'IP 段' },
  'SRC-IP-CIDR': { id: 'cat:ip', label: 'IP 段' },
  GEOIP: { id: 'cat:geo', label: '地理位置库' },
  GEOSITE: { id: 'cat:geo', label: '地理位置库' },
  'PROCESS-NAME': { id: 'cat:process', label: '进程' },
  'PROCESS-PATH': { id: 'cat:process', label: '进程' },
  'DST-PORT': { id: 'cat:port', label: '端口与协议' },
  'SRC-PORT': { id: 'cat:port', label: '端口与协议' },
  NETWORK: { id: 'cat:port', label: '端口与协议' },
  AND: { id: 'cat:logic', label: '逻辑组合' },
  OR: { id: 'cat:logic', label: '逻辑组合' },
  NOT: { id: 'cat:logic', label: '逻辑组合' },
  MATCH: { id: 'cat:match', label: '兜底 MATCH' },
};

const MAX_RULESET_NODES = 7;

interface FlowStatsNode {
  id: string;
  label: string;
  sublabel?: string;
}

interface FlowStatsLink {
  from: string;
  to: string;
  value: number;
}

export interface WorkspaceFlowStats {
  totalRules: number;
  enabledRules: number;
  disabledRules: number;
  byPolicy: Array<{ policy: string; count: number }>;
  byType: Array<{ type: string; count: number }>;
  left: FlowStatsNode[];
  links: FlowStatsLink[];
}

function computeFlowStats(rules: readonly Rule[]): WorkspaceFlowStats {
  const active: Rule[] = [];
  const policyCounts = new Map<string, number>();
  const typeCounts = new Map<string, number>();
  const ruleSetCounts = new Map<string, number>();

  for (const rule of rules) {
    if (rule.enabled === false) continue;
    active.push(rule);
    policyCounts.set(rule.policy, (policyCounts.get(rule.policy) ?? 0) + 1);
    typeCounts.set(rule.type, (typeCounts.get(rule.type) ?? 0) + 1);
    if (rule.type === 'RULE-SET') {
      ruleSetCounts.set(rule.value, (ruleSetCounts.get(rule.value) ?? 0) + 1);
    }
  }

  const keptSets = new Set(
    [...ruleSetCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, MAX_RULESET_NODES)
      .map(([name]) => name),
  );

  const leftMeta = new Map<string, FlowStatsNode>();
  const linkMap = new Map<string, number>();

  for (const rule of active) {
    let node: FlowStatsNode;
    if (rule.type === 'RULE-SET') {
      node = keptSets.has(rule.value)
        ? { id: `set:${rule.value}`, label: rule.value, sublabel: '规则集' }
        : { id: 'set:__rest', label: '其他规则集', sublabel: '规则集' };
    } else {
      const cat = FLOW_CATEGORY[rule.type] ?? { id: 'cat:other', label: '其他' };
      node = { id: cat.id, label: cat.label };
    }
    leftMeta.set(node.id, node);
    const key = `${node.id}\u0000${rule.policy}`;
    linkMap.set(key, (linkMap.get(key) ?? 0) + 1);
  }

  const leftOrder = (id: string) =>
    id.startsWith('set:') ? (id === 'set:__rest' ? 1 : 0) : id === 'cat:match' ? 9 : 2;
  const left = [...leftMeta.values()].sort(
    (a, b) => leftOrder(a.id) - leftOrder(b.id) || a.id.localeCompare(b.id),
  );

  const links: FlowStatsLink[] = [...linkMap.entries()].map(([key, value]) => {
    const [from, to] = key.split('\u0000');
    return { from, to, value };
  });

  const byPolicy = [...policyCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([policy, count]) => ({ policy, count }));

  const byType = [...typeCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([type, count]) => ({ type, count }));

  return {
    totalRules: rules.length,
    enabledRules: active.length,
    disabledRules: rules.length - active.length,
    byPolicy,
    byType,
    left,
    links,
  };
}

function buildSourceLabels(
  profiles: readonly Profile[],
  rawSubscriptions: readonly unknown[],
  collections: ReadonlyArray<{ id: string; name: string }>,
): Record<string, string> {
  const subById = new Map<string, { name: string; display_name?: string }>();
  for (const raw of rawSubscriptions) {
    if (!raw || typeof raw !== 'object') continue;
    const rec = raw as { id?: unknown; name?: unknown; display_name?: unknown };
    if (typeof rec.id === 'string' && typeof rec.name === 'string') {
      subById.set(rec.id, {
        name: rec.name,
        display_name: typeof rec.display_name === 'string' ? rec.display_name : undefined,
      });
    }
  }
  const poolById = new Map(collections.map((c) => [c.id, c]));
  const labels: Record<string, string> = {};
  for (const p of profiles) {
    const src = p.source;
    if (!src || src.type === 'none') {
      labels[p.id] = '未绑定节点来源';
    } else if (src.type === 'subscription') {
      const sub = subById.get(src.id);
      labels[p.id] = sub ? `订阅 · ${sub.display_name || sub.name}` : '订阅源';
    } else {
      const pool = poolById.get(src.id);
      labels[p.id] = pool ? `聚合 · ${pool.name}` : '聚合订阅';
    }
  }
  return labels;
}

export const GET = withProblemDetails(async (request: Request, ctx: Ctx) => {
  const { id } = await ctx.params;
  const origin = new URL(request.url).origin;

  for (let attempt = 0; attempt < 3; attempt++) {
    const version = await getConfigVersion();
    const { data, scope } = await runWithKnownConfigVersion(version, async () => {
      const profiles = await listProfiles({ knownVersion: version });
      const profile = profiles.find((p) => p.id === id) ?? profiles.find((p) => p.name === id);
      if (!profile) {
        throw ProblemDetailsError.notFound(`profile ${id} 不存在。`);
      }

      const [summaryRaw, proxyGroups, devicesRaw, rules, collections] = await Promise.all([
        getDashboardSummary(profile.id),
        listProxyGroups(profile.id),
        listDevices(profile.id),
        listRules(profile.id),
        listCollections({ knownVersion: version }),
      ]);

      const dashboard = { ...summaryRaw };
      const rawSubs: unknown[] = Array.isArray(dashboard.subscriptions)
        ? dashboard.subscriptions
        : [];
      const subscriptions: Subscription[] = rawSubs.flatMap((raw: unknown) => {
        const parsed = SubscriptionSchema.safeParse(raw);
        return parsed.success ? [parsed.data] : [];
      });
      const remoteIds = subscriptions
        .filter(
          (sub) => sub.kind !== 'local' && effectiveSubscriptionRefreshMode(sub) === 'server-auto',
        )
        .map((sub) => sub.id);
      const health = remoteIds.length ? await getSubscriptionFetchHealthMany(remoteIds) : [];
      const byId = new Map(remoteIds.map((subId, i) => [subId, health[i]]));
      dashboard.subscriptionHealthSummary = subscriptions.map((sub) => {
        const view = projectSubscriptionAdminView(sub, byId.get(sub.id));
        return { name: sub.name, display_name: sub.display_name, fetch_health: view.fetch_health };
      });
      delete dashboard.subscriptions;
      if (dashboard.lastRenderSummary) {
        for (const key of ['subscriptions', 'warnings', 'unmatchedAnchors']) {
          if (!Array.isArray(dashboard.lastRenderSummary[key])) {
            dashboard.lastRenderSummary[key] = [];
          }
        }
      }
      if (!Array.isArray(dashboard.recentEventSummaries)) {
        dashboard.recentEventSummaries = [];
      }
      dashboard.meta = {
        hasBase: dashboard.hasBase,
        buildId: dashboard.buildId ?? null,
        subscriptionUrl: `${origin}/api/sub/${deriveSubToken({
          type: 'profile',
          id: profile.id,
          tokenVersion: profile.token_version,
        })}/${encodeURIComponent(profile.name)}`,
      };

      const sourceLabels = buildSourceLabels(profiles, rawSubs, collections);
      const devices = devicesRaw.map(publicDevice);
      const ruleSummary = summarizeRules(rules);
      const flowStats = computeFlowStats(rules);

      return {
        configVersion: version,
        profile,
        profiles,
        sourceLabels,
        dashboard,
        proxyGroups,
        devices,
        ruleSummary,
        flowStats,
      };
    });

    if (scope.versionDrifted) continue;

    // Include health, render snapshot, and audit event digest in the ETag
    // because those update independently of `config:version`.
    const healthStamp = createHash('sha256')
      .update(
        JSON.stringify({
          health: data.dashboard.subscriptionHealthSummary ?? [],
          render: data.dashboard.lastRenderSummary ?? null,
          events: data.dashboard.recentEventSummaries ?? [],
        }),
        'utf8',
      )
      .digest('hex')
      .slice(0, 16);
    const etag = `W/"workspace-v${version}-${data.profile.id}-${healthStamp}"`;

    if (weakEtagMatches(request.headers.get('if-none-match'), etag)) {
      return new Response(null, {
        status: 304,
        headers: { ETag: etag, 'Cache-Control': 'private, no-cache' },
      });
    }

    return Response.json(
      { data },
      { headers: { ETag: etag, 'Cache-Control': 'private, no-cache' } },
    );
  }

  throw ProblemDetailsError.preconditionFailed('配置正在变化，请重新读取后重试。');
});

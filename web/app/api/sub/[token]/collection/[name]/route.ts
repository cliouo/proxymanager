import { createRouteDefer } from '@/lib/http/defer';
import { withProblemDetails } from '@/lib/http/handler';
import { ProblemDetailsError } from '@/lib/http/problem';
import { guardSubToken } from '@/lib/http/subGuard';
import { nodeExportResponse, parseNodeExportFormat } from '@/lib/http/providerResponse';
import { exportCollectionNodes } from '@/lib/services/nodeExportService';
import { resolveSubscriptionProxies } from '@/lib/services/subscriptionFetcher';
import { getCollection } from '@/lib/repos/collectionsRepo';
import { findDistributionIdentity } from '@/lib/repos/distributionIdentityRepo';
import { listSubscriptions } from '@/lib/repos/subscriptionsRepo';
import { getConfigVersion } from '@/lib/repos/configVersionRepo';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

type Ctx = RouteContext<'/api/sub/[token]/collection/[name]'>;

/**
 * 聚合订阅的公开分发链接 —— 成员订阅(直接指定 + 标签匹配,启用的)合并、
 * (跑聚合自己的「节点处理」)、去重后下发。默认输出 `proxies:` provider
 * YAML;`?format=base64` 输出通用分享链接订阅(v2ray 格式,Shadowrocket /
 * v2rayN 等可导入)。一条链接对外,换/加成员不影响它。`name` 段优先按聚合
 * slug(英文标识)匹配,长得像 UUID 时回退按 id 查 —— slug 不可变、id 永远
 * 稳定。为兼容历史链接,slug/id 都不命中时再按显示名兜底。停用的聚合对外 404。
 */
export const GET = withProblemDetails(async (request: Request, ctx: Ctx) => {
  const { token, name } = await ctx.params;
  const format = parseNodeExportFormat(request);
  const configVersion = await getConfigVersion();

  const meta = await findDistributionIdentity('collection', name);
  await guardSubToken(
    request,
    token,
    meta ? { type: 'collection', id: meta.id, tokenVersion: meta.token_version } : undefined,
  );
  const collection = meta ? await getCollection(meta.id) : null;
  if (!collection) {
    throw ProblemDetailsError.notFound(`Collection "${name}" not found.`);
  }
  if (!collection.enabled) {
    throw ProblemDetailsError.notFound(`聚合订阅「${collection.name}」已停用,公开链接暂不可用。`);
  }

  const noCache = new URL(request.url).searchParams.get('noCache') === '1';
  const neededIds = new Set(collection.subscription_ids);
  const neededTags = new Set(collection.subscription_tags);
  const subs =
    neededIds.size === 0 && neededTags.size === 0
      ? []
      : await listSubscriptions({ ids: neededIds, tags: neededTags });
  const defer = createRouteDefer();
  const result = await exportCollectionNodes(collection, subs, {
    noCache,
    ordinalConfigVersion: configVersion,
    resolveSubscription: (s, opts) => resolveSubscriptionProxies(s, { ...opts, defer }),
  });
  if ((await getConfigVersion()) !== configVersion) {
    throw ProblemDetailsError.preconditionFailed('配置在生成订阅期间发生变化，请重试。');
  }
  return nodeExportResponse(
    request,
    result,
    `pm-collection-${collection.slug ?? collection.id}`,
    format,
  );
});

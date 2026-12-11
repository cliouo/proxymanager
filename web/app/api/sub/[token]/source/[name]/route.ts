import { findDistributionIdentity } from '@/lib/repos/distributionIdentityRepo';
import { createRouteDefer } from '@/lib/http/defer';
import { withProblemDetails } from '@/lib/http/handler';
import { ProblemDetailsError } from '@/lib/http/problem';
import { guardSubToken } from '@/lib/http/subGuard';
import { nodeExportResponse, parseNodeExportFormat } from '@/lib/http/providerResponse';
import { exportSubscriptionNodes } from '@/lib/services/nodeExportService';
import { resolveSubscriptionProxies } from '@/lib/services/subscriptionFetcher';
import { getSubscription } from '@/lib/repos/subscriptionsRepo';
import { getConfigVersion } from '@/lib/repos/configVersionRepo';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

type Ctx = RouteContext<'/api/sub/[token]/source/[name]'>;

/**
 * 单订阅源的公开分发链接 —— 只下发该源处理后的节点(operators 节点处理 +
 * 去重)。默认输出 `proxies:` provider YAML,任何 mihomo / Clash 客户端可把
 * 它当 proxy-provider `url:` 或普通订阅使用;`?format=base64` 输出通用分享
 * 链接订阅(v2ray 格式,Shadowrocket / v2rayN 等可导入)。上游源站地址永不
 * 暴露。停用的源对外 404(与「未分发」语义一致)。`?noCache=1` 强制绕过
 * fetch 缓存。
 */
export const GET = withProblemDetails(async (request: Request, ctx: Ctx) => {
  const { token, name } = await ctx.params;
  const format = parseNodeExportFormat(request);
  const configVersion = await getConfigVersion();

  const meta = await findDistributionIdentity('subscription', name);
  await guardSubToken(
    request,
    token,
    meta ? { type: 'subscription', id: meta.id, tokenVersion: meta.token_version } : undefined,
  );
  const sub = meta ? await getSubscription(meta.id) : null;
  if (!sub) {
    throw ProblemDetailsError.notFound(`Subscription "${name}" not found.`);
  }
  if (!sub.enabled) {
    throw ProblemDetailsError.notFound(`Subscription "${name}" 已停用,公开链接暂不可用。`);
  }

  const noCache = new URL(request.url).searchParams.get('noCache') === '1';
  const defer = createRouteDefer();
  const result = await exportSubscriptionNodes(sub, {
    noCache,
    ordinalConfigVersion: configVersion,
    resolveSubscription: (s, opts) => resolveSubscriptionProxies(s, { ...opts, defer }),
  });
  if ((await getConfigVersion()) !== configVersion) {
    throw ProblemDetailsError.preconditionFailed('配置在生成订阅期间发生变化，请重试。');
  }
  return nodeExportResponse(request, result, `pm-source-${sub.name}`, format);
});

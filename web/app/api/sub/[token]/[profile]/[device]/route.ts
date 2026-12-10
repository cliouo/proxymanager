import { createHash } from 'node:crypto';
import { parse } from 'yaml';
import { materializeDynamicProxyGroups } from '@/lib/engine/materializeProxyGroups';
import {
  checkShadowrocketRules,
  type ShadowrocketRuleIssue,
} from '@/lib/engine/shadowrocketCompatibility';
import { describeShadowrocketIssueLocation } from '@/lib/engine/shadowrocketIssueFormat';
import { renderDeviceConfig } from '@/lib/engine/renderCache';
import { attachmentDisposition } from '@/lib/http/contentDisposition';
import { createRouteDefer } from '@/lib/http/defer';
import { etagMatches } from '@/lib/http/etag';
import { withProblemDetails } from '@/lib/http/handler';
import { ProblemDetailsError } from '@/lib/http/problem';
import { guardSubToken } from '@/lib/http/subGuard';
import { TEMPLATE_NOT_DISTRIBUTABLE, isTemplateProfile } from '@/lib/profiles/kind';
import { buildBase64Subscription, SHARE_URI_FORMAT_VERSION } from '@/lib/proxies/clashToUri';
import { getProfileByName } from '@/lib/repos/profilesRepo';
import {
  buildArtifactResponse,
  lookupRenderArtifact,
  storeRenderArtifact,
  type RenderArtifactVariant,
} from '@/lib/repos/renderArtifactRepo';

export const dynamic = 'force-dynamic';
// 与 [profile] 路由同档:冷渲染(并发上游 fetch + 整份 YAML 构建)可能很久。
export const maxDuration = 60;

type Ctx = RouteContext<'/api/sub/[token]/[profile]/[device]'>;

/**
 * 某台设备的订阅链接 = 该配置文件的共享渲染 + 这台设备的 base_patch。
 *
 * 与 `/api/sub/{token}/{profile}` 语义完全对齐,唯一的差别是多叠一层补丁:
 *   - **令牌作用域仍是 profile** —— 设备是子资源,不引入第三种令牌,
 *     `deriveSubToken` 不动、rotate 机制自然生效;
 *   - `?noCache=1` 强刷上游并绕过缓存读、`?format=base64` 通用订阅;
 *   - buildId 作强 ETag(按设备产物重算,两台设备不会串 304);
 *   - 模版不分发(Phase T 的闸门对设备链接同样有效 —— 否则从模版的设备链接
 *     就能绕过 §8.1 的 404)。
 *
 * `/api/sub/{token}/{profile}` 保持等于共享渲染,现有链接一根不断。
 */
export const GET = withProblemDetails(async (request: Request, ctx: Ctx) => {
  const { token, profile, device } = await ctx.params;

  const record = await getProfileByName(profile);
  await guardSubToken(
    request,
    token,
    record ? { type: 'profile', id: record.id, tokenVersion: record.token_version } : undefined,
  );
  if (!record) throw ProblemDetailsError.notFound(`Profile "${profile}" 不存在。`);
  if (isTemplateProfile(record)) {
    throw ProblemDetailsError.notFound(
      `Profile "${profile}" 是模版,${TEMPLATE_NOT_DISTRIBUTABLE} —— 请从它新建一份配置文件再分发。`,
    );
  }

  const url = new URL(request.url);
  const noCache = url.searchParams.get('noCache') === '1';
  const format = url.searchParams.get('format');
  if (format !== null && format !== '' && !['clash', 'yaml', 'base64', 'v2ray'].includes(format)) {
    throw ProblemDetailsError.badRequest(
      `未知的导出格式 "${format}" —— 支持 clash(默认,完整配置 YAML)与 base64(通用分享链接订阅)。`,
    );
  }
  const asBase64 = format === 'base64' || format === 'v2ray';
  const materialize = url.searchParams.get('materialize');
  if (materialize !== null && materialize !== 'proxy-groups') {
    throw ProblemDetailsError.badRequest(
      `未知的策略组兼容模式 "${materialize}" —— 支持 materialize=proxy-groups。`,
    );
  }
  if (materialize !== null && asBase64) {
    throw ProblemDetailsError.badRequest(
      'Base64 分享链接不包含策略组，不能使用 materialize=proxy-groups。',
    );
  }

  const shadowrocket = url.searchParams.get('client') === 'shadowrocket';
  if (shadowrocket && asBase64) {
    throw ProblemDetailsError.badRequest(
      'Shadowrocket 完整配置与 Base64 仅节点订阅是两种用途，请选择一项。',
    );
  }
  // A strict request that would be served unchecked must not look like a pass.
  const strict = url.searchParams.get('strict');
  if (strict !== null && (strict !== '1' || !shadowrocket)) {
    throw ProblemDetailsError.badRequest(
      'strict 只支持 strict=1，且须与 client=shadowrocket 一起使用。',
    );
  }

  const ifNoneMatch = request.headers.get('if-none-match');
  const variant: RenderArtifactVariant = {
    profileId: record.id,
    device,
    format: asBase64 ? 'base64' : 'clash',
    materialize: materialize === 'proxy-groups',
    client: shadowrocket ? 'shadowrocket' : '',
    strict: strict === '1',
    origin: url.origin,
  };

  // 1-RTT pre-render dependency-stamped artifact gate (runs strictly after
  // guardSubToken, profile identity resolution, template gating, and query
  // validation).
  const cachedArtifact = await lookupRenderArtifact(variant, { ifNoneMatch, noCache });
  if (cachedArtifact.status !== 'miss') {
    return buildArtifactResponse(cachedArtifact);
  }

  const renderOpts = {
    expectedProfileId: record.id,
    providerUrlBase: `${url.origin}/api/rule-providers/${token}`,
    noCache,
    defer: createRouteDefer(),
  };
  Object.defineProperty(renderOpts, Symbol.for('proxymanager.preloadedProfile'), {
    value: record,
    enumerable: false,
  });
  const { resolved, displayName, deviceDisplayName, cache, artifactStamp } =
    await renderDeviceConfig(profile, device, renderOpts);
  const content =
    materialize === 'proxy-groups'
      ? materializeDynamicProxyGroups(resolved.content)
      : resolved.content;
  const materializedBuildId =
    materialize === 'proxy-groups'
      ? `${createHash('sha256').update(resolved.buildId).update(content, 'utf8').digest('hex').slice(0, 8)}-pg`
      : resolved.buildId;
  const buildId = shadowrocket ? `${materializedBuildId}-sr` : materializedBuildId;

  // 文件名 = 设备自己的显示名优先,否则 `{profile 显示名 | proxymanager-{profile}}-{device}`。
  // 客户端把它当订阅名展示,同一份配置的多台设备必须一眼能分辨。
  const custom = deviceDisplayName?.trim();
  const profilePart = displayName?.trim() || `proxymanager-${profile}`;
  const stem = custom || `${profilePart}-${device}`;

  if (asBase64) {
    // ETag depends solely on content-addressed buildId + share-URI format
    // version, so a matching If-None-Match skips YAML parse + URI encoding.
    const etag = `"${buildId}-b64v${SHARE_URI_FORMAT_VERSION}"`;
    if (ifNoneMatch && etagMatches(ifNoneMatch, etag)) {
      return new Response(null, {
        status: 304,
        headers: {
          ETag: etag,
          'Cache-Control': 'no-store',
          'X-Render-Cache': cache,
        },
      });
    }
    // 完整配置里的 `proxies:` 转分享链接。个别无法表达为链接的节点会被跳过,
    // 经 X-Skipped-Nodes 如实标注 —— 与资源分发链接同一套约定。
    const doc = parse(content) as { proxies?: unknown } | null;
    const proxies = Array.isArray(doc?.proxies) ? (doc.proxies as Record<string, unknown>[]) : [];
    const sub = buildBase64Subscription(proxies);
    if (sub.lineCount === 0 && proxies.length > 0) {
      throw ProblemDetailsError.unprocessable(
        `共 ${proxies.length} 个节点,但没有一个能表达为通用分享链接。`,
      );
    }
    const base64Headers: Record<string, string> = {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Disposition': attachmentDisposition(`${stem}.txt`),
      'Cache-Control': 'no-store',
      ETag: etag,
      'X-Build-Id': resolved.buildId,
      'X-Proxy-Count': String(sub.lineCount),
      ...(sub.skipped.length > 0 ? { 'X-Skipped-Nodes': String(sub.skipped.length) } : {}),
    };
    if (artifactStamp) {
      await storeRenderArtifact(variant, artifactStamp, {
        etag,
        buildId: resolved.buildId,
        body: sub.content,
        headers: base64Headers,
      });
    }
    return new Response(sub.content, {
      status: 200,
      headers: {
        ...base64Headers,
        'X-Render-Cache': cache,
      },
    });
  }

  if (shadowrocket) {
    const issues = checkShadowrocketRules(content);
    // Only known-incompatible routing refuses the download. `strict=1` (the
    // device page's recheck) also refuses unverified routing, to list it.
    const blocking =
      strict === '1' ? issues : issues.filter((issue) => issue.status === 'incompatible');
    if (blocking.length) return shadowrocketProblem(blocking);
  }

  const filename = custom || `${profilePart}-${device}.yaml`;
  const etag = `"${buildId}"`;
  const yamlHeaders: Record<string, string> = {
    'Content-Type': 'text/yaml; charset=utf-8',
    'Content-Disposition': attachmentDisposition(filename),
    'Cache-Control': 'no-store',
    'Profile-Update-Interval': '24',
    ETag: etag,
    'X-Build-Id': buildId,
    'X-Inlined-Proxy-Count': String(resolved.inlinedProxyCount),
    ...(materialize === 'proxy-groups' ? { 'X-Proxy-Groups-Materialized': 'true' } : {}),
  };

  if (artifactStamp) {
    await storeRenderArtifact(variant, artifactStamp, {
      etag,
      buildId,
      body: content,
      headers: yamlHeaders,
      notModifiedHeaders: { 'X-Build-Id': buildId },
    });
  }

  if (ifNoneMatch && etagMatches(ifNoneMatch, etag)) {
    return new Response(null, {
      status: 304,
      headers: {
        ETag: etag,
        'Cache-Control': 'no-store',
        'X-Build-Id': buildId,
        'X-Render-Cache': cache,
      },
    });
  }

  return new Response(content, {
    status: 200,
    headers: {
      ...yamlHeaders,
      'X-Render-Cache': cache,
    },
  });
});

function shadowrocketProblem(issues: ShadowrocketRuleIssue[]): Response {
  const first = issues[0];
  const status = first.status === 'incompatible' ? '已知不兼容' : '待验证';
  // TUN and mode findings already name their location; a rule finding still
  // gains context from the provider/group it references.
  const reference =
    first.reference && !first.field && !first.mode ? `（关联：${first.reference}）` : '';
  const detail = `${describeShadowrocketIssueLocation(first)}${reference}${status}：${first.reason}`;
  const { problem } = ProblemDetailsError.unprocessable(detail);

  // Stream the complete Problem Details document: large rule lists can exceed
  // Vercel's buffered response limit even when their source YAML fits easily.
  const encoder = new TextEncoder();
  let offset = 0;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(JSON.stringify(problem).slice(0, -1) + ',"errors":['));
    },
    pull(controller) {
      const batch = issues.slice(offset, offset + 64);
      const prefix = offset ? ',' : '';
      offset += batch.length;
      const last = offset === issues.length;
      const json = batch.map((issue) => JSON.stringify(issue)).join(',');
      controller.enqueue(encoder.encode(prefix + json + (last ? ']}' : '')));
      if (last) controller.close();
    },
  });
  return new Response(stream, {
    status: problem.status,
    headers: { 'Content-Type': 'application/problem+json', 'Cache-Control': 'no-store' },
  });
}

import { mergePolicyUniverse } from '@/lib/engine/parser';
import { weakEtagMatches } from '@/lib/http/etag';
import { withProblemDetails } from '@/lib/http/handler';
import { ProblemDetailsError } from '@/lib/http/problem';
import { runWithKnownConfigVersion } from '@/lib/redis/l1EntityCache';
import {
  getBase,
  getBaseMeta,
  setBase,
  type BaseMeta,
  type SetBasePrecondition,
} from '@/lib/repos/baseRepo';
import { getConfigVersion } from '@/lib/repos/configVersionRepo';
import { listProxyGroups } from '@/lib/repos/proxyGroupsRepo';
import { resolveScopeProfile } from '@/lib/profileScope';
import { computeEtag, parseAndValidate } from '@/lib/services/baseService';
import { preflightProfileConfig } from '@/lib/services/configPreflight';
import { BaseUpdateRequestSchema } from '@/schemas/base';

export const dynamic = 'force-dynamic';

export const GET = withProblemDetails(async (request: Request) => {
  const [{ id: profileId }, version] = await Promise.all([
    resolveScopeProfile(request),
    getConfigVersion(),
  ]);
  const ifNoneMatch = request.headers.get('if-none-match');
  const { data: result } = await runWithKnownConfigVersion(version, async () => {
    if (ifNoneMatch) {
      const meta = await getBaseMeta(profileId);
      if (meta) {
        const etag = `W/"${meta.etag}-v${version}"`;
        if (weakEtagMatches(ifNoneMatch, etag)) {
          return { notModified: true as const, etag };
        }
      }
    }
    const [base, groups] = await Promise.all([getBase(profileId), listProxyGroups(profileId)]);
    return { notModified: false as const, base, groups };
  });

  if (result.notModified) {
    return new Response(null, {
      status: 304,
      headers: { ETag: result.etag, 'Cache-Control': 'private, no-cache' },
    });
  }

  const { base, groups } = result;
  if (!base) {
    throw ProblemDetailsError.notFound('Base config has not been initialized yet.');
  }
  return Response.json(
    {
      data: {
        content: base.content,
        anchors: base.anchors,
        // 响应里的 policies 是"规则可指向的全集"(托管策略组 + base 字面)；
        // 存库 meta 仍只记 base 字面快照，组的增删不需要重写 base。
        policies: mergePolicyUniverse(
          groups.map((g) => g.name),
          base.policies,
        ),
        etag: base.etag,
        updated_at: base.updated_at,
      },
    },
    {
      headers: {
        ETag: `W/"${base.etag}-v${version}"`,
        'Cache-Control': 'private, no-cache',
      },
    },
  );
});

export const PUT = withProblemDetails(async (request: Request) => {
  const { id: profileId } = await resolveScopeProfile(request);
  const rawBody = await request.json().catch(() => {
    throw ProblemDetailsError.badRequest('Request body must be valid JSON.');
  });
  const { content } = BaseUpdateRequestSchema.parse(rawBody);

  const ifMatch = request.headers.get('if-match');
  const expectedEtag = ifMatch
    ? ifMatch
        .replace(/^W\//, '')
        .replace(/^"|"$/g, '')
        .replace(/-v\d+$/, '')
    : null;

  const { parsedBase, validation } = await parseAndValidate(profileId, content);
  if (!validation.valid) {
    throw ProblemDetailsError.unprocessable(
      'Base config would orphan existing rules.',
      validation.orphans,
    );
  }

  const checked = await preflightProfileConfig(profileId, () => ({ baseContent: content }), {
    initializeBaseContent: content,
  });

  const meta: BaseMeta = {
    etag: computeEtag(content),
    anchors: parsedBase.anchors,
    policies: parsedBase.policies,
    updated_at: Math.floor(Date.now() / 1000),
  };

  const precondition: SetBasePrecondition =
    expectedEtag !== null
      ? { type: 'etag', etag: expectedEtag }
      : checked.baseExisted
        ? { type: 'none' }
        : { type: 'must-not-exist' };
  const result = await setBase(profileId, content, meta, precondition, checked.configVersion);
  if (!result.ok) {
    if (result.conflict === 'config-version') {
      throw ProblemDetailsError.preconditionFailed(
        '配置在保存前校验期间被其他写入修改,请刷新后重试。',
      );
    }
    if (result.conflict === 'exists') {
      throw ProblemDetailsError.preconditionFailed(
        'Base config was initialized by another writer. Refresh before saving again.',
      );
    }
    throw ProblemDetailsError.preconditionFailed(
      `Base config has been modified by another writer. Current ETag is ${result.currentEtag ?? '(none)'}.`,
    );
  }

  return Response.json(
    {
      data: {
        etag: meta.etag,
        anchors: meta.anchors,
        // 与 GET 同义：返回合并后的全集(validateBase 已做合并)。
        policies: validation.policies,
        updated_at: meta.updated_at,
      },
    },
    {
      status: 200,
      headers: { ETag: `"${meta.etag}"` },
    },
  );
});

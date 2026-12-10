import { weakEtagMatches } from '@/lib/http/etag';
import { withProblemDetails } from '@/lib/http/handler';
import { ProblemDetailsError } from '@/lib/http/problem';
import { runWithKnownConfigVersion } from '@/lib/redis/l1EntityCache';
import { getConfigVersion } from '@/lib/repos/configVersionRepo';
import { createDevice, listProfileDevices, publicDevice } from '@/lib/services/deviceService';
import { versionedRead } from '@/lib/services/versionedRead';
import { DeviceCreateSchema } from '@/schemas/device';

export const dynamic = 'force-dynamic';

type Ctx = RouteContext<'/api/v1/profiles/[id]/devices'>;

/**
 * 设备是 profile 的子资源，鉴权与 /api/v1/profiles 完全一致（admin 中间件）。
 * 列表返回完整 base_patch —— 管理界面要按键渲染差异卡片。补丁里的敏感值只在
 * **审计快照**里掩码，这里不掩：掩了用户就没法在设备详情页看到并修改自己写的值。
 */
export const GET = withProblemDetails(async (request: Request, ctx: Ctx) => {
  const { id } = await ctx.params;
  const ifNoneMatch = request?.headers.get('if-none-match') ?? null;
  const version = await getConfigVersion();
  const initialEtag = `W/"v${version}-devices-${id}"`;
  if (ifNoneMatch && weakEtagMatches(ifNoneMatch, initialEtag)) {
    return new Response(null, {
      status: 304,
      headers: { ETag: initialEtag, 'Cache-Control': 'private, no-cache' },
    });
  }
  const { data: initial, scope } = await runWithKnownConfigVersion(version, async () =>
    (await listProfileDevices(id)).map(publicDevice),
  );
  if (!scope.versionDrifted) {
    return Response.json(
      { data: initial, meta: { total: initial.length } },
      { headers: { ETag: initialEtag, 'Cache-Control': 'private, no-cache' } },
    );
  }
  const { data, configVersion } = await versionedRead(async () =>
    (await listProfileDevices(id)).map(publicDevice),
  );
  const etag = `W/"v${configVersion}-devices-${id}"`;
  return Response.json(
    { data, meta: { total: data.length } },
    { headers: { ETag: etag, 'Cache-Control': 'private, no-cache' } },
  );
});

export const POST = withProblemDetails(async (request: Request, ctx: Ctx) => {
  const { id } = await ctx.params;
  const raw = await request.json().catch(() => {
    throw ProblemDetailsError.badRequest('Request body must be valid JSON.');
  });
  const input = DeviceCreateSchema.parse(raw);
  const created = await createDevice(id, input);
  return Response.json(
    { data: publicDevice(created) },
    {
      status: 201,
      headers: { Location: `/api/v1/profiles/${id}/devices/${created.id}` },
    },
  );
});

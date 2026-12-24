import { atomicService } from '@/lib/repos/auditedMutation';
/**
 * 设备 CRUD 编排 —— 每一次写都是同一条流水线：
 *
 *   preflight（含该设备补丁对候选产物的校验）→ config:version CAS 提交 → 审计
 *
 * 三件事都不可省：preflight 是 AGENTS.md 的 save-time invariant（且设备校验就挂在
 * 它里面，见 configPreflight.assertDevicePatchesValid）；CAS 保证「校验过的那份
 * 候选」与「落库的那份状态」是同一代；审计里敏感键一律掩码。
 */

import { ConfigValidationError } from '@/lib/config/errors';
import { redactSensitive, touchesSensitiveKeys } from '@/lib/engine/devicePatch';
import { ProblemDetailsError } from '@/lib/http/problem';
import { recordEvent } from '@/lib/repos/auditRepo';
import {
  commitDeviceChanges,
  getDevice,
  listDevices,
  type DeviceChanges,
} from '@/lib/repos/devicesRepo';
import { getProfile, listProfiles } from '@/lib/repos/profilesRepo';
import type { AuditEventInput } from '@/lib/scenarios/_shared/types';
import { preflightProfileConfig } from '@/lib/services/configPreflight';
import { DeviceCreateSchema, TailscaleDeviceFeatureSchema, TailscaleDeviceFeatureUpdateSchema, TailscaleInstanceCreateSchema, TailscaleInstanceUpdateSchema, DeviceUpdateSchema, MAX_DEVICES_PER_PROFILE, MAX_TAILSCALE_INSTANCES_PER_DEVICE, publicDeviceFeatures, tailscaleOutputMode, tailscaleServiceRouteKey, type Device, type DeviceCreate, type PublicDeviceFeatures, type PublicTailscaleDeviceFeature, type TailscaleDeviceFeature, type TailscaleDeviceFeatureUpdate, type TailscaleInstanceCreate, type TailscaleInstanceUpdate, type DeviceUpdate } from '@/schemas/device';
import type { Profile } from '@/schemas/profile';

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

async function requireProfile(profileId: string): Promise<Profile> {
  const profile = await getProfile(profileId);
  if (!profile) throw ProblemDetailsError.notFound(`profile ${profileId} 不存在。`);
  return profile;
}

/** 一次设备变更的完整计划，全部从版本括号内的稳定快照推导。 */
interface DevicePlan<T> {
  /** 变更后的完整设备集 —— preflight 校验的就是它。 */
  devices: Device[];
  /** 要落库的写集，必须从上面那份 devices 派生。 */
  changes: DeviceChanges;
  /** 返回给调用方的结果（新建/修改后的记录等）。 */
  outcome: T;
}

/**
 * 设备写入的唯一通道：**在 preflight 的版本括号内**做计划，再 CAS 提交。
 *
 * 为什么计划必须在括号里：同名检查与 16 台上限如果基于括号外单独读的一份列表，
 * 两个并发的创建请求会各自读到「还没有这个名字 / 还只有 15 台」，各自算出一份合法
 * 候选，然后**都**通过 CAS —— 因为 CAS 只保证 config:version 没动，而先提交的那个
 * 会 INCR，后一个直接 412 重试……但重试若仍拿括号外的陈旧列表，就又算出同一份错误
 * 候选。把检查挪进 `preflightProfileConfig` 的候选构造回调，它拿到的是
 * version-bracketed 的稳定快照 `state.devices`，检查、候选、写集三者同源；
 * 412 之后调用方整体重跑本函数，计划连同快照一起重建。
 */
async function mutateDevices<T>(
  profileId: string,
  plan: (current: readonly Device[], profile: Readonly<Profile>) => DevicePlan<T>,
): Promise<T> {
  let planned: DevicePlan<T> | null = null;
  const checked = await preflightProfileConfig(profileId, (state) => {
    // 每次重跑都从这一刻的快照重新计划(preflight 内部若因快照不稳定而重读,
    // 这个回调也会拿到新的 state)。
    planned = plan(state.devices, state.profile);
    return { devices: planned.devices };
  });
  if (!planned) {
    // preflight 必然调用过回调;这里只是让类型收窄，同时防御未来的改动。
    throw ProblemDetailsError.preconditionFailed('设备变更计划未能生成,请重试。');
  }
  const settled: DevicePlan<T> = planned;

  const result = await commitDeviceChanges(profileId, settled.changes, checked.configVersion);
  if (!result.ok) {
    throw ProblemDetailsError.preconditionFailed(
      '配置在保存前校验期间被其他写入修改,请刷新后重试。',
    );
  }
  return settled.outcome;
}

/** 同名检查 —— 设备名进订阅 URL，同一 profile 内必须唯一。 */
function assertNameFree(devices: readonly Device[], name: string, exceptId?: string): void {
  if (devices.some((d) => d.name === name && d.id !== exceptId)) {
    throw ProblemDetailsError.conflict(`设备名称 "${name}" 在该配置文件下已存在。`);
  }
}

/**
 * 审计快照：敏感键掩码后的补丁。
 *
 * 掩码的代价是这份快照不能用来还原 —— 所以触到敏感键的变更显式标 `undoable:false`，
 * 与 tailscale `update-auth-key` 无 inverse 的既有决策同源：宁可不能撤销，也不能把
 * `***` 当真值写回配置。
 */
function auditSnapshot(device: Device | null): unknown {
  if (!device) return undefined;
  const tailscale = device.features.tailscale;
  const instances = device.features.tailscaleInstances ?? [];
  const snapshots: Record<string, unknown> = {};
  const snapshot = (feature: TailscaleDeviceFeature) => {
    const { authKey, ...safe } = feature;
    // Presence metadata is useful for a non-undoable secret-bearing event.
    // Do not add `hasAuthKey:false`: snapshots without a secret remain
    // schema-faithful and can safely power generic undo.
    return { ...safe, ...(authKey ? { hasAuthKey: true } : {}) };
  };
  let safeFeatures: unknown = {};
  if (tailscale) snapshots.tailscale = snapshot(tailscale);
  if (instances.length > 0) snapshots.tailscaleInstances = instances.map(snapshot);
  if (Object.keys(snapshots).length > 0) safeFeatures = snapshots;
  return {
    id: device.id,
    name: device.name,
    display_name: device.display_name,
    notes: device.notes,
    base_patch: redactSensitive(device.base_patch),
    // Feature storage uses typed camelCase fields (`authKey`), while the raw
    // YAML redactor primarily knows Mihomo's kebab-case keys (`auth-key`).
    // Use a schema-aware projection instead of relying on a generic key-name
    // heuristic, otherwise a later device PATCH/DELETE can leak a previously
    // stored Tailscale key into its audit snapshot.
    features: safeFeatures,
  };
}

function touchesDeviceSecrets(device: Device | null): boolean {
  return Boolean(
    device &&
    (touchesSensitiveKeys(device.base_patch) ||
      device.features?.tailscale?.authKey ||
      (device.features?.tailscaleInstances ?? []).some((instance) => instance.authKey)),
  );
}

export interface PublicDevice extends Omit<Device, 'features'> {
  features: PublicDeviceFeatures;
}

export function publicDevice(device: Device): PublicDevice {
  return { ...device, features: publicDeviceFeatures(device.features ?? {}) };
}

export async function listProfileDevices(profileId: string): Promise<Device[]> {
  await requireProfile(profileId);
  return listDevices(profileId);
}

export async function getProfileDevice(profileId: string, deviceId: string): Promise<Device> {
  await requireProfile(profileId);
  const device = await getDevice(profileId, deviceId);
  if (!device) throw ProblemDetailsError.notFound(`设备 ${deviceId} 不存在。`);
  return device;
}

async function createDeviceImpl(profileId: string, input: DeviceCreate): Promise<Device> {
  await requireProfile(profileId);
  const parsed = DeviceCreateSchema.parse(input);

  const device = await mutateDevices(profileId, (current) => {
    assertNameFree(current, parsed.name);
    if (current.length >= MAX_DEVICES_PER_PROFILE) {
      throw new ConfigValidationError({
        code: 'device_limit_exceeded',
        message: `每份配置文件最多 ${MAX_DEVICES_PER_PROFILE} 台设备（当前 ${current.length} 台）。`,
        section: 'devices',
        path: 'devices',
        resource: 'device',
      });
    }
    const ts = nowSeconds();
    const created: Device = {
      id: crypto.randomUUID(),
      name: parsed.name,
      ...(parsed.display_name !== undefined ? { display_name: parsed.display_name } : {}),
      ...(parsed.notes !== undefined ? { notes: parsed.notes } : {}),
      base_patch: parsed.base_patch,
      features: {},
      created_at: ts,
      updated_at: ts,
    };
    return {
      devices: [...current, created],
      changes: { writes: [created] },
      outcome: created,
    };
  });

  await recordEvent({
    op: 'device.create',
    actor: 'admin',
    target: { kind: 'device', id: device.id, name: device.name },
    after: auditSnapshot(device),
    profileId,
    undoable: !touchesDeviceSecrets(device),
  });
  return device;
}

async function patchDeviceImpl(
  profileId: string,
  deviceId: string,
  patch: DeviceUpdate,
): Promise<Device> {
  await requireProfile(profileId);
  const validated = DeviceUpdateSchema.parse(patch);

  let before: Device | null = null;
  const next = await mutateDevices(profileId, (current) => {
    const target = current.find((d) => d.id === deviceId);
    if (!target) throw ProblemDetailsError.notFound(`设备 ${deviceId} 不存在。`);
    if (validated.name && validated.name !== target.name) {
      assertNameFree(current, validated.name, deviceId);
    }

    const updated: Device = { ...target, updated_at: nowSeconds() };
    for (const [key, value] of Object.entries(validated)) {
      if (value === null) {
        delete (updated as Record<string, unknown>)[key];
      } else if (value !== undefined) {
        (updated as Record<string, unknown>)[key] = value;
      }
    }
    before = target;
    return {
      devices: current.map((d) => (d.id === deviceId ? updated : d)),
      changes: { writes: [updated] },
      outcome: updated,
    };
  });

  await recordEvent({
    op: 'device.update',
    actor: 'admin',
    target: { kind: 'device', id: next.id, name: next.name },
    before: auditSnapshot(before),
    after: auditSnapshot(next),
    profileId,
    undoable: !touchesDeviceSecrets(before) && !touchesDeviceSecrets(next),
  });
  return next;
}

/* ─── 撤销 ──────────────────────────────────────────────────────────── */

/** 审计快照 → 完整设备记录（快照不带时间戳，落库时现补）。 */
function deviceFromSnapshot(raw: unknown, now: number): Device {
  const snap = (raw ?? {}) as Partial<Device>;
  if (typeof snap.id !== 'string' || typeof snap.name !== 'string') {
    throw ProblemDetailsError.unprocessable('审计快照缺少设备 id 或名称,无法撤销。');
  }
  return {
    id: snap.id,
    name: snap.name,
    ...(snap.display_name !== undefined ? { display_name: snap.display_name } : {}),
    ...(snap.notes !== undefined ? { notes: snap.notes } : {}),
    base_patch: snap.base_patch ?? {},
    features: snap.features ?? {},
    created_at: snap.created_at ?? now,
    updated_at: now,
  };
}

/**
 * 撤销一条设备事件。走的仍是 {@link mutateDevices} —— 同一条 preflight + CAS 通道，
 * 撤销不是特权路径：把配置改回去同样可能与**当下**的共享层冲突（比如期间 base 变了），
 * 那就该照样被拦下。
 *
 * 快照保真是前提：只有 `undoable !== false`（即补丁不含敏感键）的事件会走到这里，
 * 掩码过的快照永远不会被当作真值写回去 —— 与 tailscale `update-auth-key` 无 inverse
 * 的既有决策同源。
 */
export async function undoDeviceEvent(
  profileId: string,
  event: { op: string; before?: unknown; after?: unknown },
): Promise<{ data: unknown; events: AuditEventInput[] }> {
  await requireProfile(profileId);
  const action = event.op.slice(event.op.lastIndexOf('.') + 1);
  const now = nowSeconds();

  if (action === 'create') {
    // 建 → 删。
    const created = deviceFromSnapshot(event.after, now);
    const removed = await mutateDevices(profileId, (current) => {
      const target = current.find((d) => d.id === created.id);
      if (!target) {
        throw ProblemDetailsError.conflict(`设备 ${created.id} 已不存在,无需撤销。`);
      }
      return {
        devices: current.filter((d) => d.id !== created.id),
        changes: { deletes: [created.id] },
        outcome: target,
      };
    });
    return {
      data: null,
      events: [
        {
          action: 'delete',
          target: { kind: 'device', id: removed.id, name: removed.name },
          before: auditSnapshot(removed),
        },
      ],
    };
  }

  if (action === 'update') {
    // 改 → 恢复前一份快照。
    const previous = deviceFromSnapshot(event.before, now);
    const { current, reverted } = await mutateDevices(profileId, (devices) => {
      const target = devices.find((d) => d.id === previous.id);
      if (!target) {
        throw ProblemDetailsError.conflict(`设备 ${previous.id} 已不存在,无法回退。`);
      }
      assertNameFree(devices, previous.name, previous.id);
      return {
        devices: devices.map((d) => (d.id === previous.id ? previous : d)),
        changes: { writes: [previous] },
        outcome: { current: target, reverted: previous },
      };
    });
    return {
      data: reverted,
      events: [
        {
          action: 'update',
          target: { kind: 'device', id: reverted.id, name: reverted.name },
          before: auditSnapshot(current),
          after: auditSnapshot(reverted),
        },
      ],
    };
  }

  if (action === 'delete') {
    // 删 → 按原 id 重建（id 保持不变，历史里的引用与设备详情页链接才对得上）。
    const restored = deviceFromSnapshot(event.before, now);
    await mutateDevices(profileId, (current) => {
      if (current.some((d) => d.id === restored.id)) {
        throw ProblemDetailsError.conflict(`设备 ${restored.id} 已存在,无需恢复。`);
      }
      assertNameFree(current, restored.name);
      if (current.length >= MAX_DEVICES_PER_PROFILE) {
        throw new ConfigValidationError({
          code: 'device_limit_exceeded',
          message: `每份配置文件最多 ${MAX_DEVICES_PER_PROFILE} 台设备,无法恢复。`,
          section: 'devices',
          path: 'devices',
          resource: 'device',
        });
      }
      return {
        devices: [...current, restored],
        changes: { writes: [restored] },
        outcome: restored,
      };
    });
    return {
      data: restored,
      events: [
        {
          action: 'create',
          target: { kind: 'device', id: restored.id, name: restored.name },
          after: auditSnapshot(restored),
        },
      ],
    };
  }

  throw ProblemDetailsError.unprocessable(`设备操作 "${action}" 没有注册撤销路径。`);
}

async function deleteDeviceImpl(profileId: string, deviceId: string): Promise<boolean> {
  await requireProfile(profileId);
  // 「不存在」是 no-op 而不是错误,所以先廉价探一次;真正的存在性判定仍在括号内
  // 重做一遍(下面的 plan),这次只是为了在明显不存在时不白跑一整轮 preflight。
  if (!(await getDevice(profileId, deviceId))) return false;

  let removed: Device | null = null;
  const ok = await mutateDevices(profileId, (current) => {
    const target = current.find((d) => d.id === deviceId);
    if (!target) {
      // 括号内发现已被别人删掉 —— 结果与我们想要的一致,不写不报错。
      return { devices: [...current], changes: {}, outcome: false };
    }
    removed = target;
    return {
      devices: current.filter((d) => d.id !== deviceId),
      changes: { deletes: [deviceId] },
      outcome: true,
    };
  });
  if (!ok || !removed) return false;
  const deleted: Device = removed;

  await recordEvent({
    op: 'device.delete',
    actor: 'admin',
    target: { kind: 'device', id: deleted.id, name: deleted.name },
    before: auditSnapshot(deleted),
    profileId,
    undoable: !touchesDeviceSecrets(deleted),
  });
  return true;
}

/* ─── 设备级 Tailscale ─────────────────────────────────────────────── */

/**
 * 一台设备可以同时挂多个互相独立的内嵌 Tailscale。
 *
 * 存储形状刻意分成两块：
 *   - `features.tailscale` —— **原槽位**。旧 API / 旧 MCP 工具永远只操作它，
 *     它的默认节点名、策略组名、状态目录、CIDR 行为全部保持不变；
 *   - `features.tailscaleInstances` —— 附加实例，每条带服务端生成的不可变 id。
 *
 * 附加实例只能配置**精确服务**（目标 IP + 端口），原槽位可以在 CIDR 模式与
 * 服务模式之间显式切换；两者互斥，清空服务列表不会隐式退回整个 /10。
 * 两个槽位共用同一条写入通道（版本括号内的候选 → preflight → CAS → 审计），
 * 因此「冲突检查」和「落库的那份状态」永远是同一代。
 */

export interface TailscaleFeatureResult {
  feature: PublicTailscaleDeviceFeature | null;
  warnings: string[];
}

export interface TailscaleInstancesResult {
  instances: PublicTailscaleDeviceFeature[];
  warnings: string[];
}

export interface TailscaleInstanceResult {
  instance: PublicTailscaleDeviceFeature;
  warnings: string[];
}

const AUDIT_WARNING = '配置已保存，但审计记录写入失败；请检查审计存储。';

function publicTailscale(
  feature: TailscaleDeviceFeature | undefined,
): PublicTailscaleDeviceFeature | null {
  return publicDeviceFeatures({ tailscale: feature }).tailscale ?? null;
}

function publicInstance(feature: TailscaleDeviceFeature): PublicTailscaleDeviceFeature {
  return publicDeviceFeatures({ tailscaleInstances: [feature] }).tailscaleInstances![0];
}

function sameTailnetIdentity(
  a: Pick<TailscaleDeviceFeature, 'hostname' | 'controlUrl'>,
  b: Pick<TailscaleDeviceFeature, 'hostname' | 'controlUrl'>,
): boolean {
  return (
    a.hostname.toLowerCase() === b.hostname.toLowerCase() &&
    canonicalControlUrl(a.controlUrl) === canonicalControlUrl(b.controlUrl)
  );
}

function canonicalControlUrl(value: string | undefined): string {
  const parsed = new URL(value ?? 'https://controlplane.tailscale.com');
  const path = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.protocol}//${parsed.host.toLowerCase()}${path}`;
}

function isServiceMode(feature: TailscaleDeviceFeature): boolean {
  return feature.routeMode === 'service' || (feature.serviceRoutes ?? []).length > 0;
}

/** Human label for one instance in conflict messages. */
function instanceLabel(feature: TailscaleDeviceFeature, legacy: boolean): string {
  return legacy ? `原实例「${feature.hostname}」` : `实例「${feature.hostname}」`;
}

/**
 * Reject a candidate that makes two instances of the *same device* claim one
 * destination. Equivalent IP spellings compare equal, so `2001:DB8::1` and
 * `2001:db8:0:0:0:0:0:1` cannot target different instances on one port.
 *
 * Runs inside the version-bracketed plan, so two concurrent writers cannot
 * each validate against a stale instance list.
 */
function assertServiceRoutesDistinct(
  entries: ReadonlyArray<{ feature: TailscaleDeviceFeature; legacy: boolean }>,
  deviceName: string,
): void {
  const owners = new Map<string, string>();
  entries.forEach(({ feature, legacy }) => {
    if (!isServiceMode(feature)) return;
    const owner = instanceLabel(feature, legacy);
    for (const route of feature.serviceRoutes ?? []) {
      const key = tailscaleServiceRouteKey(route);
      const existing = owners.get(key);
      if (existing !== undefined) {
        throw ProblemDetailsError.conflict(
          `设备「${deviceName}」上的 Tailscale ${owner}与${existing}都配置了目标 ${route.ip}:${route.port}；每对「目标 IP + 端口」只能属于一个实例，请先改掉冲突的那一条。`,
        );
      }
      owners.set(key, owner);
    }
  });
}

/** Two embedded nodes on one device must not share a tailnet identity either. */
function assertInstancesDistinctIdentities(
  entries: ReadonlyArray<{ feature: TailscaleDeviceFeature; legacy: boolean }>,
  deviceName: string,
): void {
  const seen = new Set<string>();
  entries.forEach(({ feature }) => {
    const key = `${feature.hostname.toLowerCase()}@${canonicalControlUrl(feature.controlUrl)}`;
    if (seen.has(key)) {
      throw ProblemDetailsError.conflict(
        `设备「${deviceName}」上写了两次相同的 control-url + hostname（${instanceLabel(feature, false)}），请为每个 Tailscale 实例设置独立 hostname。`,
      );
    }
    seen.add(key);
  });
}

/**
 * One tailnet identity belongs to one embedded node across the whole profile.
 *
 * The legacy slot keeps its historical check; additional instances of other
 * devices are included too, because they are just as capable of colliding.
 */
function assertTailnetIdentityFree(
  current: readonly Device[],
  deviceId: string,
  feature: TailscaleDeviceFeature,
): void {
  const duplicate = current.find(
    (device) =>
      device.id !== deviceId &&
      [device.features?.tailscale, ...(device.features?.tailscaleInstances ?? [])].some(
        (candidate) => candidate && sameTailnetIdentity(feature, candidate),
      ),
  );
  if (duplicate) {
    throw ProblemDetailsError.conflict(
      `设备「${duplicate.name}」已经使用相同的 control-url + hostname，请为每台设备设置独立 hostname。`,
    );
  }
}

function deviceInstances(device: Device): TailscaleDeviceFeature[] {
  return device.features?.tailscaleInstances ?? [];
}

async function crossProfileWarnings(
  profileId: string,
  deviceId: string,
  features: readonly (TailscaleDeviceFeature | undefined)[],
): Promise<string[]> {
  const present = features.filter((feature): feature is TailscaleDeviceFeature => !!feature);
  if (present.length === 0) return [];
  try {
    const profiles = await listProfiles();
    const candidates = profiles.filter(
      (profile) => profile.id !== profileId && profile.kind !== 'template',
    );
    const deviceLists = await Promise.all(candidates.map((profile) => listDevices(profile.id)));
    const collisions: string[] = [];
    candidates.forEach((profile, index) => {
      for (const device of deviceLists[index]) {
        if (device.id === deviceId) continue;
        const others = [device.features.tailscale, ...deviceInstances(device)].filter(
          (feature): feature is TailscaleDeviceFeature => !!feature,
        );
        for (const feature of present) {
          if (others.some((other) => sameTailnetIdentity(feature, other))) {
            collisions.push(`${profile.name}/${device.name}`);
          }
        }
      }
    });
    return collisions.length === 0
      ? []
      : [
          `另有设备使用相同 control-url + hostname：${[...new Set(collisions)].join('、')}。如果它们属于同一 tailnet，请改 hostname。`,
        ];
  } catch {
    // 跨 profile 检查只是建议，不能让一次已经通过 preflight + CAS 的保存
    // 因后置读取暂时失败而向客户端谎报“保存失败”。
    return ['已保存；跨配置文件的 hostname 冲突检查暂时不可用，请稍后刷新确认。'];
  }
}

async function tailscaleWarnings(
  profileId: string,
  deviceId: string,
  features: readonly (TailscaleDeviceFeature | undefined)[],
  auditWarning: string | null = null,
): Promise<string[]> {
  return [
    ...(auditWarning ? [auditWarning] : []),
    ...(await crossProfileWarnings(profileId, deviceId, features)),
  ];
}

export async function getDeviceTailscaleFeature(
  profileId: string,
  deviceId: string,
): Promise<TailscaleFeatureResult> {
  const device = await getProfileDevice(profileId, deviceId);
  return {
    feature: publicTailscale(device.features.tailscale),
    warnings: await crossProfileWarnings(profileId, deviceId, [device.features.tailscale]),
  };
}

/** Additional instances only — the legacy slot always stays in its own entry. */
/**
 * Resolve the routing mode of a legacy PUT.
 *
 * Omitted `serviceRoutes` **preserves** what is stored (so an old caller that
 * never heard of service routing cannot accidentally wipe an administrator's
 * service allowlist). `null` is the explicit switch back to CIDR mode. A list
 * switches to service mode and must be non-empty.
 */
function resolveLegacyRouting(
  submitted: TailscaleDeviceFeatureUpdate,
  existing: TailscaleDeviceFeature | undefined,
): Pick<TailscaleDeviceFeature, 'routeMode' | 'serviceRoutes'> {
  if (submitted.serviceRoutes === undefined) {
    return {
      ...(existing?.routeMode ? { routeMode: existing.routeMode } : {}),
      ...(existing?.serviceRoutes ? { serviceRoutes: existing.serviceRoutes } : {}),
    };
  }
  if (submitted.serviceRoutes === null) {
    // Explicit switch back to CIDR mode: drop the service list entirely so the
    // broad tailnet route is what the administrator asked for, not a leftover.
    return { routeMode: 'cidr' };
  }
  return { routeMode: 'service', serviceRoutes: submitted.serviceRoutes };
}

async function listDeviceTailscaleInstancesImpl(
  profileId: string,
  deviceId: string,
): Promise<TailscaleInstancesResult> {
  const device = await getProfileDevice(profileId, deviceId);
  return {
    instances: deviceInstances(device).map(publicInstance),
    warnings: await crossProfileWarnings(profileId, deviceId, deviceInstances(device)),
  };
}

async function putDeviceTailscaleFeatureImpl(
  profileId: string,
  deviceId: string,
  input: TailscaleDeviceFeatureUpdate,
): Promise<{
  feature: PublicTailscaleDeviceFeature | null;
  savedFeature: TailscaleDeviceFeature | undefined;
  warnings: string[];
}> {
  await requireProfile(profileId);
  const parsed = TailscaleDeviceFeatureUpdateSchema.parse(input);

  let beforeFeature: TailscaleDeviceFeature | undefined;
  const updated = await mutateDevices(profileId, (current, stableProfile) => {
    const target = current.find((d) => d.id === deviceId);
    if (!target) throw ProblemDetailsError.notFound(`设备 ${deviceId} 不存在。`);
    if (stableProfile.kind === 'template') {
      throw ProblemDetailsError.unprocessable(
        '模版不保存 Tailscale 设备身份；请从模版新建普通配置后，在具体设备上启用。',
      );
    }
    const existing = target.features?.tailscale;
    // Routing is resolved separately below: an omitted list must preserve what
    // is stored, so it can never be spread straight into the new record.
    const {
      authKey: submittedAuthKey,
      serviceRoutes: submittedRoutes,
      outputMode: submittedOutputMode,
      ...featureFields
    } = parsed;
    void submittedRoutes;
    const outputMode = submittedOutputMode ?? existing?.outputMode;
    const authKey =
      submittedAuthKey === undefined
        ? existing?.authKey
        : submittedAuthKey === null
          ? undefined
          : submittedAuthKey;
    const feature = TailscaleDeviceFeatureSchema.parse({
      ...featureFields,
      ...(outputMode ? { outputMode } : {}),
      ...resolveLegacyRouting(parsed, existing),
      ...(authKey ? { authKey } : {}),
    });
    const instances = deviceInstances(target);
    if (tailscaleOutputMode(feature) === 'flclash-mesh' && instances.length > 0) {
      throw ProblemDetailsError.conflict(
        `设备「${target.name}」已存在附加 Tailscale 实例，无法切换到 FlClash Mesh 模式；请先删除附加实例。`,
      );
    }
    assertTailnetIdentityFree(current, deviceId, feature);

    const entries = [
      { feature, legacy: true },
      ...instances.map((instance) => ({ feature: instance, legacy: false })),
    ];
    assertInstancesDistinctIdentities(entries, target.name);
    assertServiceRoutesDistinct(entries, target.name);

    beforeFeature = target.features?.tailscale;
    const next: Device = {
      ...target,
      features: { ...(target.features ?? {}), tailscale: feature },
      updated_at: nowSeconds(),
    };
    return {
      devices: current.map((device) => (device.id === deviceId ? next : device)),
      changes: { writes: [next] },
      outcome: next,
    };
  });

  let auditWarning: string | null = null;
  try {
    await recordEvent({
      op: 'device.tailscale.update',
      actor: 'admin',
      target: { kind: 'device', id: updated.id, name: updated.name },
      before: publicTailscale(beforeFeature),
      after: publicTailscale(updated.features.tailscale),
      profileId,
      undoable: false,
    });
  } catch {
    // CAS 已提交。不能把审计旁路故障谎报成保存失败，否则客户端重试会重复写入。
    auditWarning = AUDIT_WARNING;
  }
  return {
    feature: publicTailscale(updated.features.tailscale),
    savedFeature: updated.features.tailscale,
    warnings: auditWarning ? [auditWarning] : [],
  };
}

/**
 * Remove the legacy slot only.
 *
 * Additional instances stay exactly where they are: nothing is promoted into
 * the legacy slot, so legacy HTTP / MCP callers never silently start operating
 * a different tailnet. A removal that breaks a named group reference is
 * rejected by the shared device preflight below.
 */
async function deleteDeviceTailscaleFeatureImpl(
  profileId: string,
  deviceId: string,
): Promise<TailscaleFeatureResult | null> {
  await requireProfile(profileId);
  let before: Device | null = null;
  const changed = await mutateDevices(profileId, (current) => {
    const target = current.find((d) => d.id === deviceId);
    if (!target) throw ProblemDetailsError.notFound(`设备 ${deviceId} 不存在。`);
    if (!target.features?.tailscale) {
      return { devices: [...current], changes: {}, outcome: false };
    }
    before = target;
    const features = { ...(target.features ?? {}) };
    delete features.tailscale;
    const next: Device = { ...target, features, updated_at: nowSeconds() };
    return {
      devices: current.map((device) => (device.id === deviceId ? next : device)),
      changes: { writes: [next] },
      outcome: true,
    };
  });
  if (!changed || !before) return null;
  const previous: Device = before;
  let auditWarning: string | null = null;
  try {
    await recordEvent({
      op: 'device.tailscale.delete',
      actor: 'admin',
      target: { kind: 'device', id: previous.id, name: previous.name },
      before: publicTailscale(previous.features.tailscale),
      profileId,
      undoable: false,
    });
  } catch {
    auditWarning = AUDIT_WARNING;
  }
  return {
    feature: null,
    warnings: await tailscaleWarnings(profileId, deviceId, [], auditWarning),
  };
}

async function createDeviceTailscaleInstanceImpl(
  profileId: string,
  deviceId: string,
  input: TailscaleInstanceCreate,
): Promise<{
  instance: PublicTailscaleDeviceFeature;
  savedFeature: TailscaleDeviceFeature;
  warnings: string[];
}> {
  await requireProfile(profileId);
  const parsed = TailscaleInstanceCreateSchema.parse(input);

  const updated = await mutateDevices(profileId, (current, stableProfile) => {
    const target = current.find((d) => d.id === deviceId);
    if (!target) throw ProblemDetailsError.notFound(`设备 ${deviceId} 不存在。`);
    if (stableProfile.kind === 'template') {
      throw ProblemDetailsError.unprocessable(
        '模版不保存 Tailscale 设备身份；请从模版新建普通配置后，再在具体设备上添加实例。',
      );
    }
    if (
      target.features?.tailscale &&
      tailscaleOutputMode(target.features.tailscale) === 'flclash-mesh'
    ) {
      throw ProblemDetailsError.conflict(
        `设备「${target.name}」的 Tailscale 当前为 FlClash Mesh 模式，仅支持单个顶层 mesh.tailscale，不能再新增附加实例。`,
      );
    }
    const instances = deviceInstances(target);
    if (
      (target.features?.tailscale ? 1 : 0) + instances.length >=
      MAX_TAILSCALE_INSTANCES_PER_DEVICE
    ) {
      throw ProblemDetailsError.conflict(
        `设备「${target.name}」的 Tailscale 实例已达上限 ${MAX_TAILSCALE_INSTANCES_PER_DEVICE} 个。`,
      );
    }
    const { authKey, ...featureFields } = parsed;
    const feature = TailscaleDeviceFeatureSchema.parse({
      ...featureFields,
      id: crypto.randomUUID(),
      routeMode: 'service',
      ...(authKey ? { authKey } : {}),
    });

    const entries = [
      ...(target.features?.tailscale ? [{ feature: target.features.tailscale, legacy: true }] : []),
      ...instances.map((instance) => ({ feature: instance, legacy: false })),
      { feature, legacy: false },
    ];
    assertTailnetIdentityFree(current, deviceId, feature);
    assertInstancesDistinctIdentities(entries, target.name);
    assertServiceRoutesDistinct(entries, target.name);

    const next: Device = {
      ...target,
      features: { ...(target.features ?? {}), tailscaleInstances: [...instances, feature] },
      updated_at: nowSeconds(),
    };
    return {
      devices: current.map((device) => (device.id === deviceId ? next : device)),
      changes: { writes: [next] },
      outcome: next,
    };
  });

  const created = deviceInstances(updated).at(-1)!;
  let auditWarning: string | null = null;
  try {
    await recordEvent({
      op: 'device.tailscale.instance.create',
      actor: 'admin',
      target: { kind: 'device', id: updated.id, name: updated.name },
      after: publicInstance(created),
      profileId,
      undoable: false,
    });
  } catch {
    auditWarning = AUDIT_WARNING;
  }
  return {
    instance: publicInstance(created),
    savedFeature: created,
    warnings: auditWarning ? [auditWarning] : [],
  };
}

/**
 * Update exactly one additional instance.
 *
 * `id` is immutable and never derived from the hostname, so editing the
 * hostname cannot move the stable default state directory or reassign another
 * instance's credentials. Omitted `serviceRoutes` / `authKey` are preserved.
 */
async function putDeviceTailscaleInstanceImpl(
  profileId: string,
  deviceId: string,
  instanceId: string,
  input: TailscaleInstanceUpdate,
): Promise<{
  instance: PublicTailscaleDeviceFeature;
  savedFeature: TailscaleDeviceFeature;
  warnings: string[];
}> {
  await requireProfile(profileId);
  const parsed = TailscaleInstanceUpdateSchema.parse(input);

  const updated = await mutateDevices(profileId, (current, stableProfile) => {
    const target = current.find((d) => d.id === deviceId);
    if (!target) throw ProblemDetailsError.notFound(`设备 ${deviceId} 不存在。`);
    if (stableProfile.kind === 'template') {
      throw ProblemDetailsError.unprocessable('模版不保存 Tailscale 设备身份。');
    }
    const instances = deviceInstances(target);
    const index = instances.findIndex((instance) => instance.id === instanceId);
    if (index < 0) {
      throw ProblemDetailsError.notFound(`设备「${target.name}」没有实例 ${instanceId}。`);
    }
    const existing = instances[index];
    const { authKey: submittedAuthKey, serviceRoutes: submittedRoutes, ...featureFields } = parsed;
    const authKey =
      submittedAuthKey === undefined
        ? existing.authKey
        : submittedAuthKey === null
          ? undefined
          : submittedAuthKey;
    const feature = TailscaleDeviceFeatureSchema.parse({
      ...existing,
      ...featureFields,
      id: existing.id,
      routeMode: 'service',
      serviceRoutes: submittedRoutes ?? existing.serviceRoutes,
      ...(authKey ? { authKey } : {}),
    });

    const replaced = instances.map((instance, position) =>
      position === index ? feature : instance,
    );
    const entries = [
      ...(target.features?.tailscale ? [{ feature: target.features.tailscale, legacy: true }] : []),
      ...replaced.map((instance) => ({ feature: instance, legacy: false })),
    ];
    assertTailnetIdentityFree(current, deviceId, feature);
    assertInstancesDistinctIdentities(entries, target.name);
    assertServiceRoutesDistinct(entries, target.name);

    const next: Device = {
      ...target,
      features: { ...(target.features ?? {}), tailscaleInstances: replaced },
      updated_at: nowSeconds(),
    };
    return {
      devices: current.map((device) => (device.id === deviceId ? next : device)),
      changes: { writes: [next] },
      outcome: next,
    };
  });

  const saved = deviceInstances(updated).find((instance) => instance.id === instanceId)!;
  let auditWarning: string | null = null;
  try {
    await recordEvent({
      op: 'device.tailscale.instance.update',
      actor: 'admin',
      target: { kind: 'device', id: updated.id, name: updated.name },
      after: publicInstance(saved),
      profileId,
      undoable: false,
    });
  } catch {
    auditWarning = AUDIT_WARNING;
  }
  return {
    instance: publicInstance(saved),
    savedFeature: saved,
    warnings: auditWarning ? [auditWarning] : [],
  };
}

async function deleteDeviceTailscaleInstanceImpl(
  profileId: string,
  deviceId: string,
  instanceId: string,
): Promise<{ deleted: boolean; warnings: string[] }> {
  await requireProfile(profileId);
  let removed: TailscaleDeviceFeature | null = null;
  const changed = await mutateDevices(profileId, (current) => {
    const target = current.find((d) => d.id === deviceId);
    if (!target) throw ProblemDetailsError.notFound(`设备 ${deviceId} 不存在。`);
    const instances = deviceInstances(target);
    const index = instances.findIndex((instance) => instance.id === instanceId);
    if (index < 0) {
      throw ProblemDetailsError.notFound(`设备「${target.name}」没有实例 ${instanceId}。`);
    }
    removed = instances[index];
    const remaining = instances.filter((instance) => instance.id !== instanceId);
    const features = { ...(target.features ?? {}) };
    if (remaining.length > 0) features.tailscaleInstances = remaining;
    else delete features.tailscaleInstances;
    const next: Device = { ...target, features, updated_at: nowSeconds() };
    return {
      devices: current.map((device) => (device.id === deviceId ? next : device)),
      changes: { writes: [next] },
      outcome: next,
    };
  });

  if (!removed) return { deleted: false, warnings: [] };
  const deleted: TailscaleDeviceFeature = removed;
  let auditWarning: string | null = null;
  try {
    await recordEvent({
      op: 'device.tailscale.instance.delete',
      actor: 'admin',
      target: { kind: 'device', id: changed.id, name: changed.name },
      before: publicInstance(deleted),
      profileId,
      undoable: false,
    });
  } catch {
    auditWarning = AUDIT_WARNING;
  }
  return { deleted: true, warnings: auditWarning ? [auditWarning] : [] };
}

export const createDevice = atomicService(createDeviceImpl);

export const patchDevice = atomicService(patchDeviceImpl);

export const deleteDevice = atomicService(deleteDeviceImpl);

const putDeviceTailscaleFeatureCommit = atomicService(putDeviceTailscaleFeatureImpl);
export async function putDeviceTailscaleFeature(
  profileId: string,
  deviceId: string,
  input: TailscaleDeviceFeatureUpdate,
): Promise<TailscaleFeatureResult> {
  const committed = await putDeviceTailscaleFeatureCommit(profileId, deviceId, input);
  return {
    feature: committed.feature,
    warnings: [
      ...committed.warnings,
      ...(await crossProfileWarnings(profileId, deviceId, [committed.savedFeature])),
    ],
  };
}

export const deleteDeviceTailscaleFeature = atomicService(deleteDeviceTailscaleFeatureImpl);

export const listDeviceTailscaleInstances = listDeviceTailscaleInstancesImpl;

const createDeviceTailscaleInstanceCommit = atomicService(createDeviceTailscaleInstanceImpl);
export async function createDeviceTailscaleInstance(
  profileId: string,
  deviceId: string,
  input: TailscaleInstanceCreate,
): Promise<TailscaleInstanceResult> {
  const committed = await createDeviceTailscaleInstanceCommit(profileId, deviceId, input);
  return {
    instance: committed.instance,
    warnings: [
      ...committed.warnings,
      ...(await crossProfileWarnings(profileId, deviceId, [committed.savedFeature])),
    ],
  };
}

const putDeviceTailscaleInstanceCommit = atomicService(putDeviceTailscaleInstanceImpl);
export async function putDeviceTailscaleInstance(
  profileId: string,
  deviceId: string,
  instanceId: string,
  input: TailscaleInstanceUpdate,
): Promise<TailscaleInstanceResult> {
  const committed = await putDeviceTailscaleInstanceCommit(profileId, deviceId, instanceId, input);
  return {
    instance: committed.instance,
    warnings: [
      ...committed.warnings,
      ...(await crossProfileWarnings(profileId, deviceId, [committed.savedFeature])),
    ],
  };
}

export const deleteDeviceTailscaleInstance = atomicService(deleteDeviceTailscaleInstanceImpl);

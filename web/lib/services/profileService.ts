import { ProblemDetailsError } from '@/lib/http/problem';
import { getBase, type BaseMeta } from '@/lib/repos/baseRepo';
import { collectionExists } from '@/lib/repos/collectionsRepo';
import { getConfigVersion } from '@/lib/repos/configVersionRepo';
import { listDevices } from '@/lib/repos/devicesRepo';
import {
  commitProfileCreate,
  commitProfileDelete,
  commitProfilePatch,
  getProfile,
  getProfileByName,
  listProfiles,
} from '@/lib/repos/profilesRepo';
import { listProxyGroups } from '@/lib/repos/proxyGroupsRepo';
import { invalidateResolvedSnapshot } from '@/lib/repos/resolvedRepo';
import { listRules } from '@/lib/repos/rulesRepo';
import { subscriptionExists } from '@/lib/repos/subscriptionsRepo';
import { createTaxonomyStore } from '@/lib/scenarios/_shared/GroupTaxonomy';
import type { GroupTag } from '@/lib/scenarios/_shared/types';
import type { Device } from '@/schemas/device';
import {
  DEFAULT_PROFILE_NAME,
  ProfileCreateSchema,
  ProfileUpdateSchema,
  type Profile,
  type ProfileCreate,
  type ProfileSource,
  type ProfileUpdate,
} from '@/schemas/profile';
import type { ProxyGroup } from '@/schemas/proxyGroup';
import type { Rule } from '@/schemas/rule';

const PATCH_CAS_ATTEMPTS = 3;

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/** Fire-and-forget snapshot invalidation. See subscriptionService for rationale. */
function invalidateSnapshot(): void {
  invalidateResolvedSnapshot().catch(() => undefined);
}

export function generateProfileId(): string {
  return crypto.randomUUID();
}

function sourceMissingError(source: ProfileSource): ProblemDetailsError {
  if (source.type === 'subscription') {
    return ProblemDetailsError.unprocessable(`绑定的订阅源不存在: ${source.id}`);
  }
  if (source.type === 'collection') {
    return ProblemDetailsError.unprocessable(`绑定的聚合订阅不存在: ${source.id}`);
  }
  return ProblemDetailsError.unprocessable('绑定的来源不存在。');
}

/**
 * Confirm a `source` binding points at something that exists using a lightweight
 * HEXISTS check (never downloads full subscription/collection payloads).
 * The atomic Lua commit re-verifies HEXISTS to prevent TOCTOU races.
 */
async function assertSourceValid(source: ProfileSource | undefined): Promise<void> {
  if (!source || source.type === 'none') return;
  if (source.type === 'subscription') {
    if (!(await subscriptionExists(source.id))) {
      throw sourceMissingError(source);
    }
    return;
  }
  // collection
  if (!(await collectionExists(source.id))) {
    throw sourceMissingError(source);
  }
}

interface ClonedProfilePayload {
  base: { content: string; meta: BaseMeta } | null;
  proxyGroups: ProxyGroup[];
  rules: Rule[];
  taxonomy: Record<string, GroupTag>;
  devices: Device[];
}

/**
 * Read a source profile's owned config (base [+ proxy-groups + rules + taxonomy + devices])
 * in parallel and assign fresh IDs/timestamps ready for a single atomic Lua commit.
 * Proxy-groups, rules, and devices get NEW ids while preserving names/ranks/references
 * verbatim; device-level feature instances are cleared to avoid tailnet/key collisions.
 * `includeGroupsRules:false` copies only the base skeleton (the "blank" path).
 */
async function prepareCloneProfilePayload(
  srcId: string,
  includeGroupsRules: boolean,
  now: number,
): Promise<ClonedProfilePayload> {
  if (!includeGroupsRules) {
    const srcBase = await getBase(srcId);
    return {
      base: srcBase
        ? {
            content: srcBase.content,
            meta: {
              etag: srcBase.etag,
              anchors: srcBase.anchors,
              policies: srcBase.policies,
              updated_at: now,
            },
          }
        : null,
      proxyGroups: [],
      rules: [],
      taxonomy: {},
      devices: [],
    };
  }

  const [srcBase, groups, rules, srcTax, devices] = await Promise.all([
    getBase(srcId),
    listProxyGroups(srcId),
    listRules(srcId),
    createTaxonomyStore(srcId).all(),
    listDevices(srcId),
  ]);

  const base = srcBase
    ? {
        content: srcBase.content,
        meta: {
          etag: srcBase.etag,
          anchors: srcBase.anchors,
          policies: srcBase.policies,
          updated_at: now,
        },
      }
    : null;

  const clonedGroups: ProxyGroup[] = groups.map((g) => ({
    ...g,
    id: crypto.randomUUID(),
    created_at: now,
    updated_at: now,
  }));

  const clonedRules: Rule[] = rules.map((r) => ({
    ...r,
    id: crypto.randomUUID(),
    updated_at: now,
  }));

  const clonedDevices: Device[] = devices.map((d) => ({
    ...d,
    id: crypto.randomUUID(),
    features: {},
    created_at: now,
    updated_at: now,
  }));

  return {
    base,
    proxyGroups: clonedGroups,
    rules: clonedRules,
    taxonomy: srcTax,
    devices: clonedDevices,
  };
}

export async function createProfile(input: ProfileCreate): Promise<Profile> {
  const parsed = ProfileCreateSchema.parse(input);
  await assertSourceValid(parsed.source);

  // Resolve the clone source BEFORE committing so a bad copy_from fails cleanly.
  // copy_from set → full clone of that profile; omitted → fresh skeleton from
  // `default` (base only, no groups/rules).
  const { copy_from, ...profileFields } = parsed;
  let srcId: string | null = null;
  let includeGroupsRules = false;
  if (copy_from) {
    const src = await getProfile(copy_from);
    if (!src) throw ProblemDetailsError.unprocessable(`复制来源配置文件不存在: ${copy_from}`);
    srcId = src.id;
    includeGroupsRules = true;
  } else {
    const fallback = await getProfileByName(DEFAULT_PROFILE_NAME);
    srcId = fallback?.id ?? null; // null = nothing to seed from (pre-init)
  }

  const now = nowSeconds();
  const profile: Profile = {
    ...profileFields,
    id: generateProfileId(),
    created_at: now,
    updated_at: now,
  } as Profile;

  const clonePayload = srcId
    ? await prepareCloneProfilePayload(srcId, includeGroupsRules, now)
    : null;

  // Atomic create + clone: enforces duplicate-name uniqueness, validates bound source
  // via HEXISTS, writes all cloned config keys, and bumps config:version ONCE.
  const committed = await commitProfileCreate({
    profile,
    base: clonePayload?.base ?? null,
    proxyGroups: clonePayload?.proxyGroups,
    rules: clonePayload?.rules,
    taxonomy: clonePayload?.taxonomy,
    devices: clonePayload?.devices,
  });

  if (!committed.ok) {
    if (committed.conflict === 'source-missing') {
      throw sourceMissingError(profile.source);
    }
    throw ProblemDetailsError.conflict(`profile 名称 "${parsed.name}" 已存在。`);
  }

  invalidateSnapshot();
  return profile;
}

/**
 * Patch a profile atomically under `config:version` CAS (retrying on concurrent
 * version drift so independent patches merge without lost updates).
 * `null` on a nullable optional field clears it (notes).
 */
export async function patchProfile(id: string, patch: ProfileUpdate): Promise<Profile> {
  const validated = ProfileUpdateSchema.parse(patch);
  if (validated.source !== undefined) {
    await assertSourceValid(validated.source);
  }

  for (let attempt = 0; attempt < PATCH_CAS_ATTEMPTS; attempt += 1) {
    const [expectedVersion, current] = await Promise.all([getConfigVersion(), getProfile(id)]);
    if (!current) {
      throw ProblemDetailsError.notFound(`profile ${id} 不存在。`);
    }
    if (validated.name && validated.name !== current.name) {
      // P1-1: the `default` profile is the always-present anchor — the scope
      // resolver and unbound-new-profile seed both look it up BY NAME, so renaming
      // it silently breaks those.
      if (current.name === DEFAULT_PROFILE_NAME) {
        throw ProblemDetailsError.conflict(
          `「${DEFAULT_PROFILE_NAME}」是默认配置文件,不能改名(作用域解析与新建种子都按此名查找)。`,
        );
      }
    }

    const next: Profile = { ...current, updated_at: nowSeconds() };
    for (const [k, v] of Object.entries(validated)) {
      if (v === null) {
        delete (next as Record<string, unknown>)[k];
      } else if (v !== undefined) {
        (next as Record<string, unknown>)[k] = v;
      }
    }

    const committed = await commitProfilePatch(next, expectedVersion, DEFAULT_PROFILE_NAME);
    if (committed.ok) {
      invalidateSnapshot();
      return next;
    }
    if (committed.conflict === 'version-conflict') {
      continue;
    }
    if (committed.conflict === 'not-found') {
      throw ProblemDetailsError.notFound(`profile ${id} 不存在。`);
    }
    if (committed.conflict === 'default-rename') {
      throw ProblemDetailsError.conflict(
        `「${DEFAULT_PROFILE_NAME}」是默认配置文件,不能改名(作用域解析与新建种子都按此名查找)。`,
      );
    }
    if (committed.conflict === 'source-missing') {
      throw sourceMissingError(next.source);
    }
    throw ProblemDetailsError.conflict(`profile 名称 "${next.name}" 已存在。`);
  }

  throw ProblemDetailsError.preconditionFailed('配置文件在保存期间发生变化，请刷新后重试。');
}

export async function deleteProfile(id: string): Promise<boolean> {
  const committed = await commitProfileDelete(id, DEFAULT_PROFILE_NAME);
  if (!committed.ok) {
    if (committed.conflict === 'default-profile') {
      throw ProblemDetailsError.conflict(
        `「${DEFAULT_PROFILE_NAME}」是默认配置文件,不能删除。`,
      );
    }
    throw ProblemDetailsError.conflict('至少保留一个 profile;无法删除最后一个。');
  }
  if (committed.removed) {
    invalidateSnapshot();
  }
  return committed.removed;
}

export { listProfiles, getProfile, getProfileByName };

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProxyGroup } from '@/ui/data/types';

const request = vi.hoisted(() => vi.fn());
const store = vi.hoisted(() => new Map<string, unknown>());
vi.mock('@/ui/data/api', async (original) => {
  const actual = await original<typeof import('@/ui/data/api')>();
  return { ...actual, request, api: { ...actual.api, patch: (...args: unknown[]) => request('PATCH', ...args), get: (...args: unknown[]) => request('GET', ...args) } };
});
vi.mock('@/ui/data/query', async (original) => ({
  ...(await original<object>()),
  getQueryData: (key: string) => store.get(key),
  setQueryData: (key: string, value: unknown) => store.set(key, value),
}));

import { ApiError } from '@/ui/data/api';
import { groupApi, GroupConflictError, patchGroup } from '@/ui/features/groups/data';

const group = { id: 'g', kind: 'manual', name: 'G', type: 'select', proxies: ['DIRECT'], rank: 1, updated_at: 1 } as unknown as ProxyGroup;

describe('patchGroup', () => {
  const patch = vi.spyOn(groupApi, 'patch');
  const stale = Object.assign(Object.create(ApiError.prototype) as ApiError, { status: 412 });
  beforeEach(() => {
    store.clear();
    request.mockReset();
    patch.mockReset().mockRejectedValueOnce(stale).mockResolvedValue(group);
  });
  const respondWith = (groups: ProxyGroup[]) =>
    request.mockResolvedValue({ data: groups, meta: { configVersion: 9 } });

  it('retries once on the fresh version when only something else changed', async () => {
    respondWith([{ ...group, updated_at: 2, rank: 5 }]);
    await patchGroup('p', group, { notes: 'n' });
    expect(patch).toHaveBeenCalledTimes(2);
    expect(patch.mock.calls[1][2]).toEqual({ notes: 'n', expectedVersion: 9 });
  });

  it.each([['edited', [{ ...group, notes: 'theirs' }]], ['deleted', []]])('stops when the group itself was %s', async (_l, groups) => {
    respondWith(groups as ProxyGroup[]);
    await expect(patchGroup('p', group, { notes: 'mine' })).rejects.toBeInstanceOf(GroupConflictError);
    expect(patch).toHaveBeenCalledTimes(1);
  });
});

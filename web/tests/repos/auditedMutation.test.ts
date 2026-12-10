import { beforeEach, describe, expect, it, vi } from 'vitest';

const storage = vi.hoisted(() => ({
  exec: vi.fn(),
  eval: vi.fn(),
  get: vi.fn(),
  hset: vi.fn(),
  zadd: vi.fn(),
}));
vi.mock('@/lib/redis/client', () => ({
  getRedis: () => ({ multi: () => storage, eval: storage.eval, get: storage.get }),
}));
import { afterConfigCommit, atomicService, auditedMutation } from '@/lib/repos/auditedMutation';
import { recordEvent } from '@/lib/repos/auditRepo';

beforeEach(() => {
  vi.clearAllMocks();
  storage.exec.mockResolvedValue([]);
  storage.eval.mockResolvedValue(0);
  storage.get.mockResolvedValue(null);
});

describe('audited operations without a configuration CAS', () => {
  it('runs deferred effects even when there are no events', async () => {
    const effect = vi.fn().mockResolvedValue(1);
    const result = await auditedMutation(async () => {
      await afterConfigCommit(effect);
      expect(effect).not.toHaveBeenCalled();
      return { data: 'unchanged', events: [] };
    });
    expect(effect).toHaveBeenCalledOnce();
    expect(result).toEqual({ data: 'unchanged', events: [] });
    expect(storage.exec).not.toHaveBeenCalled();
  });

  it('persists both collected and returned events with their original IDs', async () => {
    let collected;
    const result = await auditedMutation(async () => {
      collected = await recordEvent({ op: 'rule.create', actor: 'test' });
      return { data: 'result', events: [{ op: 'rule.delete', actor: 'test' }] };
    });
    expect(result.data).toBe('result');
    expect(result.events).toHaveLength(2);
    expect(result.events[0]).toEqual(collected);
    expect(storage.hset).toHaveBeenCalledWith(
      'audit:by_id',
      Object.fromEntries(result.events.map((event) => [event.id, event])),
    );
    expect(storage.exec).toHaveBeenCalledOnce();
  });

  it('retains events collected by atomicService when its write set is empty', async () => {
    const service = atomicService(async () => {
      await recordEvent({ op: 'proxy-groups.reorder', actor: 'test', after: [] });
      return [];
    });
    expect(await service()).toEqual([]);
    expect(storage.hset).toHaveBeenCalledOnce();
    expect(storage.exec).toHaveBeenCalledOnce();
  });

  it('keeps auxiliary effect and retention failures from losing the audit', async () => {
    storage.eval.mockRejectedValueOnce(new Error('retention unavailable'));
    const effect = vi.fn().mockRejectedValue(new Error('taxonomy unavailable'));
    const result = await auditedMutation(async () => {
      await afterConfigCommit(effect);
      return { data: true, events: [{ op: 'rule.update', actor: 'test' }] };
    });
    expect(result.events).toHaveLength(1);
    expect(effect).toHaveBeenCalledOnce();
    expect(storage.exec).toHaveBeenCalledOnce();
  });

  it('does not run effects or persist collected events if planning fails', async () => {
    const effect = vi.fn();
    await expect(
      auditedMutation(async () => {
        await afterConfigCommit(effect);
        await recordEvent({ op: 'rule.update', actor: 'test' });
        throw new Error('invalid candidate');
      }),
    ).rejects.toThrow('invalid candidate');
    expect(effect).not.toHaveBeenCalled();
    expect(storage.exec).not.toHaveBeenCalled();
  });

  it('persists idempotency receipts atomically on no-op mutations and rejects mismatched replays with 409', async () => {
    const receipts = new Map<string, string>();
    let committedEvents = 0;
    storage.get.mockImplementation(async (key: string) => {
      const raw = receipts.get(key);
      return raw ? JSON.parse(raw) : null;
    });
    storage.eval.mockImplementation(async (script: string, keys: string[], args: string[]) => {
      if (script.includes('ZCARD')) return 0; // trimEvents
      const receiptKey = keys[2];
      const existing = receipts.get(receiptKey);
      if (existing) return [4, existing];
      const events = JSON.parse(args[0]) as string[];
      committedEvents += events.length;
      receipts.set(receiptKey, args[1]);
      return [1, ''];
    });

    const identityA = { id: 'idem-noop-12345678', fingerprint: 'fp-a' };
    const first = await auditedMutation(
      async () => ({ data: { unchanged: true }, events: [{ op: 'rule.update', actor: 'test' }] }),
      identityA,
    );
    expect(first.data).toEqual({ unchanged: true });
    expect(committedEvents).toBe(1);

    // Same key + same fingerprint replays cached result without running plan or duplicating events.
    const planReplay = vi.fn();
    const replayed = await auditedMutation(planReplay, identityA);
    expect(replayed).toEqual(first);
    expect(planReplay).not.toHaveBeenCalled();
    expect(committedEvents).toBe(1);

    // Same key + different fingerprint returns 409.
    await expect(
      auditedMutation(planReplay, { id: identityA.id, fingerprint: 'fp-b' }),
    ).rejects.toMatchObject({ problem: { status: 409 } });

    // Concurrent race where early GET missed but atomic Lua sees existing receipt with different fingerprint → 409.
    storage.get.mockResolvedValueOnce(null);
    await expect(
      auditedMutation(
        async () => ({ data: { different: true }, events: [] }),
        { id: identityA.id, fingerprint: 'fp-c' },
      ),
    ).rejects.toMatchObject({ problem: { status: 409 } });
    expect(committedEvents).toBe(1);
  });

  it('keeps trimEvents failure isolated on idempotent no-op mutations', async () => {
    let call = 0;
    storage.eval.mockImplementation(async () => {
      call += 1;
      if (call === 1) return [1, ''];
      throw new Error('retention unavailable');
    });
    const result = await auditedMutation(
      async () => ({ data: 'ok', events: [{ op: 'rule.update', actor: 'test' }] }),
      { id: 'idem-trim-12345678', fingerprint: 'fp-trim' },
    );
    expect(result.data).toBe('ok');
    expect(call).toBe(2);
  });
});

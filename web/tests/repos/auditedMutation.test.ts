import { beforeEach, describe, expect, it, vi } from 'vitest';
import { compileLua51, runLua51 } from '../helpers/lua51';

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
import {
  AUDITED_NOOP_LUA,
  afterConfigCommit,
  atomicService,
  auditedMutation,
  buildAuditedMutationScript,
  evalConfigMutation,
} from '@/lib/repos/auditedMutation';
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
      // Inline ZCARD retention trim lives inside AUDITED_NOOP_LUA — no separate trim call.
      expect(script).toContain('ZCARD');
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

  it('does not fire a separate trailing trimEvents eval after idempotent no-op commit', async () => {
    storage.eval.mockResolvedValue([1, '']);
    const result = await auditedMutation(
      async () => ({ data: 'ok', events: [{ op: 'rule.update', actor: 'test' }] }),
      { id: 'idem-trim-12345678', fingerprint: 'fp-trim' },
    );
    expect(result.data).toBe('ok');
    expect(storage.eval).toHaveBeenCalledTimes(1);
    expect(storage.eval.mock.calls[0][0]).toContain("redis.call('ZCARD', auditIndex)");
  });

  it('does not fire a separate trailing trimEvents eval after a config-CAS commit', async () => {
    storage.eval.mockResolvedValue([1, '2']);
    const result = await auditedMutation(async () => {
      await evalConfigMutation('return {1, "2"}', ['config:version'], ['1']);
      return { data: 'committed', events: [{ op: 'rule.update', actor: 'test' }] };
    });
    expect(result.data).toBe('committed');
    expect(storage.eval).toHaveBeenCalledTimes(1);
    expect(storage.eval.mock.calls[0][0]).toContain("redis.call('ZCARD', auditIndex)");
  });

  it('compiles and executes inline ZCARD > 1000 audit trimming atomically in Lua 5.1', () => {
    const configScript = buildAuditedMutationScript('return {1, "8"}', 1, 1);
    expect(() => compileLua51(AUDITED_NOOP_LUA)).not.toThrow();
    expect(() => compileLua51(configScript)).not.toThrow();

    const zset = new Map<string, number>();
    const hash = new Map<string, string>();
    const kv = new Map<string, string>();
    for (let i = 0; i < 1000; i += 1) {
      const id = `old-${String(i).padStart(4, '0')}`;
      zset.set(id, i);
      hash.set(id, JSON.stringify({ id, ts: i }));
    }

    const fakeLuaRedis = {
      call(cmd: string, ...args: unknown[]): unknown {
        const key = String(args[0] ?? '');
        switch (cmd) {
          case 'TYPE':
            if (key === 'audit:events') return { ok: 'zset' };
            if (key === 'audit:by_id') return { ok: 'hash' };
            return { ok: kv.has(key) ? 'string' : 'none' };
          case 'GET':
            return kv.get(key) ?? null;
          case 'SET':
            kv.set(key, String(args[1]));
            return 'OK';
          case 'ZADD':
            zset.set(String(args[2]), Number(args[1]));
            return 1;
          case 'ZCARD':
            return zset.size;
          case 'ZRANGE': {
            const ordered = [...zset.entries()].sort((a, b) => a[1] - b[1]);
            return ordered.slice(Number(args[1]), Number(args[2]) + 1).map(([m]) => m);
          }
          case 'ZREMRANGEBYRANK': {
            const ordered = [...zset.entries()].sort((a, b) => a[1] - b[1]);
            const doomed = ordered.slice(Number(args[1]), Number(args[2]) + 1);
            for (const [m] of doomed) zset.delete(m);
            return doomed.length;
          }
          case 'HSET':
            hash.set(String(args[1]), String(args[2]));
            return 1;
          case 'HDEL':
            return hash.delete(String(args[1])) ? 1 : 0;
          default:
            throw new Error(`unexpected cmd ${cmd}`);
        }
      },
    };

    const newEvent = JSON.stringify({ id: 'new-1001', ts: 2000, op: 'rule.update', actor: 'test' });
    const res = runLua51(
      AUDITED_NOOP_LUA,
      {
        KEYS: ['audit:events', 'audit:by_id', 'operation:test'],
        ARGV: [JSON.stringify([newEvent]), JSON.stringify({ fingerprint: 'fp', result: {} })],
      },
      fakeLuaRedis,
      {
        globals: {
          cjson: {
            decode: (raw: unknown) => JSON.parse(String(raw)),
            encode: (val: unknown) => JSON.stringify(val),
          },
          'cjson.decode': (raw: unknown) => JSON.parse(String(raw)),
          'cjson.encode': (val: unknown) => JSON.stringify(val),
        } as never,
      },
    );

    expect(res).toEqual([1, '']);
    expect(zset.size).toBe(1000);
    expect(hash.size).toBe(1000);
    expect(zset.has('old-0000')).toBe(false);
    expect(hash.has('old-0000')).toBe(false);
    expect(zset.has('new-1001')).toBe(true);
    expect(hash.has('new-1001')).toBe(true);
    expect(kv.has('operation:test')).toBe(true);
  });
});

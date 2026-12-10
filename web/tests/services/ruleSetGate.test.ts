import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Profile, Rule } from '@/schemas';

const mocks = vi.hoisted(() => ({
  getConfigVersion: vi.fn<() => Promise<number>>(),
  listProfiles: vi.fn<() => Promise<Profile[]>>(),
  listRules: vi.fn<(id: string) => Promise<Rule[]>>(),
  getBase: vi.fn<(id: string) => Promise<{ content: string } | null>>(),
  preflightProfileConfig: vi.fn(),
}));

vi.mock('@/lib/repos/configVersionRepo', () => ({ getConfigVersion: mocks.getConfigVersion }));
vi.mock('@/lib/repos/profilesRepo', () => ({ listProfiles: mocks.listProfiles }));
vi.mock('@/lib/repos/rulesRepo', () => ({ listRules: mocks.listRules }));
vi.mock('@/lib/repos/baseRepo', () => ({ getBase: mocks.getBase }));
vi.mock('@/lib/services/configPreflight', () => ({
  preflightProfileConfig: mocks.preflightProfileConfig,
}));

import {
  findReferencingProfilesAtVersion,
  preflightRuleSetChange,
  type ReferencingProfile,
} from '@/lib/services/ruleSetGate';

function makeProfile(id: string, name: string): Profile {
  return {
    id,
    name,
    kind: 'normal',
    source: { type: 'none' },
    updated_at: 1,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getConfigVersion.mockResolvedValue(10);
  mocks.listProfiles.mockResolvedValue([]);
  mocks.listRules.mockResolvedValue([]);
  mocks.getBase.mockResolvedValue({ content: 'mode: rule\n' });
});

describe('ruleSetGate version bracketing & bounded concurrency', () => {
  it('retries discovery when config:version changes mid-scan and fails closed with 412 after 3 unstable scans', async () => {
    mocks.listProfiles.mockResolvedValue([makeProfile('p1', 'default')]);
    // 1st attempt drifts (10 -> 11), 2nd attempt settles (11 -> 11).
    mocks.getConfigVersion
      .mockResolvedValueOnce(10)
      .mockResolvedValueOnce(11)
      .mockResolvedValueOnce(11)
      .mockResolvedValueOnce(11);

    const stable = await findReferencingProfilesAtVersion(['ads']);
    expect(stable.version).toBe(11);
    expect(mocks.listProfiles).toHaveBeenCalledTimes(2);

    // 3 consecutive unstable reads → 412.
    let v = 20;
    mocks.getConfigVersion.mockImplementation(async () => (v += 1));
    await expect(findReferencingProfilesAtVersion(['ads'])).rejects.toMatchObject({
      problem: { status: 412 },
    });
  });

  it('412s when affected is empty but config:version moved after discovery (TOCTOU closed)', async () => {
    mocks.getConfigVersion.mockResolvedValue(12);
    await expect(
      preflightRuleSetChange({
        expectedVersion: 11,
        candidateSets: (sets) => sets,
        affected: [],
      }),
    ).rejects.toMatchObject({ problem: { status: 412 } });
  });

  it('shares sharedLibraries & subscriptionSnapshot, bounds concurrency to 4, and preserves deterministic first-error attribution', async () => {
    const affected: ReferencingProfile[] = Array.from({ length: 6 }, (_, i) => ({
      profile: makeProfile(`p-${i}`, `prof-${i}`),
      rules: [],
      baseReferences: false,
    }));

    let inFlight = 0;
    let maxInFlight = 0;
    const seenSharedLibs = new Set<unknown>();
    const seenSubSnaps = new Set<unknown>();

    mocks.preflightProfileConfig.mockImplementation(
      async (
        profileId: string,
        _build: unknown,
        options?: { sharedLibraries?: unknown; subscriptionSnapshot?: unknown },
      ) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        seenSharedLibs.add(options?.sharedLibraries);
        seenSubSnaps.add(options?.subscriptionSnapshot);
        await new Promise((r) => setTimeout(r, 15));
        inFlight -= 1;
        return { configVersion: 10 };
      },
    );

    const version = await preflightRuleSetChange({
      expectedVersion: 10,
      candidateSets: (sets) => sets,
      affected,
    });
    expect(version).toBe(10);
    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(seenSharedLibs.size).toBe(1);
    expect(seenSubSnaps.size).toBe(1);
    expect([...seenSharedLibs][0]).toBeInstanceOf(Map);
    expect([...seenSubSnaps][0]).toBeInstanceOf(Map);

    // Deterministic first-error attribution: p-3 fails fast (5ms), p-1 fails slower (25ms);
    // p-1 appears earlier in affected and MUST be the error thrown.
    mocks.preflightProfileConfig.mockImplementation(async (profileId: string) => {
      if (profileId === 'p-3') {
        await new Promise((r) => setTimeout(r, 5));
        throw new Error('broken-3');
      }
      if (profileId === 'p-1') {
        await new Promise((r) => setTimeout(r, 25));
        throw new Error('broken-1');
      }
      return { configVersion: 10 };
    });

    await expect(
      preflightRuleSetChange({
        expectedVersion: 10,
        candidateSets: (sets) => sets,
        affected,
      }),
    ).rejects.toThrow(/prof-1.*broken-1/);
  });
});

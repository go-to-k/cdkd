/**
 * go-to-k/cdkd#9741: a `cdkd rollback` re-run acts on a copy an earlier run's reversal re-created
 * only when one live read of the id answers the identity that re-create's create returned. A
 * reused id, a link an older cdkd left, a gone copy or a broken chain skips with a warning that
 * names the id; a genuine re-create still deletes or reverses, as on main. Each "leaves it" case
 * below deletes or reverses the copy on main.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const l = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), setLevel: vi.fn(), child: () => l };
  return { getLogger: () => l };
});
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
const holder = vi.hoisted(() => ({ provider: {} as Record<string, unknown> }));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProviderFor: () => ({ provider: holder.provider, provisionedBy: 'sdk' }),
    getProvider: () => holder.provider,
    setCustomResourceResponseBucket: vi.fn(),
  })),
  isCustomResource: () => false,
}));
vi.mock('../../../src/cli/commands/deployment-events-run.js', () => ({
  startRunRecorder: () => ({ record: vi.fn(), finalize: vi.fn().mockResolvedValue(undefined) }),
}));
vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});
const setupMock = vi.hoisted(() => vi.fn());
vi.mock('../../../src/cli/commands/state.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/cli/commands/state.js')>(
    '../../../src/cli/commands/state.js'
  );
  return { ...actual, setupStateBackend: (...args: unknown[]) => setupMock(...args) };
});

import {
  D,
  E,
  OLDER,
  R,
  createOf,
  replace,
  defaultWorld,
  idOf,
  legacyLinked,
  linked,
  olderWorld,
  harness as worldHarness,
  rec,
  segment,
  skipsOf,
  type Options,
  type World,
} from './_live-identity-harness.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';

const harness = (opts: Options = {}) => worldHarness({ holder, setupMock }, opts);
const KINDS = Object.keys(OLDER) as Array<keyof typeof OLDER>;

beforeEach(() => {
  setupMock.mockReset();
});

/** As an earlier run left it: the older op's segment with `extra`, and T on R. */
function linkedWorld(kind: keyof typeof OLDER, extra: Parameters<typeof segment>[2], identity: string): World {
  const w = olderWorld(kind);
  return {
    ...w,
    segments: [segment(1, w.segments[0]!.operations, extra)],
    resources: { T: rec(R, 'v1', identity) },
    live: [...w.live.filter(([id]) => id !== E), [R, { DisplayName: 'v1' }]],
  };
}

describe('a genuine re-create still acts (positive control, #9741)', () => {
  for (const kind of KINDS) {
    it(`one run: the older ${kind} acts on the copy the reversal re-created, with no identity read`, async () => {
      const h = harness({ world: olderWorld(kind) });
      const run = await h.run();
      expect(run.failed).toBe(false);
      expect(h.deletes).toContain(R);
      expect(h.identityReads.filter((id) => id === R)).toEqual([]);
      expect(h.journal.segments).toHaveLength(0);
    }, 60_000);

    it(`killed after the reversal pop: the re-run's older ${kind} acts after reading the identity at the segment's start and right before the send`, async () => {
      const h = harness({ world: olderWorld(kind), killAfterPop: 1 });
      await h.run();
      expect(h.live.get(R)).toEqual({ DisplayName: 'v1' });
      const rerun = await h.run();
      expect(rerun.failed).toBe(false);
      // The plan's, the segment's start and right before the send.
      expect(h.identityReads.filter((id) => id === R)).toEqual([R, R, R]);
      expect(h.deletes).toEqual([R]);
      expect(rerun.lines.some((l) => l.includes('only if AWS still holds'))).toBe(true);
      expect(h.journal.segments).toHaveLength(0);
    }, 60_000);

    it(`two earlier runs' links whose hops agree: the older ${kind} acts`, async () => {
      const h = harness({
        world: linkedWorld(
          kind,
          linked({ T: [[D, 'role-mid', 'AROA-mid', idOf(D)], ['role-mid', R, 'AROA-r', 'AROA-mid']] }),
          'AROA-r'
        ),
      });
      h.identities.set(R, 'AROA-r');
      const run = await h.run();
      expect(run.failed).toBe(false);
      expect(h.deletes).toContain(R);
    }, 60_000);
  }
});

describe('a link AWS does not confirm never acts: the older op leaves the copy (#9741)', () => {
  for (const kind of KINDS) {
    it(`a fixed name freed and created again between runs: the older ${kind} leaves it`, async () => {
      const h = harness({ world: olderWorld(kind), killAfterPop: 1 });
      await h.run();
      h.reuse(R, { DisplayName: 'v1', owner: 'another' });
      const rerun = await h.run();
      expect(h.deletes, 'the reused resource deleted').toEqual([]);
      expect(h.updates.filter((u) => u.physicalId === R)).toEqual([]);
      expect(h.live.get(R)).toEqual({ DisplayName: 'v1', owner: 'another' });
      const skips = skipsOf(rerun.warnings, 'T', R);
      expect(skips).toHaveLength(1);
      expect(skips[0]).toContain('AWS did not confirm the id still names that copy');
      expect(skips[0]).toContain('cdkd state show');
      // The journal keeps the op for the user to settle.
      expect(h.journal.segments.length).toBeGreaterThan(0);
      // The plan before the prompt read the same identity and showed the same skip.
      expect(rerun.lines.some((l) => l.includes('T') && l.includes('physical id changed'))).toBe(true);
      expect(rerun.lines.some((l) => l.includes('only if AWS still holds'))).toBe(false);
    }, 60_000);

    it(`the id is reused after the segment's read, before the send: the older ${kind} sends nothing`, async () => {
      // After the plan's read and the segment's: only the read right before the send sees it.
      const h = harness({ world: olderWorld(kind), killAfterPop: 1, reuseAfterRead: { id: R, after: 2 } });
      await h.run();
      const rerun = await h.run();
      expect(h.deletes, 'the copy reused after the check was deleted').toEqual([]);
      expect(h.live.get(R)).toEqual({ reusedBy: 'another' });
      expect(h.identityReads.filter((id) => id === R)).toEqual([R, R, R]);
      expect(rerun.failed).toBe(true);
      expect(rerun.lines.some((l) => l.includes('AWS no longer answers the identity of the copy'))).toBe(true);
      expect(h.journal.segments.length).toBeGreaterThan(0);
    }, 60_000);

    it(`the copy the link names is gone: the older ${kind} sends nothing`, async () => {
      const h = harness({ world: olderWorld(kind), killAfterPop: 1 });
      await h.run();
      h.live.delete(R);
      h.identities.delete(R);
      const rerun = await h.run();
      expect(h.deletes).toEqual([]);
      expect(skipsOf(rerun.warnings, 'T', R)).toHaveLength(1);
    }, 60_000);

    it(`a link an older cdkd saved, with no identity: the older ${kind} leaves it, reading nothing`, async () => {
      const h = harness({ world: linkedWorld(kind, legacyLinked({ T: { [D]: R } }), idOf(R)) });
      const run = await h.run();
      expect(h.deletes).toEqual([]);
      expect(h.identityReads.filter((id) => id === R)).toEqual([]);
      const skips = skipsOf(run.warnings, 'T', R);
      expect(skips).toHaveLength(1);
      // No read was sent: the warning does not say AWS answered.
      expect(skips[0]).toContain('cdkd cannot confirm across runs that the id still names that copy');
    }, 60_000);

    it(`a chain whose second hop re-created another copy than the first made: the older ${kind} leaves it`, async () => {
      const h = harness({
        world: linkedWorld(
          kind,
          linked({ T: [[D, 'role-mid', 'AROA-mid', idOf(D)], ['role-mid', R, 'AROA-r', 'AROA-other']] }),
          'AROA-r'
        ),
      });
      h.identities.set(R, 'AROA-r');
      const run = await h.run();
      expect(h.deletes).toEqual([]);
      expect(skipsOf(run.warnings, 'T', R)).toHaveLength(1);
    }, 60_000);

    it(`another row of the type records the id: the older ${kind} leaves it`, async () => {
      const w = linkedWorld(kind, linked({ T: [[D, R, idOf(R)]] }), idOf(R));
      const h = harness({ world: { ...w, resources: { ...w.resources, U: rec(R, 'v1') } } });
      h.identities.set(R, idOf(R));
      const run = await h.run();
      expect(h.deletes.filter((id) => id === R)).toEqual([]);
      expect(run.warnings.some((l) => l.includes('another resource of the stack records the same id'))).toBe(
        true
      );
    }, 60_000);
  }
});

describe('a copy an in-place revert moved to (#9741)', () => {
  // The revert's update answered another id; nothing journals an identity for that copy, so a
  // re-run cannot tell it from a reused id and leaves it, where main deleted it.
  it('the re-run of the older CREATE leaves it, with a warning', async () => {
    const inPlace = {
      ...createOf(D),
      changeType: 'UPDATE',
      properties: { DisplayName: 'v1' },
      previousState: rec(D, 'v0'),
    } as CompletedOperation;
    const h = harness({
      world: {
        segments: [segment(1, [createOf(D)]), segment(2, [inPlace])],
        resources: { T: rec(D, 'v1') },
        live: [[D, { DisplayName: 'v1' }]],
      },
      answers: { T: 'role-moved' },
      killAfterPop: 1,
    });
    await h.run();
    expect(h.saved().resources['T']?.physicalId).toBe('role-moved');
    const rerun = await h.run();
    expect(h.deletes).toEqual([]);
    expect(skipsOf(rerun.warnings, 'T', 'role-moved')).toHaveLength(1);
  }, 60_000);
});

describe('a copy an earlier run re-created under the op\'s own id (#9741)', () => {
  for (const kind of KINDS) {
    it(`the re-run's older ${kind} acts on it while AWS answers its identity`, async () => {
      const h = harness({ world: olderWorld(kind), createAnswers: D, killAfterPop: 1 });
      await h.run();
      expect(h.journal.segments.at(-1)?.recreatedLinks?.['T']).toContainEqual(
        expect.objectContaining({ from: D, to: D, identity: h.identities.get(D) })
      );
      const rerun = await h.run();
      expect(rerun.failed).toBe(false);
      expect(h.deletes).toContain(D);
      expect(rerun.lines.some((l) => l.includes('only if AWS still holds'))).toBe(true);
    }, 60_000);

    it(`freed and taken again under the same name: the re-run's older ${kind} sends nothing`, async () => {
      const h = harness({ world: olderWorld(kind), createAnswers: D, killAfterPop: 1 });
      await h.run();
      h.reuse(D, { DisplayName: 'v1', owner: 'another' });
      const rerun = await h.run();
      expect(h.deletes, 'the reused name was deleted').toEqual([]);
      expect(h.live.get(D)).toEqual({ DisplayName: 'v1', owner: 'another' });
      expect(rerun.failed).toBe(true);
      expect(rerun.lines.some((l) => l.includes('AWS no longer answers the identity of the copy'))).toBe(true);
      expect(h.journal.segments.length).toBeGreaterThan(0);
    }, 60_000);
  }
});

describe('a copy a link did not vouch for is never re-pointed (#9741)', () => {
  it("a reversal's reader pass sends nothing to a reused copy the rollback left", async () => {
    // A replaced delete-first (a0 -> a1); T, reading a1, sits on R, which a link from T's own
    // copy D names but AWS now answers for another role.
    const T_OP = { ...replace('role-z', D, 'v0', 'v1'), oldDeletedBeforeCreate: false, oldResourceMaySurvive: 'deferred' } as CompletedOperation;
    const tRecord = { ...rec(R, 'v1'), properties: { DisplayName: 'v1', Reads: 'role-a1' }, dependencies: ['A'] };
    const h = harness({
      world: {
        segments: [
          segment(1, [replace('role-a0', 'role-a1', 'va0', 'va1', 'A'), T_OP], linked({ T: [[D, R, 'AROA-made-elsewhere']] })),
        ],
        resources: { A: rec('role-a1', 'va1'), T: tRecord as never },
        live: [
          ['role-a1', { DisplayName: 'va1' }],
          ['role-z', { DisplayName: 'v0' }],
          [R, { DisplayName: 'v1', Reads: 'role-a1' }],
        ],
        superseded: [{ logicalId: 'T', supersededAt: 1, state: rec('role-z', 'v0') }],
      },
    });
    const run = await h.run();
    expect(h.updates.filter((u) => u.physicalId === R), 'an update reached the reused copy').toEqual([]);
    expect(skipsOf(run.warnings, 'T', R)).toHaveLength(1);
  }, 60_000);
});

describe('interrupts around the evidence write (#9741)', () => {
  for (const kind of KINDS) {
    it(`killed right after the evidence write: the re-run's older ${kind} deletes nothing and fails`, async () => {
      const h = harness({ world: olderWorld(kind), killAfterFirstEvidence: true });
      await h.run();
      const rerun = await h.run();
      // Nothing is deleted, and the re-run does not report success. The copy the killed run made
      // stays live and untracked, as on main (#9818).
      expect(h.deletes).toEqual([]);
      expect(rerun.failed).toBe(true);
      expect(h.live.has(R)).toBe(true);
    }, 60_000);

    it(`the evidence write fails: the re-run's older ${kind} leaves the copy`, async () => {
      const h = harness({ world: olderWorld(kind), failEvidence: true, killAfterPop: 1 });
      const first = await h.run();
      expect(first.warnings.some((l) => l.includes('Could not save to the rollback journal'))).toBe(true);
      const rerun = await h.run();
      expect(h.deletes).toEqual([]);
      expect(rerun.warnings.some((l) => l.includes('Skipping T'))).toBe(true);
    }, 60_000);
  }
});

describe('what a re-create journals (#9741)', () => {
  it('the identity its create returned and the identity of the copy it re-created', async () => {
    const h = harness({ world: defaultWorld(), killAfterPop: 1 });
    await h.run();
    expect(h.journal.segments.at(-1)?.recreatedLinks?.['T']).toContainEqual({
      from: D,
      to: R,
      identity: h.identities.get(R),
      replacedIdentity: idOf(D),
    });
  }, 60_000);
});

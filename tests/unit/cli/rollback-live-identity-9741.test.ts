/**
 * go-to-k/cdkd#9741: a `cdkd rollback` re-run acts on a copy an earlier run's reversal re-created
 * only when the record carries the identity that re-create's create returned; the provider's delete
 * then compares it with the live copy (a role's RoleId), so a reused name is refused there. A link
 * an older cdkd left or a broken chain skips with a warning that names the id; a genuine re-create
 * still deletes or reverses, as on main. Each "leaves it" case below deletes or reverses the copy
 * on main.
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
  createD,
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

    it(`killed after the reversal pop: the re-run's older ${kind} acts, its delete carrying the record's identity`, async () => {
      const h = harness({ world: olderWorld(kind), killAfterPop: 1 });
      await h.run();
      expect(h.live.get(R)).toEqual({ DisplayName: 'v1' });
      expect(h.saved().resources['T']?.attributes?.['RoleId']).toBe(h.identities.get(R));
      const rerun = await h.run();
      expect(rerun.failed).toBe(false);
      expect(h.deletes).toEqual([R]);
      expect(h.guardRefusals).toEqual([]);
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

describe('a link the record and AWS do not both confirm never acts: the older op leaves the copy (#9741)', () => {
  for (const kind of KINDS) {
    it(`a fixed name freed and created again between runs: the older ${kind} leaves it`, async () => {
      const h = harness({ world: olderWorld(kind), killAfterPop: 1 });
      await h.run();
      h.reuse(R, { DisplayName: 'v1', owner: 'another' });
      const rerun = await h.run();
      expect(h.deletes, 'the reused resource deleted').toEqual([]);
      expect(h.updates.filter((u) => u.physicalId === R)).toEqual([]);
      expect(h.live.get(R)).toEqual({ DisplayName: 'v1', owner: 'another' });
      expect(rerun.failed || rerun.warnings.length > 0).toBe(true);
      // The record still carries the first copy's identity: the provider's guard refuses the send.
      expect(h.guardRefusals).toEqual([R]);
      expect(rerun.failed).toBe(true);
      expect(h.live.has('role-re-2'), 'a copy was created before the refusal').toBe(false);
      // The journal keeps the op for the user to settle.
      expect(h.journal.segments.length).toBeGreaterThan(0);
    }, 60_000);

    it(`the copy the link names is gone: the older ${kind} deletes nothing`, async () => {
      const h = harness({ world: olderWorld(kind), killAfterPop: 1 });
      await h.run();
      h.live.delete(R);
      h.identities.delete(R);
      await h.run();
      expect(h.deletes).toEqual([]);
    }, 60_000);

    it(`a link an older cdkd saved, with no identity: the older ${kind} leaves it`, async () => {
      const h = harness({ world: linkedWorld(kind, legacyLinked({ T: { [D]: R } }), idOf(R)) });
      const run = await h.run();
      expect(h.deletes).toEqual([]);
      const skips = skipsOf(run.warnings, 'T', R);
      expect(skips).toHaveLength(1);
      expect(skips[0]).toContain('the record does not carry the identity that copy was created with');
      // Only a CREATE's rollback deletes the copy: any other step names only `cdkd deploy`.
      if (kind === 'CREATE') expect(skips[0]).toContain('delete it by hand');
      else expect(skips[0]).not.toContain('delete it by hand');
      expect(skips[0]).toContain('cdkd deploy');
      expect(h.journal.segments.length).toBeGreaterThan(0);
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
    it(`the re-run's older ${kind} acts on it while AWS answers the identity its record carries`, async () => {
      const h = harness({ world: olderWorld(kind), createAnswers: D, killAfterPop: 1 });
      await h.run();
      const rerun = await h.run();
      expect(rerun.failed).toBe(false);
      expect(h.deletes).toContain(D);
      expect(h.guardRefusals).toEqual([]);
    }, 60_000);

    it(`freed and taken again under the same name: the re-run's older ${kind} sends nothing`, async () => {
      const h = harness({ world: olderWorld(kind), createAnswers: D, killAfterPop: 1 });
      await h.run();
      h.reuse(D, { DisplayName: 'v1', owner: 'another' });
      await h.run();
      expect(h.deletes, 'the reused name was deleted').toEqual([]);
      expect(h.live.get(D)).toEqual({ DisplayName: 'v1', owner: 'another' });
      expect(h.journal.segments.length).toBeGreaterThan(0);
    }, 60_000);
  }
});

describe('a vouch lasts one rollback (#9741)', () => {
  it("a later rollback in the same process deletes its own copy at that id, with its own identity", async () => {
    const first = harness({ world: olderWorld('CREATE'), createAnswers: D, killAfterPop: 1 });
    await first.run();
    await first.run();
    expect(first.deletes).toContain(D);
    const later = harness({
      world: { segments: [segment(1, [createD])], resources: { T: rec(D, 'v1') }, live: [[D, { DisplayName: 'v1' }]] },
    });
    const run = await later.run();
    expect(run.failed).toBe(false);
    expect(later.deletes).toContain(D);
  }, 60_000);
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
      // The state save waits for the links: the record still names the copy the run replaced.
      expect(first.failed).toBe(true);
      expect(h.saved().resources?.['T']?.physicalId ?? E, 'a state save named the re-created copy').toBe(E);
      await h.run();
      expect(h.deletes).toEqual([]);
      expect(h.journal.segments.length).toBeGreaterThan(0);
    }, 60_000);

    it(`a transient evidence failure, then a successful retry: the held state save lands before the pop (${kind})`, async () => {
      const h = harness({ world: olderWorld(kind), failEvidenceTimes: 1, killAfterPop: 1 });
      await h.run();
      expect(h.journal.segments.length, 'the newer segment was popped').toBe(1);
      expect(h.saved().resources?.['T']?.physicalId, 'popped before the record of the re-created copy landed').toBe(R);
    }, 60_000);

    it(`the evidence write fails for a copy under the op's own id: no pop, and the reused name is never touched (${kind})`, async () => {
      const h = harness({ world: olderWorld(kind), failEvidence: true, createAnswers: D, killAfterPop: 1 });
      const segmentsBefore = h.journal.segments.length;
      const first = await h.run();
      expect(first.failed).toBe(true);
      expect(h.journal.segments.length).toBe(segmentsBefore);
      h.reuse(D, { DisplayName: 'v1', owner: 'another' });
      await h.run();
      expect(h.deletes, 'the reused name was deleted').toEqual([]);
      expect(h.updates.filter((u) => u.physicalId === D), 'the reused name was updated').toEqual([]);
      expect(h.live.get(D)).toEqual({ DisplayName: 'v1', owner: 'another' });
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

describe("a reversal that creates before it deletes an earlier run's copy (#9741)", () => {
  // S2 replaced D with E creating first (D deleted after), S3 replaced E with F deleting first.
  // The first run reverses S3, re-creating E as R, and dies after the pop; the re-run reverses S2
  // on R: it creates D's copy before it deletes R.
  const createFirstDE = { ...replace(D, E, 'v1', 'v2'), oldDeletedBeforeCreate: false } as CompletedOperation;
  const world = (): World => ({
    segments: [segment(2, [createFirstDE]), segment(3, [replace(E, 'role-f', 'v2', 'v3')])],
    resources: { T: rec('role-f', 'v3') },
    live: [['role-f', { DisplayName: 'v3' }]],
  });

  it('re-creates the old copy and deletes the one AWS still answers for', async () => {
    const h = harness({ world: world(), killAfterPop: 1 });
    await h.run();
    expect(h.saved().resources['T']?.physicalId).toBe(R);
    const madeBefore = [...h.live.keys()];
    const rerun = await h.run();
    expect(rerun.failed).toBe(false);
    expect(h.deletes).toContain(R);
    // The create came first: a copy of D's that the first run's world did not hold is live.
    expect([...h.live.keys()].filter((id) => !madeBefore.includes(id))).toHaveLength(1);
  }, 60_000);

  it('the evidence write fails: the save before the old copy\'s delete does not land the record on D', async () => {
    const h = harness({
      world: { segments: [segment(2, [createFirstDE])], resources: { T: rec(E, 'v2') }, live: [[E, { DisplayName: 'v2' }]] },
      createAnswers: D,
      failEvidence: true,
      killAtDelete: { id: E, sent: false },
    });
    await h.run();
    expect(h.live.has(D)).toBe(true);
    expect(h.saved().resources['T']?.physicalId, 'the record landed on D without its link').not.toBe(D);
  }, 60_000);

  it('creates nothing when the copy was taken again, and keeps the step', async () => {
    const h = harness({ world: world(), killAfterPop: 1 });
    await h.run();
    h.reuse(R, { DisplayName: 'v2', owner: 'another' });
    const before = [...h.live.keys()];
    const rerun = await h.run();
    expect(h.deletes).not.toContain(R);
    expect([...h.live.keys()], 'a copy was created before the check').toEqual(before);
    expect(rerun.warnings.some((l) => l.includes('AWS no longer answers the identity of the copy'))).toBe(true);
    expect(h.journal.segments.length).toBeGreaterThan(0);
  }, 60_000);
});

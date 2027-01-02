/**
 * go-to-k/cdkd#9445: an in-place revert compares no identity, so a re-run reverts a copy only an
 * earlier run's re-create made under the op's own id only after it reads that AWS still answers the
 * identity that create returned: the name may have been freed and taken by another owner between
 * the runs. Otherwise it skips with a warning and keeps the journal; within one run the revert is
 * sent as on main.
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
  // One retry after a throttle, as the real schedule would after its backoff.
  const withRetry = vi.fn(async (fn: () => Promise<unknown>) =>
    fn().catch((error: unknown) => {
      if ((error as Error).name !== 'ThrottlingException') throw error;
      return fn();
    })
  );
  return { ...actual, withRetry };
});
const setupMock = vi.hoisted(() => vi.fn());
vi.mock('../../../src/cli/commands/state.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/cli/commands/state.js')>(
    '../../../src/cli/commands/state.js'
  );
  return { ...actual, setupStateBackend: (...args: unknown[]) => setupMock(...args) };
});

import { D, E, R, createD, harness as worldHarness, linked, rec, replace, segment, skipsOf, type World } from './_live-identity-harness.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';

const harness = (opts: Parameters<typeof worldHarness>[1] = {}) => worldHarness({ holder, setupMock }, opts);

beforeEach(() => {
  setupMock.mockReset();
});

// S1 created T at D, S1b updated D in place (v1 -> v1b), S2 replaced D with E deleting first.
const updateD = {
  ...createD,
  changeType: 'UPDATE',
  properties: { DisplayName: 'v1b' },
  previousState: rec(D, 'v1'),
} as CompletedOperation;
const world = (): World => ({
  segments: [segment(1, [createD]), segment(2, [updateD]), segment(3, [replace(D, E, 'v1b', 'v2')])],
  resources: { T: rec(E, 'v2') },
  live: [[E, { DisplayName: 'v2' }]],
});

// T's segment also reverts U after it: U's step save runs while T's revert is still pending.
const withLaterStep = (): World => {
  const w = world();
  const updateU = {
    ...updateD,
    logicalId: 'U',
    physicalId: 'role-u',
    properties: { DisplayName: 'u2' },
    previousState: rec('role-u', 'u1'),
  } as CompletedOperation;
  return {
    segments: [w.segments[0]!, segment(2, [updateU, updateD]), w.segments[2]!],
    resources: { ...w.resources, U: rec('role-u', 'u2') },
    live: [...w.live, ['role-u', { DisplayName: 'u2' }]],
  };
};

// T and U each replaced delete-first under a fixed name; a re-create of each re-takes it.
const twoCarried = (): World => {
  const createU = { ...createD, logicalId: 'U', physicalId: 'role-ud', properties: { DisplayName: 'u1' } } as CompletedOperation;
  const updateU = {
    ...createU,
    changeType: 'UPDATE',
    properties: { DisplayName: 'u1b' },
    // Independent reverts run together; U's is to run after T's.
    previousState: { ...rec('role-ud', 'u1'), dependencies: ['T'] },
  } as CompletedOperation;
  const w = world();
  return {
    segments: [
      segment(1, [createU, createD]),
      segment(2, [updateU, updateD]),
      segment(3, [replace('role-ud', 'role-ue', 'u1b', 'u2', 'U'), replace(D, E, 'v1b', 'v2')]),
    ],
    resources: { ...w.resources, U: rec('role-ue', 'u2') },
    live: [...w.live, ['role-ue', { DisplayName: 'u2' }]],
  };
};

describe('an in-place revert on a copy an earlier run re-created under the same id (#9445)', () => {
  it('a carried copy read after an earlier revert in the segment still saves its keys before its send', async () => {
    const h = harness({ world: twoCarried(), createAnswers: { T: D, U: 'role-ud' }, killAfterPop: 1 });
    await h.run();
    h.armUpdate({ id: 'role-ud', killAfter: true });
    await h.run().catch(() => undefined);
    expect(h.updates.filter((u) => u.physicalId === D).length, "T's revert ran first").toBe(1);
    expect(h.updates.filter((u) => u.physicalId === 'role-ud').length).toBe(1);
    const record = h.saved().resources['U'];
    expect(record?.physicalId).toBe('role-ud');
    expect(record?.unsettledProperties ?? [], "U's sent keys were never saved unsettled").toContain('DisplayName');
  }, 60_000);

  it("a carried copy that cannot vouch is in no save made before it is classified, an old link's included", async () => {
    const updateT = { ...updateD, physicalId: D, previousState: rec(D, 'v1') } as CompletedOperation;
    const updateU = {
      ...updateD,
      logicalId: 'U',
      physicalId: 'role-u',
      properties: { DisplayName: 'u2' },
      previousState: rec('role-u', 'u1'),
    } as CompletedOperation;
    // U reverts first; T's copy at role-d2 comes from an earlier run's link that names no identity.
    const h = harness({
      world: {
        segments: [segment(1, [updateT, updateU], linked({ T: [[D, 'role-d2']] }))],
        resources: { T: rec('role-d2', 'v1b'), U: rec('role-u', 'u2') },
        live: [
          ['role-d2', { DisplayName: 'v1b', owner: 'another' }],
          ['role-u', { DisplayName: 'u2' }],
        ],
      },
    });
    await h.run();
    expect(h.updates.some((u) => u.physicalId === 'role-u'), "U's step ran").toBe(true);
    expect(h.updates.filter((u) => u.physicalId === 'role-d2')).toEqual([]);
    const marked = h.stateBodies.filter(
      (body) => body.resources['T']?.physicalId === 'role-d2' && (body.resources['T']?.unsettledProperties ?? []).length > 0
    );
    expect(marked, "a save named T's keys unsettled on a copy no read vouched for").toEqual([]);
  }, 60_000);

  it("a skip's save leaves another carried copy's keys out until its own read passes", async () => {
    const h = harness({ world: twoCarried(), createAnswers: { T: D, U: 'role-ud' }, killAfterPop: 1 });
    await h.run();
    expect(h.live.has('role-ud') && h.live.has(D), 'both copies re-created').toBe(true);
    h.reuse(D, { DisplayName: 'v1b', owner: 'another' });
    h.reuse('role-ud', { DisplayName: 'u1b', owner: 'another' });
    const from = h.stateBodies.length;
    const rerun = await h.run();
    expect(skipsOf(rerun.warnings, 'U', 'role-ud').some((l) => l.includes('AWS no longer answers the identity'))).toBe(true);
    const marked = h.stateBodies
      .slice(from)
      .filter((body) => body.resources['U']?.physicalId === 'role-ud' && (body.resources['U']?.unsettledProperties ?? []).length > 0);
    expect(marked, "a save named U's keys unsettled on the reused id before U's read").toEqual([]);
  }, 60_000);

  it('a revert skipped at its first read leaves no unsettled key on the reused id in any later save', async () => {
    const h = harness({ world: withLaterStep(), createAnswers: D, killAfterPop: 1 });
    await h.run();
    h.reuse(D, { DisplayName: 'v1b', owner: 'another' });
    const from = h.stateBodies.length;
    const rerun = await h.run();
    expect(skipsOf(rerun.warnings, 'T', D).some((l) => l.includes('AWS no longer answers the identity'))).toBe(true);
    expect(h.updates.some((u) => u.physicalId === 'role-u'), "U's step ran").toBe(true);
    const marked = h.stateBodies
      .slice(from)
      .filter((body) => body.resources['T']?.physicalId === D && (body.resources['T']?.unsettledProperties ?? []).length > 0);
    expect(marked, "a save named T's keys unsettled on the reused id").toEqual([]);
  }, 60_000);

  it('within one run, the revert is sent to the copy this run re-created', async () => {
    const h = harness({ world: world(), createAnswers: D });
    await h.run();
    expect(h.updates.filter((u) => u.physicalId === D)).toHaveLength(1);
  }, 60_000);

  it('the re-run reverts the copy while AWS answers the identity its create returned', async () => {
    const h = harness({ world: world(), createAnswers: D, killAfterPop: 1 });
    await h.run();
    const before = h.updates.filter((u) => u.physicalId === D).length;
    const rerun = await h.run();
    expect(h.updates.filter((u) => u.physicalId === D).length, 'the revert was sent').toBe(before + 1);
    expect(rerun.failed).toBe(false);
    expect(h.journal.segments).toEqual([]);
  }, 60_000);

  it('the re-run sends no update to the id another owner took, and keeps the journal', async () => {
    const h = harness({ world: world(), createAnswers: D, killAfterPop: 1 });
    await h.run();
    expect(h.live.has(D)).toBe(true);
    h.reuse(D, { DisplayName: 'v1b', owner: 'another' });
    const rerun = await h.run();
    expect(h.updates.filter((u) => u.physicalId === D), 'an update reached the reused copy').toEqual([]);
    expect(h.live.get(D)).toEqual({ DisplayName: 'v1b', owner: 'another' });
    const skips = skipsOf(rerun.warnings, 'T', D);
    expect(skips).toHaveLength(1);
    expect(skips[0]).toContain('AWS no longer answers the identity of the copy');
    // The rollback would only have reverted it: never suggest deleting a live resource.
    expect(skips[0]).not.toContain('delete it by hand');
    expect(skips[0]).toContain('cdkd deploy');
    expect(rerun.failed).toBe(true);
    expect(h.journal.segments.length).toBeGreaterThan(0);
  }, 60_000);

  it('the evidence write fails, then works on an uninterrupted re-run: no update reaches the reused id', async () => {
    const h = harness({ world: world(), createAnswers: D, failEvidence: true });
    const first = await h.run();
    expect(first.failed).toBe(true);
    h.healEvidence();
    h.reuse(D, { DisplayName: 'v1b', owner: 'another' });
    await h.run();
    expect(h.updates.filter((u) => u.physicalId === D), 'an update reached the reused copy').toEqual([]);
    expect(h.live.get(D)).toEqual({ DisplayName: 'v1b', owner: 'another' });
  }, 60_000);

  it('a delete-first replacement that kept its id (D -> D): the re-run sends nothing to the reused id', async () => {
    const h = harness({
      world: {
        segments: [segment(1, [createD]), segment(2, [updateD]), segment(3, [replace(D, D, 'v1b', 'v2')])],
        resources: { T: rec(D, 'v2') },
        live: [[D, { DisplayName: 'v2' }]],
      },
      createAnswers: D,
      killAfterPop: 1,
    });
    await h.run();
    h.reuse(D, { DisplayName: 'v1b', owner: 'another' });
    await h.run();
    expect(h.updates.filter((u) => u.physicalId === D), 'an update reached the reused copy').toEqual([]);
    expect(h.deletes.filter((id) => id === D && h.live.get(D) === undefined)).toEqual([]);
    expect(h.live.get(D)).toEqual({ DisplayName: 'v1b', owner: 'another' });
  }, 60_000);

  it("a reader on a copy only an earlier run re-created, with no op of its own: the reader pass sends it nothing", async () => {
    const tRecord = { ...rec(R, 'v1'), properties: { DisplayName: 'v1', Reads: 'role-a1' }, dependencies: ['A'] };
    const h = harness({
      world: {
        segments: [segment(1, [replace('role-a0', 'role-a1', 'va0', 'va1', 'A')], linked({ T: [[D, R, 'AROA-made-elsewhere']] }))],
        resources: { A: rec('role-a1', 'va1'), T: tRecord as never },
        live: [
          ['role-a1', { DisplayName: 'va1' }],
          [R, { DisplayName: 'v1', Reads: 'role-a1' }],
        ],
      },
    });
    const run = await h.run();
    expect(h.updates.filter((u) => u.physicalId === R), 'an update reached the reused copy').toEqual([]);
    expect(skipsOf(run.warnings, 'T', R)).toHaveLength(1);
  }, 60_000);

  // S2 changed only T's DeletionPolicy: its rollback restores the record's policy, with no AWS call.
  const policyWorld = (): World => ({
    segments: [
      segment(1, [createD]),
      segment(2, [{ ...updateD, properties: { DisplayName: 'v1' }, previousState: { ...rec(D, 'v1'), deletionPolicy: 'Retain' } } as CompletedOperation]),
      segment(3, [replace(D, E, 'v1', 'v2')]),
    ],
    resources: { T: rec(E, 'v2') },
    live: [[E, { DisplayName: 'v2' }]],
  });

  for (const reused of [false, true]) {
    it(`a policy-only step on that copy across runs: ${reused ? 'skipped once the id is reused' : 'restored while AWS answers its identity'}`, async () => {
      const h = harness({ world: policyWorld(), createAnswers: D, killAfterPop: 1 });
      await h.run();
      if (reused) h.reuse(D, { DisplayName: 'v1', owner: 'another' });
      const rerun = await h.run();
      const skipped = skipsOf(rerun.warnings, 'T', D).some((l) => l.includes('AWS no longer answers the identity'));
      expect(skipped).toBe(reused);
      expect(h.journal.segments.length > 0).toBe(reused);
    }, 60_000);
  }

  for (const [kind, w] of [['revert', world], ['policy-only step', policyWorld]] as const) {
    it(`a ${kind} on that copy whose save landed before the kill: the next re-run takes it as done`, async () => {
      // Pop 1 is run 1's; run 2 dies after the save holding the restored record, before its pop.
      const h = harness({ world: w(), createAnswers: D, killAfterPop: 1, killBeforePop: 2 });
      await h.run();
      await h.run().catch(() => undefined);
      expect(h.saved().resources['T']?.properties).toEqual({ DisplayName: 'v1' });
      const rerun = await h.run();
      expect(skipsOf(rerun.warnings, 'T', D), 'the landed step was skipped as not vouched').toEqual([]);
      expect(rerun.failed).toBe(false);
      expect(h.journal.segments).toEqual([]);
    }, 60_000);

    it(`a ${kind} on the copy this run re-created, killed before its pop: the re-run takes it as done`, async () => {
      const h = harness({ world: w(), createAnswers: D, killBeforePop: 2 });
      await h.run().catch(() => undefined);
      expect(h.saved().resources['T']?.properties).toEqual({ DisplayName: 'v1' });
      await h.run();
      // Only the CREATE's segment may stay: a revert restores the old copy's identity (#9851).
      const left = h.journal.segments.flatMap((s) => s.operations.map((op) => op.changeType));
      expect(left, 'the landed step was skipped as not vouched').not.toContain('UPDATE');
      if (kind === 'policy-only step') expect(left).toEqual([]);
    }, 60_000);

    it(`a ${kind} whose save landed but whose stamp did not: the re-run names why it skips`, async () => {
      const h = harness({ world: w(), createAnswers: D, killAfterPop: 1, killBeforePop: 2 });
      await h.run();
      await h.run().catch(() => undefined);
      for (const s of h.journal.segments) for (const op of s.operations) delete op.maskedValuesLeft;
      const rerun = await h.run();
      const skips = skipsOf(rerun.warnings, 'T', D);
      expect(skips).toHaveLength(1);
      expect(skips[0]).toContain('the record already holds what this update reverts to');
      expect(h.journal.segments.length).toBeGreaterThan(0);
    }, 60_000);
  }

  // The reversal re-creates D's copy under a new id: the record moves to it, as on main.
  const D2 = 'role-d2';
  for (const reused of [false, true]) {
    it(`a re-create under a new id: the re-run ${reused ? 'sends nothing once the id is reused' : 'reverts it while AWS answers its identity'}`, async () => {
      const h = harness({ world: world(), createAnswers: D2, killAfterPop: 1 });
      await h.run();
      expect(h.saved().resources['T']?.physicalId).toBe(D2);
      if (reused) h.reuse(D2, { DisplayName: 'v1b', owner: 'another' });
      const rerun = await h.run();
      expect(h.updates.filter((u) => u.physicalId === D2).length, 'updates sent to the re-created id').toBe(reused ? 0 : 1);
      if (reused) {
        expect(h.live.get(D2)).toEqual({ DisplayName: 'v1b', owner: 'another' });
        expect(skipsOf(rerun.warnings, 'T', D2).some((l) => l.includes('AWS no longer answers the identity'))).toBe(true);
        expect(h.journal.segments.length).toBeGreaterThan(0);
        // Nothing was sent, so nothing is left for the next deploy to send again.
        expect(h.saved().resources['T']?.unsettledProperties ?? []).toEqual([]);
      } else {
        expect(rerun.warnings.filter((l) => l.includes('Skipping T'))).toEqual([]);
      }
    }, 60_000);
  }

  it('a re-create under a new id: an older in-place update reads its identity again after a newer one reverted it', async () => {
    const update = (from: string, to: string) =>
      ({ ...updateD, properties: { DisplayName: to }, previousState: rec(D, from) }) as CompletedOperation;
    const w: World = {
      segments: [segment(1, [createD]), segment(2, [update('v1', 'v1b')]), segment(3, [update('v1b', 'v1c')]), segment(4, [replace(D, E, 'v1c', 'v2')])],
      resources: { T: rec(E, 'v2') },
      live: [[E, { DisplayName: 'v2' }]],
    };
    const h = harness({ world: w, createAnswers: D2, killAfterPop: 1 });
    await h.run();
    // The newer revert lands, then the name is freed and taken before the older one.
    h.armUpdate({ id: D2, reuseAfter: { DisplayName: 'v1b', owner: 'another' } });
    const rerun = await h.run();
    expect(h.updates.filter((u) => u.physicalId === D2), 'only the newer revert reached D2').toHaveLength(1);
    expect(h.live.get(D2)).toEqual({ DisplayName: 'v1b', owner: 'another' });
    expect(skipsOf(rerun.warnings, 'T', D2).some((l) => l.includes('AWS no longer answers the identity'))).toBe(true);
  }, 60_000);

  it('a re-create under a new id reused during a retry backoff: the retry sends nothing', async () => {
    const h = harness({ world: world(), createAnswers: D2, killAfterPop: 1 });
    await h.run();
    h.armUpdate({ id: D2, throttle: { reuse: { DisplayName: 'v1b', owner: 'another' } } });
    const rerun = await h.run();
    expect(h.updates.filter((u) => u.physicalId === D2), 'an update reached the reused id').toEqual([]);
    expect(h.live.get(D2)).toEqual({ DisplayName: 'v1b', owner: 'another' });
    expect(skipsOf(rerun.warnings, 'T', D2).some((l) => l.includes('AWS no longer answers the identity'))).toBe(true);
    // Skipped, not failed: the journal is kept and the record still names the re-created copy.
    expect(rerun.warnings.filter((l) => l.includes('Rollback failed for T'))).toEqual([]);
    expect(h.journal.segments.length).toBeGreaterThan(0);
    expect(h.saved().resources['T']?.physicalId).toBe(D2);
  }, 60_000);

  it('a re-create under a new id reused between the pre-send read and the send: no key is left unsettled', async () => {
    const h = harness({ world: world(), createAnswers: D2, killAfterPop: 1, reuseAfterRead: { id: D2, after: 1 } });
    await h.run();
    const rerun = await h.run();
    expect(h.updates.filter((u) => u.physicalId === D2), 'an update reached the reused id').toEqual([]);
    expect(skipsOf(rerun.warnings, 'T', D2).some((l) => l.includes('AWS no longer answers the identity'))).toBe(true);
    // The next deploy must not re-send keys to another owner's resource.
    expect(h.saved().resources['T']?.unsettledProperties ?? []).toEqual([]);
  }, 60_000);

  it('a skip after an attempt that sent part of the update saves what that attempt owes', async () => {
    const h = harness({ world: world(), createAnswers: D2, killAfterPop: 1 });
    await h.run();
    h.armUpdate({ id: D2, throttle: { reuse: { DisplayName: 'v1b', owner: 'another' }, owes: 'Replicas.InlineCreated' } });
    await h.run();
    const record = h.saved().resources['T'] as { unsettledItems?: Record<string, unknown> } | undefined;
    expect(Object.keys(record?.unsettledItems ?? {}), 'the owed item lives only in memory').toContain('Replicas.InlineCreated');
  }, 60_000);

  it('a provider with no outer retry: the single send reads the identity too', async () => {
    const h = harness({ world: world(), createAnswers: D2, killAfterPop: 1 });
    await h.run();
    h.reuse(D2, { DisplayName: 'v1b', owner: 'another' });
    holder.provider['disableOuterRetry'] = true;
    try {
      await h.run();
    } finally {
      delete holder.provider['disableOuterRetry'];
    }
    expect(h.updates.filter((u) => u.physicalId === D2), 'an update reached the reused id').toEqual([]);
    expect(h.live.get(D2)).toEqual({ DisplayName: 'v1b', owner: 'another' });
  }, 60_000);

  it('a re-create under a new id: a kill after its revert lands leaves the sent keys unsettled in state', async () => {
    const h = harness({ world: world(), createAnswers: D2, killAfterPop: 1 });
    await h.run();
    h.armUpdate({ id: D2, killAfter: true });
    await h.run().catch(() => undefined);
    expect(h.updates.filter((u) => u.physicalId === D2).length).toBe(1);
    const record = h.saved().resources['T'];
    expect(record?.physicalId).toBe(D2);
    expect(record?.unsettledProperties ?? [], 'the record claims the forward values').toContain('DisplayName');
  }, 60_000);

  it('a re-create under a new id in this run: a kill after its revert lands leaves the sent keys unsettled in state', async () => {
    const h = harness({ world: world(), createAnswers: D2 });
    h.armUpdate({ id: D2, killAfter: true });
    await h.run().catch(() => undefined);
    expect(h.updates.filter((u) => u.physicalId === D2).length).toBe(1);
    const record = h.saved().resources['T'];
    expect(record?.physicalId).toBe(D2);
    expect(record?.unsettledProperties ?? [], 'the record claims the forward values').toContain('DisplayName');
  }, 60_000);

  it('the plan shows what the run does: the reverted copy keeps its identity, so the older CREATE deletes it', async () => {
    const h = harness({ world: world(), createAnswers: D, killAfterPop: 1 });
    await h.run();
    const rerun = await h.run();
    const planned = rerun.lines.filter((l) => /^ +- /.test(l) && l.includes(' T ('));
    expect(h.deletes).toContain(D);
    expect(planned.some((l) => l.includes('- delete'))).toBe(true);
    expect(planned.filter((l) => l.includes('- skip'))).toEqual([]);
  }, 60_000);
});

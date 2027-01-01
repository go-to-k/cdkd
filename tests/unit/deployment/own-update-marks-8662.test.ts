/**
 * go-to-k/cdkd#8662: the journaled form of a run's unsettled marks
 * (`FailedOperation.ownUpdateMarked`), unit by unit. The engine paths that
 * write it are driven in `deploy-engine-rollback-unsettled-revert-5505.test.ts`.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  journalOwnUpdateMarks,
  refreshAcceptedWrites,
  stampOwnUpdateMarks,
  syncOwnUpdateMarks,
} from '../../../src/deployment/deploy-engine/execute/own-update-marks.js';
import { ReplacementRunState } from '../../../src/deployment/deploy-engine/replacement/run-state.js';
import { rewriteRollbackJournalFailedOperations } from '../../../src/state/s3-state-backend/rollback-journal.js';
import type { FailedOperation } from '../../../src/deployment/rollback-executor.js';
import type { RollbackJournal } from '../../../src/types/rollback-journal.js';
import { rollbackJournalFake } from '../_rollback-journal-fake.js';

const op = (logicalId: string, changeType: FailedOperation['changeType']): FailedOperation => ({
  logicalId,
  changeType,
  resourceType: 'AWS::ApiGateway::Method',
});

const runState = (accepted: string[] = []): ReplacementRunState => {
  const run = new ReplacementRunState();
  for (const id of accepted) run.acceptedWrites.add(id);
  return run;
};

const marks = (entries: Record<string, string[]>, accepted: string[] = []) =>
  ({
    unsettledMarks: new Map(Object.entries(entries).map(([id, names]) => [id, new Set(names)])),
    replacementRun: runState(accepted),
  }) as unknown as Parameters<typeof stampOwnUpdateMarks>[0];

describe('stampOwnUpdateMarks', () => {
  it('sets the flag on a failed UPDATE with run marks only, and returns what it set', () => {
    const marked = op('M', 'UPDATE');
    const empty = op('E', 'UPDATE');
    const none = op('N', 'UPDATE');
    const create = op('C', 'CREATE');
    const already: FailedOperation = { ...op('A', 'UPDATE'), ownUpdateMarked: true };
    const engine = marks({ M: ['AuthorizerId'], E: [], C: ['X'], A: ['Y'] });
    expect(stampOwnUpdateMarks(engine, [marked, empty, none, create, already])).toEqual([marked]);
    expect(marked.ownUpdateMarked).toBe(true);
    for (const o of [empty, none, create]) expect(o).not.toHaveProperty('ownUpdateMarked');
  });
});

describe('syncOwnUpdateMarks', () => {
  it('sets the flag where marks are left and clears it where a revert dropped them', () => {
    const late = op('L', 'UPDATE');
    const reverted: FailedOperation = { ...op('R', 'UPDATE'), ownUpdateMarked: true };
    const kept: FailedOperation = { ...op('K', 'UPDATE'), ownUpdateMarked: true };
    const none = op('N', 'UPDATE');
    const create = op('C', 'CREATE');
    const engine = marks({ L: ['AuthorizerId'], R: [], K: ['X'], C: ['Y'] });
    expect(syncOwnUpdateMarks(engine, [late, reverted, kept, none, create])).toEqual([late, reverted]);
    expect(late.ownUpdateMarked).toBe(true);
    expect(reverted).not.toHaveProperty('ownUpdateMarked');
    expect(kept.ownUpdateMarked).toBe(true);
    for (const o of [none, create]) expect(o).not.toHaveProperty('ownUpdateMarked');
  });
});

describe('an update AWS accepted a write of, with no mark of its own (go-to-k/cdkd#9326)', () => {
  it('is flagged beside its own marks, and cleared once a revert dropped it', () => {
    const accepted = op('A', 'UPDATE');
    const both = op('B', 'UPDATE');
    const create = op('C', 'CREATE');
    const engine = marks({ B: ['X'] }, ['A', 'B', 'C']);
    expect(stampOwnUpdateMarks(engine, [accepted, both, create])).toEqual([accepted, both]);
    expect(accepted).toEqual({ ...op('A', 'UPDATE'), acceptedWrite: true });
    expect(both).toEqual({ ...op('B', 'UPDATE'), ownUpdateMarked: true, acceptedWrite: true });
    expect(create).toEqual(op('C', 'CREATE'));
    expect(syncOwnUpdateMarks(marks({}), [accepted])).toEqual([accepted]);
    expect(accepted).toEqual(op('A', 'UPDATE'));
  });
});

describe('an update the resource deadline cut off (go-to-k/cdkd#9944)', () => {
  const stamped = (act: (run: ReplacementRunState) => void): FailedOperation => {
    const run = runState();
    act(run);
    const failed = op('A', 'UPDATE');
    stampOwnUpdateMarks(
      { unsettledMarks: new Map(), replacementRun: run } as unknown as Parameters<
        typeof stampOwnUpdateMarks
      >[0],
      [failed]
    );
    return failed;
  };

  it.each<[string, (run: ReplacementRunState) => void, true | undefined]>([
    ['says so once AWS answered after the deadline', (run) => {
      run.cutOffAtDeadline.add('A');
      run.sentIfCutOff.add('A');
    }, true],
    ['says nothing once AWS refused after the deadline', (run) => {
      run.sentIfCutOff.add('A');
      run.cutOffAtDeadline.add('A');
      run.sentIfCutOff.delete('A');
    }, undefined],
    ['says nothing of an update that failed on its own', (run) => void run.sentIfCutOff.add('A'), undefined],
    ['says nothing once it was reverted', (run) => {
      run.sentIfCutOff.add('A');
      run.cutOffAtDeadline.add('A');
      run.forgetAcceptedWrite('A');
    }, undefined],
  ])('%s', (_what, act, accepted) => {
    expect(stamped(act).acceptedWrite).toBe(accepted);
  });
});

describe('noteUpdateRecorded (go-to-k/cdkd#9944)', () => {
  it.each([
    ['an ordinary update', false, { wasReplaced: false }, [true, false]],
    ['one cut off at its deadline', true, { wasReplaced: false }, [true, true]],
    ['a replacement: a force-quit saves the new resource itself', false, { wasReplaced: true }, [false, false]],
    ['one that sent nothing', true, { wasReplaced: false, sentNothing: true }, [false, false]],
  ] as const)('%s', (_what, cutOff, result, [forceQuit, late]) => {
    const run = runState(['A']);
    if (cutOff) run.cutOffAtDeadline.add('A');
    run.noteUpdateRecorded('A', result);
    expect(run.ranAcceptedWrite('A')).toBe(false);
    expect([run.sentIfCutOff.has('A'), run.recordedAfterDeadline.has('A')]).toEqual([
      forceQuit,
      late,
    ]);
    run.forgetAcceptedWrite('A');
    expect(run.recordedAfterDeadline.has('A')).toBe(false);
  });
});

describe('noteUpdateReturned (go-to-k/cdkd#9944)', () => {
  it.each([
    ['an in-place update, whose marks go with it', [], { wasReplaced: false }, true],
    ['a replacement', ['A'], { wasReplaced: true }, false],
    ['one that sent nothing', [], { wasReplaced: false, sentNothing: true }, false],
  ] as const)('%s', (_what, accepted, result, expected) => {
    const run = runState([...accepted]);
    run.noteUpdateReturned('A', result);
    expect(run.ranAcceptedWrite('A')).toBe(expected);
  });
});

describe('refreshAcceptedWrites (go-to-k/cdkd#9944)', () => {
  it('follows an answer that came after the stamp, both ways, and leaves the own marks', () => {
    const run = runState();
    for (const id of ['A', 'B']) run.cutOffAtDeadline.add(id);
    run.sentIfCutOff.add('B');
    const engine = { unsettledMarks: new Map([['A', new Set(['X'])]]), replacementRun: run } as unknown as Parameters<
      typeof stampOwnUpdateMarks
    >[0];
    const ops = [op('A', 'UPDATE'), op('B', 'UPDATE')];
    stampOwnUpdateMarks(engine, ops);
    expect(ops.map((o) => o.acceptedWrite)).toEqual([undefined, true]);

    run.sentIfCutOff.add('A');
    run.sentIfCutOff.delete('B');
    refreshAcceptedWrites(engine, ops);
    expect(ops.map((o) => o.acceptedWrite)).toEqual([true, undefined]);
    expect(ops[0]!.ownUpdateMarked).toBe(true);
  });
});

describe('journalOwnUpdateMarks', () => {
  function backend(journal: RollbackJournal) {
    const put = vi.fn(async (_key: string, body: string) => {
      Object.assign(journal, JSON.parse(body) as RollbackJournal);
    });
    const fake = {
      loadRollbackJournal: async () => journal,
      putRawObject: put,
      getRollbackJournalKey: () => 'k',
    };
    return {
      put,
      stateBackend: rollbackJournalFake({
        rewriteRollbackJournalFailedOperations: (
          s: string,
          r: string,
          rewrite: Parameters<typeof rewriteRollbackJournalFailedOperations>[2]
        ) => rewriteRollbackJournalFailedOperations.call(fake as never, s, r, rewrite),
      }),
    };
  }
  const segment = (runId: string, reason: string, ops: FailedOperation[]) => ({
    runId,
    timestamp: 1,
    reason,
    initialDeploy: false,
    operations: [],
    failedOperations: ops,
  });
  const engine = (stateBackend: unknown, runId: string | undefined) =>
    ({
      stateBackend,
      stackRegion: 'us-east-1',
      logger: { debug: vi.fn() },
      options: runId === undefined ? {} : { eventRecorder: { runId } },
    }) as never;

  const marked = (id: string): FailedOperation => ({ ...op(id, 'UPDATE'), ownUpdateMarked: true });

  it("marks only this run's auto-rollback-started segment's UPDATE ops of the changed ids", async () => {
    const journal = {
      journalVersion: 1,
      stackName: 'S',
      region: 'us-east-1',
      segments: [
        segment('run-0', 'auto-rollback-started', [op('M', 'UPDATE')]),
        segment('run-1', 'auto-rollback-started', [op('M', 'UPDATE'), op('T', 'UPDATE'), op('M', 'CREATE')]),
        segment('run-1', 'auto-rollback-clean', [op('M', 'UPDATE')]),
      ],
    } as unknown as RollbackJournal;
    const b = backend(journal);
    await journalOwnUpdateMarks(engine(b.stateBackend, 'run-1'), 'S', [marked('M')]);
    const flags = journal.segments.map((s) => s.failedOperations!.map((o) => o.ownUpdateMarked));
    expect(flags).toEqual([[undefined], [true, undefined, undefined], [undefined]]);
  });

  it('clears the flag of an op whose marks a revert dropped, in that segment only', async () => {
    const journal = {
      journalVersion: 1,
      stackName: 'S',
      region: 'us-east-1',
      segments: [
        segment('run-0', 'auto-rollback-started', [marked('M')]),
        segment('run-1', 'auto-rollback-started', [marked('M'), marked('T')]),
      ],
    } as unknown as RollbackJournal;
    const b = backend(journal);
    await journalOwnUpdateMarks(engine(b.stateBackend, 'run-1'), 'S', [op('M', 'UPDATE')]);
    const flags = journal.segments.map((s) => s.failedOperations!.map((o) => o.ownUpdateMarked));
    expect(flags).toEqual([[true], [undefined, true]]);
    expect(journal.segments[1]!.failedOperations![0]).not.toHaveProperty('ownUpdateMarked');
  });

  it('writes nothing without a run id, or with nothing changed', async () => {
    const journal = {
      journalVersion: 1,
      stackName: 'S',
      region: 'us-east-1',
      segments: [segment('run-1', 'auto-rollback-started', [op('M', 'UPDATE')])],
    } as unknown as RollbackJournal;
    const b = backend(journal);
    await journalOwnUpdateMarks(engine(b.stateBackend, undefined), 'S', [marked('M')]);
    await journalOwnUpdateMarks(engine(b.stateBackend, 'run-1'), 'S', []);
    expect(b.put).not.toHaveBeenCalled();
  });

  it('is best-effort: a failed rewrite is logged, never thrown', async () => {
    const failing = rollbackJournalFake({
      rewriteRollbackJournalFailedOperations: async () => {
        throw new Error('AccessDenied');
      },
    });
    const e = engine(failing, 'run-1') as unknown as { logger: { debug: ReturnType<typeof vi.fn> } };
    await expect(journalOwnUpdateMarks(e as never, 'S', [marked('M')])).resolves.toBeUndefined();
    expect(e.logger.debug).toHaveBeenCalledWith(expect.stringContaining("failed update's own marks"));
  });
});

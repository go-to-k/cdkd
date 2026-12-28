/**
 * go-to-k/cdkd#9446: the automatic rollback saves a re-create's evidence to the journal before the
 * state save of the same step, so a `cdkd rollback` after an interrupt still reads it.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { rollbackStepHooks } from '../../../src/deployment/deploy-engine/rollback/step-saves.js';
import { RevertWriteMarks } from '../../../src/deployment/rollback-executor/revert-write-marks.js';

describe('rollbackStepHooks (#9446)', () => {
  it('runs the evidence save before each state save, in the same queue', async () => {
    const calls: string[] = [];
    const revisionMoves = new Map();
    const hooks = rollbackStepHooks(
      {
        host: {},
        stackName: 'S',
        reverts: new RevertWriteMarks([], {}),
        saveRecreatedCopies: vi.fn(async (progress) => {
          expect(progress.revisionMoves).toBe(revisionMoves);
          calls.push('evidence');
        }),
        save: vi.fn(async () => {
          calls.push('state');
          return true;
        }),
      },
      { orphaned: [], rolledBackCreates: [], superseded: [], revisionMoves }
    );
    await hooks.afterOp('A');
    await hooks.afterOp('B');
    expect(calls).toEqual(['evidence', 'state', 'evidence', 'state']);
  });
});

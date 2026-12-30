/**
 * A rollback step that removes a new copy no later step can keep (a delete-first reversal, the
 * re-create of a reversal whose new copy no entry can list) runs only once the steps that may keep
 * a copy reading it have run, and refuses when one of them kept such a copy.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { supersededResourcesOf } from '../../../src/deployment/superseded-resources.js';
import { replaySteps } from '../../../src/deployment/rollback-executor/plan.js';
import { copyDeletingSteps } from '../../../src/deployment/rollback-executor/listed-copy-readers.js';
import {
  refuseRemovingOrphanReadersCopy,
  settledReadersWhy,
  type NewCopyReaders,
} from '../../../src/deployment/rollback-executor/replay-scope.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';
import { rec, runScenario, L_NEW, T_NEW, TYPE } from './_listed-copy-readers-driver.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const listedIds = (run: Awaited<ReturnType<typeof runScenario>>): string[] =>
  supersededResourcesOf(run.saved).map((e) => e.state.physicalId);

describe('a two-step reversal whose new copy cannot be listed (#9393)', () => {
  it('reverses it when a dependent whose re-create needs it runs after and deletes its copy', async () => {
    const run = await runScenario({
      arm: 'renamed',
      source: 'recorded',
      shape: 'settled',
      automatic: false,
      unlistableTarget: true,
      oldReadsTarget: true,
    });
    expect(run.steps).toEqual(['T:recreate', 'L:all', 'R:all', 'T:delete-new']);
    expect(run.result.failures).toBe(0);
    expect(run.state['T']?.physicalId).toBe('t-old-2');
    expect(run.state['L']?.physicalId).toBe('l-old-2');
    expect(run.deleted).toEqual(expect.arrayContaining([L_NEW, T_NEW]));
  });

  it('reverses it once a dependent that ran first deleted its copy', async () => {
    const run = await runScenario({
      arm: 'renamed',
      source: 'recorded',
      shape: 'settled',
      automatic: false,
      unlistableTarget: true,
    });
    expect(run.steps).toEqual(['L:all', 'T:recreate', 'R:all', 'T:delete-new']);
    expect(run.state['T']?.physicalId).toBe('t-old-2');
    expect(run.deleted).toEqual(expect.arrayContaining([L_NEW, T_NEW]));
  });

  it('reverses as before once the new copy can be listed', async () => {
    const run = await runScenario({
      arm: 'renamed',
      source: 'recorded',
      shape: 'unheld',
      automatic: false,
      oldReadsTarget: true,
    });
    expect(run.state['T']?.physicalId).toBe('t-old-2');
    expect(listedIds(run)).toEqual(expect.arrayContaining([T_NEW, L_NEW]));
  });

  it("deletes a created dependent first, so the re-create sees that it stayed", async () => {
    const run = await runScenario({
      arm: 'renamed',
      source: 'loaded',
      shape: 'settled',
      automatic: false,
      unlistableTarget: true,
      failingCreatedReader: true,
    });
    expect(run.steps.indexOf('C:all')).toBeLessThan(run.steps.indexOf('T:recreate'));
    expect(run.deleted).not.toContain(T_NEW);
    expect(run.state['T']?.physicalId).toBe(T_NEW);
    expect(run.warnings).toContainEqual(
      expect.stringContaining(
        'Not reversing the replacement of T: C, whose copy stays after its rollback step failed'
      )
    );
  });
});

describe('a delete-first reversal under a kept chain (#9393)', () => {
  for (const unlistable of [false, true]) {
    it(`waits for the created resource reading it, and holds once that one is kept (unlistable: ${unlistable})`, async () => {
      const run = await runScenario({
        arm: 'create',
        source: 'loaded',
        shape: 'unheld',
        automatic: false,
        targetReadsReplaced: 'delete-first',
        unlistableRead: unlistable,
      });
      expect(run.steps).toEqual(['T:all', 'A:all']);
      expect(run.deleted).toEqual([]);
      expect(run.state['T']?.physicalId).toBe(T_NEW);
      expect(run.state['A']?.physicalId).toBe('a-new');
      // T stays kept on every re-run: the reversal ends settled, naming `cdkd deploy`.
      expect(run.result.failures).toBe(0);
      expect(run.result.skipped).toBe(1);
      expect(run.warnings).toContainEqual(
        expect.stringContaining(
          "not reversing the replacement of A: T, which this rollback keeps in state, still uses its new resource (a-new), which this reversal cannot keep, so it is left as the deploy made it. Run 'cdkd deploy S' to re-converge it."
        )
      );
      // A was never re-created: no warning says it was.
      expect(run.warnings.filter((w) => w.includes('Rollback re-created A'))).toEqual([]);
    });
  }

  it('refuses the same way when the new copy reuses the old id (a custom name)', async () => {
    const run = await runScenario({
      arm: 'create',
      source: 'loaded',
      shape: 'unheld',
      automatic: false,
      targetReadsReplaced: 'delete-first',
      sameIdRead: true,
    });
    expect(run.steps).toEqual(['T:all', 'A:all']);
    expect(run.deleted).toEqual([]);
    expect(run.state['A']?.properties).toEqual({ DisplayName: 'a-new' });
    expect(run.warnings).toContainEqual(
      expect.stringContaining('not reversing the replacement of A: T, which this rollback keeps in state')
    );
  });

  it('names the way out a nested revert has, not --orphan', async () => {
    const run = await runScenario({
      arm: 'inline',
      source: 'loaded',
      shape: 'settled',
      automatic: false,
      deleteFirst: true,
      failingCreatedReader: true,
      nested: true,
    });
    const refusal = run.warnings.find((w) => w.includes('Not reversing the replacement of T'));
    expect(refusal).toContain('where cdkd rollback --orphan cannot reach it');
    expect(refusal).not.toContain('re-run with --orphan');
  });

  it('reverses it when nothing keeps the created resource', async () => {
    const run = await runScenario({
      arm: 'create',
      source: 'loaded',
      shape: 'settled',
      automatic: false,
      targetReadsReplaced: 'delete-first',
    });
    expect(run.deleted).toEqual([T_NEW, 'a-new']);
    expect(run.state['A']?.physicalId).toBe('a-old-2');
  });

  it('reverses both when a dependent whose re-create needs its old copy runs after', async () => {
    const run = await runScenario({
      arm: 'inline',
      source: 'recorded',
      shape: 'settled',
      automatic: false,
      deleteFirst: true,
      oldReadsTarget: true,
    });
    expect(run.steps).toEqual(['T:all', 'L:all']);
    expect(run.result.failures).toBe(0);
    expect(run.state['T']?.physicalId).toBe('t-old-2');
    expect(run.deleted).toEqual([T_NEW, L_NEW]);
  });

  it('waits for a dependent reversed delete-first that completed before it', async () => {
    const run = await runScenario({
      arm: 'inline',
      source: 'recorded',
      shape: 'settled',
      automatic: false,
      deleteFirst: true,
      readerDeleteFirst: true,
    });
    expect(run.steps).toEqual(['L:all', 'T:all']);
    expect(run.result.failures).toBe(0);
    expect(run.deleted).toEqual([L_NEW, T_NEW]);
  });

  it('refuses over a created resource whose delete failed', async () => {
    const run = await runScenario({
      arm: 'inline',
      source: 'loaded',
      shape: 'settled',
      automatic: false,
      deleteFirst: true,
      failingCreatedReader: true,
    });
    expect(run.deleted).not.toContain(T_NEW);
    expect(run.state['T']?.physicalId).toBe(T_NEW);
  });
});

describe('a reversal held for a copy that stays (#9393)', () => {
  it('holds what its own new copy reads too', async () => {
    const run = await runScenario({
      arm: 'inline',
      source: 'loaded',
      shape: 'unheld',
      automatic: false,
      deleteFirst: true,
      targetReadsReplaced: 'delete-first',
    });
    expect(run.deleted).toEqual([]);
    expect(run.state['T']?.physicalId).toBe(T_NEW);
    expect(run.state['A']?.physicalId).toBe('a-new');
    expect(run.result.failures).toBe(0);
    expect(run.warnings).toContainEqual(
      expect.stringContaining('not reversing the replacement of A: T, which this rollback keeps in state')
    );
  });

  it('reverses over a copy this replay deletes once nothing reads it, before the reversal', async () => {
    const run = await runScenario({
      arm: 'inline',
      source: 'loaded',
      shape: 'unheld',
      automatic: false,
      deleteFirst: true,
      movedInPlace: true,
      queuedCleanup: true,
    });
    expect(run.steps).toEqual(['L:all', 'T:all']);
    expect(run.deleted.indexOf('l-1')).toBeGreaterThanOrEqual(0);
    expect(run.deleted.indexOf('l-1')).toBeLessThan(run.deleted.indexOf(T_NEW));
    expect(run.state['T']?.physicalId).not.toBe(T_NEW);
    expect(run.result.failures).toBe(0);
    expect(run.warnings.some((w) => w.includes('Not reversing the replacement of T'))).toBe(false);
  });

  const scopeWith = (readers: NewCopyReaders) =>
    ({
      op: { logicalId: 'T', changeType: 'UPDATE', resourceType: TYPE },
      stackName: 'S',
      ctx: {},
      mask: (t: string) => t,
      readersOnNewCopy: () => readers,
    }) as unknown as Parameters<typeof refuseRemovingOrphanReadersCopy>[0];
  const codeOf = (readers: NewCopyReaders): unknown => {
    try {
      refuseRemovingOrphanReadersCopy(scopeWith(readers), rec('t-new'), true);
    } catch (error) {
      return (error as { code?: unknown }).code;
    }
    return undefined;
  };

  it('settles over a listed copy, but fails over one this replay still deletes', () => {
    const listed = { blocking: [], settled: ['L'], settledListed: ['L'] };
    expect(codeOf(listed)).toBe('ROLLBACK_NEW_COPY_HELD');
    expect(codeOf({ ...listed, settledListedQueued: ['L'] })).toBe('ROLLBACK_NEW_COPY_IN_USE');
    expect(codeOf({ ...listed, settledListedQueued: ['L'], settledKept: ['K'], settled: ['K', 'L'] })).toBe(
      'ROLLBACK_NEW_COPY_IN_USE'
    );
    expect(codeOf({ ...listed, failedCopies: ['L'] })).toBe('ROLLBACK_NEW_COPY_IN_USE');
    expect(codeOf({ blocking: [], settled: [] })).toBeUndefined();
  });

  it("names a re-run for a reader whose copy this replay's cleanup still deletes at its end", () => {
    const readers = { blocking: [], settled: ['L'], settledListed: ['L'], settledListedQueued: ['L'] };
    let message = '';
    try {
      refuseRemovingOrphanReadersCopy(scopeWith(readers), rec('t-new'), true);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain(
      'Not reversing the replacement of T: L, whose copy it moved off is deleted at the end of this rollback unless another resource still reads it'
    );
    expect(message).toContain('if this rollback deletes that copy at its end, re-running `cdkd rollback');
  });
});

describe('a two-step reversal of what a kept created resource reads (#9393)', () => {
  it('refuses when its new copy cannot be listed', async () => {
    const run = await runScenario({
      arm: 'create',
      source: 'loaded',
      shape: 'unheld',
      automatic: false,
      targetReadsReplaced: 'renamed',
      unlistableRead: true,
    });
    expect(run.steps.indexOf('T:all')).toBeLessThan(run.steps.indexOf('A:recreate'));
    expect(run.deleted).not.toContain('a-new');
    expect(run.state['A']?.physicalId).toBe('a-new');
  });
});

describe('a one-step reversal under a created resource whose delete failed (#9393)', () => {
  it('keeps the new copy listed', async () => {
    const run = await runScenario({
      arm: 'inline',
      source: 'loaded',
      shape: 'settled',
      automatic: false,
      failingCreatedReader: true,
    });
    expect(run.deleted).not.toContain(T_NEW);
    expect(run.state['T']?.physicalId).toBe('t-old-2');
    expect(listedIds(run)).toContain(T_NEW);
    expect(run.warnings).toContainEqual(
      expect.stringContaining(
        'the new resource (t-new) was not deleted: C, whose copy stays after its rollback step failed, still uses it.'
      )
    );
  });
});

describe('copyDeletingSteps', () => {
  const create = (id: string): CompletedOperation => ({
    logicalId: id,
    changeType: 'CREATE',
    resourceType: TYPE,
    provisionedBy: 'sdk',
    physicalId: `${id.toLowerCase()}-1`,
  });
  const revert = (id: string): CompletedOperation => ({
    logicalId: id,
    changeType: 'UPDATE',
    resourceType: TYPE,
    provisionedBy: 'sdk',
    physicalId: `${id.toLowerCase()}-1`,
    previousState: { ...rec(`${id.toLowerCase()}-1`, ['T']), properties: { DisplayName: 'x' } },
  });
  const replaced = (id: string): CompletedOperation => ({
    logicalId: id,
    changeType: 'UPDATE',
    resourceType: TYPE,
    provisionedBy: 'sdk',
    physicalId: `${id.toLowerCase()}-new`,
    previousState: rec(`${id.toLowerCase()}-old`, ['T']),
  });

  it('names created resources and reversals with their dependencies, not reverts or orphans', () => {
    const state = {
      T: rec('t-1'),
      C: rec('c-1', ['T']),
      R: rec('r-1', ['T']),
      X: rec('x-new', ['T']),
      O: rec('o-1', ['T']),
      U: rec('u-1', ['Other']),
    };
    const ops = [create('T'), create('C'), revert('R'), replaced('X'), create('O'), create('U')];
    const steps = replaySteps(ops, structuredClone(state));
    const deps = new Map(
      [...copyDeletingSteps(steps, state, new Set(['O']))].map(([step, d]) => [step.op.logicalId, d])
    );
    expect([...deps.keys()].sort()).toEqual(['C', 'T', 'U', 'X']);
    expect(deps.get('U')).toEqual(['Other']);
  });

  it('skips a created resource the record no longer names, and a malformed dependency list', () => {
    const state = {
      C: rec('c-other', ['T']),
      M: { ...rec('m-1'), dependencies: 'T' as unknown as string[] },
    };
    const steps = replaySteps([create('C'), create('M')], structuredClone(state));
    expect([...copyDeletingSteps(steps, state, new Set())].map(([step]) => step.op.logicalId)).toEqual([]);
  });

  it('settledReadersWhy names a failed reader, alone and mixed', () => {
    expect(settledReadersWhy({ blocking: [], settled: ['F'], failedCopies: ['F'] })).toBe(
      'whose copy stays after its rollback step failed'
    );
    expect(
      settledReadersWhy({ blocking: [], settled: ['K', 'F'], settledKept: ['K'], failedCopies: ['F'] })
    ).toBe('kept in state by this rollback or with a copy its failed rollback step kept');
  });
});

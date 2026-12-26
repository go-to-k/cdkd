/**
 * go-to-k/cdkd#9401: a rollback that refuses or fails to reverse a replacement of T leaves T's
 * record on its new copy. A dependent L whose configuration before the deploy names T's old copy
 * is then held, not put back onto a copy that is not there: counted as failed and kept in the
 * journal while T's reversal is retried, settled when T stays as the deploy made it.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { runScenario } from './_listed-copy-readers-driver.js';
import { rec, runHold } from './_unrestored-dependency-driver.js';
import {
  replayRollback,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { markNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';
import {
  noteRevertFailure,
  revertsRefusedAsInvalid,
} from '../../../src/deployment/rollback-executor/invalid-refusals.js';
import {
  orphanedReplacements,
  unrestoredAfter,
  heldBehind,
  leftDependencyHold,
  unrestoredDependencyRefusal,
} from '../../../src/deployment/rollback-executor/unrestored-replacements.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

describe("a dependent of a replacement whose reversal was refused (#9401's example)", () => {
  it('is not re-created from its old record, which names the copy never restored', async () => {
    const run = await runScenario({
      arm: 'inline',
      deleteFirst: true,
      source: 'recorded',
      shape: 'settled',
      oldReadsTarget: true,
      failingCreatedReader: true,
      automatic: false,
    });
    expect(run.state['T']?.physicalId).toBe('t-new');
    expect(run.state['L']?.physicalId).toBe('l-new');
    expect([...run.live].sort()).toEqual(['c-1', 'l-new', 't-new']);
    expect(run.deleted).toEqual([]);
    // C's delete, T's refusal and L's hold: each keeps the journal for the re-run.
    expect(run.result.failures).toBe(3);
    expect(run.warnings).toContainEqual(
      '  Rollback failed for L (UPDATE): Not reverting L: its configuration before the deploy names the copy of T from before it, and the reversal of T failed above, so that copy is not back. cdkd sent nothing for L; the rollback journal keeps it. Re-run `cdkd rollback` once that failure is fixed, or pass --orphan for T to keep it as the deploy made it, which leaves L as it is too.'
    );
    // T was never re-created, so nothing says it was.
    expect(run.warnings.filter((w) => w.includes('Rollback re-created T'))).toEqual([]);
  });
});

describe('the hold converges', () => {
  it('a re-run reverts L once the failure holding T is fixed', async () => {
    const first = await runHold({
      target: 'delete-first',
      mode: 'refused',
      dependent: 'recreate',
    });
    expect(first.state['L']?.physicalId).toBe('l-new');
    expect(first.completed.failures).toBe(3);
    const second = await runHold({
      target: 'delete-first',
      mode: 'refused',
      dependent: 'recreate',
      fixed: true,
      rerun: { state: first.state, live: first.live },
    });
    expect(second.completed.failures).toBe(0);
    expect(second.state['T']?.physicalId).toBe('t-old-2');
    expect(second.state['L']?.physicalId).toBe('l-old-2');
    expect(second.live.has('l-new')).toBe(false);
  });

  it('a held T settles L on every run, so the journal does not keep refusing', async () => {
    for (const dependent of ['inplace', 'recreate', 'delete-first', 'readopt'] as const) {
      const first = await runHold({
        target: 'delete-first',
        mode: 'held',
        dependent,
      });
      const second = await runHold({
        target: 'delete-first',
        mode: 'held',
        dependent,
        rerun: { state: first.state, live: first.live },
      });
      for (const run of [first, second]) {
        expect(run.completed.failures).toBe(0);
        expect(run.completed.skipped).toBe(2);
        expect(run.dependentWritten).toBe(false);
      }
    }
  });

  it('a failed op behind a held T settles on every run, so the journal does not keep refusing', async () => {
    for (const dependent of ['failed-revert', 'late-recreate'] as const) {
      const first = await runHold({ target: 'delete-first', mode: 'held', dependent });
      const second = await runHold({
        target: 'delete-first',
        mode: 'held',
        dependent,
        rerun: { state: first.state, live: first.live },
      });
      for (const run of [first, second]) {
        expect(run.failedFailures).toBe(0);
        expect(run.dependentWritten).toBe(false);
        expect(run.failedRemaining.map((op) => op.logicalId)).toEqual(['L']);
      }
    }
  });

  it('a held revert leaves the revert-failure ledger as it was', async () => {
    noteRevertFailure('S', 'us-east-1', 'L', true);
    await runHold({ target: 'delete-first', mode: 'refused', dependent: 'inplace' });
    expect(revertsRefusedAsInvalid('S', 'us-east-1')).toContain('L');
  });

  it("a T whose record a later attempt moved to a third id is not restored by L's revert either", async () => {
    const state = {
      T: rec('t-later'),
      L: rec('l-1', ['T']),
    };
    const run = await runHold({
      target: 'delete-first',
      mode: 'restored',
      dependent: 'inplace',
      rerun: { state, live: new Set(['t-later', 'l-1']) },
    });
    expect(run.state['T']?.physicalId).toBe('t-later');
    expect(run.dependentWritten).toBe(false);
    expect(run.warnings).toContainEqual(
      expect.stringContaining('Rollback: leaving L as the deploy left it')
    );
  });

  it('`--orphan` for T leaves L as the deploy made it, naming the deploy that re-converges it', async () => {
    const run = await runHold({
      target: 'delete-first',
      mode: 'orphan',
      dependent: 'inplace',
    });
    expect(run.completed.failures).toBe(0);
    expect(run.completed.skipped).toBe(1);
    expect(run.calls.filter((c) => c.endsWith(' L') || c.includes(' L '))).toEqual([]);
    expect(run.warnings).toContainEqual(
      "  Rollback: leaving L as the deploy left it: its configuration before the deploy names the copy of T from before it, and this rollback does not restore T, so that copy is not back. cdkd sent nothing for L. Run 'cdkd deploy S' to re-converge it."
    );
  });

  it("L stays on its forward record, beside T's new copy it reads", async () => {
    const run = await runHold({
      target: 'delete-first',
      mode: 'held',
      dependent: 'recreate',
    });
    expect(run.live.has('l-new')).toBe(true);
    expect(run.live.has('t-new')).toBe(true);
    expect(run.state['L']).toMatchObject({ physicalId: 'l-new', dependencies: ['T'] });
  });
});

describe('a failed op whose old configuration names T', () => {
  for (const dependent of ['failed-revert', 'late-recreate'] as const) {
    it(`${dependent}: refused before any call, and kept for the re-run`, async () => {
      const run = await runHold({
        target: 'delete-first',
        mode: 'recreate-fails',
        dependent,
      });
      expect(run.calls.filter((c) => c === 'update L' || c === 'create L')).toEqual([]);
      // Not even a read: the refusal settles before the check for a resource deleted outside.
      expect(run.calls.filter((c) => c.startsWith('read l-'))).toEqual([]);
      expect(run.failedFailures).toBe(1);
      expect(run.failedRemaining.map((op) => op.logicalId)).toEqual(['L']);
      expect(run.warnings).toContainEqual(
        expect.stringContaining(
          'Rollback failed for failed-op L (UPDATE): Not reverting L: its configuration before the deploy names the copy of T from before it, and the reversal of T failed above'
        )
      );
    });
  }
});

describe('the refusal', () => {
  it('settles behind a replacement this rollback does not restore, naming the deploy', () => {
    const held = heldBehind(
      {
        physicalId: 'l-1',
        resourceType: 'AWS::SNS::Topic',
        properties: {},
        dependencies: ['T', 'U', 'L'],
      },
      'L',
      new Map([
        ['T', 'left'],
        ['L', 'failed'],
      ])
    );
    expect(held).toEqual({ failed: [], left: ['T'] });
    expect(leftDependencyHold('L', held!, 'S', {}).message).toBe(
      "  Rollback: leaving L as the deploy left it: its configuration before the deploy names the copy of T from before it, and this rollback does not restore T, so that copy is not back. cdkd sent nothing for L. Run 'cdkd deploy S' to re-converge it."
    );
    expect(leftDependencyHold('L', held!, 'S', { nestedChildRevert: true }).message).toContain(
      'Re-deploy the top-level stack with `cdkd deploy`'
    );
  });

  it('inside a nested stack revert names the parent rollback, not --orphan', () => {
    const message = unrestoredDependencyRefusal(
      'L',
      { failed: ['T'], left: [] },
      { region: 'us-east-1', nestedChildRevert: true }
    ).message;
    expect(message).toContain('re-run the rollback of the top-level stack');
    expect(message).not.toContain('pass --orphan');
    expect(
      leftDependencyHold('L', { failed: [], left: ['T'] }, 'P~C', { nestedChildStack: 'P~C' })
        .message
    ).toContain('Re-deploy the top-level stack');
  });

  it('reads nothing but a replacement still on its new copy', () => {
    expect(heldBehind(undefined, 'L', new Map([['T', 'failed']]))).toBeUndefined();
    expect(heldBehind({ physicalId: 'x', resourceType: 'T', properties: {} }, 'L', new Map())).toBe(
      undefined
    );
  });
});

describe('the passes that decide a failed op before or beside T', () => {
  const silent = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    setLevel: () => undefined,
    child: () => silent,
  } as unknown as RollbackExecutorContext['logger'];
  const topic = (physicalId: string, dependencies: string[] = []): ResourceState => ({
    physicalId,
    resourceType: 'AWS::SNS::Topic',
    properties: { DisplayName: physicalId },
    attributes: {},
    dependencies,
    provisionedBy: 'sdk',
  });
  const replacement: CompletedOperation = {
    logicalId: 'T',
    changeType: 'UPDATE',
    resourceType: 'AWS::SNS::Topic',
    provisionedBy: 'sdk',
    physicalId: 't-new',
    previousState: topic('t-old'),
    oldDeletedBeforeCreate: true,
  };

  it('an --orphan of T is known to the first failed-op pass, before any reversal', () => {
    const state = { T: topic('t-new') };
    expect(orphanedReplacements([replacement], state, new Set(['T']))).toEqual(
      new Map([['T', 'left']])
    );
    // A re-run after T's reversal ran: back on its old copy, nothing to wait for.
    expect(orphanedReplacements([replacement], { T: topic('t-old') }, new Set(['T']))).toEqual(
      new Map()
    );
    // A same-id copy keeps the id but not what the old configuration named.
    const sameId = { ...replacement, previousState: topic('t-new') };
    expect(orphanedReplacements([sameId], state, new Set(['T']))).toEqual(new Map([['T', 'left']]));
    // A third id holding the old properties is another copy: still unrestored.
    expect(
      orphanedReplacements(
        [replacement],
        { T: { ...topic('t-later'), properties: { DisplayName: 't-old' } } },
        new Set(['T'])
      )
    ).toEqual(new Map([['T', 'left']]));
    // ...unless an earlier run already put its old configuration back.
    const reverted = {
      ...sameId,
      properties: { DisplayName: 't-new' },
      previousState: { ...topic('t-new'), properties: { DisplayName: 't-before' } },
    };
    expect(orphanedReplacements([reverted], { T: reverted.previousState }, new Set(['T']))).toEqual(
      new Map()
    );
  });

  it('a step that moved neither the id nor the type put no copy back', () => {
    const typed = (resourceType: string): ResourceState => ({ ...topic('t-new'), resourceType });
    expect(unrestoredAfter(replacement, typed('A'), typed('A'), false)).toBe('left');
    expect(unrestoredAfter(replacement, typed('A'), typed('A'), true)).toBe('failed');
    expect(unrestoredAfter(replacement, typed('A'), typed('B'), false)).toBeUndefined();
    expect(unrestoredAfter(replacement, typed('A'), undefined, false)).toBe('left');
  });

  it("a custom resource awaiting its handler still waits for its own dependency's step", async () => {
    const handler: CompletedOperation = {
      logicalId: 'H',
      changeType: 'UPDATE',
      resourceType: 'AWS::SNS::Topic',
      provisionedBy: 'sdk',
      physicalId: 'h-1',
      previousState: { ...topic('h-1'), properties: { DisplayName: 'h-before' } },
    };
    const provider = {
      create: vi.fn(async () => {
        throw markNonRetryable(
          new ProvisioningError('InvalidParameter: no', 'AWS::SNS::Topic', 'T')
        );
      }),
      delete: vi.fn(async () => undefined),
      update: vi.fn(async (_l: string, physicalId: string) => ({ physicalId, wasReplaced: false })),
      readCurrentState: vi.fn(async () => RESOURCE_NOT_FOUND),
    };
    const ctx: RollbackExecutorContext = {
      region: 'us-east-1',
      logger: silent,
      providerRegistry: {
        getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
        getProvider: () => provider,
      } as unknown as RollbackExecutorContext['providerRegistry'],
    };
    const custom = {
      logicalId: 'L',
      changeType: 'UPDATE',
      resourceType: 'Custom::Thing',
      physicalId: 'l-1',
      previousState: topic('l-1', ['T', 'H']),
    } as unknown as FailedOperation;
    const seen: Array<Map<string, string>> = [];
    const run = vi.fn(async (_ops: FailedOperation[], unrestored: ReadonlyMap<string, string>) => {
      seen.push(new Map(unrestored));
      return { interrupted: false, movedUpstreams: [] };
    });
    await replayRollback([replacement, handler], { T: topic('t-new'), H: topic('h-1') }, 'S', ctx, {
      lateFailedOps: { ops: [custom], run, awaits: new Map([[custom, new Set(['H'])]]) },
    });
    expect(run).toHaveBeenCalledOnce();
    expect(seen[0]?.get('T')).toBe('failed');
  });
});

describe('a held dependent that also reads a secret of a resource put back', () => {
  const masked = (name: string): ResourceState => ({
    ...rec('l-1', ['T', 'P'], name),
    properties: { DisplayName: name, Value: '***' },
  });

  it('is marked, so the next deploy looks at the secret it kept', async () => {
    const op = {
      changeType: 'UPDATE',
      resourceType: 'AWS::SNS::Topic',
      provisionedBy: 'sdk',
    } as const;
    const operations: CompletedOperation[] = [
      { ...op, logicalId: 'T', physicalId: 't-new', previousState: rec('t-old') },
      {
        ...op,
        logicalId: 'P',
        physicalId: 'p-1',
        previousState: rec('p-1', [], 'before'),
        secretMoves: {},
      },
      {
        ...op,
        logicalId: 'L',
        physicalId: 'l-1',
        previousState: masked('before'),
        secretMoves: { Value: 'producer' },
      },
    ];
    const state: Record<string, ResourceState> = {
      T: rec('t-new'),
      P: rec('p-1', [], 'after'),
      L: masked('after'),
    };
    const sent: string[] = [];
    const provider = {
      create: vi.fn(),
      update: vi.fn(async (id: string, physicalId: string) => {
        sent.push(id);
        return { physicalId, wasReplaced: false };
      }),
      delete: vi.fn(),
      getAttribute: vi.fn(),
      readCurrentState: vi.fn(async () => ({})),
    };
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const ctx = {
      logger: { ...logger, child: () => logger },
      region: 'us-east-1',
      providerRegistry: {
        getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
        getProvider: () => provider,
        getCloudControlProvider: () => provider,
      },
    } as unknown as RollbackExecutorContext;
    await replayRollback(operations, state, 'S', ctx, { orphanLogicalIds: new Set(['T']) });
    expect(sent).toEqual(['P']);
    expect(state['P']?.properties).toEqual({ DisplayName: 'before' });
    expect(state['L']?.properties?.['DisplayName']).toBe('after');
    expect(state['L']?.secretResends).toEqual({ Value: { move: 'unknown' } });
  });
});

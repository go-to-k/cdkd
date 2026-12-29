/**
 * A rollback over a modelled AWS where `L`'s configuration before the deploy names `T`, a resource
 * the failed deploy replaced under another id, and `T`'s reversal may not run (#9401).
 */
import { vi } from 'vite-plus/test';
import {
  replayFailedOperations,
  replayRollback,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
  type RollbackReplayResult,
} from '../../../src/deployment/rollback-executor.js';
import { laterFailedOpPasses } from '../../../src/cli/commands/rollback/deferred-readers.js';
import { segmentCleanupOptions } from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import { supersededResourcesOf } from '../../../src/deployment/superseded-resources.js';
import { markNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

export const TYPE = 'AWS::SNS::Topic';

/**
 * How T's replacement was made: its old copy deleted first, re-created first, or kept; or deleted
 * first under the same id (a custom name).
 */
export type TargetArm = 'delete-first' | 'renamed' | 'readopt' | 'same-id';
/**
 * Why T's reversal does or does not run: it does (`restored`); a created reader whose delete fails
 * holds its new copy (`refused`); its re-create fails (`recreate-fails`); a listed copy, which
 * stays on every re-run, holds it (`held`); `--orphan` names it (`orphan`).
 */
export type TargetMode = 'restored' | 'refused' | 'recreate-fails' | 'held' | 'orphan';
/** The arm writing L's configuration before the deploy. */
export type DependentArm =
  'inplace' | 'recreate' | 'delete-first' | 'readopt' | 'failed-revert' | 'late-recreate';

export const TARGET_ARMS: readonly TargetArm[] = ['delete-first', 'renamed', 'readopt', 'same-id'];
export const TARGET_MODES: readonly TargetMode[] = [
  'restored',
  'refused',
  'recreate-fails',
  'held',
  'orphan',
];
export const DEPENDENT_ARMS: readonly DependentArm[] = [
  'inplace',
  'recreate',
  'delete-first',
  'readopt',
  'failed-revert',
  'late-recreate',
];

export function rec(
  physicalId: string,
  dependencies: string[] = [],
  displayName = physicalId.replace(/-2$/, '')
): ResourceState {
  return {
    physicalId,
    resourceType: TYPE,
    properties: { DisplayName: displayName },
    attributes: {},
    dependencies,
    provisionedBy: 'sdk',
  };
}

export interface HoldScenario {
  target: TargetArm;
  mode: TargetMode;
  dependent: DependentArm;
  automatic?: boolean;
  /** Runs left so far: a re-run continues from the state the previous one saved. */
  rerun?: { state: Record<string, ResourceState>; live: Set<string> };
  /** On a re-run: the created reader's delete now succeeds. */
  fixed?: boolean;
}

export interface HoldRun {
  completed: RollbackReplayResult;
  failedRemaining: FailedOperation[];
  failedFailures: number;
  calls: string[];
  state: Record<string, ResourceState>;
  live: Set<string>;
  warnings: string[];
  /** Whatever L's step sent or took: an update, a create, or its record moved to its old copy. */
  dependentWritten: boolean;
}

const FORWARD_L: Record<DependentArm, string> = {
  inplace: 'l-1',
  recreate: 'l-new',
  'delete-first': 'l-new',
  readopt: 'l-new',
  'failed-revert': 'l-1',
  'late-recreate': 'l-old',
};

export function forwardDependentId(arm: DependentArm): string {
  return FORWARD_L[arm];
}

export async function runHold(sc: HoldScenario): Promise<HoldRun> {
  const live = sc.rerun?.live ?? new Set<string>(['t-new']);
  const state: Record<string, ResourceState> = sc.rerun?.state ?? {};
  const ops: CompletedOperation[] = [];
  const failedOps: FailedOperation[] = [];
  const failFor = new Set<string>();
  const calls: string[] = [];

  const tOp: CompletedOperation = {
    logicalId: 'T',
    changeType: 'UPDATE',
    resourceType: TYPE,
    provisionedBy: 'sdk',
    physicalId: 't-new',
    previousState: sc.target === 'same-id' ? rec('t-new', [], 't-before') : rec('t-old'),
    oldResourceRetained: false,
    ...((sc.target === 'delete-first' || sc.target === 'same-id') && {
      oldDeletedBeforeCreate: true,
    }),
    ...(sc.target === 'same-id' && { properties: { DisplayName: 't-new' } }),
    ...(sc.target === 'readopt' && { oldResourceMaySurvive: 'kept' as const }),
    // As the engine journals it: the template dependencies its new copy may read.
    reads: [],
  };
  ops.push(tOp);
  if (sc.rerun === undefined) {
    state['T'] = rec('t-new');
    if (sc.target === 'readopt') live.add('t-old');
  }
  const host: Pick<StackState, 'supersededResources'> = {};
  const base: Pick<StackState, 'supersededResources'> = {};
  if (sc.mode === 'refused') {
    ops.push({
      logicalId: 'C',
      changeType: 'CREATE',
      resourceType: TYPE,
      provisionedBy: 'sdk',
      physicalId: 'c-1',
    });
    if (sc.rerun === undefined) {
      state['C'] = rec('c-1', ['T']);
      live.add('c-1');
    }
    if (sc.fixed !== true) failFor.add('c-1');
  }
  if (sc.mode === 'held') {
    // A copy an earlier run listed, which reads T's new copy: it stays on every re-run.
    base.supersededResources = [{ logicalId: 'K', supersededAt: 1, state: rec('k-listed', ['T']) }];
    if (sc.rerun === undefined) {
      state['K'] = rec('k-1');
      live.add('k-1').add('k-listed');
    }
  }

  const old = rec('l-old', ['T']);
  switch (sc.dependent) {
    case 'inplace':
      ops.push({
        logicalId: 'L',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'l-1',
        previousState: rec('l-1', ['T'], 'l-before'),
      });
      if (sc.rerun === undefined) {
        state['L'] = rec('l-1', ['T']);
        live.add('l-1');
      }
      break;
    case 'recreate':
    case 'delete-first':
    case 'readopt':
      ops.push({
        logicalId: 'L',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'l-new',
        previousState: old,
        oldResourceRetained: false,
        ...(sc.dependent === 'delete-first' && {
          oldDeletedBeforeCreate: true,
        }),
        ...(sc.dependent === 'readopt' && {
          oldResourceMaySurvive: 'kept' as const,
        }),
      });
      if (sc.rerun === undefined) {
        state['L'] = rec('l-new', ['T']);
        live.add('l-new');
        if (sc.dependent === 'readopt') live.add('l-old');
      }
      break;
    case 'failed-revert':
      failedOps.push({
        logicalId: 'L',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'l-1',
        previousState: rec('l-1', ['T'], 'l-before'),
        attemptedProperties: { DisplayName: 'l-1' },
      });
      if (sc.rerun === undefined) {
        state['L'] = rec('l-1', ['T']);
        live.add('l-1');
      }
      break;
    case 'late-recreate':
      // Its delete-first replacement deleted the old copy, then its create failed.
      failedOps.push({
        logicalId: 'L',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'l-old',
        oldDeletedBeforeCreate: true,
        previousState: old,
      });
      if (sc.rerun === undefined) state['L'] = rec('l-old', ['T']);
      break;
  }

  const provider = {
    create: vi.fn(async (logicalId: string) => {
      calls.push(`create ${logicalId}`);
      if (logicalId === 'T' && sc.mode === 'recreate-fails') {
        throw markNonRetryable(
          new ProvisioningError('InvalidParameter: the create failed', TYPE, logicalId)
        );
      }
      const id = `${logicalId.toLowerCase()}-old-2`;
      live.add(id);
      return { physicalId: id, attributes: {} };
    }),
    delete: vi.fn(async (logicalId: string, physicalId: string) => {
      if (failFor.has(physicalId)) {
        throw markNonRetryable(
          new ProvisioningError('InternalFailure: the delete failed', TYPE, logicalId, physicalId)
        );
      }
      calls.push(`delete ${logicalId} ${physicalId}`);
      live.delete(physicalId);
    }),
    update: vi.fn(async (logicalId: string, physicalId: string) => {
      calls.push(`update ${logicalId}`);
      return { physicalId, wasReplaced: false };
    }),
    readCurrentState: vi.fn(async (physicalId: string) => {
      calls.push(`read ${physicalId}`);
      return live.has(physicalId)
        ? { DisplayName: physicalId.replace(/-2$/, '') }
        : RESOURCE_NOT_FOUND;
    }),
  };
  const logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: vi.fn(),
    error: () => undefined,
    setLevel: () => undefined,
    child: () => logger,
  };
  const automatic = sc.automatic === true;
  const ctx: RollbackExecutorContext = {
    region: 'us-east-1',
    logger: logger as unknown as RollbackExecutorContext['logger'],
    providerRegistry: {
      getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
      getProvider: () => provider,
      getCloudControlProvider: () => provider,
    } as unknown as RollbackExecutorContext['providerRegistry'],
    ...(!automatic && { supersededResources: supersededResourcesOf(base) }),
  };
  const cleanup = segmentCleanupOptions(automatic, host, base);
  const orphanLogicalIds = new Set(sc.mode === 'orphan' ? ['T'] : []);
  const late = sc.dependent === 'late-recreate' ? failedOps : [];
  let failedFailures = 0;
  const failedRemaining: FailedOperation[] = [];
  const segment = { failedOperations: [...failedOps] };
  const passes = laterFailedOpPasses(
    {
      stateResources: state,
      stackName: 'S',
      ctx,
      printing: new Map(),
      journal: {
        segment,
        writable: () => true,
        set: async () => undefined,
        logger: { warn: () => undefined },
        stackName: 'S',
        region: 'us-east-1',
      },
    },
    {},
    true,
    (counts) => {
      failedFailures += counts.failures;
    }
  );
  const completed = await replayRollback(ops, state, 'S', ctx, {
    ...cleanup,
    orphanLogicalIds,
    failedOperations: failedOps,
    ...(late.length > 0 && { lateFailedOps: { ops: late, run: passes.late } }),
  });
  if (sc.dependent === 'failed-revert') {
    // A failed update deferred past the completed replay, as one reading a regenerated secret is.
    const deferred = await replayFailedOperations(failedOps, state, 'S', ctx, {
      unrestoredReplacements: completed.unrestoredReplacements,
    });
    failedFailures += deferred.failures;
    failedRemaining.push(...deferred.remainingFailedOps);
  } else {
    failedRemaining.push(...(segment.failedOperations ?? []).filter((op) => late.includes(op)));
  }
  const dependentWritten =
    calls.includes('update L') ||
    calls.includes('create L') ||
    (sc.dependent === 'readopt' && state['L']?.physicalId === 'l-old');
  const warnings = logger.warn.mock.calls.map((c) => String(c[0]));
  return {
    completed,
    failedRemaining,
    failedFailures,
    calls,
    state,
    live,
    warnings,
    dependentWritten,
  };
}

/** The id L's configuration before the deploy names. */
export function targetOldId(target: TargetArm): string {
  return target === 'same-id' ? 't-new' : 't-old';
}

/** Whether T's record ends on a copy its reversal restored. */
export function targetRestored(run: HoldRun): boolean {
  return run.state['T'] !== undefined && run.state['T'].physicalId !== 't-new';
}

/**
 * Delete removed resources only after every create, update and output succeeded; a failed deploy
 * must leave them tracked.
 */
import {
  projectCleanupTarget,
  retainedReferences,
} from '../../../analyzer/implicit-delete-deps.js';
import type { DeployEngine, ProvisionCounts, ResourceOutcomeSignal } from '../../deploy-engine.js';
import {
  shouldRetainResource,
  type ResourceChange,
  type ResourceState,
} from '../../../types/state.js';
import { isInterruptedWaitError } from '../../../provisioning/interrupt-watch.js';
import { isMarkedNotGone } from '../../../provisioning/not-gone.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { timePhase } from '../../../utils/phase-timings.js';
import { retiredNameGenerationsAfter } from '../../../state/name-generation.js';
import {
  type StackScope,
  stackScopeStore,
  withStackScope,
} from '../../../provisioning/resource-name/stack-scope.js';
import {
  type NestedStackProviderContext,
  getCurrentNestedStackContext,
  withNestedStackContext,
} from '../../../provisioning/nested-stack-context.js';
import { FORCE_QUIT_STATE_WAIT_MS, type ForceQuitFlush } from '../../force-quit-journal.js';
import type { CleanupRemovals } from '../replacement.js';
import { buildDeletionDependencies } from '../dependencies.js';
import { provisionResource } from '../provision.js';
import { RemovalDeletesKept, keepRemovalsUnsent } from './removal-delete-kept.js';
import { deadlineFiredFor } from './helpers.js';
import { DEFAULT_UNSETTLED_REVERT_WAIT } from '../options.js';
import type { DeployRun } from './run.js';

export interface QueuedRemovalMode {
  readonly counts: ProvisionCounts;
  readonly owed: (logicalId: string, record: ResourceState | undefined) => boolean;
  readonly deleted: Array<{ logicalId: string; record: ResourceState }>;
  readonly notOwed: string[];
}

export interface RemovalProgress {
  readonly inFlight: Set<string>;
  /** Deletes that stopped without AWS reporting the resource gone, which AWS may still finish. */
  readonly notGone: Set<string>;
}

export interface RemovalCleanup {
  readonly count: number;
  /** Removals whose delete may be sent, by the record the plan read: a Retain one is dropped unsent. */
  readonly marks: ReadonlyArray<{ logicalId: string; record: ResourceState }>;
  readonly progress: RemovalProgress;
  pass(queued?: QueuedRemovalMode): CleanupRemovals & { held: Map<string, string> };
  keepAll(why: 'failed' | 'interrupted' | 'consumer-failed' | 'cleanup-failed'): number;
  /** Keeps every removal's record and sends none of their deletes in a later pass. */
  withhold(): number;
}

export function removalCleanup(run: DeployRun): RemovalCleanup | undefined {
  const { engine, currentState, changes, deleteChanges, stackName } = run;
  if (deleteChanges.size === 0) return undefined;
  // A queued nested pass runs in the root's async context: restore this stack's name scope and
  // nested-stack context.
  const scope: DeployScope = {
    names: stackScopeStore.getStore(),
    nested: getCurrentNestedStackContext(),
  };
  const entries = [...deleteChanges].map((logicalId) => ({
    logicalId,
    change: changes.get(logicalId)!,
    record: Object.hasOwn(currentState.resources, logicalId)
      ? currentState.resources[logicalId]
      : undefined,
  }));
  const progress: RemovalProgress = { inFlight: new Set(), notGone: new Set() };
  let withheld = false;
  return {
    count: entries.length,
    marks: entries.flatMap(({ logicalId, record }) =>
      typeof record === 'object' && record !== null && !shouldRetainResource(record.deletionPolicy)
        ? [{ logicalId, record }]
        : []
    ),
    progress,
    keepAll: (why) => keepRemovalsUnsent(engine, stackName, entries, why),
    withhold: () => {
      withheld = true;
      return keepRemovalsUnsent(engine, stackName, entries, 'unmarked');
    },
    pass: (queued) => {
      const counts = queued?.counts ?? run.actualCounts;
      const held = new Map<string, string>();
      const kept = new RemovalDeletesKept(held);
      const done = new Set<string>();
      const finished = (logicalId: string): boolean => done.has(logicalId);
      if (withheld) {
        return { held, order: new Map(), unsent: () => undefined, finished, removals: [] };
      }
      const order = buildDeletionDependencies(deleteChanges, currentState, engine.logger);
      return {
        held,
        order,
        finished,
        unsent: (ids) => {
          const unsent = new Set(ids);
          counts.deleteSkipped += keepRemovalsUnsent(
            engine,
            stackName,
            entries.filter((entry) => unsent.has(entry.logicalId)),
            'interrupted'
          );
        },
        removals: entries.map(({ logicalId, change, record }) => ({
          logicalId,
          resourceType: change.resourceType,
          dependencies: Array.isArray(record?.dependencies)
            ? record.dependencies.filter((dep): dep is string => typeof dep === 'string')
            : [],
          ...(record?.physicalId !== undefined && { physicalId: record.physicalId }),
          ...(record?.properties !== undefined && { properties: record.properties }),
          ...(record !== undefined && {
            ...projectCleanupTarget(record),
            retainedRefs: retainedReferences(record),
          }),
          remove: (waitedFor) =>
            deleteRemoval(
              run,
              { logicalId, change, record },
              waitedFor,
              kept,
              counts,
              scope,
              queued,
              progress
            ).finally(() => done.add(logicalId)),
        })),
      };
    },
  };
}

interface DeployScope {
  readonly names: StackScope | undefined;
  readonly nested: NestedStackProviderContext | undefined;
}

function inDeployScope<T>(scope: DeployScope, fn: () => Promise<T>): Promise<T> {
  const named = scope.names === undefined ? fn : () => withStackScope(scope.names!, fn);
  return scope.nested === undefined ? named() : withNestedStackContext(scope.nested, named);
}

async function deleteRemoval(
  run: DeployRun,
  {
    logicalId,
    change,
    record,
  }: { logicalId: string; change: ResourceChange; record: ResourceState | undefined },
  waitedFor: readonly string[],
  kept: RemovalDeletesKept,
  counts: ProvisionCounts,
  scope: DeployScope,
  queued: QueuedRemovalMode | undefined,
  removalProgress: RemovalProgress
): Promise<void> {
  const { engine, stackName, progress } = run;
  const previousState = record ? { ...record } : undefined;
  if (queued !== undefined && !queued.owed(logicalId, previousState)) {
    queued.notOwed.push(logicalId);
    engine.logger.debug(
      safeMsg`${logicalId} of ${stackName} is no longer recorded as it was removed; not deleting it`
    );
    return;
  }
  if (
    kept.keepUnsent(
      engine,
      { logicalId, change, dependencies: waitedFor, record: previousState },
      stackName,
      counts,
      progress
    )
  ) {
    return;
  }
  let deleteOutcome: ResourceOutcomeSignal | void;
  try {
    const send = (): Promise<ResourceOutcomeSignal | void> =>
      provisionResource(
        engine,
        logicalId,
        change,
        run.newResources,
        stackName,
        run.template,
        run.parameterValues,
        run.conditions,
        counts,
        progress
      );
    removalProgress.inFlight.add(logicalId);
    deleteOutcome = await timePhase(
      run.phaseScope,
      'resource delete',
      () => inDeployScope(scope, send),
      `${logicalId} ${change.resourceType}`
    );
  } catch (error) {
    // A fired deadline does not cancel the delete: wait for it before the pass and the lock end.
    const finished =
      deadlineFiredFor(error, logicalId) &&
      (await abandonedDeleteSucceeded(engine, logicalId)) &&
      !Object.hasOwn(run.newResources, logicalId);
    if (!finished) {
      if (mayStillDelete(engine, error, logicalId)) removalProgress.notGone.add(logicalId);
      kept.keepFailure(
        engine,
        logicalId,
        change,
        error,
        counts,
        progress,
        previousState?.physicalId
      );
      return;
    }
    deleteOutcome = undefined;
  } finally {
    removalProgress.inFlight.delete(logicalId);
  }
  if (deleteOutcome) return;
  if (queued !== undefined) {
    if (previousState !== undefined) queued.deleted.push({ logicalId, record: previousState });
    return;
  }
  run.completedOperations.push({
    logicalId,
    changeType: 'DELETE',
    resourceType: change.resourceType,
    provisionedBy: previousState?.provisionedBy,
    previousState,
  });
  if (previousState !== undefined && run.newResources[logicalId] === undefined) {
    Object.assign(
      run.currentState,
      retiredNameGenerationsAfter(run.currentState, [{ logicalId, record: previousState }])
    );
  }
  run.saveStateAfterResource(logicalId);
}

function mayStillDelete(engine: DeployEngine, error: unknown, logicalId: string): boolean {
  return (
    engine.interrupted ||
    isInterruptedWaitError(error) ||
    deadlineFiredFor(error, logicalId) ||
    isMarkedNotGone(error)
  );
}

async function abandonedDeleteSucceeded(engine: DeployEngine, logicalId: string): Promise<boolean> {
  const running = engine.inFlightBodies.get(logicalId);
  if (running === undefined) return true;
  const wait = engine.options.unsettledRevertWait ?? DEFAULT_UNSETTLED_REVERT_WAIT;
  const deadline = Date.now() + wait.timeoutMs;
  let timer: NodeJS.Timeout | undefined;
  const gaveUp = new Promise<false>((resolve) => {
    const poll = (): void => {
      if (engine.interrupted || Date.now() >= deadline) {
        resolve(false);
        return;
      }
      timer = setTimeout(poll, Math.min(wait.pollMs, 1_000, Math.max(0, deadline - Date.now())));
    };
    poll();
  });
  try {
    return await Promise.race([running, gaveUp]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * A force-quit during cleanup writes no journal segment: the deploy succeeded, so there is nothing
 * to offer to revert. `narrow` saves the marker naming only the deletes that may have run.
 */
export function cleanupPassFlusher(
  engine: DeployEngine,
  saveChain: () => Promise<void>,
  narrow?: () => Promise<void>
): ForceQuitFlush {
  return async () => {
    engine.interrupted = true;
    engine.interruptCause ??= 'user';
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      (narrow?.() ?? Promise.resolve())
        .catch(() => undefined)
        .then(() => saveChain().catch(() => undefined)),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, FORCE_QUIT_STATE_WAIT_MS);
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    return undefined;
  };
}

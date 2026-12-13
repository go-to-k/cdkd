/**
 * go-to-k/cdkd#7209: the resources a deploy removed from the template are
 * deleted in its cleanup pass, once every create, update and output landed,
 * beside the deferred and carried old copies, as CloudFormation's cleanup phase
 * deletes them: never before the update succeeded. A deploy that fails or is
 * interrupted earlier leaves them alive and tracked, and its rollback has no
 * operation for them, so it neither re-creates nor deletes them.
 *
 * Each delete keeps what step 2 of `executeDeployment` did: `provisionResource`
 * (Retain / Snapshot, the inline exceptions, the provider's own retry), the
 * DELETE completed operation, the retired name generation and the per-resource
 * save. A pass queued for the root or for the run's consumers (go-to-k/cdkd#6398,
 * #7012) runs after this deploy's own state save instead: it re-checks each
 * record against a fresh read and hands the deleted ones back, so the queued
 * pass drops their records in its one conditional write.
 */
import {
  projectCleanupTarget,
  retainedReferences,
} from '../../../analyzer/implicit-delete-deps.js';
import type { DeployEngine, ProvisionCounts, ResourceOutcomeSignal } from '../../deploy-engine.js';
import type { ResourceChange, ResourceState } from '../../../types/state.js';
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

/** A queued pass's removal deletes (go-to-k/cdkd#6398, #7012). */
export interface QueuedRemovalMode {
  /** The pass's own counts: the deploy's were reported already. */
  readonly counts: ProvisionCounts;
  /**
   * Whether the fresh read still records this resource as the deploy left it
   * (same physical id and type). One a rollback or another deploy changed is
   * not this pass's to delete.
   */
  readonly owed: (logicalId: string, record: ResourceState | undefined) => boolean;
  /** Filled with each resource the pass deleted, for the queued pass's write. */
  readonly deleted: Array<{ logicalId: string; record: ResourceState }>;
  /** Filled with each resource the pass did not delete because `owed` said no. */
  readonly notOwed: string[];
}

export interface RemovalCleanup {
  readonly count: number;
  /** One pass's removal nodes; `queued` absent for the deploy's own pass. */
  pass(queued?: QueuedRemovalMode): CleanupRemovals & { held: Map<string, string> };
  /** Keep every removal unsent (the cleanup never ran); answers how many. */
  keepAll(why: 'failed' | 'interrupted' | 'consumer-failed' | 'cleanup-failed'): number;
}

/** `undefined` for a deploy that removes nothing: the common path builds nothing. */
export function removalCleanup(run: DeployRun): RemovalCleanup | undefined {
  const { engine, currentState, changes, deleteChanges, stackName } = run;
  if (deleteChanges.size === 0) return undefined;
  // A queued nested pass runs in the ROOT's async context: its deletes take
  // this stack's name scope and nested-stack context back (a removed nested
  // row names its child under THIS stack), as its inline deletes had them.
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
  return {
    count: entries.length,
    keepAll: (why) => keepRemovalsUnsent(engine, stackName, entries, why),
    pass: (queued) => {
      const counts = queued?.counts ?? run.actualCounts;
      const held = new Map<string, string>();
      const kept = new RemovalDeletesKept(held);
      const order = buildDeletionDependencies(deleteChanges, currentState, engine.logger);
      return {
        held,
        order,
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
              queued
            ),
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
  queued: QueuedRemovalMode | undefined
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
    deleteOutcome = await timePhase(
      run.phaseScope,
      'resource delete',
      () => inDeployScope(scope, send),
      `${logicalId} ${change.resourceType}`
    );
  } catch (error) {
    // A fired deadline does not cancel the delete: wait for it before the
    // pass (and the lock) ends, as the failure path's rollback did. One that
    // finished dropped the record and counted itself: it was deleted.
    const finished =
      deadlineFiredFor(error, logicalId) &&
      (await abandonedDeleteSucceeded(engine, logicalId)) &&
      !Object.hasOwn(run.newResources, logicalId);
    if (!finished) {
      // go-to-k/cdkd#6969: kept, as CloudFormation's cleanup phase keeps the
      // update; after success an interrupt or a fired deadline is kept too.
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
  }
  // Issue #1762: a skipped DELETE is NOT a completed operation; its record
  // was kept, and nothing is left to persist.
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
  // go-to-k/cdkd#5064 phase 2: the record left the stack (deleted, or kept
  // under Retain), so a later create of its logical id asks for the next
  // generation's name -- never one this copy held. Every save carries the
  // field through `stackInstanceIdCarriedFrom`.
  if (previousState !== undefined && run.newResources[logicalId] === undefined) {
    Object.assign(
      run.currentState,
      retiredNameGenerationsAfter(run.currentState, [{ logicalId, record: previousState }])
    );
  }
  run.saveStateAfterResource(logicalId);
}

/**
 * Whether the delete a fired deadline abandoned went on to succeed: waited
 * for within the rollback's bound for an abandoned call
 * (`unsettledRevertWait.timeoutMs`), and given up on at an interrupt, so a
 * delete that never ends neither holds the deploy and its lock nor a slot. A
 * body already gone from `inFlightBodies` settled: its record says how.
 */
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
      timer.unref?.();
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
 * go-to-k/cdkd#6894 / #7209: a force-quit during the deploy's own cleanup
 * pass stops it sending new deletes and waits, bounded, for the per-resource
 * saves already queued, so a deleted removal's record drop lands. It writes no
 * journal segment: the deploy succeeded, as CloudFormation's stack is
 * `UPDATE_COMPLETE` while its cleanup runs, and a segment would offer to revert
 * it. A removal left undeleted stays recorded, and the next deploy deletes it.
 */
export function cleanupPassFlusher(
  engine: DeployEngine,
  saveChain: () => Promise<void>
): ForceQuitFlush {
  return async () => {
    engine.interrupted = true;
    engine.interruptCause ??= 'user';
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      saveChain().catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, FORCE_QUIT_STATE_WAIT_MS);
        timer.unref?.();
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    return undefined;
  };
}

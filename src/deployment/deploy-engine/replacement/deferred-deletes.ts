import {
  type CleanupTarget,
  projectCleanupTarget,
} from '../../../analyzer/implicit-delete-deps.js';
import { displayPhysicalId } from '../../../provisioning/secret-physical-id.js';
import { protectionRefusalWayOut } from '../../../provisioning/protection-refusal.js';
import { supersededKeptRemedy } from '../../superseded-resources.js';
import { EMPTY_SECRETS } from '../../deploy-engine.js';
import { secretNameBagFor } from '../masking.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { red } from '../../../utils/colors.js';
import { type ReportedDeleteGuard, collectDeleteGuards } from '../../delete-guard-scope.js';
import { withPrintingSecrets } from '../../resource-secrets-scope.js';
import { withStackRecords } from '../../stack-records-scope.js';
import { maskSecretsInText } from '../../secret-redaction.js';
import { DagExecutor } from '../../dag-executor.js';
import type { ReplacementRunState, ReplacementDeps } from './run-state.js';
import {
  type CleanupOrderNode,
  type NestedCleanupRows,
  cleanupDeleteOrder,
  nestedNodeId,
  removalNodeId,
} from './cleanup-order.js';

export interface DeferredReplacedDelete extends CleanupTarget {
  physicalId: string;
  resourceType: string;
  provisionedBy: 'sdk' | 'cc-api' | undefined;
  /** Undefined when never attempted inside the DAG (a custom resource's old physical id). */
  failureMessage: string | undefined;
  failureError?: unknown;
  cleanupPhase?: true;
  dependencies?: readonly string[];
  properties?: Record<string, unknown>;
  retainedRefs?: ReadonlySet<string>;
  rowPartial?: boolean;
  retry: () => Promise<void>;
}

export interface CarriedOldCopy extends CleanupTarget {
  logicalId: string;
  resourceType: string;
  dependencies: readonly string[];
  physicalId: string;
  properties: Record<string, unknown>;
  retainedRefs?: ReadonlySet<string>;
  remove: () => Promise<void>;
  /** Removals of the records this copy waits for. */
  readonly follows?: readonly string[];
}

export interface CleanupRemovals {
  readonly removals: readonly CleanupRemoval[];
  readonly order: ReadonlyMap<string, ReadonlySet<string>>;
  readonly unsent: (logicalIds: readonly string[]) => void;
  /** Whether this pass is done with the removal, deleted or not. */
  readonly finished: (logicalId: string) => boolean;
  /** Called once the delete of an old copy this deploy replaced was tried. */
  readonly oldCopyTried?: (logicalId: string) => void;
}

export interface NestedCleanups extends NestedCleanupRows {
  readonly run: (row: string) => Promise<void>;
}

export interface CleanupRemoval extends CleanupTarget {
  readonly logicalId: string;
  readonly resourceType: string;
  readonly dependencies: readonly string[];
  readonly physicalId?: string;
  readonly properties?: Record<string, unknown>;
  readonly retainedRefs?: ReadonlySet<string>;
  readonly remove: (waitedFor: readonly string[]) => Promise<void>;
}

export async function retryDeferredReplacedDeletes(
  run: ReplacementRunState,
  deps: ReplacementDeps,
  stackName: string,
  counts: { updated: number; updatePartial: number },
  carried: readonly CarriedOldCopy[] = [],
  removals?: CleanupRemovals,
  nested?: NestedCleanups
): Promise<void> {
  const deferred = run.deferredReplacedDeletes;
  run.deferredReplacedDeletes = undefined;
  const removed = removals?.removals ?? [];
  if (
    (deferred === undefined || deferred.size === 0) &&
    carried.length === 0 &&
    removed.length === 0 &&
    (nested?.rows.length ?? 0) === 0
  ) {
    return;
  }
  const entries = [...(deferred?.values() ?? [])];
  const retried = entries.filter((entry) => entry.failureMessage !== undefined).length;
  const cleanup = entries.filter((entry) => entry.cleanupPhase === true).length;
  const movedIds = entries.length - retried - cleanup;
  if (retried > 0) {
    deps.logger.info(safeMsg`Retrying the delete of ${retried} replaced resource(s)`);
  }
  if (cleanup > 0) {
    deps.logger.info(safeMsg`Deleting the old resource of ${cleanup} replaced resource(s)`);
  }
  if (movedIds > 0) {
    deps.logger.info(
      safeMsg`Deleting the old physical id of ${movedIds} replaced custom resource(s)`
    );
  }
  if (removed.length > 0) {
    deps.logger.info(safeMsg`${red('Deleting')} ${red(removed.length)} resource(s)`);
  }
  const pending = new Map(deferred ?? []);
  const unsentRemovals = new Set(removed.map((removal) => removal.logicalId));
  try {
    await runCleanupDag(
      run,
      deps,
      stackName,
      counts,
      pending,
      carried,
      removals,
      unsentRemovals,
      nested
    );
  } finally {
    if (unsentRemovals.size > 0) removals?.unsent([...unsentRemovals]);
  }
  if (pending.size > 0) warnUnsentUntracked(run, deps, pending);
}

type CleanupJob =
  | { kind: 'deferred'; logicalId: string; entry: DeferredReplacedDelete }
  | { kind: 'carried'; copy: CarriedOldCopy }
  | { kind: 'removal'; removal: CleanupRemoval; waitedFor: readonly string[] }
  | { kind: 'nested'; row: string };

/**
 * An entry leaves `pending` / `unsentRemovals` only once its delete is sent; after an interrupt,
 * send nothing.
 */
async function runCleanupDag(
  run: ReplacementRunState,
  deps: ReplacementDeps,
  stackName: string,
  counts: { updated: number; updatePartial: number },
  pending: Map<string, DeferredReplacedDelete>,
  carried: readonly CarriedOldCopy[],
  removals: CleanupRemovals | undefined,
  unsentRemovals: Set<string>,
  nested: NestedCleanups | undefined
): Promise<void> {
  const jobs = new Map<string, CleanupJob>();
  const order: CleanupOrderNode[] = [];
  for (const [logicalId, entry] of pending) {
    const id = `deferred#${logicalId}`;
    jobs.set(id, { kind: 'deferred', logicalId, entry });
    order.push({
      id,
      kind: 'deferred',
      logicalId,
      resourceType: entry.resourceType,
      dependencies: entry.dependencies ?? [],
      physicalId: entry.physicalId,
      ...(entry.properties !== undefined && { properties: entry.properties }),
      ...projectCleanupTarget(entry),
      ...(entry.retainedRefs !== undefined && { retainedRefs: entry.retainedRefs }),
    });
  }
  carried.forEach((copy, index) => {
    const id = `carried#${index}#${copy.logicalId}`;
    jobs.set(id, { kind: 'carried', copy });
    order.push({
      id,
      kind: 'carried',
      logicalId: copy.logicalId,
      resourceType: copy.resourceType,
      dependencies: copy.dependencies,
      physicalId: copy.physicalId,
      properties: copy.properties,
      ...projectCleanupTarget(copy),
      ...(copy.retainedRefs !== undefined && { retainedRefs: copy.retainedRefs }),
      ...(copy.follows !== undefined && { follows: copy.follows }),
    });
  });
  for (const removal of removals?.removals ?? []) {
    const id = removalNodeId(removal.logicalId);
    const waitedFor = [...(removals?.order.get(removal.logicalId) ?? [])];
    jobs.set(id, { kind: 'removal', removal, waitedFor });
    order.push({
      id,
      kind: 'removal',
      logicalId: removal.logicalId,
      resourceType: removal.resourceType,
      dependencies: removal.dependencies,
      ...(removal.physicalId !== undefined && { physicalId: removal.physicalId }),
      ...(removal.properties !== undefined && { properties: removal.properties }),
      ...projectCleanupTarget(removal),
      ...(removal.retainedRefs !== undefined && { retainedRefs: removal.retainedRefs }),
    });
  }
  const dag = new DagExecutor<CleanupJob>();
  for (const row of nested?.rows ?? []) jobs.set(nestedNodeId(row), { kind: 'nested', row });
  for (const [id, waitsFor] of cleanupDeleteOrder(order, removals?.order, nested)) {
    dag.add({ id, dependencies: waitsFor, state: 'pending', data: jobs.get(id)! });
  }
  const send = async (job: CleanupJob): Promise<void> => {
    if (deps.interrupted()) return;
    if (job.kind === 'nested') return nested!.run(job.row);
    if (job.kind === 'carried') return job.copy.remove();
    if (job.kind === 'removal') {
      unsentRemovals.delete(job.removal.logicalId);
      return job.removal.remove(job.waitedFor);
    }
    pending.delete(job.logicalId);
    await retryOne(run, deps, stackName, counts, job.logicalId, job.entry);
    removals?.oldCopyTried?.(job.logicalId);
  };
  await dag.execute(
    Math.max(1, deps.options.concurrency ?? 1),
    (node) => send(node.data),
    () => deps.interrupted(),
    { continueAfterFailure: true }
  );
}

async function retryOne(
  run: ReplacementRunState,
  deps: ReplacementDeps,
  stackName: string,
  counts: { updated: number; updatePartial: number },
  logicalId: string,
  entry: DeferredReplacedDelete
): Promise<void> {
  const guards: ReportedDeleteGuard[] = [];
  try {
    await withPrintingSecrets(secretNameBagFor(deps.secretsRun(), logicalId), () =>
      withStackRecords(deps.stackRecordsView(), () =>
        collectDeleteGuards(guards, async () => {
          deps.logger.info(
            safeMsg`  Deleting old ${logicalId} (${displayPhysicalId(entry.resourceType, entry.physicalId)})...`
          );
          try {
            await entry.retry();
          } catch {
            // The error text is not shown: nothing masked it.
            deps.logger.warn(
              safeMsg`  ⚠ Failed to delete old resource ${logicalId} (${displayPhysicalId(entry.resourceType, entry.physicalId)}): the retry failed unexpectedly`
            );
          }
        })
      )
    );
  } finally {
    for (const guard of guards) {
      deps.recordEvent({
        eventType: 'RESOURCE_GUARD_INDETERMINATE',
        stackName,
        operation: 'DELETE',
        logicalId,
        resourceType: guard.resourceType,
        ...(guard.provisionedBy && { provisionedBy: guard.provisionedBy }),
        ...(guard.physicalId && {
          physicalId: maskSecretsInText(
            guard.physicalId,
            deps.secretsRun().perResourceSecrets.get(logicalId) ?? EMPTY_SECRETS
          ),
        }),
        guard: guard.guard,
        reason: guard.reason,
      });
    }
  }
  const skip = run.replacedDeleteSkips.get(logicalId);
  if (skip === undefined) return;
  run.replacedDeleteSkips.delete(logicalId);
  if (entry.rowPartial !== true) {
    counts.updated = Math.max(0, counts.updated - 1);
    counts.updatePartial++;
  }
  deps.recordEvent({
    eventType: 'RESOURCE_SKIPPED',
    stackName,
    operation: 'UPDATE',
    logicalId,
    resourceType: entry.resourceType,
    ...(entry.provisionedBy && { provisionedBy: entry.provisionedBy }),
    physicalId: entry.physicalId,
    reason: skip,
  });
}

function warnUnsentUntracked(
  run: ReplacementRunState,
  deps: ReplacementDeps,
  pending: ReadonlyMap<string, DeferredReplacedDelete>
): void {
  for (const [logicalId, entry] of pending) {
    if (run.supersededEntries.has(logicalId)) continue;
    withPrintingSecrets(secretNameBagFor(deps.secretsRun(), logicalId), () =>
      deps.logger.warn(
        safeMsg`  ⚠ Old ${logicalId} (${displayPhysicalId(entry.resourceType, entry.physicalId)}) was not deleted: the deploy was interrupted. It is no longer tracked in state, so delete it manually`
      )
    );
  }
}

export function warnUnretriedReplacedDeletes(
  run: ReplacementRunState,
  deps: ReplacementDeps,
  why: 'failed' | 'interrupted' | 'cleanup-failed' | 'consumer-failed'
): void {
  const deferred = run.deferredReplacedDeletes;
  run.deferredReplacedDeletes = undefined;
  const cause =
    why === 'failed'
      ? 'the deploy failed first'
      : why === 'interrupted'
        ? 'the deploy was interrupted'
        : why === 'consumer-failed'
          ? 'a stack of this run that imports its outputs did not deploy, and may still use it'
          : "its nested stack's cleanup could not run";
  const keptAfterSuccess = why === 'cleanup-failed' || why === 'consumer-failed';
  const noteFor = (logicalId: string, entry: DeferredReplacedDelete): string =>
    !run.supersededEntries.has(logicalId)
      ? `not retried: ${cause}; it is no longer tracked in state, so delete it manually`
      : protectionRefusalWayOut(entry.failureError, entry.resourceType, entry.physicalId) !==
          undefined
        ? `not retried: ${cause}; ${supersededKeptRemedy({ error: entry.failureError, resourceType: entry.resourceType, physicalId: entry.physicalId })}`
        : `not retried: ${cause}; cdkd keeps it in state, and the next deploy retries the delete`;
  for (const [logicalId, entry] of deferred ?? []) {
    withPrintingSecrets(secretNameBagFor(deps.secretsRun(), logicalId), () =>
      why === 'consumer-failed' &&
      entry.failureMessage === undefined &&
      run.supersededEntries.has(logicalId)
        ? deps.logger.info(
            safeMsg`  Old ${logicalId} (${displayPhysicalId(entry.resourceType, entry.physicalId)}) was not deleted: ${cause}. cdkd keeps it in state, and the next deploy deletes it`
          )
        : keptAfterSuccess && entry.failureMessage === undefined
          ? deps.logger.warn(
              safeMsg`  ⚠ Old ${logicalId} (${displayPhysicalId(entry.resourceType, entry.physicalId)}) was not deleted: ${cause}. ${run.supersededEntries.has(logicalId) ? 'cdkd keeps it in state, and the next deploy deletes it' : 'It is no longer tracked in state, so delete it manually'}`
            )
          : entry.cleanupPhase === true
            ? run.supersededEntries.has(logicalId)
              ? deps.logger.info(
                  safeMsg`  Old ${logicalId} (${displayPhysicalId(entry.resourceType, entry.physicalId)}) was not deleted: ${cause}. A rollback of the deploy adopts it again; otherwise cdkd keeps it in state, and the next deploy deletes it`
                )
              : deps.logger.warn(
                  safeMsg`  ⚠ Old ${logicalId} (${displayPhysicalId(entry.resourceType, entry.physicalId)}) was not deleted: ${cause}. A rollback of the deploy adopts it again; otherwise it is no longer tracked in state, so delete it manually`
                )
            : deps.logger.warn(
                entry.failureMessage === undefined
                  ? safeMsg`  ⚠ The old physical id of ${logicalId} (${displayPhysicalId(entry.resourceType, entry.physicalId)}) was not sent its Delete: ${cause}. A rollback sends the new id an Update with the old properties, and this id is tracked again if the handler answers it; otherwise ${run.supersededEntries.has(logicalId) ? 'cdkd keeps it in state, and the next deploy sends the Delete' : 'it is no longer tracked in state, so delete it manually'}`
                  : safeMsg`  ⚠ Failed to delete old resource ${logicalId} (${displayPhysicalId(entry.resourceType, entry.physicalId)}): ${entry.failureMessage} (${noteFor(logicalId, entry)})`
              )
    );
  }
}

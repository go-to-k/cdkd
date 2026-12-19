/**
 * The deferred replaced-delete retry pass and its end-of-deploy warning.
 * Moved out of `deploy-engine/replacement.ts` (go-to-k/cdkd#5835), which
 * re-exports every symbol it exported, so no importer changes.
 */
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
import { type CleanupOrderNode, cleanupDeleteOrder, removalNodeId } from './cleanup-order.js';

/**
 * A replaced resource's delete that failed inside the DAG, kept for one retry
 * after it (go-to-k/cdkd#4900). `failureMessage` is already masked with the
 * row's resolved secrets; the lines naming it also mask the row's
 * derived-name registry, bound around each print.
 */
export interface DeferredReplacedDelete extends CleanupTarget {
  physicalId: string;
  resourceType: string;
  provisionedBy: 'sdk' | 'cc-api' | undefined;
  /**
   * Undefined for a delete never attempted inside the DAG: a custom
   * resource's old physical id, which CloudFormation deletes only in the
   * cleanup phase (go-to-k/cdkd#6117).
   */
  failureMessage: string | undefined;
  /** The failed delete's error, for the kept remedy's verdict (go-to-k/cdkd#8636). */
  failureError?: unknown;
  /**
   * go-to-k/cdkd#6374: a create-first replacement's delete, deferred up
   * front to the cleanup phase rather than after a failure.
   */
  cleanupPhase?: true;
  /**
   * go-to-k/cdkd#6374: the old record's `dependencies`, so the cleanup pass
   * deletes a replaced child before the replaced parent it depended on, as
   * CloudFormation's cleanup does.
   */
  dependencies?: readonly string[];
  /**
   * go-to-k/cdkd#7209: the old record's properties, for the per-resource
   * delete edges (`computeImplicitDeleteEdges`: a composite alarm before the
   * alarm its rule names). In memory only.
   */
  properties?: Record<string, unknown>;
  /** Only the references retained by this old copy (#8260). */
  retainedRefs?: ReadonlySet<string>;
  /** Set by `provisionResource` when the row already ended partial. */
  rowPartial?: boolean;
  retry: () => Promise<void>;
}

/**
 * go-to-k/cdkd#7209: an old copy an EARLIER deploy recorded
 * (`StackState.supersededResources`, go-to-k/cdkd#5111), deleted in the same
 * cleanup pass as this deploy's deferred deletes. `remove` sends it, and is
 * never meant to throw.
 */
export interface CarriedOldCopy extends CleanupTarget {
  logicalId: string;
  resourceType: string;
  /** The old record's own `dependencies`. */
  dependencies: readonly string[];
  /** The old record's physical id and properties, for the per-resource delete edges. */
  physicalId: string;
  properties: Record<string, unknown>;
  retainedRefs?: ReadonlySet<string>;
  remove: () => Promise<void>;
}

/**
 * go-to-k/cdkd#7209: the resources a deploy removed from the template, deleted
 * in its cleanup pass beside the old copies, as CloudFormation's cleanup phase
 * deletes them: only once the deploy succeeded.
 */
export interface CleanupRemovals {
  readonly removals: readonly CleanupRemoval[];
  /** Per removed logical id, the removed logical ids deleted before it (`buildDeletionDependencies`). */
  readonly order: ReadonlyMap<string, ReadonlySet<string>>;
  /** After the pass: the removals whose delete never started (an interrupt). Never meant to throw. */
  readonly unsent: (logicalIds: readonly string[]) => void;
}

export interface CleanupRemoval extends CleanupTarget {
  readonly logicalId: string;
  readonly resourceType: string;
  /** The removed record's own `dependencies`, physical id and properties, for the order. */
  readonly dependencies: readonly string[];
  readonly physicalId?: string;
  readonly properties?: Record<string, unknown>;
  readonly retainedRefs?: ReadonlySet<string>;
  /**
   * Deletes it. `waitedFor`: the removed logical ids deleted before it, so a
   * kept one keeps what it uses (go-to-k/cdkd#6969). Never meant to throw.
   */
  readonly remove: (waitedFor: readonly string[]) => Promise<void>;
}

/**
 * Retries every deferred delete once the deploy's creates and updates have
 * all completed (go-to-k/cdkd#4900). Each retry runs under the
 * scopes its row's inline delete had: the row's printing registry, the
 * stack's records, and a delete-guard sink emitted as the row's. A retry that
 * fails warns exactly as the inline delete did; a skip makes the row a
 * partial update, as it would have inline.
 *
 * go-to-k/cdkd#7209: one event-driven `DagExecutor` pass over these and the
 * `carried` old copies (and the removals), at most `--concurrency` at once
 * per pass, as each stack's creates and updates are bounded. Ordered by each
 * node's own record (`cleanupDeleteOrder`).
 */
export async function retryDeferredReplacedDeletes(
  run: ReplacementRunState,
  deps: ReplacementDeps,
  stackName: string,
  counts: { updated: number; updatePartial: number },
  carried: readonly CarriedOldCopy[] = [],
  removals?: CleanupRemovals
): Promise<void> {
  const deferred = run.deferredReplacedDeletes;
  run.deferredReplacedDeletes = undefined;
  const removed = removals?.removals ?? [];
  if (
    (deferred === undefined || deferred.size === 0) &&
    carried.length === 0 &&
    removed.length === 0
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
    await runCleanupDag(run, deps, stackName, counts, pending, carried, removals, unsentRemovals);
  } finally {
    // A removal never sent stays in state; its caller says so and counts it.
    if (unsentRemovals.size > 0) removals?.unsent([...unsentRemovals]);
  }
  // A Ctrl-C sends nothing more: what is left and recorded as superseded
  // stays for the next deploy or `cdkd destroy`; what was deferred in memory
  // only (go-to-k/cdkd#6445) is named, as no state tracks it.
  if (pending.size > 0) warnUnsentUntracked(run, deps, pending);
}

type CleanupJob =
  | { kind: 'deferred'; logicalId: string; entry: DeferredReplacedDelete }
  | { kind: 'carried'; copy: CarriedOldCopy }
  | { kind: 'removal'; removal: CleanupRemoval; waitedFor: readonly string[] };

/**
 * go-to-k/cdkd#7209: the cleanup pass as one `DagExecutor` run. Node ids are
 * namespaced (`deferred#<id>`, `carried#<n>#<id>`, `removal#<id>`; a logical
 * id holds no `#`), so a deferred old copy, a carried one and a removal of the
 * same logical id are three nodes. A deferred entry leaves `pending`, and a
 * removal `unsentRemovals`, only once its delete is sent; a node that finds
 * the deploy interrupted (waiting for a slot included) sends nothing, and
 * nothing new starts.
 */
async function runCleanupDag(
  run: ReplacementRunState,
  deps: ReplacementDeps,
  stackName: string,
  counts: { updated: number; updatePartial: number },
  pending: Map<string, DeferredReplacedDelete>,
  carried: readonly CarriedOldCopy[],
  removals: CleanupRemovals | undefined,
  unsentRemovals: Set<string>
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
  for (const [id, waitsFor] of cleanupDeleteOrder(order, removals?.order)) {
    dag.add({ id, dependencies: waitsFor, state: 'pending', data: jobs.get(id)! });
  }
  const send = async (job: CleanupJob): Promise<void> => {
    if (deps.interrupted()) return;
    if (job.kind === 'carried') return job.copy.remove();
    if (job.kind === 'removal') {
      unsentRemovals.delete(job.removal.logicalId);
      return job.removal.remove(job.waitedFor);
    }
    pending.delete(job.logicalId);
    return retryOne(run, deps, stackName, counts, job.logicalId, job.entry);
  };
  await dag.execute(
    Math.max(1, deps.options.concurrency ?? 1),
    (node) => send(node.data),
    () => deps.interrupted(),
    // go-to-k/cdkd#7540: best-effort, as CloudFormation's cleanup phase: a
    // delete that throws (none is meant to) stops only what depends on it.
    { continueAfterFailure: true }
  );
}

/**
 * One deferred delete, under the scopes its row's inline delete had: the
 * row's printing registry, the stack's records, and a delete-guard sink
 * emitted as the row's. A skip makes the row a partial update.
 */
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
            // `deleteReplacedAfterCreate` catches the provider's own error;
            // anything else must not strand the entries still queued. Its
            // text is not shown: nothing masked it.
            deps.logger.warn(
              safeMsg`  ⚠ Failed to delete old resource ${logicalId} (${displayPhysicalId(entry.resourceType, entry.physicalId)}): the retry failed unexpectedly`
            );
          }
        })
      )
    );
  } finally {
    // As `provisionResource` emits the row's guards (issue #2422).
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
  // As `provisionResource` turns an inline skip into the row's partial
  // update: counted once, and the survivor named in its own event.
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

/**
 * go-to-k/cdkd#6445: the cleanup pass was interrupted before these entries
 * ran. One no superseded record tracks (an in-memory deferral) is warned
 * about by id, since nothing else will delete it.
 */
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

/**
 * The deploy failed or was interrupted before the retry: each deferred delete
 * gets the warning its inline failure would have printed (go-to-k/cdkd#4900).
 * `'cleanup-failed'`: a nested child's pass, queued for the root's success,
 * could not run although the deploy succeeded (go-to-k/cdkd#6398), so no
 * rollback follows to take a cleanup-phase entry back. `'consumer-failed'`
 * (go-to-k/cdkd#7012): this stack deployed, but a stack of the same run that
 * imports its outputs did not, and that stack's rollback (or its unchanged
 * record) still names the old resource, so it is kept rather than deleted.
 */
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
  // Never sent, and no rollback of THIS stack follows to take it back.
  const keptAfterSuccess = why === 'cleanup-failed' || why === 'consumer-failed';
  // go-to-k/cdkd#5111: a recorded one stays in state for the next deploy; one
  // `canRecordSuperseded` kept in memory only is no longer tracked.
  // go-to-k/cdkd#8636: a protection refusal's kept remedy, through the verdict.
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
        ? // go-to-k/cdkd#7012: kept on purpose, and tracked: an info line.
          deps.logger.info(
            safeMsg`  Old ${logicalId} (${displayPhysicalId(entry.resourceType, entry.physicalId)}) was not deleted: ${cause}. cdkd keeps it in state, and the next deploy deletes it`
          )
        : keptAfterSuccess && entry.failureMessage === undefined
          ? // go-to-k/cdkd#6398: never sent, and the deploy succeeded, so no
            // rollback takes it back.
            deps.logger.warn(
              safeMsg`  ⚠ Old ${logicalId} (${displayPhysicalId(entry.resourceType, entry.physicalId)}) was not deleted: ${cause}. ${run.supersededEntries.has(logicalId) ? 'cdkd keeps it in state, and the next deploy deletes it' : 'It is no longer tracked in state, so delete it manually'}`
            )
          : entry.cleanupPhase === true
            ? // go-to-k/cdkd#6374: never sent; the rollback that follows a failed
              // deploy re-adopts it. An info line while state keeps it, as nothing
              // went wrong with it; a warning for an in-memory deferral
              // (go-to-k/cdkd#6445), which nothing tracks without that rollback.
              run.supersededEntries.has(logicalId)
              ? deps.logger.info(
                  safeMsg`  Old ${logicalId} (${displayPhysicalId(entry.resourceType, entry.physicalId)}) was not deleted: ${cause}. A rollback of the deploy adopts it again; otherwise cdkd keeps it in state, and the next deploy deletes it`
                )
              : deps.logger.warn(
                  safeMsg`  ⚠ Old ${logicalId} (${displayPhysicalId(entry.resourceType, entry.physicalId)}) was not deleted: ${cause}. A rollback of the deploy adopts it again; otherwise it is no longer tracked in state, so delete it manually`
                )
            : deps.logger.warn(
                entry.failureMessage === undefined
                  ? // go-to-k/cdkd#6117: never sent. A rollback that reverses the
                    // update sends the new id an Update with the old properties
                    // (#6120): tracked again only when the handler answers this id.
                    safeMsg`  ⚠ The old physical id of ${logicalId} (${displayPhysicalId(entry.resourceType, entry.physicalId)}) was not sent its Delete: ${cause}. A rollback sends the new id an Update with the old properties, and this id is tracked again if the handler answers it; otherwise ${run.supersededEntries.has(logicalId) ? 'cdkd keeps it in state, and the next deploy sends the Delete' : 'it is no longer tracked in state, so delete it manually'}`
                  : safeMsg`  ⚠ Failed to delete old resource ${logicalId} (${displayPhysicalId(entry.resourceType, entry.physicalId)}): ${entry.failureMessage} (${noteFor(logicalId, entry)})`
              )
    );
  }
}

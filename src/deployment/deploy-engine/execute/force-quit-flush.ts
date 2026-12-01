/**
 * `executeDeployment`'s force-quit flusher (go-to-k/cdkd#6894): the journal
 * segment a force-quit or a closed terminal would otherwise leave unwritten.
 * Registered while the run's operations are in flight; see
 * `deployment/force-quit-journal.ts`.
 */
import type { DagExecutor } from '../../dag-executor.js';
import type { ResourceChange } from '../../../types/state.js';
import type { FailedOperation } from '../../rollback-executor.js';
import { FORCE_QUIT_STATE_WAIT_MS, type ForceQuitFlush } from '../../force-quit-journal.js';
import { writeRollbackJournalSegment } from '../rollback/journal-write.js';
import type { DeployRun } from './run.js';
import {
  NO_REPLACEMENT_ORPHAN_TYPES,
  type ReportedCreateToSettle,
  settleReportedCreates,
} from './helpers.js';

/**
 * The operations a force-quit catches mid-call: every DAG node still running
 * that has not already recorded an outcome. Their outcome is unknown, so they
 * are journaled as FAILED operations, which only `cdkd rollback
 * --revert-failed` acts on. An UPDATE or DELETE carries the pre-deploy record
 * it would be reverted to (and an UPDATE whose replacement already deleted the
 * old resource says so, as a failed one does); a CREATE carries no physical id
 * here — {@link settleInFlightCreates} adds one its provider already reported.
 */
export function inFlightOperationsAsFailed(
  run: Pick<
    DeployRun,
    'engine' | 'currentState' | 'newResources' | 'completedOperations' | 'failedOperations'
  >,
  executors: readonly (DagExecutor<ResourceChange> | undefined)[]
): FailedOperation[] {
  const settled = new Set([
    ...run.completedOperations.map((op) => op.logicalId),
    ...run.failedOperations.map((op) => op.logicalId),
  ]);
  const inFlight: FailedOperation[] = [];
  for (const executor of executors) {
    if (executor === undefined) continue;
    for (const node of executor.values()) {
      if (node.state !== 'running' || settled.has(node.id)) continue;
      const change = node.data;
      const logicalId = node.id;
      if (
        change.changeType !== 'CREATE' &&
        change.changeType !== 'UPDATE' &&
        change.changeType !== 'DELETE'
      ) {
        continue;
      }
      const recorded = run.currentState.resources[logicalId];
      const previousState =
        change.changeType !== 'CREATE' && recorded !== undefined ? { ...recorded } : undefined;
      const attemptedProperties =
        change.changeType === 'DELETE'
          ? undefined
          : run.engine.attemptedResolvedProps.get(logicalId);
      inFlight.push({
        logicalId,
        changeType: change.changeType,
        resourceType: change.resourceType,
        provisionedBy: previousState?.provisionedBy,
        ...(previousState && { previousState, physicalId: previousState.physicalId }),
        ...(attemptedProperties !== undefined && { attemptedProperties }),
        ...(change.changeType === 'UPDATE' &&
          run.engine.replacementRun.oldDeletedBeforeCreate.has(logicalId) && {
            oldDeletedBeforeCreate: true,
          }),
      });
    }
  }
  return inFlight;
}

/**
 * go-to-k/cdkd#7525: the physical id `op`'s own create already put in this
 * run's live record, which no save may have written yet: an in-flight CREATE's
 * record, or a replacement's record naming a resource other than the
 * pre-deploy one. The engine builds the record (and clears the provider's
 * report, `clearCreatedReport`) BEFORE awaits of its own (the `NoEcho` echo
 * read, the observed-capture siblings), so a force-quit can land while the
 * record is the resource's only trace.
 */
export function unrecordedPhysicalId(
  run: Pick<DeployRun, 'newResources'>,
  op: FailedOperation
): string | undefined {
  if (op.changeType === 'DELETE') return undefined;
  const physicalId = run.newResources[op.logicalId]?.physicalId;
  if (typeof physicalId !== 'string' || physicalId === '') return undefined;
  if (op.changeType === 'CREATE') return physicalId;
  return op.previousState !== undefined && op.previousState.physicalId !== physicalId
    ? physicalId
    : undefined;
}

/**
 * Build the run's flusher. It stops this engine dispatching anything new (a
 * closed terminal arrives with no first Ctrl-C), waits a bounded time for the
 * state saves already queued, then writes ONE `interrupted` segment through
 * `writeRollbackJournalSegment`, whose redaction every journal write shares.
 *
 * go-to-k/cdkd#7525: when an in-flight operation's record already names a
 * resource it made ({@link unrecordedPhysicalId}), the wait is for one more
 * save of the live records (`saveRecords`) instead, so state holds it as it
 * would after a failure at that point; whether that save landed in time picks
 * the journal shape ({@link settleInFlightCreates}).
 */
export function forceQuitFlusher(
  run: DeployRun,
  live: {
    executors: () => readonly (DagExecutor<ResourceChange> | undefined)[];
    saveChain: () => Promise<void>;
    /** One save of the live records behind those queued: `true` once it landed. */
    saveRecords: () => Promise<boolean>;
  },
  initialDeploy: boolean
): ForceQuitFlush {
  return async () => {
    const { engine, stackName } = run;
    engine.interrupted = true;
    engine.interruptCause ??= 'user';
    const unrecorded = new Map<string, string>();
    for (const op of inFlightOperationsAsFailed(run, live.executors())) {
      const physicalId = unrecordedPhysicalId(run, op);
      if (physicalId !== undefined) unrecorded.set(op.logicalId, physicalId);
    }
    let landed = false;
    const saved =
      unrecorded.size === 0
        ? live.saveChain().then(() => false)
        : live.saveRecords().then((ok) => (landed = ok));
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      saved.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, FORCE_QUIT_STATE_WAIT_MS);
        timer.unref?.();
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    // Read once: a save landing after the wait is not counted on.
    const saveLanded = landed;
    const inFlight = inFlightOperationsAsFailed(run, live.executors());
    const persisted = new Set<string>();
    if (saveLanded) {
      for (const op of inFlight) {
        const physicalId = unrecordedPhysicalId(run, op);
        // Only a record the save started with: one built during the wait may
        // be missing from it.
        if (physicalId !== undefined && unrecorded.get(op.logicalId) === physicalId) {
          persisted.add(op.logicalId);
        }
      }
    }
    await settleInFlightCreates(run, inFlight, persisted);
    const wrote = await writeRollbackJournalSegment(
      engine.rollbackDeps(),
      stackName,
      [...run.completedOperations],
      [...run.failedOperations, ...inFlight],
      'interrupted',
      initialDeploy
    );
    // A nested child is reverted through its top-level stack, whose own
    // flusher answers that stack's name.
    return wrote && engine.options.parentStackInfo === undefined ? stackName : undefined;
  };
}

/**
 * A resource an in-flight operation's provider already reported creating
 * (go-to-k/cdkd#5511's sink) is in no state record yet, so the journal entry
 * is its only record: complete each in-flight op from its sink the way a
 * deadline-failed one is (the CREATE names the resource; a replacement
 * journals the new one beside the UPDATE as its orphan, pushed onto `inFlight`).
 *
 * go-to-k/cdkd#7525: past the report, the engine's live record names the
 * resource ({@link unrecordedPhysicalId}). With that record saved
 * (`persisted`), the op is journaled as a failure at that point is
 * (`provisionCreateUpdateNode`'s catch): it names the record's physical id
 * and layer, and state holds the resource. Unsaved, the record's id is
 * completed like a report, as the proven orphan whose journal entry is its
 * only record, under the layer that made it; should a save have written the
 * record after all, the rollback classifier finds state holding that id and
 * leaves it to state, so the resource is neither leaked nor deleted twice.
 */
export async function settleInFlightCreates(
  run: Pick<DeployRun, 'engine' | 'template' | 'newResources' | 'inFlightCreatedSinks'>,
  inFlight: FailedOperation[],
  persisted: ReadonlySet<string> = new Set()
): Promise<void> {
  const pending: ReportedCreateToSettle[] = [];
  const oldGone: Array<{ op: FailedOperation; replacedPhysicalId: string }> = [];
  for (const op of inFlight) {
    if (op.changeType === 'DELETE') continue;
    const unrecorded = unrecordedPhysicalId(run, op);
    if (unrecorded !== undefined) {
      const record = run.newResources[op.logicalId]!;
      if (persisted.has(op.logicalId)) {
        op.physicalId = unrecorded;
        op.provisionedBy = record.provisionedBy ?? op.provisionedBy;
        continue;
      }
      if (op.changeType === 'CREATE') {
        pending.push({
          sink: { report: { physicalId: unrecorded } },
          failedOp: op,
          refused: false,
          provisionedBy: record.provisionedBy,
        });
        continue;
      }
      // A replacement, as the failure path journals one (go-to-k/cdkd#4604);
      // never an update the provider said kept its resource under a new id.
      if (
        op.previousState !== undefined &&
        !NO_REPLACEMENT_ORPHAN_TYPES.has(op.resourceType) &&
        run.engine.replacementRun.updateWasReplaced.get(op.logicalId) !== false
      ) {
        pending.push({
          sink: { report: { physicalId: unrecorded } },
          failedOp: op,
          replaced: op.previousState,
          refused: false,
          provisionedBy: record.provisionedBy,
        });
        if (replacedResourceGone(run.engine.replacementRun, op.logicalId)) {
          oldGone.push({ op, replacedPhysicalId: op.previousState.physicalId });
        }
      }
      continue;
    }
    const sink = run.inFlightCreatedSinks.get(op.logicalId);
    if (sink?.report === undefined) continue;
    const held = run.newResources[op.logicalId] ?? op.previousState;
    const replaced =
      op.changeType === 'UPDATE' && held?.physicalId !== undefined && held.physicalId !== ''
        ? held
        : undefined;
    if (op.changeType === 'UPDATE' && replaced === undefined) continue;
    pending.push({ sink, failedOp: op, ...(replaced && { replaced }), refused: false });
  }
  if (pending.length === 0) return;
  // No identity read: it can outlast the force-quit's exit budget.
  await settleReportedCreates(run.engine, run.template, inFlight, pending, false);
  // The replacement already deleted the old resource (inline, after its
  // create): journaled as a delete-first one is, so the rollback re-creates
  // the old resource before deleting the new one, rather than deleting the
  // only one left.
  for (const { op, replacedPhysicalId } of oldGone) {
    op.oldDeletedBeforeCreate = true;
    op.replacementOrphaned = 'delete-first';
    for (const orphan of inFlight) {
      if (
        orphan.changeType === 'CREATE' &&
        orphan.logicalId === op.logicalId &&
        orphan.replacedPhysicalId === replacedPhysicalId
      ) {
        orphan.replacedResourceDeleted = true;
      }
    }
  }
}

/**
 * go-to-k/cdkd#7525: whether a replacement whose record already moved to the
 * new resource deleted the old one. Before the record moves, the old resource
 * is deleted first (delete-first), deferred to the cleanup phase, kept
 * (`UpdateReplacePolicy: Retain`), left live for the cleanup, or deleted
 * inline; every other route is in one of these sets.
 */
function replacedResourceGone(
  replacementRun: DeployRun['engine']['replacementRun'],
  logicalId: string
): boolean {
  return (
    !replacementRun.oldDeletedBeforeCreate.has(logicalId) &&
    !replacementRun.replacedOldMaySurvive.has(logicalId) &&
    !replacementRun.retainedOldOnReplacement.has(logicalId) &&
    !replacementRun.oldIdLeftForCleanup.has(logicalId)
  );
}

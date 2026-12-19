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
import {
  replaceForceQuitSegmentFailedOperations,
  writeRollbackJournalSegment,
} from '../rollback/journal-write.js';
import type { RollbackJournalSegment } from '../../../types/rollback-journal.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { asIsMessage, safeMsg } from '../../../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import type { DeployRun } from './run.js';
import { stampOwnUpdateMarks } from './own-update-marks.js';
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
 *
 * go-to-k/cdkd#7528: an in-flight op that settles while that segment is
 * written is added to it ({@link journalLateOutcomes}).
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
    const deps = engine.rollbackDeps();
    const startedAt = Date.now();
    const failed = await journaledFailedOperations(run, inFlight, persisted);
    const wrote = await writeRollbackJournalSegment(
      deps,
      stackName,
      [...run.completedOperations],
      failed,
      'interrupted',
      initialDeploy
    );
    if (wrote) {
      // The segment is written: whatever the late pass meets, the flush still
      // answers the stack name, so the `cdkd rollback` line is printed.
      try {
        const runId = deps.options.eventRecorder?.runId;
        await journalLateOutcomes(
          run,
          inFlight,
          persisted,
          failed,
          (segment) =>
            segment.reason === 'interrupted' &&
            segment.timestamp >= startedAt &&
            segment.runId === runId
        );
      } catch (error) {
        engine.logger.warn(
          safeMsg`Force-quit: could not check the in-flight operations again after writing the rollback journal: ${asIsMessage(describeAwsFailure(error).detail)}`
        );
      }
    }
    // A nested child is reverted through its top-level stack, whose own
    // flusher answers that stack's name.
    return wrote && engine.options.parentStackInfo === undefined ? stackName : undefined;
  };
}

/**
 * The failed operations the flush journals, built from the run as it is now
 * and never changing it (go-to-k/cdkd#7528: built again after the segment's
 * write, by {@link journalLateOutcomes}):
 *
 * - the engine's failed ops, copied, with a deadline-failed create's provider
 *   report (go-to-k/cdkd#5511) settled on the copy, as the engine's own catch
 *   would settle it before its journal write;
 * - each of `inFlight` (the ops the flush caught mid-call), copied and
 *   completed by {@link settleInFlightCreates}, unless the engine has since
 *   recorded a failed op for that logical id: the engine's op is then the
 *   record, as it would be in the engine's own segment.
 *
 * Copies: the engine's own path still reads its ops (an identity token it
 * adds later, a second settle that would push a replacement's orphan twice).
 */
export async function journaledFailedOperations(
  run: Pick<
    DeployRun,
    | 'engine'
    | 'template'
    | 'newResources'
    | 'inFlightCreatedSinks'
    | 'failedOperations'
    | 'reportedCreatesToSettle'
  >,
  inFlight: readonly FailedOperation[],
  persisted: ReadonlySet<string>
): Promise<FailedOperation[]> {
  const copies = new Map<FailedOperation, FailedOperation>();
  for (const op of run.failedOperations) copies.set(op, { ...op });
  const engineFailed = [...copies.values()];
  const pending: ReportedCreateToSettle[] = [];
  for (const entry of run.reportedCreatesToSettle) {
    const copy = copies.get(entry.failedOp);
    // Already settled by the engine's catch: its op names the resource (a
    // CREATE), or its orphan is already among the engine's ops (a replacement).
    if (
      copy === undefined ||
      (entry.replaced === undefined
        ? entry.failedOp.physicalIdRecoveredFromError === true
        : entry.failedOp.replacementOrphaned !== undefined)
    ) {
      continue;
    }
    pending.push({ ...entry, failedOp: copy });
  }
  if (pending.length > 0) {
    // No identity read: it can outlast the force-quit's exit budget.
    await settleReportedCreates(run.engine, run.template, engineFailed, pending, false);
  }
  const engineIds = new Set([...copies.keys()].map((op) => op.logicalId));
  const caught = inFlight.filter((op) => !engineIds.has(op.logicalId)).map((op) => ({ ...op }));
  await settleInFlightCreates(run, caught, persisted);
  const journaled = [...engineFailed, ...caught];
  // go-to-k/cdkd#8662: an update that already marked keys reached AWS.
  stampOwnUpdateMarks(run.engine, journaled);
  return journaled;
}

/** Bounds {@link journalLateOutcomes}: each round needs a resource id not yet journaled. */
const MAX_LATE_OUTCOME_ROUNDS = 3;

/**
 * go-to-k/cdkd#7528: an operation the flush caught in flight can settle while
 * the flush's journal write is in flight: a create failing with its provider's
 * mark (`markCreatedBeforeFailure`), a create completing, a provider's report
 * arriving. The engine writes no segment of its own once the flush started
 * (`takeOver` answers `false`), so the segment just written is the run's only
 * one, and the resource id learned meanwhile must reach it. Built again
 * ({@link journaledFailedOperations}); when that names a resource id the
 * segment lacks, the segment's failed operations are replaced (one segment
 * per run, never a second one a rollback would replay twice), and checked
 * again for an op that settled during that write.
 *
 * In the run's flush, so the force-quit's exit waits for it inside its
 * budget; with nothing new, no call. Not covered: an op settling after the
 * last check (the process exits), and an exit or a SIGKILL during the
 * replacing write, which leaves the segment as first written.
 */
async function journalLateOutcomes(
  run: DeployRun,
  inFlight: readonly FailedOperation[],
  persisted: ReadonlySet<string>,
  written: readonly FailedOperation[],
  segmentMatch: (segment: RollbackJournalSegment) => boolean
): Promise<void> {
  if (inFlight.length === 0) return;
  const { engine, stackName } = run;
  let journaled = written;
  for (let round = 0; round < MAX_LATE_OUTCOME_ROUNDS; round++) {
    const named = new Set(journaled.flatMap(resourceKeyOf));
    const next = await journaledFailedOperations(run, inFlight, persisted);
    const gained = next.filter((op) => resourceKeyOf(op).some((key) => !named.has(key)));
    if (gained.length === 0) return;
    const ids = [...new Set(gained.map((op) => op.logicalId))].join(', ');
    try {
      await replaceForceQuitSegmentFailedOperations(
        engine.rollbackDeps(),
        stackName,
        next,
        segmentMatch
      );
    } catch (error) {
      const detail = describeAwsFailure(error).detail;
      engine.logger.warn(
        safeMsg`Force-quit: ${ids} settled while the rollback journal was being written, and recording its resource there failed: ${asIsMessage(detail)}. ` +
          safeMsg`${proseQuoted(cdkdRemedy('cdkd rollback'))} may not know that resource; check AWS for it before the next deploy.`
      );
      return;
    }
    engine.logger.debug(safeMsg`Rollback journal segment amended for ${ids} (interrupted)`);
    journaled = next;
  }
}

/**
 * What an op names of a resource its run may have made, for
 * {@link journalLateOutcomes}: its physical id, and an abandoned Cloud Control
 * create's request token (go-to-k/cdkd#3252), which a later run re-polls.
 */
function resourceKeyOf(op: FailedOperation): string[] {
  const keys: string[] = [];
  if (typeof op.physicalId === 'string' && op.physicalId !== '') {
    keys.push(`${op.logicalId}\u0000id\u0000${op.physicalId}`);
  }
  const token = op.pendingCloudControlRequest?.requestToken;
  if (typeof token === 'string' && token !== '') {
    keys.push(`${op.logicalId}\u0000token\u0000${token}`);
  }
  return keys;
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

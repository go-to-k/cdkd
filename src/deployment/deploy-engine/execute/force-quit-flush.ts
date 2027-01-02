import type { DagExecutor } from '../../dag-executor.js';
import type { ResourceChange } from '../../../types/state.js';
import type { FailedOperation } from '../../rollback-executor.js';
import { recreateTokenField } from '../../rollback-executor/recreate-token.js';
import { FORCE_QUIT_STATE_WAIT_MS, type ForceQuitFlush } from '../../force-quit-journal.js';
import {
  replaceForceQuitSegmentFailedOperations,
  writeRollbackJournalSegment,
} from '../rollback/journal-write.js';
import type { RollbackJournalSegment } from '../../../types/rollback-journal.js';
import { unsettledItemsOf, unsettledPropertiesOf } from '../../../state/unsettled-properties.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { asIsMessage, safeMsg } from '../../../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import type { CreatedResourceSink } from '../../../provisioning/created-resource-sink.js';
import { isJournalRequestToken } from '../../../types/rollback-journal-pending-replacement.js';
import { extractTemplateAttributes } from '../record-shape.js';
import { pendingReplacementOpFor, pendingRequestField } from './provision-node.js';
import type { DeployRun } from './run.js';
import { stampOwnUpdateMarks } from './own-update-marks.js';
import {
  journaledOrphanPolicy,
  journaledReads,
  NO_REPLACEMENT_ORPHAN_TYPES,
  type ReportedCreateToSettle,
  settleReportedCreates,
  cutOffMarksOf,
} from './helpers.js';

export function inFlightOperationsAsFailed(
  run: Pick<
    DeployRun,
    'engine' | 'currentState' | 'newResources' | 'completedOperations' | 'failedOperations'
  > &
    Partial<Pick<DeployRun, 'template'>>,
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
      // A nested create with no row stopped before its child: journaling it would later read as
      // proof that this row made what a Retain policy kept in the child's record.
      if (
        change.changeType === 'CREATE' &&
        change.resourceType === 'AWS::CloudFormation::Stack' &&
        run.newResources[logicalId] === undefined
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
        ...(change.changeType !== 'DELETE' && journaledReads(run.template, logicalId)),
        ...(attemptedProperties !== undefined && { attemptedProperties }),
        ...(change.changeType === 'CREATE' &&
          run.engine.replacementRun.sentCustomRequests.get(logicalId)),
        ...(change.changeType === 'UPDATE' &&
          run.engine.replacementRun.oldDeletedBeforeCreate.has(logicalId) && {
            oldDeletedBeforeCreate: true,
            ...recreateTokenField(),
          }),
        ...(change.changeType === 'UPDATE' &&
          run.engine.replacementRun.updateAttemptFields(logicalId)),
      });
    }
  }
  return inFlight;
}

/**
 * The record is built before later awaits, so a force-quit can land while it is the resource's
 * only trace.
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

export function forceQuitFlusher(
  run: DeployRun,
  live: {
    executors: () => readonly (DagExecutor<ResourceChange> | undefined)[];
    saveChain: () => Promise<void>;
    saveRecords: () => Promise<boolean>;
  },
  initialDeploy: boolean
): ForceQuitFlush {
  return async () => {
    const { engine, stackName } = run;
    engine.interrupted = true;
    engine.interruptCause ??= 'user';
    const unrecorded = new Map<string, string>();
    // One of these can fail before the second look below.
    const caughtIds = new Set<string>();
    for (const op of inFlightOperationsAsFailed(run, live.executors())) {
      caughtIds.add(op.logicalId);
      const physicalId = unrecordedPhysicalId(run, op);
      if (physicalId !== undefined) unrecorded.set(op.logicalId, physicalId);
    }
    for (const op of run.failedOperations) {
      const late = engine.replacementRun.recordedAfterDeadline.has(op.logicalId);
      const physicalId = late ? unrecordedPhysicalId(run, op) : undefined;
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
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    const saveLanded = landed;
    const inFlight = inFlightOperationsAsFailed(run, live.executors());
    for (const op of inFlight) caughtIds.add(op.logicalId);
    const persisted = new Set<string>();
    if (saveLanded) {
      for (const op of inFlight) {
        const physicalId = unrecordedPhysicalId(run, op);
        // Count only records the save started with; one built during the wait may be missing from
        // it.
        if (physicalId !== undefined && unrecorded.get(op.logicalId) === physicalId) {
          persisted.add(op.logicalId);
        }
      }
    }
    const deps = engine.rollbackDeps();
    const startedAt = Date.now();
    const failed = await journaledFailedOperations(run, inFlight, persisted, caughtIds);
    const wrote = await writeRollbackJournalSegment(
      deps,
      stackName,
      [...run.completedOperations],
      failed,
      'interrupted',
      initialDeploy
    );
    if (wrote) {
      try {
        const runId = deps.options.eventRecorder?.runId;
        await journalLateOutcomes(
          run,
          inFlight,
          persisted,
          caughtIds,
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
    return wrote && engine.options.parentStackInfo === undefined ? stackName : undefined;
  };
}

/**
 * Returns copies: the engine's own path still reads its ops, and a second settle would push an
 * orphan twice.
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
  persisted: ReadonlySet<string>,
  caughtIds: ReadonlySet<string> = new Set(inFlight.map((op) => op.logicalId))
): Promise<FailedOperation[]> {
  const copies = new Map<FailedOperation, FailedOperation>();
  for (const op of run.failedOperations) copies.set(op, { ...op });
  const engineFailed = [...copies.values()];
  const pending: ReportedCreateToSettle[] = [];
  for (const entry of run.reportedCreatesToSettle) {
    const copy = copies.get(entry.failedOp);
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
  stampOwnUpdateMarks(run.engine, journaled);
  // Read here, not when the operation was caught: AWS can accept it during the journal write.
  for (const op of journaled) {
    if (op.changeType !== 'UPDATE') continue;
    const { recordedAfterDeadline, sentIfCutOff } = run.engine.replacementRun;
    const id = op.logicalId;
    if (recordedAfterDeadline.has(id) || (caughtIds.has(id) && sentIfCutOff.has(id)))
      op.acceptedWrite = true;
    if (op.previousState === undefined) continue;
    const marks = cutOffMarksOf(run.engine, id, op.previousState);
    if (marks !== undefined) op.cutOffMarks = marks;
  }
  return journaled;
}

const MAX_LATE_OUTCOME_ROUNDS = 3;

/** Replace the segment's failed ops, never add a second segment: a rollback would replay it twice. */
async function journalLateOutcomes(
  run: DeployRun,
  inFlight: readonly FailedOperation[],
  persisted: ReadonlySet<string>,
  caughtIds: ReadonlySet<string>,
  written: readonly FailedOperation[],
  segmentMatch: (segment: RollbackJournalSegment) => boolean
): Promise<void> {
  if (caughtIds.size === 0) return;
  const { engine, stackName } = run;
  let journaled = written;
  for (let round = 0; round < MAX_LATE_OUTCOME_ROUNDS; round++) {
    const named = new Set(journaled.flatMap(resourceKeyOf));
    const next = await journaledFailedOperations(run, inFlight, persisted, caughtIds);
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

export function resourceKeyOf(op: FailedOperation): string[] {
  const keys: string[] = [];
  if (typeof op.physicalId === 'string' && op.physicalId !== '') {
    keys.push(`${op.logicalId}\u0000id\u0000${op.physicalId}`);
  }
  const token = op.pendingCloudControlRequest?.requestToken;
  if (typeof token === 'string' && token !== '') {
    keys.push(`${op.logicalId}\u0000token\u0000${token}`);
  }
  if (op.acceptedWrite === true) keys.push(`${op.logicalId}\u0000accepted`);
  const marked = [...unsettledPropertiesOf(op.cutOffMarks)].map((name) => [name]);
  const items = [...unsettledItemsOf(op.cutOffMarks)].flatMap(([path, names]) =>
    [...names].map((name) => [path, name])
  );
  for (const mark of [...marked, ...items]) keys.push(JSON.stringify([op.logicalId, ...mark]));
  return keys;
}

export async function settleInFlightCreates(
  run: Pick<DeployRun, 'engine' | 'template' | 'newResources' | 'inFlightCreatedSinks'>,
  inFlight: FailedOperation[],
  persisted: ReadonlySet<string> = new Set()
): Promise<void> {
  const pending: ReportedCreateToSettle[] = [];
  const oldGone: Array<{ op: FailedOperation; replacedPhysicalId: string }> = [];
  const running: FailedOperation[] = [];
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
    if (sink?.report === undefined) {
      if (sink !== undefined) running.push(...runningRequestOps(run, op, sink));
      continue;
    }
    const held = run.newResources[op.logicalId] ?? op.previousState;
    const replaced =
      op.changeType === 'UPDATE' && held?.physicalId !== undefined && held.physicalId !== ''
        ? held
        : undefined;
    if (op.changeType === 'UPDATE' && replaced === undefined) continue;
    pending.push({ sink, failedOp: op, ...(replaced && { replaced }), refused: false });
  }
  inFlight.push(...running);
  if (pending.length === 0) return;
  // No identity read: it can outlast the force-quit's exit budget.
  await settleReportedCreates(run.engine, run.template, inFlight, pending, false);
  for (const { op, replacedPhysicalId } of oldGone) {
    op.oldDeletedBeforeCreate = true;
    op.recreateToken ??= recreateTokenField().recreateToken;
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

/** Notes the request on a create itself; answers the extra op a replacement's create needs. */
function runningRequestOps(
  run: Pick<DeployRun, 'engine' | 'template' | 'newResources'>,
  op: FailedOperation,
  sink: CreatedResourceSink
): FailedOperation[] {
  const requestToken = sink.request?.requestToken;
  if (requestToken === undefined || !isJournalRequestToken(requestToken)) return [];
  if (op.changeType === 'CREATE') {
    op.provisionedBy = 'cc-api';
    op.pendingCloudControlRequest = pendingRequestField(sink.request, requestToken);
    op.deletionPolicy = journaledOrphanPolicy(
      extractTemplateAttributes(run.template, op.logicalId).deletionPolicy
    );
    if (sink.nameGeneration !== undefined) op.nameGeneration = sink.nameGeneration;
    return [];
  }
  const replaced = run.newResources[op.logicalId] ?? op.previousState;
  if (replaced?.physicalId === undefined || replaced.physicalId === '') return [];
  return [
    pendingReplacementOpFor(
      run.engine,
      run.template,
      op.logicalId,
      op.resourceType,
      replaced,
      requestToken,
      false,
      run.engine.replacementRun.attemptedNameGeneration.get(op.logicalId),
      sink.request
    ),
  ];
}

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

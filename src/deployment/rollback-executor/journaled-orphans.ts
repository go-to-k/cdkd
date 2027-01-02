/** Do not re-export from the rollback-executor.ts barrel: this module imports the barrel. */
import { isReplacementOrphan } from './plan/failed-ops.js';
import type { S3StateBackend } from '../../state/s3-state-backend.js';
import { type RollbackJournalSegment, splitImportedOps } from '../../types/rollback-journal.js';
import type { ResourceState, SupersededResourceRecord } from '../../types/state.js';
import type { Logger } from '../../types/config.js';
import { logicalIdShown, resourceTypeShown } from '../../provisioning/composite-id.js';
import { withSkipPrefix, withStackScope } from '../../provisioning/resource-name.js';
import { nameScopeOf } from '../../state/name-generation.js';
import { displayIdent, displaySafe, safeMsg } from '../../utils/display-safe.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import {
  cdkdRemedy,
  pasteableCommand,
  withheldTargetClause,
} from '../../utils/pasteable-command.js';
import { RollbackInlinePolicyWriters } from '../inline-policy-claims.js';
import { withPrintingSecrets } from '../resource-secrets-scope.js';
import type { RecordedSecretValues } from '../secret-redaction.js';
import { journaledOrphanPrintingBag, maskEventTextWithBoundBags } from '../secret-name-needles.js';
import { NESTED_PENDING_PARENT_REASON, displacedPhysicalIdShown } from '../nested-child-journal.js';
import {
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
  demoteSupersededOrphans,
  isJournaledOrphan,
  replacementNeverSwapped,
  replayFailedOperations,
} from '../rollback-executor.js';
import type { ForeignHolding } from './journaled-orphans/foreign-holder-scan.js';
import { applySuccessRule } from './journaled-orphans/success-rule.js';

export type { ForeignHolding } from './journaled-orphans/foreign-holder-scan.js';
export { makeForeignHolderScan } from './journaled-orphans/foreign-holder-scan.js';

interface SegmentOrphans {
  segment: RollbackJournalSegment;
  ops: FailedOperation[];
  /**
   * Replayed and cleared with their orphans, so a later --revert-failed cannot force-revert an
   * untouched resource.
   */
  companions?: FailedOperation[];
}

export interface JournaledOrphans {
  segments: SegmentOrphans[];
  count: number;
  unreadable?: boolean;
  deployLogicalIds?: Set<string>;
  pendingRequests?: number;
  /** Rotated access keys only the journal names, as the rows a destroy takes with the stack. */
  lostKeys?: SupersededResourceRecord[];
}

const NONE: JournaledOrphans = { segments: [], count: 0 };

/** An unreadable journal yields none, so a corrupt journal never blocks destroy. */
export async function loadJournaledOrphans(
  stateBackend: Pick<S3StateBackend, 'loadRollbackJournal'>,
  stackName: string,
  region: string,
  rollbackOrphans: unknown,
  logger: Pick<Logger, 'warn'>,
  options: {
    newerOperations?: readonly CompletedOperation[];
    deployRunId?: string;
    unreadableOutcome?: string;
    onSegments?: (segments: readonly RollbackJournalSegment[]) => void;
  } = {}
): Promise<JournaledOrphans> {
  let segments: RollbackJournalSegment[];
  try {
    const journal = await stateBackend.loadRollbackJournal(stackName, region);
    if (!journal) return NONE;
    segments = journal.segments;
  } catch (err) {
    const detail = describeAwsFailure(err).detail;
    logger.warn(
      safeMsg`Could not read the stack's rollback journal (${displaySafe(detail)}); ` +
        safeMsg`no resource it records for a failed CREATE is deleted, and ${
          options.unreadableOutcome ?? 'a destroy that proceeds removes the journal with the state'
        }.`
    );
    return { ...NONE, unreadable: true };
  }
  options.onSegments?.(segments);
  const physicalIdOnly = (ops: readonly CompletedOperation[]): CompletedOperation[] =>
    ops.filter((op) => op.changeType !== 'CREATE');
  // Spread copies keep each segment's failedOperations array, which the pass mutates in place.
  const evidence: Parameters<typeof demoteSupersededOrphans>[0][number][] = segments.map(
    (segment) =>
      options.deployRunId !== undefined &&
      segment.reason === NESTED_PENDING_PARENT_REASON &&
      segment.runId === options.deployRunId
        ? { ...segment, operations: physicalIdOnly(segment.operations) }
        : segment
  );
  const newer = options.newerOperations ?? [];
  if (newer.length > 0) evidence.push({ operations: physicalIdOnly(newer) });
  demoteSupersededOrphans(evidence, Array.isArray(rollbackOrphans) ? rollbackOrphans : []);
  const deployLogicalIds = new Set(newer.map((op) => op.logicalId));
  for (const segment of segments) {
    if (
      options.deployRunId !== undefined &&
      segment.reason === NESTED_PENDING_PARENT_REASON &&
      segment.runId === options.deployRunId
    ) {
      for (const op of segment.operations) deployLogicalIds.add(op.logicalId);
    }
  }
  const out: SegmentOrphans[] = [];
  let count = 0;
  const pendingRequests = segments
    .flatMap((segment) => segment.failedOperations ?? [])
    .filter((op) => op.pendingCloudControlRequest !== undefined).length;
  for (let s = segments.length - 1; s >= 0; s--) {
    const segment = segments[s]!;
    if (segment.reason === NESTED_PENDING_PARENT_REASON) continue;
    const replay = splitImportedOps(segment.failedOperations ?? [], segment).replay;
    const ops = replay.filter(isJournaledOrphan);
    if (ops.length === 0) continue;
    const companions = replay.filter(
      (op) => op.changeType === 'UPDATE' && replacementNeverSwapped(op, ops)
    );
    out.push({ segment, ops, ...(companions.length > 0 && { companions }) });
    count += ops.length;
  }
  return {
    segments: out,
    count,
    deployLogicalIds,
    ...(pendingRequests > 0 && { pendingRequests }),
  };
}

export function journaledOrphanLines(orphans: JournaledOrphans, logger: Logger): string[] {
  return orphans.segments.flatMap(({ ops }) =>
    ops.map(
      (op) =>
        `  - ${logicalIdShown(op.logicalId)} (${resourceTypeShown(op.resourceType)})  ` +
        `${displacedPhysicalIdShown(op, logger) ?? 'a physical id'}`
    )
  );
}

export function dropFailedCommands(
  stackName: string,
  region: string,
  logicalIds: readonly string[]
): { intro: string; commands: string[] } | undefined {
  const ids = [...new Set(logicalIds)];
  if (ids.length === 0) return undefined;
  const built = ids.map((id) =>
    pasteableCommand('cdkd rollback', [
      { value: stackName, hole: 'stack', opts: { plainIdent: true } },
      { flag: '--stack-region', value: region, hole: 'region', opts: { plainIdent: true } },
      { flag: '--drop-failed', value: id, hole: 'logical-id', opts: { plainIdent: true } },
    ])
  );
  const idWithheld = built.some((b) => b.withheld.some((w) => w.hole === 'logical-id'));
  const intro =
    `If cdkd can never delete ${ids.length === 1 ? 'it' : 'one of them'} (a cause you cannot fix), ` +
    'check the resource by hand, then drop just its rollback-journal entry; every other entry is kept.' +
    withheldTargetClause(built[0]!, 'stack', 'cdkd rollback', "This stack's name") +
    withheldTargetClause(built[0]!, 'region', 'cdkd rollback', "This stack's region") +
    (idWithheld
      ? ' A logical id that is not a plain identifier is not named in the command below; read it ' +
        "from the stack's rollback-journal.json (next to its state.json)."
      : '');
  return { intro, commands: built.map((b) => b.command) };
}

export function dropFailedHint(
  stackName: string,
  region: string,
  logicalIds: readonly string[]
): string {
  const hint = dropFailedCommands(stackName, region, logicalIds);
  if (hint === undefined) return '';
  return `\n${hint.intro}` + hint.commands.map((c) => `\nDrop with: ${c}`).join('');
}

export function warnDropFailed(
  logger: Pick<Logger, 'warn'>,
  stackName: string,
  region: string,
  logicalIds: readonly string[]
): void {
  const hint = dropFailedCommands(stackName, region, logicalIds);
  if (hint === undefined) return;
  logger.warn(safeMsg`${hint.intro}`);
  for (const command of hint.commands) logger.warn(safeMsg`Drop with: ${command}`);
}

export async function deleteJournaledOrphans(
  orphans: JournaledOrphans,
  stateResources: Record<string, ResourceState>,
  stackName: string,
  stackInstanceId: string | undefined,
  ctx: RollbackExecutorContext,
  options: {
    isInterrupted?: () => boolean;
    /** True unless a resource row of the run encloses the deletes and times them. */
    ownDeadline: boolean;
    pointAtDrop?: boolean;
    noEchoValues?: RecordedSecretValues | undefined;
    retiredNameGenerations?: Record<string, number> | undefined;
  }
): Promise<{
  failures: number;
  warnings: number;
  interrupted: boolean;
  handled: Array<{ segment: RollbackJournalSegment; op: FailedOperation }>;
  skipped: number;
  leftInPlace: number;
  failedLogicalIds: string[];
}> {
  const total = {
    failures: 0,
    warnings: 0,
    interrupted: false,
    handled: [] as Array<{ segment: RollbackJournalSegment; op: FailedOperation }>,
    skipped: 0,
    leftInPlace: 0,
    failedLogicalIds: [] as string[],
  };
  const inlinePolicyWriters = new RollbackInlinePolicyWriters();
  const failedIds = total.failedLogicalIds;
  // Events need the batch's printing bag too: an op's masker lacks names read from state records.
  const record = ctx.recordEvent;
  const printing = journaledOrphanPrintingBag(
    orphans.segments.flatMap(({ ops, companions }) => [...(companions ?? []), ...ops]),
    stateResources,
    options.noEchoValues
  );
  const maskedCtx: RollbackExecutorContext =
    record === undefined
      ? ctx
      : { ...ctx, recordEvent: (event) => record(maskEventTextWithBoundBags(event)) };
  for (const { segment, ops: orphanOps, companions } of orphans.segments) {
    if (options.isInterrupted?.()) {
      total.interrupted = true;
      break;
    }
    // Companions first: replay runs newest-first, so orphans are handled before their UPDATE.
    const ops = [...(companions ?? []), ...orphanOps];
    const replay = (): ReturnType<typeof replayFailedOperations> =>
      withPrintingSecrets(printing, () =>
        withStackScope(
          nameScopeOf(stackName, stackInstanceId, {
            resources: stateResources,
            ...(options.retiredNameGenerations !== undefined && {
              retiredNameGenerations: options.retiredNameGenerations,
            }),
          }),
          () =>
            replayFailedOperations(ops, stateResources, stackName, maskedCtx, {
              emitEnvelope: false,
              inlinePolicyWriters,
              forDestroy: true,
              ...(options.ownDeadline === true && { ownDeadline: true }),
              ...(options.isInterrupted && { isInterrupted: options.isInterrupted }),
            })
        )
      );
    const result =
      segment.skipPrefix === undefined
        ? await replay()
        : await withSkipPrefix(segment.skipPrefix, replay);
    total.failures += result.failures;
    total.warnings += result.warnings;
    total.leftInPlace += result.leftInPlace;
    total.skipped += (result.skippedOps ?? []).filter((op) => orphanOps.includes(op)).length;
    const pending = new Set(result.remainingFailedOps);
    for (const op of ops) if (!pending.has(op)) total.handled.push({ segment, op });
    if (result.interrupted) {
      total.interrupted = true;
      break;
    }
    for (const op of orphanOps) if (pending.has(op)) failedIds.push(op.logicalId);
  }
  if (options.pointAtDrop !== false && failedIds.length > 0) {
    ctx.logger.warn(
      safeMsg`${failedIds.length} resource(s) a failed deploy of stack ${displayIdent(stackName)} created ` +
        'could not be deleted (see above); the rollback journal, their only record, keeps them for a re-run.'
    );
    warnDropFailed(ctx.logger, stackName, ctx.region, failedIds);
  }
  return total;
}

export interface SuccessSettleOutcome {
  unaddressed: number;
  keepJournal: boolean;
  stripCleared?: () => Promise<void>;
}

export async function settleJournaledOrphansOnSuccess(args: {
  stateBackend: Pick<
    S3StateBackend,
    | 'loadRollbackJournal'
    | 'reduceRollbackJournalToFailedOperations'
    | 'markRollbackJournalSuperseded'
    | 'dropRollbackJournalFailedOperations'
  >;
  stackName: string;
  stackInstanceId: string | undefined;
  region: string;
  stateResources: Record<string, ResourceState> | undefined;
  rollbackOrphans: unknown;
  retiredNameGenerations?: Record<string, number> | undefined;
  newerOperations: readonly CompletedOperation[];
  /** Entries this deploy already deleted. */
  alreadyDeleted?: ReadonlyArray<{ segment: RollbackJournalSegment; op: FailedOperation }>;
  deployRunId?: string | undefined;
  foreignHolder: (resourceType: string, physicalId: string) => Promise<ForeignHolding>;
  ctx: RollbackExecutorContext;
  isInterrupted?: () => boolean;
  logger: Logger;
  onSegments?: (segments: readonly RollbackJournalSegment[]) => void;
  /** Runs the deletes one stack at a time where several stacks settle at once. */
  inTurn?: (act: () => Promise<void>) => Promise<void>;
}): Promise<SuccessSettleOutcome> {
  const { stateBackend, stackName, region, stateResources, newerOperations, ctx, logger } = args;
  const stack = displayIdent(stackName);
  const newerIds = newerOperations.map((op) => op.logicalId);
  let orphans: JournaledOrphans;
  try {
    orphans = await loadJournaledOrphans(
      stateBackend,
      stackName,
      region,
      args.rollbackOrphans,
      logger,
      {
        newerOperations,
        ...(args.deployRunId !== undefined && { deployRunId: args.deployRunId }),
        unreadableOutcome: 'the successful deploy removes the journal',
        ...(args.onSegments !== undefined && { onSegments: args.onSegments }),
      }
    );
  } catch (err) {
    logger.warn(
      safeMsg`Could not act on the rollback journal of stack ${stack}: ${errorDetail(err)}. It is kept.`
    );
    await markSuperseded(stateBackend, stackName, region, newerIds);
    return { unaddressed: 1, keepJournal: true };
  }
  const alreadyDeleted = args.alreadyDeleted ?? [];
  if (alreadyDeleted.length > 0) {
    const segments = orphans.segments
      .map((s) => ({
        ...s,
        ops: s.ops.filter((op) => !isHandledOrphan(alreadyDeleted, s.segment, op)),
      }))
      .filter(({ ops }) => ops.length > 0);
    orphans = { ...orphans, segments, count: segments.reduce((n, { ops }) => n + ops.length, 0) };
  }
  const pendingKept = (orphans.pendingRequests ?? 0) > 0;
  const keepPendingOnly = async (): Promise<boolean> => {
    try {
      await stateBackend.reduceRollbackJournalToFailedOperations(
        stackName,
        region,
        (op) => op.pendingCloudControlRequest !== undefined,
        newerIds,
        () => false
      );
      return true;
    } catch (err) {
      logger.warn(
        safeMsg`Failed to reduce the rollback journal of stack ${stack} to its unsettled Cloud ` +
          safeMsg`Control requests: ${errorDetail(err)}. The whole journal is kept.`
      );
      await markSuperseded(stateBackend, stackName, region, newerIds);
      return false;
    }
  };
  if (orphans.count === 0) {
    if (pendingKept) await keepPendingOnly();
    return { unaddressed: 0, keepJournal: pendingKept };
  }
  const all = orphans.segments.flatMap(({ segment, ops }) => ops.map((op) => ({ segment, op })));
  let kept: typeof all = all;
  let failedDeletes: string[] = [];
  let leftInPlace = 0;
  if (stateResources === undefined) {
    logger.warn(
      safeMsg`The rollback journal of stack ${stack} records ${all.length} resource(s) a failed deploy ` +
        `created, but the stack's state cannot be read, so whether a record now owns them is unknown: none is deleted.`
    );
  } else {
    const act = async (): Promise<void> => {
      logger.info(
        safeMsg`The rollback journal of stack ${stack} records ${all.length} resource(s) a failed deploy ` +
          `created that no state record holds; acting on them per their DeletionPolicy before the journal is removed:`
      );
      for (const line of journaledOrphanLines(orphans, logger)) logger.info(line);
      try {
        const { unreadable, tracked, proven } = await applySuccessRule(
          orphans,
          stateResources,
          orphans.deployLogicalIds ?? new Set(),
          args.foreignHolder,
          stack,
          logger,
          args.isInterrupted,
          ctx
        );
        const acting: JournaledOrphans = {
          segments: orphans.segments
            .map(({ segment, ops }) => ({
              segment,
              ops: ops.filter((op) => !unreadable.has(op) && !tracked.has(op)),
            }))
            .filter(({ ops }) => ops.length > 0),
          count: orphans.count - unreadable.size - tracked.size,
        };
        // What this deploy just wrote; a delete comparing live content must not read it back yet.
        const writtenThisRun = [...(orphans.deployLogicalIds ?? [])]
          .filter((id) => Object.prototype.hasOwnProperty.call(stateResources, id))
          .map((id) => stateResources[id])
          .filter(
            (r): r is ResourceState => r !== undefined && r !== null && typeof r === 'object'
          );
        const outcome = await deleteJournaledOrphans(
          acting,
          { ...stateResources },
          stackName,
          args.stackInstanceId,
          { ...ctx, writtenThisRun, foreignHolder: args.foreignHolder, orphanDeleteProven: proven },
          {
            pointAtDrop: false,
            ownDeadline: true,
            ...(args.isInterrupted && { isInterrupted: args.isInterrupted }),
            retiredNameGenerations: args.retiredNameGenerations,
          }
        );
        leftInPlace = outcome.leftInPlace;
        failedDeletes = outcome.failedLogicalIds;
        kept = all.filter(
          ({ segment, op }) =>
            unreadable.has(op) ||
            (!tracked.has(op) && !isHandledOrphan(outcome.handled, segment, op))
        );
      } catch (err) {
        logger.warn(
          safeMsg`Acting on the journaled resources of stack ${stack} failed: ${errorDetail(err)}`
        );
      }
    };
    await (args.inTurn ? args.inTurn(act) : act());
  }
  const keptOps = new Set(kept.map(({ op }) => op));
  const skipped = all.filter(
    ({ op }) => !keptOps.has(op) && op.physicalIdRecoveredFromError === false
  ).length;
  const clearedOrphans = all.filter(({ op }) => !keptOps.has(op));
  const cleared = [
    ...clearedOrphans,
    ...orphans.segments.flatMap(({ segment, companions }) =>
      (companions ?? [])
        .filter((c) =>
          replacementNeverSwapped(
            c,
            clearedOrphans.filter((o) => o.segment === segment).map((o) => o.op)
          )
        )
        .map((op) => ({ segment, op }))
    ),
  ];
  const stripCleared =
    cleared.length === 0
      ? undefined
      : async (): Promise<void> => {
          try {
            await stateBackend.dropRollbackJournalFailedOperations(
              stackName,
              region,
              (op, segment) => isHandledOrphan(cleared, segment, op)
            );
          } catch (err) {
            logger.warn(
              safeMsg`Failed to remove the settled entries from the rollback journal of stack ${stack}: ` +
                safeMsg`${errorDetail(err)}. A cdkd rollback or cdkd destroy could act on them again; run a ` +
                safeMsg`successful ${cdkdRemedy('cdkd deploy')} of the stack first, which settles them again.`
            );
          }
        };
  if (kept.length === 0) {
    // The kept journal must not still read the cleared entries as proven.
    if (pendingKept && !(await keepPendingOnly())) await stripCleared?.();
    return {
      unaddressed: skipped + leftInPlace,
      keepJournal: pendingKept,
      ...(stripCleared && { stripCleared }),
    };
  }
  const keptIds = new Set(kept.map(({ op }) => op.logicalId));
  const supersededIds = newerIds.filter((id) => !keptIds.has(id));
  // A demoted entry keeps that verdict: the reduce drops the newer evidence that produced it.
  const demoted = kept.filter(({ op }) => op.physicalIdRecoveredFromError === false);
  const reduce = (): Promise<number> =>
    stateBackend.reduceRollbackJournalToFailedOperations(
      stackName,
      region,
      (op, segment) =>
        isHandledOrphan(kept, segment, op) || op.pendingCloudControlRequest !== undefined,
      supersededIds,
      (op, segment) => isHandledOrphan(demoted, segment, op)
    );
  let reduced = false;
  for (let attempt = 0; attempt < 2 && !reduced; attempt++) {
    try {
      await reduce();
      reduced = true;
    } catch (err) {
      if (attempt === 1) {
        logger.warn(
          safeMsg`Failed to reduce the rollback journal of stack ${stack} to its undeleted resources: ` +
            safeMsg`${errorDetail(err)}. The whole journal is kept.`
        );
      }
    }
  }
  if (!reduced) {
    await markSuperseded(stateBackend, stackName, region, supersededIds);
    await stripCleared?.();
  }
  // No plain `cdkd rollback` hint: it has none of this deploy's ownership evidence.
  logger.warn(
    safeMsg`${kept.length} resource(s) a failed deploy of stack ${stack} created were not deleted ` +
      (reduced
        ? '(see above). The rollback journal, their only record, is kept with just them; the next '
        : '(see above). The rollback journal, their only record, is kept; the next ') +
      'successful deploy retries.'
  );
  warnDropFailed(logger, stackName, region, failedDeletes);
  return { unaddressed: kept.length + skipped + leftInPlace, keepJournal: true };
}

async function markSuperseded(
  stateBackend: Pick<S3StateBackend, 'markRollbackJournalSuperseded'>,
  stackName: string,
  region: string,
  ids: readonly string[]
): Promise<void> {
  try {
    await stateBackend.markRollbackJournalSuperseded(stackName, region, ids);
  } catch {
    // Best effort: a re-run settles the kept journal.
  }
}

function errorDetail(err: unknown): string {
  return displaySafe(describeAwsFailure(err).detail);
}

export function isHandledOrphan(
  handled: ReadonlyArray<{ segment: RollbackJournalSegment; op: FailedOperation }>,
  segment: RollbackJournalSegment,
  op: FailedOperation
): boolean {
  return handled.some(
    (h) =>
      h.segment.timestamp === segment.timestamp &&
      h.segment.runId === segment.runId &&
      h.op.logicalId === op.logicalId &&
      h.op.changeType === op.changeType &&
      h.op.resourceType === op.resourceType &&
      h.op.physicalId === op.physicalId
  );
}

/** A handled orphan, or the failed UPDATE of the replacement that made it: there is nothing to revert. */
export function isSettledWithOrphan(
  handled: Parameters<typeof isHandledOrphan>[0],
  segment: RollbackJournalSegment,
  op: FailedOperation
): boolean {
  if (isHandledOrphan(handled, segment, op)) return true;
  return (
    op.changeType === 'UPDATE' &&
    (segment.failedOperations ?? []).some(
      (made) =>
        isReplacementOrphan(made) &&
        made.logicalId === op.logicalId &&
        made.replacedPhysicalId === op.physicalId &&
        isHandledOrphan(handled, segment, made)
    )
  );
}

function orphanKey(segment: RollbackJournalSegment, op: FailedOperation): string {
  return JSON.stringify([
    segment.timestamp,
    segment.runId ?? null,
    op.logicalId,
    op.changeType,
    op.resourceType,
    op.physicalId ?? null,
  ]);
}

export function sameJournaledOrphans(a: JournaledOrphans, b: JournaledOrphans): boolean {
  const keys = (o: JournaledOrphans): string[] =>
    o.segments.flatMap(({ segment, ops }) => ops.map((op) => orphanKey(segment, op))).sort();
  const lost = (o: JournaledOrphans): string[] =>
    (o.lostKeys ?? []).map((row) => row.state.physicalId).sort();
  const ka = [...keys(a), ...lost(a)];
  const kb = [...keys(b), ...lost(b)];
  return ka.length === kb.length && ka.every((k, i) => k === kb[i]);
}

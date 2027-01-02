import type { RollbackJournalSegment } from '../types/rollback-journal.js';
import { splitImportedOps } from '../types/rollback-journal.js';
import type { ResourceState } from '../types/state.js';
import { displayStackName, safeMsg } from '../utils/display-safe.js';
import { pasteableCommand } from '../utils/pasteable-command.js';
import { NESTED_STACK_ROW_TYPE } from '../provisioning/stack-tags.js';
import { NESTED_PENDING_PARENT_REASON } from './nested-child-journal.js';
import { revertFailedHasNothingToDo } from './deploy-engine/rollback/applied-nothing.js';
import {
  failedOpsAfterCompleted,
  keptAfterHandled,
  seedsDeleteFirstGuard,
} from './rollback-executor/plan.js';
import { regeneratedSecretsSoFar } from './rollback-executor/regenerated-scope.js';
import type { S3StateBackend } from '../state/s3-state-backend.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import {
  attemptUsesCompletedCreate,
  readsRegeneratingSecret,
} from './rollback-executor/regenerated-secrets.js';
import type { FailedOperation, FailedOpReplayResult } from './rollback-executor/types.js';
import {
  journalRecreateStamp,
  sameJournalSegment,
  stampUnwritten,
  writeUnwrittenStamps,
  type RecordRecreate,
  type RecreateStampTarget,
} from './rollback-executor/recreate-stamp.js';
import {
  journalCopyDeletedStamp,
  journalReversalStamp,
  type RecordCopyDeleted,
  type RecordReversal,
  type ReversalStampTarget,
} from './rollback-executor/reversal-stamp.js';

export interface NestedChildFailedOps {
  /** What the child's revert replays before a segment's completed operations. */
  replay: Map<RollbackJournalSegment, FailedOperation[]>;
  /** What only a rollback of the child itself handles: it must run after other reverts. */
  left: FailedOperation[];
  /**
   * The journal entries each operation settles: its own and older failures of the same resource.
   * As text, read before the replay: a revert shares an entry's record with the live state.
   */
  entries: Map<FailedOperation, string[]>;
}

/**
 * The failed operations of one run in a nested stack's journal, newest attempt first. An attempt
 * that succeeded, or a later operation on the same resource, settled the older failure.
 */
export function nestedChildFailedOps(
  segments: readonly RollbackJournalSegment[],
  stateResources: Record<string, ResourceState>
): NestedChildFailedOps {
  const replay: NestedChildFailedOps['replay'] = new Map();
  const left: FailedOperation[] = [];
  const entries: NestedChildFailedOps['entries'] = new Map();
  const newest = new Map<string, FailedOperation>();
  const settled = new Set<string>();
  for (const segment of [...segments].reverse()) {
    if (segment.reason === NESTED_PENDING_PARENT_REASON) break;
    const completed = segment.operations ?? [];
    for (const op of completed) settled.add(op.logicalId);
    const eligible = splitImportedOps(segment.failedOperations ?? [], segment).replay.filter(
      (op) =>
        // An automatic rollback already left the rest at its pre-deploy value.
        (segment.reason !== 'auto-rollback-clean' ||
          op.changeType === 'CREATE' ||
          op.resourceType === 'AWS::CloudFormation::Stack') &&
        !revertFailedHasNothingToDo(op) &&
        // The child's next deploy, or its own rollback, settles a create no record names.
        !(op.changeType === 'CREATE' && op.physicalIdRecoveredFromError !== undefined)
    );
    for (const op of eligible) {
      const newer = newest.get(op.logicalId);
      if (newer !== undefined) entries.get(newer)!.push(JSON.stringify(op));
    }
    const failed = eligible.filter((op) => !settled.has(op.logicalId));
    for (const op of failed) {
      settled.add(op.logicalId);
      newest.set(op.logicalId, op);
      entries.set(op, [JSON.stringify(op)]);
    }
    const late = new Set(failedOpsAfterCompleted(failed, completed));
    const now = failed.filter(
      (op) =>
        !late.has(op) &&
        op.pendingCloudControlRequest === undefined &&
        (seedsDeleteFirstGuard(op) ||
          !readsRegeneratingSecret(op.logicalId, stateResources, completed) ||
          attemptUsesCompletedCreate(op.attemptedProperties, completed))
    );
    if (now.length > 0) replay.set(segment, now);
    left.push(...failed.filter((op) => !now.includes(op)));
  }
  return { replay, left, entries };
}

export function childFailedOpLeftWarning(op: FailedOperation, childStackName: string): string {
  return (
    safeMsg`Nested stack ${displayStackName(childStackName)}: its failed ${op.changeType} of ` +
    safeMsg`${op.logicalId} is not reverted with its parent. Revert it with: ` +
    pasteableCommand(
      'cdkd rollback',
      [{ value: childStackName, hole: 'nested stack' }],
      ['--revert-failed']
    ).command
  );
}

/**
 * The child segment's journal stamps. A stamped failed op's journal text joins its entries, so the
 * drop of the handled op still finds it.
 */
export function childJournalStamps(
  target: RecreateStampTarget & ReversalStampTarget,
  segment: RollbackJournalSegment,
  entries: NestedChildFailedOps['entries']
): {
  recordRecreate: RecordRecreate;
  recordReversal: RecordReversal;
  recordCopyDeleted: RecordCopyDeleted;
} {
  const ours = sameJournalSegment(segment);
  return {
    recordRecreate: journalRecreateStamp(target, ours, (op) =>
      entries.get(op)?.push(JSON.stringify(op))
    ),
    recordReversal: journalReversalStamp(target, ours),
    recordCopyDeleted: journalCopyDeletedStamp(target, ours),
  };
}

/**
 * Drop what a revert handled from the child's journal: replayed again, it would overwrite what
 * changed since. Call only once the child's state is saved. A kill before this write re-sends the
 * same value on the next run; after it, nothing.
 */
export async function dropHandledChildFailedOps(args: {
  stateBackend: Pick<
    S3StateBackend,
    'dropRollbackJournalFailedOperations' | 'rewriteRollbackJournalFailedOperations'
  >;
  childStackName: string;
  region: string;
  segment: RollbackJournalSegment;
  ops: readonly FailedOperation[];
  result: FailedOpReplayResult;
  entries: NestedChildFailedOps['entries'];
  logger: { warn: (message: string) => void };
  /** Saves the reverts the drop removes that did not land whole; `false` keeps them journaled. */
  markLeft?: (ops: readonly FailedOperation[]) => Promise<boolean>;
}): Promise<void> {
  const { childStackName, region, segment, ops, result, entries } = args;
  const completedRemain = segment.operations.length > 0;
  const handled = ops.filter(
    (op) =>
      !result.remainingFailedOps.includes(op) && !keptAfterHandled(op, result, completedRemain)
  );
  // A kept op's stamp whose own write failed: only the journal tells a re-run the copy is restored.
  await writeUnwrittenStamps(
    { backend: args.stateBackend, stackName: childStackName, region, logger: args.logger },
    sameJournalSegment(segment),
    ops.filter((op) => !handled.includes(op))
  );
  // Still unstamped, an op kept only for the settle would be re-created by a re-run: it leaves.
  const settleOnly = { ...result, settleAwaits: [] };
  handled.push(
    ...ops.filter(
      (op) =>
        !handled.includes(op) &&
        stampUnwritten([op]) &&
        !result.remainingFailedOps.includes(op) &&
        !keptAfterHandled(op, settleOnly, completedRemain)
    )
  );
  const unproven = handled.filter((op) => result.unprovenReverts?.includes(op));
  if (unproven.length > 0 && (await args.markLeft?.(unproven)) !== true) {
    handled.splice(0, handled.length, ...handled.filter((op) => !unproven.includes(op)));
  }
  if (handled.length === 0) return;
  const gone = new Set(handled.flatMap((op) => entries.get(op) ?? []));
  try {
    await args.stateBackend.dropRollbackJournalFailedOperations(
      childStackName,
      region,
      (op, of) => of.runId === segment.runId && gone.has(JSON.stringify(op)),
      regeneratedSecretsSoFar()
    );
  } catch (error) {
    args.logger.warn(
      safeMsg`Nested stack ${displayStackName(childStackName)}: its rollback journal still names operations ` +
        safeMsg`that were reverted: ${describeAwsFailure(error).detail}. Another rollback would revert them again.`
    );
  }
}

/**
 * What ends a rollback whose nested stack was rolled back on its own first: its journal is gone, so
 * reverting the parent's failed row finds nothing. A plain rollback passes over a failed row, not
 * over a completed one. Names the stack right above: one further up still sees that failed row.
 */
export async function rolledBackOnItsOwnHint(args: {
  stateBackend: Pick<S3StateBackend, 'loadRollbackJournal'>;
  parentStackName: string;
  logicalId: string;
  childStackName: string;
  region: string;
  runId: string;
}): Promise<string> {
  const { parentStackName, logicalId, childStackName, region, runId } = args;
  const names = (op: { logicalId: string }): boolean => op.logicalId === logicalId;
  const journal = await args.stateBackend
    .loadRollbackJournal(parentStackName, region)
    .catch(() => null);
  const own = (journal?.segments ?? []).filter((segment) => segment.runId === runId);
  if (
    !own.some((segment) => segment.failedOperations?.some(names)) ||
    own.some((segment) => segment.operations.some(names))
  ) {
    return '';
  }
  const plain = pasteableCommand('cdkd rollback', [
    { value: parentStackName, hole: 'stack' },
  ]).command;
  return (
    safeMsg` If ${displayStackName(childStackName)} was already rolled back on its own, finish ` +
    `without --revert-failed: ${plain} (it leaves any other failed operation as it is).`
  );
}

export function revertedNestedRowIds(
  ops: ReadonlyArray<{ logicalId: string; resourceType: string; changeType: string }>
): string[] {
  return ops
    .filter((op) => op.resourceType === NESTED_STACK_ROW_TYPE && op.changeType === 'UPDATE')
    .map((op) => op.logicalId);
}

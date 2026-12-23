import type { S3StateBackend } from '../../state/s3-state-backend.js';
import type { LockManager } from '../../state/lock-manager.js';
import type { Logger } from '../../types/config.js';
import { isReadableBag, type ResourceState } from '../../types/state.js';
import {
  type RollbackJournalSegment,
  rollbackJournalParseFailure,
  splitImportedOps,
} from '../../types/rollback-journal.js';
import { refuseKeyJournalParseFailure } from '../../deployment/unsettled-key-holds.js';
import {
  demoteSupersededOrphans,
  isJournaledOrphan,
  replacementNeverSwapped,
  type FailedOperation,
} from '../../deployment/rollback-executor.js';
import { isHandledOrphan } from '../../deployment/rollback-executor/journaled-orphans.js';
import {
  NESTED_PENDING_PARENT_REASON,
  displacedPhysicalIdShown,
} from '../../deployment/nested-child-journal.js';
import { journaledOrphanPrintingBag } from '../../deployment/secret-name-needles.js';
import { withPrintingSecrets } from '../../deployment/resource-secrets-scope.js';
import { logicalIdShown, resourceTypeShown } from '../../provisioning/composite-id.js';
import { plainOrDescribed } from '../../utils/pasteable-command.js';
import { forwardSigtermToSigint } from '../../utils/interrupt-signals.js';
import { CdkdError } from '../../utils/error-handler.js';
import { safeMsg } from '../../utils/display-safe.js';
import { confirmOrRefuse } from './confirm-prompt.js';

export function refuseDropFailedConflicts(options: {
  orphan?: string[] | undefined;
  revertFailed?: boolean | undefined;
  skipFinalSnapshot?: boolean | undefined;
}): void {
  const conflicting = [
    ...((options.orphan ?? []).length > 0 ? ['--orphan'] : []),
    ...(options.revertFailed === true ? ['--revert-failed'] : []),
    ...(options.skipFinalSnapshot === true ? ['--skip-final-snapshot'] : []),
  ];
  if (conflicting.length === 0) return;
  throw new CdkdError(
    `--drop-failed cannot be combined with ${conflicting.join(', ')}: it replays nothing, it only ` +
      `removes one entry from the rollback journal. Run the rollback and the drop as separate commands.`,
    'ROLLBACK_DROP_FAILED_CONFLICT'
  );
}

export interface DropTarget {
  segment: RollbackJournalSegment;
  /** 1-based, as the rollback plan numbers segments. */
  segmentNumber: number;
  op: FailedOperation;
  /**
   * Failed replacement UPDATE behind the orphan `op`: if left, a later `--revert-failed`
   * force-reverts a resource it never wrote to.
   */
  companions: FailedOperation[];
}

export function selectDropTarget(
  segments: readonly RollbackJournalSegment[],
  logicalId: string,
  stackShown: string
): DropTarget {
  const named = logicalIdShown(logicalId);
  const droppable: DropTarget[] = [];
  let otherFailed = 0;
  let completed = 0;
  const droppableIds = new Set<string>();
  segments.forEach((segment, index) => {
    const failed = segment.failedOperations ?? [];
    const replay =
      segment.reason === NESTED_PENDING_PARENT_REASON
        ? []
        : splitImportedOps(failed, segment).replay;
    for (const op of replay) {
      if (isDroppable(op)) droppableIds.add(op.logicalId);
    }
    for (const op of failed) {
      if (op.logicalId !== logicalId) continue;
      if (replay.includes(op) && isDroppable(op)) {
        droppable.push({
          segment,
          segmentNumber: index + 1,
          op,
          companions: replay.filter(
            (c) => c.changeType === 'UPDATE' && replacementNeverSwapped(c, [op])
          ),
        });
      } else {
        otherFailed++;
      }
    }
    completed += segment.operations.filter((op) => op.logicalId === logicalId).length;
  });
  if (droppable.length === 1) return droppable[0]!;
  if (droppable.length > 1) {
    throw new CdkdError(
      `The rollback journal of ${stackShown} holds ${droppable.length} entries for ${named} that ` +
        `--drop-failed could drop (segments ${droppable.map((d) => d.segmentNumber).join(', ')}), ` +
        `and it drops exactly one, so it does not choose. Nothing was changed. Remove the entry you ` +
        `mean from the stack's rollback-journal.json (next to its state.json) by hand.`,
      'ROLLBACK_DROP_FAILED_AMBIGUOUS'
    );
  }
  if (otherFailed > 0) {
    throw new CdkdError(
      `The rollback journal of ${stackShown} holds no entry for ${named} that --drop-failed can ` +
        `drop: it drops only a failed CREATE whose resource cdkd proved it made, journaled as its ` +
        `only record, the entry cdkd destroy and cdkd deploy keep retrying. ${named}'s failed ` +
        `operation(s) are of another kind, or one a newer journal entry may own; neither blocks ` +
        `either command. Nothing was changed.`,
      'ROLLBACK_DROP_FAILED_NOT_ORPHAN'
    );
  }
  if (completed > 0) {
    throw new CdkdError(
      `${named} is a completed operation in the rollback journal of ${stackShown}, not a failed ` +
        `one; --drop-failed drops failed operations only. Nothing was changed. To leave a completed ` +
        `operation out of a rollback, pass --orphan with its logical id.`,
      'ROLLBACK_DROP_FAILED_COMPLETED'
    );
  }
  const ids = [...droppableIds].map(logicalIdShown);
  throw new CdkdError(
    `The rollback journal of ${stackShown} has no entry for ${named}. Nothing was changed. ` +
      (ids.length === 0
        ? 'It holds no entry --drop-failed can drop.'
        : `Entries --drop-failed can drop: ${ids.join(', ')}.`),
    'ROLLBACK_DROP_FAILED_UNKNOWN'
  );
}

function isDroppable(op: FailedOperation): boolean {
  return (
    (isJournaledOrphan(op) && op.physicalIdRecoveredFromError === true) ||
    (op.changeType === 'CREATE' && op.pendingCloudControlRequest !== undefined)
  );
}

const POLICY_TARGETS: Readonly<Record<string, string>> = {
  'AWS::SQS::QueuePolicy': 'Queues',
  'AWS::SNS::TopicPolicy': 'Topics',
};

export function dropTargetLines(
  target: DropTarget,
  segmentCount: number,
  logger: Logger
): string[] {
  const { op } = target;
  const lines = [
    `  - ${logicalIdShown(op.logicalId)} (${resourceTypeShown(op.resourceType)})  ` +
      `${
        op.pendingCloudControlRequest !== undefined
          ? 'an abandoned Cloud Control request'
          : (displacedPhysicalIdShown(op, logger) ?? 'a physical id')
      }  ` +
      `[failed CREATE, segment ${target.segmentNumber}/${segmentCount}]`,
  ];
  const targetsKey = Object.hasOwn(POLICY_TARGETS, op.resourceType)
    ? POLICY_TARGETS[op.resourceType]
    : undefined;
  const targets: unknown =
    targetsKey === undefined ? undefined : op.attemptedProperties?.[targetsKey];
  if (Array.isArray(targets) && targets.length > 0) {
    lines.push(`    ${targetsKey} it was attached to:`);
    for (const t of targets) {
      lines.push(
        `      - ${
          typeof t === 'string' && t !== ''
            ? (displacedPhysicalIdShown(op, logger, t) ?? 'a value')
            : 'a value that is not a string'
        }`
      );
    }
  }
  if (target.companions.length > 0) {
    lines.push(
      `    (with the failed replacement UPDATE recorded beside it, which names no resource of its own)`
    );
  }
  return lines;
}

async function confirmDrop(question: string): Promise<boolean> {
  return confirmOrRefuse(question, {
    suffix: ' (y/N): ',
    refusal:
      'The cdkd rollback --drop-failed confirmation prompt cannot run in a non-interactive ' +
      'environment. Pass --force (or -y / --yes) to confirm the drop, or run the command from a ' +
      'real terminal.',
  });
}

export async function dropFailedJournalEntry(args: {
  stateBackend: Pick<
    S3StateBackend,
    'getState' | 'loadRollbackJournal' | 'dropRollbackJournalFailedOperations'
  >;
  lockManager: Pick<LockManager, 'acquireLockWithRetry' | 'releaseLock'>;
  stackName: string;
  region: string;
  logicalId: string;
  skipConfirmation: boolean;
  logger: Logger;
  confirm?: (question: string) => Promise<boolean>;
}): Promise<void> {
  const { stateBackend, lockManager, stackName, region, logicalId, logger } = args;
  const stackShown = `stack ${plainOrDescribed(stackName, 'stack name')} (${plainOrDescribed(region, 'region')})`;
  // Register the signal handler before acquiring the lock, so a signal cannot strand it.
  let interrupted = false;
  const sigintHandler = (): void => {
    process.stderr.write('\nInterrupted — the rollback journal is not changed.\n');
    interrupted = true;
  };
  process.on('SIGINT', sigintHandler);
  const unforwardSigterm = forwardSigtermToSigint();
  try {
    await lockManager.acquireLockWithRetry(stackName, region, undefined, 'rollback');
  } catch (error) {
    process.removeListener('SIGINT', sigintHandler);
    unforwardSigterm();
    throw error;
  }
  try {
    const journal = await stateBackend
      .loadRollbackJournal(stackName, region)
      .catch(async (error: unknown) => {
        if (rollbackJournalParseFailure(error) !== undefined) {
          // A state naming an access key keeps the journal too; an unreadable one counts as naming.
          const state = await stateBackend.getState(stackName, region).then(
            (read) => read?.state,
            () => ({ unreadable: 'AWS::IAM::AccessKey' })
          );
          refuseKeyJournalParseFailure(stackName, error, state, 'the --drop-failed rollback');
        }
        throw error;
      });
    if (!journal || journal.segments.length === 0) {
      throw new CdkdError(
        `${stackShown.charAt(0).toUpperCase()}${stackShown.slice(1)} has no rollback journal; ` +
          'nothing to drop.',
        'ROLLBACK_DROP_FAILED_NO_JOURNAL'
      );
    }
    // Read state before printing anything and fail closed: it supplies the names that must be
    // masked.
    let stateData: Awaited<ReturnType<typeof stateBackend.getState>>;
    try {
      stateData = await stateBackend.getState(stackName, region);
    } catch (err) {
      throw new CdkdError(
        `Could not read the state record of ${stackShown} (${err instanceof Error ? err.name : 'an error'}), ` +
          'which the drop needs to mask the entry. Nothing was changed; re-run once it can be read.',
        'ROLLBACK_DROP_FAILED_STATE_UNREADABLE'
      );
    }
    const resources: unknown = stateData ? stateData.state.resources : {};
    if (!isReadableBag(resources)) {
      throw new CdkdError(
        `The state record of ${stackShown} holds resources that cannot be read, which the drop needs ` +
          'to mask the entry. Nothing was changed.',
        'ROLLBACK_DROP_FAILED_STATE_UNREADABLE'
      );
    }
    const stateResources = resources as Record<string, ResourceState>;
    // Judge on a copy: `demoteSupersededOrphans` mutates, and the journal is matched against the
    // originals.
    const judged = structuredClone(journal.segments);
    demoteSupersededOrphans(judged);
    const target = selectDropTarget(judged, logicalId, stackShown);
    const drop = [target.op, ...target.companions].map((op) => ({ segment: target.segment, op }));
    // The write matches entries by identity on a fresh read, so the identity must match only the
    // entries being dropped.
    const matching = journal.segments.reduce(
      (n, segment) =>
        n +
        (segment.failedOperations ?? []).filter((op) => isHandledOrphan(drop, segment, op)).length,
      0
    );
    if (matching !== drop.length) {
      throw new CdkdError(
        `The rollback journal of ${stackShown} holds another entry identical to ${logicalIdShown(logicalId)}'s, ` +
          `so dropping it by its identity would drop more than one. Nothing was changed. Remove the ` +
          `entry you mean from the stack's rollback-journal.json (next to its state.json) by hand.`,
        'ROLLBACK_DROP_FAILED_AMBIGUOUS'
      );
    }
    const printing = journaledOrphanPrintingBag(
      judged.flatMap((segment) => segment.failedOperations ?? []),
      stateResources
    );
    withPrintingSecrets(printing, () => {
      logger.info(safeMsg`\nDrop one entry from the rollback journal of ${stackShown}:`);
      for (const line of dropTargetLines(target, journal.segments.length, logger))
        logger.info(line);
      logger.info(
        "\nThis removes only the journal entry, which is cdkd's last record of that resource. " +
          'Nothing is deleted in AWS: check the resource above by hand, and delete it yourself if it ' +
          'should not stay. cdkd destroy and cdkd deploy then no longer act on it.\n'
      );
    });
    const stopIfInterrupted = (): void => {
      if (!interrupted) return;
      throw new CdkdError(
        'Interrupted before the rollback journal was changed; nothing was dropped.',
        'ROLLBACK_DROP_FAILED_INTERRUPTED'
      );
    };
    stopIfInterrupted();
    if (!args.skipConfirmation) {
      const ok = await (args.confirm ?? confirmDrop)('Drop this entry from the rollback journal?');
      if (!ok) {
        logger.info('Drop cancelled; the rollback journal is not changed.');
        return;
      }
    }
    stopIfInterrupted();
    const removed = await stateBackend.dropRollbackJournalFailedOperations(
      stackName,
      region,
      (op, segment) => isHandledOrphan(drop, segment, op)
    );
    if (removed !== drop.length) {
      throw new CdkdError(
        `The rollback journal of ${stackShown} was rewritten with ${removed} entr${removed === 1 ? 'y' : 'ies'} ` +
          `removed where ${drop.length} ${drop.length === 1 ? 'was' : 'were'} expected: it changed under the ` +
          `stack lock. Inspect the stack's rollback-journal.json (next to its state.json).`,
        'ROLLBACK_DROP_FAILED_CHANGED'
      );
    }
    logger.info(
      safeMsg`Dropped ${logicalIdShown(logicalId)}'s entry from the rollback journal of ${stackShown}. ` +
        'Nothing was deleted in AWS; every other entry is kept.'
    );
  } finally {
    // Release the lock first, unregister the signal handler last.
    try {
      await lockManager.releaseLock(stackName, region).catch((err: unknown) => {
        logger.warn(
          safeMsg`Failed to release the lock of ${stackShown}: ${err instanceof Error ? err.name : 'an error'}`
        );
      });
    } finally {
      process.removeListener('SIGINT', sigintHandler);
      unforwardSigterm();
    }
  }
}

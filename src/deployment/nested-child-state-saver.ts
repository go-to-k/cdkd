/**
 * The state saves of a nested child's journal revert
 * (`revertNestedChildFromJournal`), out of `nested-child-journal.ts`.
 *
 * Best-effort, mirroring `cdkd rollback`: the AWS revert already happened, so
 * a failed save is a warning, not a failed revert. Except a record another
 * process wrote under this one (go-to-k/cdkd#7523): the retry declines to
 * overwrite it, no later save lands on it, and {@link ChildStateSaver.throwIfDeclined}
 * fails the row so the journal re-runs the revert.
 */
import type { StackState } from '../types/state.js';
import type { S3StateBackend } from '../state/s3-state-backend.js';
import {
  retryStateSaveOverOwnWrite,
  StateOverwriteRefusedError,
} from '../state/state-save-conflict.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { displayIdent, displaySafe, safeMsg } from '../utils/display-safe.js';
import { markNonRetryable } from './retryable-errors.js';

export interface ChildStateSaver {
  /** Save `nextState()`; never throws. */
  save: () => Promise<void>;
  /** Whether the latest save landed. */
  persisted: () => boolean;
  /** Throw when a save declined to overwrite another process's record. */
  throwIfDeclined: () => void;
}

function errorText(error: unknown): string {
  return displaySafe(describeAwsFailure(error).detail);
}

export function childStateSaver(args: {
  stateBackend: Pick<S3StateBackend, 'saveState' | 'readOwnStateWrite' | 'stackRef'>;
  childStackName: string;
  region: string;
  etag: string | undefined;
  nextState: () => StackState;
  /** The child's display-safe name, and its row in the parent. */
  shownChild: string;
  logicalId: string;
  logger: { warn: (message: string) => void };
}): ChildStateSaver {
  const { stateBackend, childStackName, region, nextState, shownChild, logger } = args;
  let currentEtag = args.etag;
  let persisted = false;
  let declined: string | undefined;
  return {
    persisted: () => persisted,
    save: async () => {
      persisted = false;
      if (declined !== undefined) return;
      try {
        currentEtag = await stateBackend.saveState(childStackName, region, nextState(), {
          ...(currentEtag !== undefined && { expectedEtag: currentEtag }),
        });
        persisted = true;
      } catch {
        try {
          // go-to-k/cdkd#7523: only over this process's own last write.
          currentEtag = await retryStateSaveOverOwnWrite(
            stateBackend,
            childStackName,
            region,
            nextState()
          );
          persisted = true;
        } catch (retryError) {
          if (retryError instanceof StateOverwriteRefusedError) declined = errorText(retryError);
          logger.warn(
            safeMsg`Failed to persist the state of nested stack ${shownChild} after reverting it: ` +
              safeMsg`${errorText(retryError)}. The resources were reverted in AWS.`
          );
        }
      }
    },
    throwIfDeclined: () => {
      if (declined === undefined) return;
      throw markNonRetryable(
        new Error(
          `Cannot record the revert of nested stack ${shownChild} (row ${displayIdent(args.logicalId)}): ` +
            `${declined}. Its resources were reverted in AWS, but its state record does not ` +
            `say so. Re-run the rollback once no other cdkd process is working on this stack (its ` +
            `journal is kept).`
        )
      );
    },
  };
}

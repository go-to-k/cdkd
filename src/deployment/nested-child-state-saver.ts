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
  save: () => Promise<void>;
  persisted: () => boolean;
  throwIfDeclined: () => void;
  /** Another process took the record: nothing more is written for this child. */
  declined: () => boolean;
  /** The first step is about to run: from here a failed save leaves AWS ahead of the state. */
  begin: () => void;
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
  shownChild: string;
  logicalId: string;
  logger: { warn: (message: string) => void };
}): ChildStateSaver {
  const { stateBackend, childStackName, region, nextState, shownChild, logger } = args;
  let currentEtag = args.etag;
  let persisted = false;
  let declined: string | undefined;
  let started = false;
  return {
    begin: () => {
      started = true;
    },
    persisted: () => persisted,
    declined: () => declined !== undefined,
    save: async () => {
      persisted = false;
      if (declined !== undefined) return;
      let bag: StackState | undefined;
      const built = (): StackState => (bag ??= nextState());
      try {
        currentEtag = await stateBackend.saveState(childStackName, region, built(), {
          ...(currentEtag !== undefined && { expectedEtag: currentEtag }),
        });
        persisted = true;
      } catch {
        try {
          currentEtag = await retryStateSaveOverOwnWrite(
            stateBackend,
            childStackName,
            region,
            built()
          );
          persisted = true;
        } catch (retryError) {
          if (retryError instanceof StateOverwriteRefusedError) declined = errorText(retryError);
          logger.warn(
            started
              ? safeMsg`Failed to persist the state of nested stack ${shownChild} after reverting it: ` +
                  safeMsg`${errorText(retryError)}. The resources were reverted in AWS.`
              : safeMsg`Failed to persist the state of nested stack ${shownChild} before reverting it: ` +
                  safeMsg`${errorText(retryError)}. Nothing in it was reverted.`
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

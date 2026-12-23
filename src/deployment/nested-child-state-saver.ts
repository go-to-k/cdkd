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
  /** Runs on each save's one bag before it is sent, never once the saver declined. */
  beforeSave?: (bag: StackState) => Promise<void>;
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
      let bag: StackState | undefined;
      const built = async (): Promise<StackState> => {
        if (bag === undefined) {
          bag = nextState();
          await args.beforeSave?.(bag);
        }
        return bag;
      };
      try {
        currentEtag = await stateBackend.saveState(childStackName, region, await built(), {
          ...(currentEtag !== undefined && { expectedEtag: currentEtag }),
        });
        persisted = true;
      } catch {
        try {
          currentEtag = await retryStateSaveOverOwnWrite(
            stateBackend,
            childStackName,
            region,
            await built()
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

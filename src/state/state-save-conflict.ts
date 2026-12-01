/**
 * The one retry a failure-path `state.json` save may make after its
 * conditional write failed (go-to-k/cdkd#7523).
 *
 * A failed `If-Match` PUT has two causes. Either this process's own previous
 * PUT landed but its answer was lost (the record holds our body under an ETag
 * we never saw), or another process wrote the record since we read it — which
 * happens only after this process lost its stack lock (`cdkd force-unlock`
 * mid-run, renewals failing past the TTL, clock skew). The retry used to
 * re-read only the ETag and re-PUT the same body, turning the second case into
 * last-writer-wins and dropping the other process's records. Now it overwrites
 * only when the record is provably this process's own write, and otherwise
 * refuses: the caller warns, keeps its rollback journal, and the next run
 * reconciles.
 */
import type { StackState } from '../types/state.js';
import type { S3StateBackend } from './s3-state-backend.js';
import type { OwnStateWriteRead } from './s3-state-backend/state-record.js';
import { StateError } from '../utils/error-handler.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';

/** The retry declined to overwrite a record it cannot prove is its own. */
export class StateOverwriteRefusedError extends StateError {
  constructor(message: string, cause?: Error) {
    super(message, cause);
    this.name = 'StateOverwriteRefusedError';
    Object.setPrototypeOf(this, StateOverwriteRefusedError.prototype);
  }
}

/**
 * Retry a state save whose first conditional write failed: re-read the record
 * and PUT `state` under its current ETag only when it holds a body this
 * process wrote. Throws {@link StateOverwriteRefusedError} — without
 * writing — when the record is another process's, absent, or unreadable.
 *
 * @returns The new ETag.
 */
export async function retryStateSaveOverOwnWrite(
  backend: Pick<S3StateBackend, 'readOwnStateWrite' | 'saveState' | 'stackRef'>,
  stackName: string,
  region: string,
  state: StackState
): Promise<string> {
  let read: OwnStateWriteRead;
  try {
    read = await backend.readOwnStateWrite(stackName, region);
  } catch (error) {
    read = { kind: 'unreadable', error };
  }
  if (read.kind !== 'own') {
    const why =
      read.kind === 'foreign'
        ? 'it was changed by another process since this one last wrote it (this process may have lost its stack lock)'
        : read.kind === 'absent'
          ? 'it no longer exists (another process may have removed it)'
          : `it could not be re-read to confirm this process wrote it last (${describeAwsFailure(read.error).summary})`;
    // No remedy here: each caller names its own re-run.
    throw new StateOverwriteRefusedError(
      `Did not overwrite the state of stack ${backend.stackRef(stackName, region)}: ${why}`,
      read.kind === 'unreadable' && read.error instanceof Error ? read.error : undefined
    );
  }
  return backend.saveState(stackName, region, state, { expectedEtag: read.etag });
}

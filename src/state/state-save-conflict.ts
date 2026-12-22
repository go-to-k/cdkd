import type { StackState } from '../types/state.js';
import type { S3StateBackend } from './s3-state-backend.js';
import type { OwnStateWriteRead } from './s3-state-backend/state-record.js';
import { StateError } from '../utils/error-handler.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';

export class StateOverwriteRefusedError extends StateError {
  constructor(message: string, cause?: Error) {
    super(message, cause);
    this.name = 'StateOverwriteRefusedError';
    Object.setPrototypeOf(this, StateOverwriteRefusedError.prototype);
  }
}

/**
 * Overwrite only a record provably written by this process; otherwise another writer's records are
 * lost.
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
    throw new StateOverwriteRefusedError(
      `Did not overwrite the state of stack ${backend.stackRef(stackName, region)}: ${why}`,
      read.kind === 'unreadable' && read.error instanceof Error ? read.error : undefined
    );
  }
  return backend.saveState(stackName, region, state, { expectedEtag: read.etag });
}

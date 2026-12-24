import {
  retryStateSaveOverOwnWrite,
  StateOverwriteRefusedError,
} from '../../../state/state-save-conflict.js';
import {
  STATE_SCHEMA_VERSION_CURRENT,
  type ResourceState,
  type StackState,
  type SupersededResourceRecord,
  exportNamesCarriedFrom,
  orphansCarriedFrom,
  skippedOutputsCarriedFrom,
  stackInstanceIdCarriedFrom,
} from '../../../types/state.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { asIsMessage, safeMsg } from '../../../utils/display-safe.js';
import { crossStackReadsForPartialSave, type DeployEngine } from '../../deploy-engine.js';
import { withPendingHolds } from '../../pending-key-holds.js';

/** The failed deploy's state as its rollback finds it. */
export function preRollbackStateOf(
  engine: DeployEngine,
  currentState: StackState,
  newResources: Record<string, ResourceState>
): StackState {
  return {
    version: STATE_SCHEMA_VERSION_CURRENT,
    region: engine.stackRegion,
    stackName: currentState.stackName,
    resources: newResources,
    outputs: currentState.outputs,
    ...exportNamesCarriedFrom(currentState),
    ...skippedOutputsCarriedFrom(currentState),
    ...orphansCarriedFrom(currentState),
    ...stackInstanceIdCarriedFrom(currentState),
    ...crossStackReadsForPartialSave(
      currentState,
      engine.recordedImports,
      engine.recordedOutputReads,
      engine.crossStackReadKeyNormalizer()
    ),
    lastModified: Date.now(),
  };
}

/**
 * Saves `holds` before the rollback's first step; `saved: false` means the rollback must not
 * start, or a later command could delete a key its readers still use.
 */
export async function savePendingHolds(
  engine: DeployEngine,
  stackName: string,
  currentState: StackState,
  newResources: Record<string, ResourceState>,
  holds: readonly SupersededResourceRecord[],
  currentEtag: string | undefined
): Promise<{ saved: true; etag: string } | { saved: false }> {
  const held = withPendingHolds(preRollbackStateOf(engine, currentState, newResources), holds);
  try {
    const etag = await engine.stateBackend.saveState(
      stackName,
      engine.stackRegion,
      engine.withParentInfo(held),
      {
        ...(currentEtag !== undefined && { expectedEtag: currentEtag }),
      }
    );
    return { saved: true, etag };
  } catch (saveError) {
    try {
      const etag = await retryStateSaveOverOwnWrite(
        engine.stateBackend,
        stackName,
        engine.stackRegion,
        engine.withParentInfo(held)
      );
      return { saved: true, etag };
    } catch (retryError) {
      // The refusal to overwrite says why no retry ran; the save's own error says what failed.
      const cause = retryError instanceof StateOverwriteRefusedError ? saveError : retryError;
      engine.logger.warn(
        safeMsg`Failed to save the access keys the rollback keeps: ${asIsMessage(describeAwsFailure(cause).detail)}`
      );
      return { saved: false };
    }
  }
}

import { refusePendingMovesOut } from '../../../state/pending-moves.js';
import { refuseRefactorMarker } from '../../../state/refactor-marker.js';
import {
  refuseMalformedOrphanRecords,
  refuseMalformedOrphans,
  refuseMalformedOutputs,
  refuseMalformedResourceEntriesForDeploy,
  refuseMalformedResourceProperties,
  refuseMalformedResourcesForDeploy,
} from '../../../state/malformed-resources-bag.js';
import { isKnownTokenFreeState } from '../../../state/token-free-state.js';
import { provenanceBaselineOf } from '../provenance-capture.js';
import type { LoadedStateData } from './types.js';
import type { DeployEngine } from '../../deploy-engine.js';
import type { StackState } from '../../../types/state.js';
import type { readRefactorMarker } from '../../../state/refactor-marker.js';

export function refuseUnreadableLoadedState(
  engine: DeployEngine,
  {
    stackName,
    currentState,
    currentStateData,
    refactorMarker,
  }: {
    stackName: string;
    currentState: StackState;
    currentStateData: LoadedStateData;
    refactorMarker: Awaited<ReturnType<typeof readRefactorMarker>>;
  }
): void {
  // Refuse, never repair: later saves would persist a repaired string bag as fabricated
  // per-character exports into the exports index.
  refuseMalformedOutputs(
    currentState,
    stackName,
    engine.stackRegion,
    engine.options.refusalRecovery
  );
  refuseMalformedResourcesForDeploy(
    currentState,
    stackName,
    engine.stackRegion,
    engine.options.refusalRecovery
  );
  refuseMalformedResourceEntriesForDeploy(
    currentState,
    stackName,
    engine.stackRegion,
    engine.options.refusalRecovery
  );
  refuseMalformedResourceProperties(
    currentState,
    stackName,
    engine.stackRegion,
    engine.options.refusalRecovery
  );
  refuseMalformedOrphans(
    currentState,
    stackName,
    engine.stackRegion,
    engine.options.refusalRecovery
  );
  refuseMalformedOrphanRecords(
    currentState,
    stackName,
    engine.stackRegion,
    engine.options.refusalRecovery
  );
  refusePendingMovesOut(currentState, stackName, engine.stackRegion, 'cdkd deploy');
  refuseRefactorMarker(refactorMarker, stackName, engine.stackRegion, 'cdkd deploy');
  engine.provenanceBaseline = provenanceBaselineOf(
    currentState,
    isKnownTokenFreeState(currentStateData?.state)
  );
}

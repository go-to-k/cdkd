import { crossStackReadsForPartialSave } from '../../deploy-engine.js';
import type { StackState } from '../../../types/state.js';
import { quotedOrDescribed } from '../../../utils/pasteable-command.js';
import {
  type ProducerRegionEvidence,
  inheritProducerRegions,
} from '../../producer-regions-scope.js';
import { type RollbackExecutorContext, producerRegionsFromState } from '../../rollback-executor.js';
import { maskEventTextWithBoundBags } from '../../secret-name-needles.js';
import { stackSecretNameMasker } from '../masking.js';
import { type DroppedRecords, OtherStackMembers } from '../../other-stack-members.js';
import type { RollbackDeps } from './deps.js';

/** A nested child names no command: a stack-less `cdkd rollback` resolves to the top-level stack. */
export function recoveryHint(deps: RollbackDeps, topLevel: string): string {
  const parent = deps.options.parentStackInfo;
  if (parent === undefined) return topLevel;
  return (
    `This is a nested stack: recover it through its top-level stack ` +
    `${quotedOrDescribed(parent.parentStack.split('~')[0]!, 'stack name')}, whose own message follows.`
  );
}

export function rollbackExecutorContext(
  deps: RollbackDeps,
  previousState: StackState,
  stackName: string,
  droppedByThisRun: readonly DroppedRecords[] = []
): RollbackExecutorContext {
  const producerRegions = producerRegionEvidence(deps, previousState);
  return {
    providerRegistry: deps.providerRegistry,
    region: deps.stackRegion,
    logger: deps.logger,
    recordEvent: (event) => deps.recordEvent(maskEventTextWithBoundBags(event)),
    finalSnapshotClients: deps.options.finalSnapshotClients,
    skipFinalSnapshot: deps.options.skipFinalSnapshot,
    captureObservedState: deps.options.captureObservedState,
    otherStacks: new OtherStackMembers({
      stateBackend: deps.stateBackend,
      logger: deps.logger,
      stackName,
      region: deps.stackRegion,
      dropped: [previousState, ...droppedByThisRun],
    }),
    ...(deps.options.parentStackInfo && { nestedChildStack: stackName }),
    heldValuesFor: (logicalId) => deps.secretsRun().replayHeldValues.get(logicalId),
    logOnlyNeedlesFor: (logicalId) => deps.secretsRun().perResourceSecrets.get(logicalId),
    maskStackSecretNames: (own) => (text) => stackSecretNameMasker(deps.secretsRun(), own)(text),
    importedProducerRegions: producerRegions.regions,
    producerRegionsIncomplete: !producerRegions.complete,
  };
}

export function producerRegionEvidence(
  deps: RollbackDeps,
  previousState: StackState
): ProducerRegionEvidence {
  const own = producerRegionsFromState(
    crossStackReadsForPartialSave(
      previousState,
      deps.recordedImports(),
      deps.recordedOutputReads(),
      deps.crossStackReadKeyNormalizer()
    )
  );
  if (!deps.options.parentStackInfo) return { regions: own, complete: true };
  return inheritProducerRegions(own, deps.options.inheritedProducerRegions?.());
}

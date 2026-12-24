import type { OldCopiesKeptForConsumers } from '../../../analyzer/destructive-changes.js';
import {
  oldCopiesKeptForConsumers,
  type ConsumerRecordsReader,
} from '../../../deployment/deploy-engine/consumer-held-superseded.js';
import { inRunStackKey } from '../../../deployment/export-change-guard.js';
import { selectDeployStacks } from '../deploy/cfn-managed-dependencies.js';
import type { ClosureStack } from '../deploy/dependency-closure.js';
import { supersededResourcesOf } from '../../../deployment/superseded-resources.js';
import type { StackState } from '../../../types/state.js';

export function keptOldCopiesReaders<T extends ClosureStack>(
  stateBackend: ConsumerRecordsReader['stateBackend'],
  selected: readonly T[],
  allStacks: readonly T[],
  regionOf: (stackName: string, pinned?: string) => Promise<string>
): (
  stackName: string,
  stackRegion: string
) => (state: StackState) => Promise<OldCopiesKeptForConsumers> {
  let selection: Promise<ReadonlySet<string>> | undefined;
  const inRun = (): Promise<ReadonlySet<string>> =>
    (selection ??= Promise.all(
      withDependencyStacks(selected, allStacks).map(async (stack) =>
        inRunStackKey(stack.stackName, await regionOf(stack.stackName, stack.region))
      )
    ).then((keys) => new Set(keys)));
  return (stackName, stackRegion) => async (state) =>
    oldCopiesKeptForConsumers(
      { stateBackend, stackRegion },
      stackName,
      state,
      supersededResourcesOf(state).some((entry) => entry.heldForConsumers === true)
        ? await inRun()
        : undefined
    );
}

import type { OldCopiesKeptForConsumers } from '../../../analyzer/destructive-changes.js';
import { oldCopiesKeptForConsumers } from '../../../deployment/deploy-engine/consumer-held-superseded.js';
import { inRunStackKey } from '../../../deployment/export-change-guard.js';
import { selectDeployStacks } from '../deploy/cfn-managed-dependencies.js';
import type { ClosureStack } from '../deploy/dependency-closure.js';
import { supersededResourcesOf } from '../../../deployment/superseded-resources.js';
import type { EmptyConsumerReader } from '../../../state/empty-consumer-record.js';
import type { StackState } from '../../../types/state.js';

const SILENT = { debug: () => {}, info: () => {}, warn: () => {} };

export function keptOldCopiesReaders<T extends ClosureStack>(
  stateBackend: EmptyConsumerReader,
  selected: readonly T[],
  allStacks: readonly T[],
  regionOf: (stackName: string, pinned?: string) => Promise<string>,
  lookup: { cfnFallback: boolean; profile: string | undefined }
): (
  stackName: string,
  stackRegion: string
) => (state: StackState) => Promise<OldCopiesKeptForConsumers> {
  let selection: Promise<ReadonlySet<string>> | undefined;
  const inRun = (): Promise<ReadonlySet<string>> =>
    (selection ??= selectDeployStacks({
      selected,
      allStacks,
      stateBackend,
      regionFor: regionOf,
      ...lookup,
      logger: SILENT,
    })
      .then(({ stacks }) =>
        Promise.all(
          stacks.map(async (stack) =>
            inRunStackKey(stack.stackName, await regionOf(stack.stackName, stack.region))
          )
        )
      )
      .then((keys) => new Set(keys)));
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

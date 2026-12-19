import type { OldCopiesKeptForConsumers } from '../../../analyzer/destructive-changes.js';
import {
  oldCopiesKeptForConsumers,
  type ConsumerRecordsReader,
} from '../../../deployment/deploy-engine/consumer-held-superseded.js';
import { inRunStackKey } from '../../../deployment/export-change-guard.js';
import { withDependencyStacks } from '../deploy/dependency-closure.js';
import { supersededResourcesOf } from '../../../deployment/superseded-resources.js';
import type { StackState } from '../../../types/state.js';

/**
 * go-to-k/cdkd#8666: `buildDiffTree`'s `keptOldCopiesFor`, per top-level
 * stack of the diffed `selected` stacks: the old copies a `cdkd deploy` of
 * them keeps for a stack outside its run that still uses them, decided by the
 * deploy's own helper. The run is the selection plus its dependencies
 * (`withDependencyStacks` over `allStacks`), as `cdkd deploy` runs it without
 * `-e`: a dependency imports the producer and deploys before the held cleanup
 * reads it. Under `-e` the deploy keeps more, so the diff then over-lists,
 * the safe direction for `--fail-on destructive`. It reads other stacks' records only
 * when an entry is held for consumers, so an ordinary diff makes no extra S3
 * call.
 */
export function keptOldCopiesReaders<T extends Parameters<typeof withDependencyStacks>[0][number]>(
  stateBackend: ConsumerRecordsReader['stateBackend'],
  selected: readonly T[],
  allStacks: readonly T[],
  regionOf: (stackName: string, pinned?: string) => Promise<string>
): (
  stackName: string,
  stackRegion: string
) => (state: StackState) => Promise<OldCopiesKeptForConsumers> {
  // The selection's `inRunStackKey`s, as `cdkd deploy` builds its
  // `inRunStacks`; computed once, on the first held entry.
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

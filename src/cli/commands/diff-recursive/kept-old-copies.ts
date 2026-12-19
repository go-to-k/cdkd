import type { OldCopiesKeptForConsumers } from '../../../analyzer/destructive-changes.js';
import {
  oldCopiesKeptForConsumers,
  type ConsumerRecordsReader,
} from '../../../deployment/deploy-engine/consumer-held-superseded.js';
import { inRunStackKey } from '../../../deployment/export-change-guard.js';
import { supersededResourcesOf } from '../../../deployment/superseded-resources.js';
import type { StackState } from '../../../types/state.js';

/**
 * go-to-k/cdkd#8666: `buildDiffTree`'s `keptOldCopiesFor`, per top-level
 * stack of the diffed selection `stacks`: the old copies a `cdkd deploy` of
 * the same selection keeps for a stack outside it that still uses them,
 * decided by the deploy's own helper. It reads other stacks' records only
 * when an entry is held for consumers, so an ordinary diff makes no extra S3
 * call.
 */
export function keptOldCopiesReaders(
  stateBackend: ConsumerRecordsReader['stateBackend'],
  stacks: readonly { stackName: string; region?: string | undefined }[],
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
      stacks.map(async (stack) =>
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

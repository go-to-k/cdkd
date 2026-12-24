import { orderConsumersBeforeProducers } from '../destroy/helpers.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import type { StackState } from '../../../types/state.js';
import { canonicalizeRegion } from '../../../utils/aws-partition.js';
import { stateDestroyTargets } from './refs.js';
import { producerRecordKey } from '../../../state/record-keys.js';

/**
 * Named consumers go before the named producers their records import from, as in `cdkd destroy`.
 * Only the records this run destroys count, matched by region as the active-import scan matches.
 */
export async function orderNamedConsumersFirst(
  stackArgs: string[],
  stateRefs: Array<{ stackName: string; region?: string | undefined }>,
  stackRegion: string | undefined,
  setup: {
    stateBackend: { getState: S3StateBackend['getState'] };
    regionFor: (stackName: string) => Promise<string>;
  }
): Promise<string[]> {
  const named = [...new Set(stackArgs)];
  if (named.length < 2) return named;
  const planned = named.map((stackName) =>
    stateDestroyTargets(
      stateRefs.filter((r) => r.stackName === stackName),
      stackRegion
    )
  );
  // An ambiguous stack is refused when the loop reaches it: reordering could destroy others first.
  if (planned.some((refs) => refs === undefined)) return named;
  const targets = await Promise.all(
    named.map(async (stackName, i) => {
      try {
        const regions = await Promise.all(
          planned[i]!.map(async (ref) => ref.region ?? (await setup.regionFor(stackName)))
        );
        return regions.map((region) => ({ stackName, region }));
      } catch {
        return [];
      }
    })
  ).then((all) => all.flat());
  const destroyedIn = new Set(
    targets.map((t) => producerRecordKey(t.stackName, canonicalizeRegion(t.region)))
  );
  const edges = new Map<string, Set<string>>();
  await Promise.all(
    targets.map(async ({ stackName, region }) => {
      let imports: StackState['imports'];
      try {
        imports = (await setup.stateBackend.getState(stackName, region, { readOnly: true }))?.state
          .imports;
      } catch {
        return;
      }
      for (const entry of Array.isArray(imports) ? imports : []) {
        if (typeof entry?.sourceStack !== 'string' || typeof entry.sourceRegion !== 'string') {
          continue;
        }
        if (entry.sourceStack === stackName) continue;
        if (
          !destroyedIn.has(
            producerRecordKey(entry.sourceStack, canonicalizeRegion(entry.sourceRegion))
          )
        ) {
          continue;
        }
        const producers = edges.get(stackName) ?? new Set<string>();
        producers.add(entry.sourceStack);
        edges.set(stackName, producers);
      }
    })
  );
  return orderConsumersBeforeProducers(named, edges);
}

import { canonicalizeRegion } from '../utils/aws-partition.js';
import type { ActiveImportConsumer } from '../utils/error-handler.js';
import { consumerHoldsNothing, type EmptyConsumerReader } from './empty-consumer-record.js';
import type { S3StateBackend } from './s3-state-backend.js';

/**
 * Never trust the persistent exports index: a stale one can miss a consumer and let a destroy
 * through.
 */
export async function scanActiveConsumers(
  producerStack: string,
  producerRegion: string,
  ctx: {
    stateBackend: Pick<S3StateBackend, 'listStacks'> & EmptyConsumerReader;
    baseRegion: string;
  },
  onUnreadable?: (stackName: string, region: string) => void
): Promise<ActiveImportConsumer[]> {
  const refs = await ctx.stateBackend.listStacks();
  const results = await Promise.all(
    refs.map(async (ref) => {
      // Legacy v1 records have no region; the baseRegion fallback must match the deploy-side
      // resolver.
      const region = ref.region ?? ctx.baseRegion;
      if (ref.stackName === producerStack && region === producerRegion) return null;
      try {
        const got = await ctx.stateBackend.getState(ref.stackName, region, { readOnly: true });
        const imports = got?.state.imports;
        if (!got || !imports || imports.length === 0) return null;
        // Compare regions canonicalized, as the deploy side dedups them; a strict `===` lets a
        // destroy through.
        const matches = imports.filter(
          (entry) =>
            entry.sourceStack === producerStack &&
            canonicalizeRegion(entry.sourceRegion) === canonicalizeRegion(producerRegion)
        );
        if (matches.length === 0) return null;
        if (await consumerHoldsNothing(ctx.stateBackend, ref.stackName, region, got.state)) {
          return null;
        }
        return matches.map<ActiveImportConsumer>((entry) => ({
          consumerStack: ref.stackName,
          consumerRegion: region,
          exportName: entry.exportName,
        }));
      } catch {
        onUnreadable?.(ref.stackName, region);
        return null;
      }
    })
  );
  return results.filter((r) => r !== null).flat();
}

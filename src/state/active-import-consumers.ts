import { canonicalizeRegion } from '../utils/aws-partition.js';
import {
  StackHasActiveImportsError,
  type ActiveImportConsumer,
  type UnreadableConsumer,
} from '../utils/error-handler.js';
import { consumerHoldsNothing, type EmptyConsumerReader } from './empty-consumer-record.js';
import { producerRecordKey } from './record-keys.js';

/**
 * Never trust the persistent exports index: a stale one can miss a consumer and let a destroy
 * through.
 */
export async function scanActiveConsumers(
  producerStack: string,
  producerRegion: string,
  ctx: { stateBackend: EmptyConsumerReader; baseRegion: string },
  onUnreadable: (stackName: string, region: string) => void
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
        if (!got || imports === undefined) return null;
        if (!Array.isArray(imports)) throw new TypeError('malformed imports');
        // Compare regions canonicalized, as the deploy side dedups them; a strict `===` lets a
        // destroy through.
        const matches = imports.filter(
          (entry) =>
            entry.sourceStack === producerStack &&
            canonicalizeRegion(entry.sourceRegion) === canonicalizeRegion(producerRegion)
        );
        if (matches.length === 0) return null;
        if (await consumerHoldsNothing(ctx.stateBackend, ref.stackName, region, got)) {
          return null;
        }
        return matches.map<ActiveImportConsumer>((entry) => ({
          consumerStack: ref.stackName,
          consumerRegion: region,
          exportName: entry.exportName,
        }));
      } catch {
        onUnreadable(ref.stackName, region);
        return null;
      }
    })
  );
  return results.filter((r) => r !== null).flat();
}

/** An unreadable record may hold an importer, so the destroy refuses rather than guess. */
export async function refuseDestroyOfImportedProducer(
  producerStack: string,
  producerRegion: string,
  ctx: { stateBackend: EmptyConsumerReader; baseRegion: string }
): Promise<void> {
  const unreadable: UnreadableConsumer[] = [];
  const consumers = await scanActiveConsumers(
    producerStack,
    producerRegion,
    ctx,
    (stackName, region) => unreadable.push({ stackName, region })
  );
  if (consumers.length > 0 || unreadable.length > 0) {
    const key = (u: UnreadableConsumer): string => producerRecordKey(u.stackName, u.region);
    unreadable.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
    throw new StackHasActiveImportsError(producerStack, producerRegion, consumers, { unreadable });
  }
}

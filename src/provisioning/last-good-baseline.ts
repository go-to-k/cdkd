import { AsyncLocalStorage } from 'node:async_hooks';
import type { ResourceState } from '../types/state.js';

export interface ReadResource {
  logicalId: string;
  physicalId: string;
  resourceType: string;
}

type Bag = Readonly<Record<string, unknown>>;
type HeldRecord = Pick<ResourceState, 'physicalId' | 'resourceType'> &
  Partial<Pick<ResourceState, 'provisionedBy' | 'observedProperties'>>;
type EarlierRecord = (
  resource: ReadResource
) => HeldRecord | undefined | Promise<HeldRecord | undefined>;

const earlierRecords = new AsyncLocalStorage<EarlierRecord>();

/**
 * Runs `fn` where `lookup` knows the records that still hold the baseline an unfinished deploy took
 * off the stack's own. Asked only for a resource whose record has none; an outer scope is asked
 * next.
 */
export function withEarlierBaselines<T>(lookup: EarlierRecord, fn: () => T): T {
  const outer = earlierRecords.getStore();
  return earlierRecords.run(async (resource) => {
    const held = await lookup(resource);
    return held?.observedProperties !== undefined &&
      held.physicalId === resource.physicalId &&
      held.resourceType === resource.resourceType
      ? held
      : outer?.(resource);
  }, fn);
}

/** The last good baseline of a resource: its record's, or else the one an earlier record holds. */
export async function lastGoodBaselineOf(
  resource: ReadResource,
  recorded: { baseline?: Bag | undefined; baselineFromCloudControl?: boolean | undefined }
): Promise<{ baseline: Bag | undefined; fromCloudControl: boolean }> {
  if (recorded.baseline !== undefined) {
    return {
      baseline: recorded.baseline,
      fromCloudControl: recorded.baselineFromCloudControl === true,
    };
  }
  const held = await earlierRecords.getStore()?.(resource);
  return {
    baseline: held?.observedProperties,
    fromCloudControl: held?.provisionedBy === 'cc-api',
  };
}

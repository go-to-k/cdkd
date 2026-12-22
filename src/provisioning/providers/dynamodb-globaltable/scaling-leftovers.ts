import type { ApplicationAutoScalingClient } from '@aws-sdk/client-application-auto-scaling';
import { isUsableAttemptedName } from '../../../state/unsettled-properties.js';
import type { SecretMasker } from '../../../types/resource.js';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';
import type { applyAutoScalingDiff } from './autoscaling.js';
import {
  autoScalingTargetKey,
  collectAutoScalingTargets,
  type DynamoDBScalableDimension,
} from './capacity.js';
import { leaveUnsettled, settleItems } from './projection.js';

export interface RegionalTarget {
  region: string;
  dimension: DynamoDBScalableDimension;
  indexName?: string | undefined;
}

/** The record keeps these names so the next deploy can finish: the new properties lack them. */
const LEFT_TARGETS = /^\w+\.ScalableTargets\.([a-z0-9-]+)\.(Read|Write|All)$/;
/** Stands for the table itself: an index name has three characters or more. */
const TABLE = '-';

export function scalingPropertyKey(target: Omit<RegionalTarget, 'region'>): string {
  if (!target.dimension.includes('Write')) return 'Replicas';
  return target.indexName === undefined
    ? 'WriteProvisionedThroughputSettings'
    : 'GlobalSecondaryIndexes';
}

/** Where a switch to on demand could not list the targets, and the reads they started at. */
const UNLISTED_SWITCH = /^BillingMode\.ScalableTargets\.([a-z0-9-]+)\.Start$/;

export function leaveUnlistedSwitch(
  region: string,
  starts: ReadonlyArray<{ indexName?: string | undefined; units: readonly number[] }>,
  maskSecrets: SecretMasker
): void {
  leaveUnsettled(
    'BillingMode',
    `BillingMode.ScalableTargets.${region}.Start`,
    starts.flatMap(({ indexName, units }) =>
      units.map((n) => `${indexName === undefined ? TABLE : maskSecrets(indexName)}:${String(n)}`)
    )
  );
}

/** The starting reads {@link leaveUnlistedSwitch} kept: the new properties no longer say them. */
export function recordedStarts(
  items: ReadonlyMap<string, ReadonlySet<string>> | undefined,
  region: string,
  indexName: string | undefined
): number[] {
  for (const [path, names] of items ?? []) {
    if (UNLISTED_SWITCH.exec(path)?.[1] !== region) continue;
    settleItems(path);
    const prefix = `${indexName ?? TABLE}:`;
    return [...names]
      .filter((name) => name.startsWith(prefix))
      .map((name) => Number(name.slice(prefix.length)));
  }
  return [];
}

export function leaveRemovedReplicaTargets(region: string): void {
  leaveUnsettled('Replicas', `Replicas.ScalableTargets.${region}.All`, [TABLE]);
}

/** Applies one target; what AWS refused stays unsettled, a refused removal by its name. */
export async function applyRegionalTarget(
  provider: DynamoDBGlobalTableProvider,
  physicalId: string,
  target: RegionalTarget,
  previous: Record<string, unknown> | undefined,
  settings: Record<string, unknown> | undefined,
  client: ApplicationAutoScalingClient | undefined,
  maskSecrets: SecretMasker
): Promise<
  Exclude<Awaited<ReturnType<typeof applyAutoScalingDiff>>, 'refused' | void> | undefined
> {
  const outcome = await provider.applyAutoScalingDiff(
    physicalId,
    target.dimension,
    previous,
    settings,
    client,
    target.indexName,
    undefined,
    maskSecrets
  );
  const key = scalingPropertyKey(target);
  const policyRefused = typeof outcome === 'object' && outcome.policyRefused === true;
  // A target without its policy reads as unscaled, so a later template could forget it.
  if (policyRefused || (outcome === 'refused' && settings === undefined)) {
    const side = target.dimension.includes('Write') ? 'Write' : 'Read';
    leaveUnsettled(key, `${key}.ScalableTargets.${target.region}.${side}`, [
      // A masked name cannot be retried, and must not reach the record in the clear.
      target.indexName === undefined ? TABLE : maskSecrets(target.indexName),
    ]);
  } else if (outcome === 'refused') {
    leaveUnsettled(key);
  }
  return typeof outcome === 'object' ? outcome : undefined;
}

/** Removes the targets an earlier update could not, unless the template now declares them. */
export async function retryLeftTargets(
  provider: DynamoDBGlobalTableProvider,
  args: {
    physicalId: string;
    items: ReadonlyMap<string, ReadonlySet<string>> | undefined;
    properties: Record<string, unknown>;
    onDemand: boolean;
    currentRegion: string;
    liveRegions: ReadonlySet<unknown>;
    maskSecrets: SecretMasker;
  }
): Promise<void> {
  const { physicalId, currentRegion, liveRegions, maskSecrets } = args;
  const declared = new Set(
    args.onDemand
      ? []
      : collectAutoScalingTargets(args.properties, currentRegion).map(autoScalingTargetKey)
  );
  for (const [path, names] of args.items ?? []) {
    const [, region, side] = LEFT_TARGETS.exec(path) ?? [];
    if (region === undefined) continue;
    settleItems(path);
    const live = region === currentRegion || liveRegions.has(region);
    if (side === 'All') {
      if (!live) {
        await provider.deregisterRemovedReplicaScalableTargets(physicalId, region, {
          maskSecrets,
          retry: true,
        });
      }
      continue;
    }
    if (!live) continue;
    for (const name of names) {
      if (!isUsableAttemptedName(name)) continue;
      const target: RegionalTarget =
        name === TABLE
          ? { region, dimension: `dynamodb:table:${side as 'Read' | 'Write'}CapacityUnits` }
          : {
              region,
              dimension: `dynamodb:index:${side as 'Read' | 'Write'}CapacityUnits`,
              indexName: name,
            };
      const { indexName, ...rest } = target;
      // The template declares a write side once, for every region.
      if (side === 'Write') rest.region = currentRegion;
      if (declared.has(autoScalingTargetKey({ ...rest, ...(indexName && { indexName }) })))
        continue;
      const client = await provider.autoScalingClientForRegion(region, currentRegion);
      await applyRegionalTarget(provider, physicalId, target, {}, undefined, client, maskSecrets);
    }
  }
}

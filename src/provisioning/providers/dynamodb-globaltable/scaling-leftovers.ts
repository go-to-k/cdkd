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
import {
  leaveUnsettled,
  markAttemptedItems,
  markUnsettled,
  settleItems,
  wasLeft,
} from './projection.js';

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

/** Where a switch to on demand could not list the targets, per read they started at. */
const UNLISTED_SWITCH = /^BillingMode\.ScalableTargets\.([a-z0-9-]+)\.Start\.(\d+)$/;

export function leaveUnlistedSwitch(
  region: string,
  indexName: string | undefined,
  starts: readonly number[],
  maskSecrets: SecretMasker
): void {
  leaveUnsettled('BillingMode');
  for (const units of starts.map(String)) {
    // The record masks a secret in a value, never in a path.
    if (maskSecrets(units) !== units) continue;
    leaveUnsettled('BillingMode', `BillingMode.ScalableTargets.${region}.Start.${units}`, [
      recordedName(indexName, maskSecrets),
    ]);
  }
}

/** The starting reads {@link leaveUnlistedSwitch} kept: the new properties no longer say them. */
export function recordedStarts(
  items: ReadonlyMap<string, ReadonlySet<string>> | undefined,
  region: string,
  indexName: string | undefined
): number[] {
  const starts: number[] = [];
  for (const [path, names] of items ?? []) {
    const [, at, units] = UNLISTED_SWITCH.exec(path) ?? [];
    if (at !== region) continue;
    settleItems(path);
    if (names.has(indexName ?? TABLE)) starts.push(Number(units));
  }
  return starts;
}

/** A masked name cannot be retried, and must not reach the record in the clear. */
function recordedName(indexName: string | undefined, maskSecrets: SecretMasker): string {
  return indexName === undefined ? TABLE : maskSecrets(indexName);
}

function removedReplicaPath(region: string): string {
  return `Replicas.ScalableTargets.${region}.All`;
}

/**
 * Around the Delete of a replica: whatever ends this early, its targets are still to be removed.
 * Named first, for past `--resource-timeout` the record is saved before this ends. A retry skips
 * the name while the replica is there.
 */
export async function removeReplicaTargets(
  region: string,
  run: () => Promise<void>
): Promise<void> {
  markUnsettled('Replicas');
  markAttemptedItems(removedReplicaPath(region), [TABLE]);
  try {
    await run();
  } catch (error) {
    leaveRemovedReplicaTargets(region);
    throw error;
  }
}

export function leaveRemovedReplicaTargets(region: string): void {
  leaveUnsettled('Replicas', removedReplicaPath(region), [TABLE]);
}

/**
 * Applies one target. A removal that did not finish, and a target registered without its policy,
 * are left by name: the latter reads as unscaled, so a later template would forget it. A refused
 * registration is not: a target there may be the user's.
 */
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
  const key = scalingPropertyKey(target);
  const side = target.dimension.includes('Write') ? 'Write' : 'Read';
  const path = `${key}.ScalableTargets.${target.region}.${side}`;
  const name = recordedName(target.indexName, maskSecrets);
  const progress = { stripped: false, registered: false };
  const leave = (): void => {
    if (settings === undefined || progress.registered || wasLeft(path, name)) {
      leaveUnsettled(key, path, [name]);
    } else {
      leaveUnsettled(key);
    }
  };
  try {
    const outcome = await provider.applyAutoScalingDiff(
      physicalId,
      target.dimension,
      previous,
      settings,
      client,
      target.indexName,
      undefined,
      maskSecrets,
      progress
    );
    if (outcome === 'refused') {
      leave();
      return undefined;
    }
    if (outcome?.policyRefused) leave();
    return outcome ?? undefined;
  } catch (error) {
    leave();
    throw error;
  }
}

/** What a delete must remove: `regions` are swept whole, `localTargets` are in the deploy region. */
export function owedAtDelete(
  items: ReadonlyMap<string, ReadonlySet<string>>,
  currentRegion: string
): { regions: Set<string>; localTargets: Omit<RegionalTarget, 'region'>[] } {
  const regions = new Set<string>();
  const localTargets = new Map<string, Omit<RegionalTarget, 'region'>>();
  for (const [path, names] of items) {
    const [, region, side] = LEFT_TARGETS.exec(path) ?? UNLISTED_SWITCH.exec(path) ?? [];
    if (region === undefined) continue;
    if (region !== currentRegion) {
      regions.add(region);
      continue;
    }
    // A switch that could not list the targets does not say which side has one.
    const sides = (['Read', 'Write'] as const).filter(
      (each) => side !== (each === 'Read' ? 'Write' : 'Read')
    );
    for (const name of names) {
      if (!isUsableAttemptedName(name)) continue;
      for (const each of sides) {
        localTargets.set(
          `${each} ${name}`,
          name === TABLE
            ? { dimension: `dynamodb:table:${each}CapacityUnits` }
            : { dimension: `dynamodb:index:${each}CapacityUnits`, indexName: name }
        );
      }
    }
  }
  return { regions, localTargets: [...localTargets.values()] };
}

/** The deploy region's index targets the template scales: AWS lists no index deleted by hand. */
export function declaredIndexTargets(
  properties: Record<string, unknown> | undefined,
  currentRegion: string
): Omit<RegionalTarget, 'region'>[] {
  return collectAutoScalingTargets(properties ?? {}, currentRegion).filter(
    ({ region, indexName }) =>
      region === currentRegion && indexName !== undefined && isUsableAttemptedName(indexName)
  );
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
        await removeReplicaTargets(region, () =>
          provider.deregisterRemovedReplicaScalableTargets(physicalId, region, {
            maskSecrets,
            retry: true,
          })
        );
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

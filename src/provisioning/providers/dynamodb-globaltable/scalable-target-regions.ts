import {
  DescribeScalableTargetsCommand,
  type DescribeScalableTargetsCommandOutput,
  type ScalableTarget,
} from '@aws-sdk/client-application-auto-scaling';
import {
  rethrowIfDeadlineStopped,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';
import { withRetry } from '../../../deployment/retry.js';
import { isThrottlingError } from '../../../deployment/retryable-errors.js';
import { isInterruptedWaitError, startInterruptWatch } from '../../interrupt-watch.js';
import type { SecretMasker } from '../../../types/resource.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';
import {
  DEFAULT_CAPACITY_UNITS,
  asRecord,
  autoScalingResourceId,
  autoScalingRetryDelays,
  collectAutoScalingTargets,
  type AutoScalingTargetSpec,
} from './capacity.js';
import { deepEqual } from './gsi-diff.js';
import {
  applyRegionalTarget,
  leaveUnlistedSwitch,
  recordedStarts,
  scalingPropertyKey,
} from './scaling-leftovers.js';

const READ = 'ReadProvisionedThroughputSettings';
const WRITE_DIMENSION = 'WriteCapacityUnits';

function records(value: unknown): Record<string, unknown>[] {
  return (Array.isArray(value) ? value : [])
    .map((entry: unknown) => asRecord(entry))
    .filter((entry): entry is Record<string, unknown> => entry !== undefined);
}

function regionsOf(properties: Record<string, unknown>): string[] {
  return records(properties['Replicas'])
    .map((replica) => replica['Region'])
    .filter((region): region is string => typeof region === 'string');
}

type Target = Pick<AutoScalingTargetSpec, 'dimension' | 'indexName'>;

const sameTarget = (one: Target, other: Target): boolean =>
  one.dimension === other.dimension && one.indexName === other.indexName;

function withoutRead(entry: Record<string, unknown>): Record<string, unknown> {
  const { [READ]: _read, ...rest } = entry;
  return rest;
}

function editReplicas(
  properties: Record<string, unknown>,
  regions: ReadonlySet<unknown>,
  edit: (replica: Record<string, unknown>) => Record<string, unknown>
): Record<string, unknown> {
  if (!Array.isArray(properties['Replicas'])) return properties;
  return {
    ...properties,
    Replicas: properties['Replicas'].map((entry: unknown) => {
      const replica = asRecord(entry);
      return replica !== undefined && regions.has(replica['Region']) ? edit(replica) : entry;
    }),
  };
}

/** An on-demand replica holds no read capacity, so a switch must send the recorded ones again. */
export function withoutReplicaReads(
  properties: Record<string, unknown>,
  liveRegions: ReadonlySet<unknown>
): Record<string, unknown> {
  return editReplicas(properties, liveRegions, (replica) => {
    const rest = withoutRead(replica);
    const indexes: unknown = rest['GlobalSecondaryIndexes'];
    if (Array.isArray(indexes)) {
      rest['GlobalSecondaryIndexes'] = indexes.map((index: unknown) => {
        const record = asRecord(index);
        return record === undefined ? index : withoutRead(record);
      });
    }
    return rest;
  });
}

/** Recorded regions where AWS lists no replica now: a table of this name there is another one. */
export function unlistedReplicaRegions(
  previousProperties: Record<string, unknown>,
  currentRegion: string,
  liveRegions: ReadonlySet<unknown>
): string[] {
  return [...new Set(regionsOf(previousProperties))].filter(
    (region) => region !== currentRegion && !liveRegions.has(region)
  );
}

/** Desired replicas a settings pass may read and correct: not those of an unlisted region. */
export function withoutReplicasIn(
  regions: readonly string[],
  properties: Record<string, unknown>
): Record<string, unknown> {
  const replicas = properties['Replicas'];
  if (regions.length === 0 || !Array.isArray(replicas)) return properties;
  return {
    ...properties,
    Replicas: replicas.filter(
      (entry: unknown) => !regions.includes(String(asRecord(entry)?.['Region']))
    ),
  };
}

export function recreateReplicaCommand(
  maskSecrets: SecretMasker,
  tableName: string,
  currentRegion: string,
  region: string
): string {
  return pasteableAwsCommand(
    maskSecrets
  )`aws dynamodb update-table --region ${currentRegion} --table-name ${tableName} --replica-updates 'Create={RegionName=${region}}'`.render();
}

/**
 * The first of `unlisted` whose declared settings change. On demand takes no provisioned read, so
 * a changed one there is nothing to apply.
 */
export function changedUnlistedRegion(
  unlisted: readonly string[],
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  onDemand: boolean
): string | undefined {
  const entryIn = (side: Record<string, unknown>, region: string): unknown =>
    records((onDemand ? withoutReplicaReads(side, new Set([region])) : side)['Replicas']).find(
      (replica) => replica['Region'] === region
    );
  return unlisted.find((region) => {
    const entry = entryIn(properties, region);
    return entry !== undefined && !deepEqual(entry, entryIn(previousProperties, region));
  });
}

/** The read capacity a block starts at, which is also what a replica update sends for it. */
function startingReads(read: unknown): unknown {
  const block = asRecord(read);
  const scaling = asRecord(block?.['ReadCapacityAutoScalingSettings']);
  return block?.['ReadCapacityUnits'] ?? scaling?.['SeedCapacity'] ?? scaling?.['MinCapacity'];
}

/**
 * Both sides for the replica phase, with no table read scaling in `regions`, so that it sends no
 * scaling call there. A changed block stays a capacity change, which AWS refuses for a replica it
 * does not list.
 */
export function withoutReadScalingIn(
  regions: readonly string[],
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>
): { properties: Record<string, unknown>; previousProperties: Record<string, unknown> } {
  const readIn = (side: Record<string, unknown>, region: unknown): unknown =>
    records(side['Replicas']).find((replica) => replica['Region'] === region)?.[READ];
  const scaled = new Set<unknown>(
    regions.filter((region) =>
      [properties, previousProperties].some(
        (side) => asRecord(readIn(side, region))?.['ReadCapacityAutoScalingSettings'] !== undefined
      )
    )
  );
  return {
    properties: editReplicas(properties, scaled, (replica) => {
      const units = startingReads(replica[READ]);
      const changed = !deepEqual(replica[READ], readIn(previousProperties, replica['Region']));
      return {
        ...withoutRead(replica),
        ...(changed && units !== undefined && { [READ]: { ReadCapacityUnits: units } }),
      };
    }),
    previousProperties: editReplicas(previousProperties, scaled, withoutRead),
  };
}

/**
 * `switched`: DynamoDB registers a target of its own on every dimension of a replicated table.
 * `resend`: every write bound, not only a changed one.
 */
export type RegionalTargetMode = 'switched' | 'changed' | 'resend' | 'on-demand';

export function indexNamesOf(properties: Record<string, unknown>): string[] {
  return records(properties['GlobalSecondaryIndexes'])
    .map((index) => index['IndexName'])
    .filter((name): name is string => typeof name === 'string');
}

/** The index phase leaves every index alone under an unusable list. */
function usableIndexList(properties: Record<string, unknown>): boolean {
  const declared = properties['GlobalSecondaryIndexes'];
  return declared === undefined || Array.isArray(declared);
}

/**
 * The write targets AWS needs before it takes a table's first replica. A recorded index this update
 * removes is still live then; the table's bounds stand in until it goes.
 */
export function deployRegionWrites(
  properties: Record<string, unknown>,
  recorded: Record<string, unknown>,
  currentRegion: string,
  liveIndexNames: readonly string[]
): AutoScalingTargetSpec[] {
  const desired = collectAutoScalingTargets(properties, currentRegion).filter((target) =>
    target.dimension.endsWith(WRITE_DIMENSION)
  );
  const table = desired.find((target) => target.indexName === undefined);
  const declared = new Set(indexNamesOf(properties));
  const known = new Set(indexNamesOf(recorded));
  const removed = liveIndexNames.filter(
    (indexName) => usableIndexList(properties) && !declared.has(indexName) && known.has(indexName)
  );
  return [
    ...desired.filter(
      (target) => target.indexName === undefined || liveIndexNames.includes(target.indexName)
    ),
    ...(table === undefined ? [] : removed).map((indexName) => ({
      ...table!,
      dimension: 'dynamodb:index:WriteCapacityUnits' as const,
      indexName,
    })),
  ];
}

/**
 * The capacity DynamoDB starts a target of its own at: the deploy region's, in every region.
 */
function sourceReads(
  sides: readonly Record<string, unknown>[],
  currentRegion: string,
  indexName: string | undefined
): number[] {
  const declared = sides.flatMap((side) => {
    const replica = records(side['Replicas']).find((entry) => entry['Region'] === currentRegion);
    const holders =
      indexName === undefined
        ? [replica, side]
        : [replica, side].map((holder) =>
            records(holder?.['GlobalSecondaryIndexes']).find(
              (index) => index['IndexName'] === indexName
            )
          );
    const units = holders
      .map((holder) => startingReads(holder?.[READ]))
      .find((n) => n !== undefined);
    return units === undefined ? [] : [Number(units)];
  });
  return declared.length > 0 ? declared : [DEFAULT_CAPACITY_UNITS];
}

/** The shape every target DynamoDB registers itself was measured to have; any other is kept. */
function registeredByDynamoDB(target: ScalableTarget, startsAt: readonly number[]): boolean {
  return (
    target.MaxCapacity === 40000 &&
    target.MinCapacity !== undefined &&
    startsAt.includes(target.MinCapacity) &&
    target.RoleARN?.endsWith('/AWSServiceRoleForApplicationAutoScaling_DynamoDBTable') === true &&
    !Object.values(target.SuspendedState ?? {}).includes(true)
  );
}

/**
 * Acts only on capacity the record or the template declares, in that capacity's own region, and
 * on targets DynamoDB registered itself. Returns the property names whose bounds a region did not
 * take.
 */
export async function settleRegionalTargets(
  provider: DynamoDBGlobalTableProvider,
  mode: RegionalTargetMode,
  args: {
    physicalId: string;
    properties: Record<string, unknown>;
    previousProperties: Record<string, unknown>;
    /** The previous record: a retry's previous side is AWS's, without an index already deleted. */
    recorded: Record<string, unknown>;
    retry: boolean;
    /** Only then has DynamoDB registered targets itself. */
    everReplicated: boolean;
    currentRegion: string;
    /** Where AWS says a replica is: elsewhere the name may be an unrelated table's. */
    liveRegions: ReadonlySet<unknown>;
    /** What an earlier update left, as `UpdateContext.unsettledItems` holds it. */
    items?: ReadonlyMap<string, ReadonlySet<string>> | undefined;
    maskSecrets: SecretMasker;
  }
): Promise<string[]> {
  const { physicalId, properties, previousProperties, currentRegion, maskSecrets } = args;
  const desired = collectAutoScalingTargets(properties, currentRegion);
  const previous = collectAutoScalingTargets(previousProperties, currentRegion);
  const recorded = collectAutoScalingTargets(args.recorded, currentRegion);
  const left = new Set<string>();
  const watch = startInterruptWatch(maskSecrets(`DynamoDB auto-scaling for ${physicalId}`));

  const put = async (
    region: string,
    target: Target,
    settings: Record<string, unknown> | undefined
  ): Promise<void> => {
    const client = await provider.autoScalingClientForRegion(region, currentRegion);
    if (watch.isInterrupted()) throw watch.onInterrupted();
    throwIfDeadlineExpired();
    const applied = await applyRegionalTarget(
      provider,
      physicalId,
      { region, dimension: target.dimension, indexName: target.indexName },
      settings === undefined ? {} : undefined,
      settings,
      client,
      maskSecrets
    );
    if (settings !== undefined && applied === undefined) left.add(scalingPropertyKey(target));
  };

  const writes = desired.filter(
    (target) =>
      target.dimension.endsWith(WRITE_DIMENSION) &&
      (mode !== 'changed' || !previous.some((known) => deepEqual(known, target)))
  );
  const kept = new Set(indexNamesOf(properties));
  const indexNames = [
    ...new Set([...indexNamesOf(previousProperties), ...indexNamesOf(args.recorded), ...kept]),
  ];
  const every = (side: 'Read' | 'Write'): Target[] => [
    { dimension: `dynamodb:table:${side}CapacityUnits` },
    ...indexNames.map((indexName) => ({
      dimension: `dynamodb:index:${side}CapacityUnits` as const,
      indexName,
    })),
  ];
  const indexesUsable = usableIndexList(properties);
  const removed = [...every('Read'), ...every('Write')].filter(
    ({ indexName }) => indexesUsable && indexName !== undefined && !kept.has(indexName)
  );
  const remains = (target: Target): boolean => !removed.some((gone) => sameTarget(gone, target));
  /** A template gave this target bounds; a write one is the same in every region. */
  const declaredIn = (region: string, target: Target): boolean =>
    [...previous, ...recorded, ...desired].some(
      (known) =>
        sameTarget(known, target) &&
        (known.region === region || known.dimension.endsWith(WRITE_DIMENSION))
    );
  const dropOwn = async (region: string, targets: Target[]): Promise<void> => {
    const undeclared = targets.filter((target) => !declaredIn(region, target));
    const own =
      undeclared.length === 0 || !args.everReplicated ? [] : await registeredTargets(region);
    for (const target of targets) {
      const live = own.find(
        (entry) =>
          entry.ScalableDimension === target.dimension &&
          entry.ResourceId === autoScalingResourceId(physicalId, target.indexName)
      );
      const startsAt = startsOf(region, target.indexName);
      if (
        !undeclared.includes(target) ||
        (live !== undefined && registeredByDynamoDB(live, startsAt))
      ) {
        await put(region, target, undefined);
      }
    }
  };
  // A failed switch started its targets at the capacity it sent, which a retry reads back.
  const sent =
    mode === 'on-demand'
      ? [properties, previousProperties, args.recorded]
      : [properties, ...(args.retry ? [previousProperties] : [])];
  const startsOf = (region: string, indexName: string | undefined): number[] => {
    const known = recordedStarts(args.items, region, indexName);
    return known.length > 0 ? known : sourceReads(sent, currentRegion, indexName);
  };
  const registeredTargets = async (region: string): Promise<ScalableTarget[]> => {
    try {
      const client = await provider.autoScalingClientForRegion(region, currentRegion);
      const found: ScalableTarget[] = [];
      let NextToken: string | undefined;
      do {
        const token: string | undefined = NextToken;
        const page: DescribeScalableTargetsCommandOutput = await withRetry(
          () =>
            client.send(
              new DescribeScalableTargetsCommand({
                ServiceNamespace: 'dynamodb',
                ResourceIds: [undefined, ...indexNames].map((name) =>
                  autoScalingResourceId(physicalId, name)
                ),
                ...(token !== undefined && { NextToken: token }),
              })
            ),
          `${autoScalingResourceId(physicalId)} targets in ${region}`,
          {
            stopAtResourceDeadline: true,
            isRetryable: (_message, error) => isThrottlingError(error),
            isInterrupted: watch.isInterrupted,
            onInterrupted: watch.onInterrupted,
            ...(autoScalingRetryDelays.sleep ? { sleep: autoScalingRetryDelays.sleep } : {}),
          }
        );
        found.push(...(page.ScalableTargets ?? []));
        NextToken = page.NextToken;
        if (watch.isInterrupted()) throw watch.onInterrupted();
        throwIfDeadlineExpired();
      } while (NextToken !== undefined);
      return found;
    } catch (error) {
      if (isInterruptedWaitError(error)) throw error;
      rethrowIfDeadlineStopped(error);
      provider.logger.warn(
        maskSecrets(
          `Could not list the auto-scaling targets of ${physicalId} in ${region} ` +
            `(${describeAwsFailure(error).summary}). A target DynamoDB registered on a read ` +
            `capacity the template does not scale stays there.`
        )
      );
      // The next deploy must look again, and only a retried switch looks.
      const starts = [undefined, ...kept].map((name) => ({ name, units: startsOf(region, name) }));
      for (const { name, units } of starts) leaveUnlistedSwitch(region, name, units, maskSecrets);
      return [];
    }
  };
  const elsewhere = regionsOf(properties).filter(
    (region) => region !== currentRegion && args.liveRegions.has(region)
  );
  const settleRegion = async (region: string): Promise<void> => {
    for (const target of removed) await put(region, target, undefined);
    if (mode === 'on-demand') {
      await dropOwn(region, [...every('Read'), ...every('Write')].filter(remains));
      return;
    }
    if (mode === 'switched' || region !== currentRegion) {
      for (const target of writes) await put(region, target, target.settings);
    }
    if (mode !== 'switched') return;
    const reads = desired.filter(
      (target) => target.region === region && !target.dimension.endsWith(WRITE_DIMENSION)
    );
    for (const read of reads) await put(region, read, read.settings);
    await dropOwn(
      region,
      every('Read').filter(
        (read) =>
          remains(read) &&
          !reads.some((own) => sameTarget(own, read)) &&
          (indexesUsable || read.indexName === undefined)
      )
    );
  };
  try {
    const here = mode === 'switched' || mode === 'on-demand' || args.retry;
    // CloudFormation removes a hand-made target of a removed index in this region too.
    const byHand = here ? [] : removed.filter((target) => !declaredIn(currentRegion, target));
    for (const target of byHand) await put(currentRegion, target, undefined);
    for (const region of here ? [currentRegion, ...elsewhere] : elsewhere) {
      await settleRegion(region);
    }
  } finally {
    watch.dispose();
  }
  return [...left];
}

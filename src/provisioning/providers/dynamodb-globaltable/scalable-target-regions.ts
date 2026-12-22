import type { SecretMasker } from '../../../types/resource.js';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';
import { asRecord, collectAutoScalingTargets, type AutoScalingTargetSpec } from './capacity.js';
import { deepEqual } from './gsi-diff.js';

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

/** An on-demand replica holds no read capacity, so a switch must send the recorded ones again. */
export function withoutReplicaReads(properties: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(properties['Replicas'])) return properties;
  const strip = (entry: unknown): unknown => {
    const record = asRecord(entry);
    if (record === undefined) return entry;
    const { [READ]: _read, ...rest } = record;
    const indexes: unknown = rest['GlobalSecondaryIndexes'];
    if (Array.isArray(indexes)) rest['GlobalSecondaryIndexes'] = indexes.map(strip);
    return rest;
  };
  return { ...properties, Replicas: properties['Replicas'].map(strip) };
}

/**
 * - `switched`: DynamoDB registers its own target, up to 40000, on every dimension in every region.
 *   CloudFormation leaves the declared bounds, and no target on a fixed read.
 * - `changed` / `resend`: the changed (or all) write bounds, in the regions the update's own steps
 *   leave out.
 * - `on-demand`: no target may stay in those regions.
 * A removed index keeps none in any mode.
 */
export type RegionalTargetMode = 'switched' | 'changed' | 'resend' | 'on-demand';

/** Returns the property names whose write bounds a region did not take. */
export async function settleRegionalTargets(
  provider: DynamoDBGlobalTableProvider,
  mode: RegionalTargetMode,
  args: {
    physicalId: string;
    properties: Record<string, unknown>;
    previousProperties: Record<string, unknown>;
    currentRegion: string;
    /** Where AWS says a replica is: elsewhere the name may be an unrelated table's. */
    liveRegions: ReadonlySet<unknown>;
    maskSecrets: SecretMasker;
  }
): Promise<string[]> {
  const { physicalId, properties, previousProperties, currentRegion, maskSecrets } = args;
  const isWrite = (target: AutoScalingTargetSpec): boolean =>
    target.dimension.endsWith(WRITE_DIMENSION);
  const desired = collectAutoScalingTargets(properties, currentRegion);
  const previous = collectAutoScalingTargets(previousProperties, currentRegion);
  const left = new Set<string>();

  const put = async (
    region: string,
    target: Pick<AutoScalingTargetSpec, 'dimension' | 'indexName'>,
    settings: Record<string, unknown> | undefined
  ): Promise<void> => {
    const applied = await provider.applyAutoScalingDiff(
      physicalId,
      target.dimension,
      settings === undefined ? {} : undefined,
      settings,
      await provider.autoScalingClientForRegion(region, currentRegion),
      target.indexName,
      undefined,
      maskSecrets
    );
    if (settings !== undefined && applied === undefined && target.dimension.includes('Write')) {
      left.add(
        target.indexName === undefined
          ? 'WriteProvisionedThroughputSettings'
          : 'GlobalSecondaryIndexes'
      );
    }
  };

  const writes = desired.filter(
    (target) =>
      isWrite(target) && (mode !== 'changed' || !previous.some((known) => deepEqual(known, target)))
  );
  const indexNames = new Set(
    [previousProperties, properties]
      .flatMap((side) => records(side['GlobalSecondaryIndexes']))
      .map((index) => index['IndexName'])
      .filter((name): name is string => typeof name === 'string')
  );
  const every = (
    side: 'Read' | 'Write'
  ): Pick<AutoScalingTargetSpec, 'dimension' | 'indexName'>[] => [
    { dimension: `dynamodb:table:${side}CapacityUnits` },
    ...[...indexNames].map((indexName) => ({
      dimension: `dynamodb:index:${side}CapacityUnits` as const,
      indexName,
    })),
  ];
  const kept = new Set(records(properties['GlobalSecondaryIndexes']).map((i) => i['IndexName']));
  const removedWrites = every('Write').filter(
    ({ indexName }) => indexName !== undefined && !kept.has(indexName)
  );
  const elsewhere = regionsOf(properties).filter(
    (region) => region !== currentRegion && args.liveRegions.has(region)
  );
  for (const region of mode === 'switched' ? [currentRegion, ...elsewhere] : elsewhere) {
    if (mode === 'on-demand') {
      for (const target of [...every('Read'), ...every('Write')])
        await put(region, target, undefined);
      continue;
    }
    for (const target of removedWrites) await put(region, target, undefined);
    for (const target of writes) await put(region, target, target.settings);
    if (mode !== 'switched') continue;
    for (const read of every('Read')) {
      const declared = desired.find(
        (target) =>
          target.region === region &&
          target.dimension === read.dimension &&
          target.indexName === read.indexName
      );
      await put(region, read, declared?.settings);
    }
  }
  return [...left];
}

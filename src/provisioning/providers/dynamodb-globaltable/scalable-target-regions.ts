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
 * `switched`: DynamoDB registers a target of its own on every dimension of a replicated table.
 * `resend`: every write bound, not only a changed one.
 */
export type RegionalTargetMode = 'switched' | 'changed' | 'resend' | 'on-demand';

/** The write targets AWS needs before it takes a table's first replica. */
export function deployRegionWrites(
  properties: Record<string, unknown>,
  currentRegion: string,
  liveIndexNames: ReadonlySet<unknown>
): AutoScalingTargetSpec[] {
  return collectAutoScalingTargets(properties, currentRegion).filter(
    (target) =>
      target.dimension.endsWith(WRITE_DIMENSION) &&
      (target.indexName === undefined || liveIndexNames.has(target.indexName))
  );
}

/** Returns the property names whose bounds a region did not take. */
export async function settleRegionalTargets(
  provider: DynamoDBGlobalTableProvider,
  mode: RegionalTargetMode,
  args: {
    physicalId: string;
    properties: Record<string, unknown>;
    previousProperties: Record<string, unknown>;
    /** A retry's previous side is AWS's, which no longer names an index already deleted. */
    recordedIndexes: unknown;
    retry: boolean;
    currentRegion: string;
    /** Where AWS says a replica is: elsewhere the name may be an unrelated table's. */
    liveRegions: ReadonlySet<unknown>;
    maskSecrets: SecretMasker;
  }
): Promise<string[]> {
  const { physicalId, properties, previousProperties, currentRegion, maskSecrets } = args;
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
    if (settings === undefined || applied !== undefined) return;
    if (!target.dimension.endsWith(WRITE_DIMENSION)) left.add('Replicas');
    else if (target.indexName === undefined) left.add('WriteProvisionedThroughputSettings');
    else left.add('GlobalSecondaryIndexes');
  };

  const writes = desired.filter(
    (target) =>
      target.dimension.endsWith(WRITE_DIMENSION) &&
      (mode !== 'changed' || !previous.some((known) => deepEqual(known, target)))
  );
  const namesOf = (indexes: unknown): string[] =>
    records(indexes)
      .map((index) => index['IndexName'])
      .filter((name): name is string => typeof name === 'string');
  const declared = properties['GlobalSecondaryIndexes'];
  const kept = new Set(namesOf(declared));
  const indexNames = new Set([
    ...namesOf(previousProperties['GlobalSecondaryIndexes']),
    ...namesOf(args.recordedIndexes),
    ...kept,
  ]);
  const every = (
    side: 'Read' | 'Write'
  ): Pick<AutoScalingTargetSpec, 'dimension' | 'indexName'>[] => [
    { dimension: `dynamodb:table:${side}CapacityUnits` },
    ...[...indexNames].map((indexName) => ({
      dimension: `dynamodb:index:${side}CapacityUnits` as const,
      indexName,
    })),
  ];
  // The index phase leaves every index alone under an unusable list.
  const indexesUsable = declared === undefined || Array.isArray(declared);
  const removedWrites = every('Write').filter(
    ({ indexName }) => indexesUsable && indexName !== undefined && !kept.has(indexName)
  );
  const elsewhere = regionsOf(properties).filter(
    (region) => region !== currentRegion && args.liveRegions.has(region)
  );
  for (const region of mode === 'switched' || args.retry
    ? [currentRegion, ...elsewhere]
    : elsewhere) {
    if (mode === 'on-demand') {
      for (const target of [...every('Read'), ...every('Write')])
        await put(region, target, undefined);
      continue;
    }
    for (const target of removedWrites) await put(region, target, undefined);
    if (mode === 'switched' || region !== currentRegion) {
      for (const target of writes) await put(region, target, target.settings);
    }
    if (mode !== 'switched') continue;
    for (const read of every('Read')) {
      const own = desired.find(
        (target) =>
          target.region === region &&
          target.dimension === read.dimension &&
          target.indexName === read.indexName
      );
      await put(region, read, own?.settings);
    }
  }
  return [...left];
}

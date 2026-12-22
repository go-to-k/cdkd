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

/** The index phase leaves every index alone under an unusable list. */
function usableIndexList(properties: Record<string, unknown>): boolean {
  const declared = properties['GlobalSecondaryIndexes'];
  return declared === undefined || Array.isArray(declared);
}

/**
 * The write targets AWS needs before it takes a table's first replica. An index this update removes
 * is still live then; the table's bounds stand in until it goes.
 */
export function deployRegionWrites(
  properties: Record<string, unknown>,
  currentRegion: string,
  liveIndexNames: readonly string[]
): AutoScalingTargetSpec[] {
  const desired = collectAutoScalingTargets(properties, currentRegion).filter((target) =>
    target.dimension.endsWith(WRITE_DIMENSION)
  );
  const table = desired.find((target) => target.indexName === undefined);
  const declared = new Set(
    records(properties['GlobalSecondaryIndexes']).map((index) => index['IndexName'])
  );
  const removed = liveIndexNames.filter(
    (indexName) => usableIndexList(properties) && !declared.has(indexName)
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

/** Returns the property names whose bounds a region did not take. */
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
    /** Only then does DynamoDB register targets itself; else an undeclared one is the user's. */
    replicated: boolean;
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
    ...namesOf(args.recorded['GlobalSecondaryIndexes']),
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
  const indexesUsable = usableIndexList(properties);
  const removed = [...every('Read'), ...every('Write')].filter(
    ({ indexName }) => indexesUsable && indexName !== undefined && !kept.has(indexName)
  );
  const onDemandDrops = args.replicated
    ? [...every('Read'), ...every('Write')]
    : [...previous, ...collectAutoScalingTargets(args.recorded, currentRegion)];
  const elsewhere = regionsOf(properties).filter(
    (region) => region !== currentRegion && args.liveRegions.has(region)
  );
  for (const region of mode === 'switched' || args.retry
    ? [currentRegion, ...elsewhere]
    : elsewhere) {
    if (mode === 'on-demand') {
      for (const target of onDemandDrops) await put(region, target, undefined);
      continue;
    }
    for (const target of removed) await put(region, target, undefined);
    if (mode === 'switched' || region !== currentRegion) {
      for (const target of writes) await put(region, target, target.settings);
    }
    if (mode !== 'switched') continue;
    for (const read of every('Read')) {
      if (!indexesUsable && read.indexName !== undefined) continue;
      const own = desired.find(
        (target) =>
          target.region === region &&
          target.dimension === read.dimension &&
          target.indexName === read.indexName
      );
      if (own !== undefined || args.replicated) await put(region, read, own?.settings);
    }
  }
  return [...left];
}

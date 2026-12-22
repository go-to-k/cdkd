import type { TableDescription } from '@aws-sdk/client-dynamodb';
import { coerceCfnInteger } from '../../config-shape.js';
import { verboseAwareText } from '../../../utils/aws-failure-text.js';
import { INDEX_SETTLE_POLL_INTERVAL_MS } from '../../dynamodb-index-busy-delete.js';
import { DYNAMODB_DELETE_POLL_COST_MS } from '../dynamodb-delete-budget.js';
import type { MaskerFn } from '../../masked-retry-logger.js';
import {
  localReplicaEntry,
  TABLE_READ_PROVISIONED_KEY,
  TABLE_WRITE_PROVISIONED_KEY,
} from './replica-shape.js';
import {
  reportUnresolvedProvisionedCapacity,
  deriveWriteCapacityUnits,
  deriveReadCapacityUnits,
  type ThroughputDiagnostic,
  type CapacitySource,
} from './throughput.js';
import { deepEqual } from './gsi-diff.js';
import { liveBillingModeOf, staysProvisioned } from './billing-removal.js';

/**
 * GlobalTable write capacity is only ever auto-scaled; read capacity is per replica and may be
 * literal.
 */
export function derivePerCallProvisionedThroughput(
  properties: Record<string, unknown>,
  region: string,
  source: CapacitySource = 'min',
  diagnostics?: ThroughputDiagnostic[],
  maskSecrets: MaskerFn = (text) => text
): { ReadCapacityUnits: number; WriteCapacityUnits: number } {
  const rawReplicas = properties['Replicas'];
  const replicas = Array.isArray(rawReplicas) ? rawReplicas : [];
  const localReplica = replicas.find((r) => asRecord(r)?.['Region'] === region) as
    | Record<string, unknown>
    | undefined;
  // The table-level read block applies only with settings replication ENABLED; CloudFormation
  // refuses both blocks at once.
  // cfn-verdict: ddb-gt-table-level-read-capacity-needs-enabled (dated in scripts/cfn-verdicts.ts, #8006)
  const rawRead =
    localReplica?.['ReadProvisionedThroughputSettings'] ?? properties[TABLE_READ_PROVISIONED_KEY];
  const rawWrite = properties['WriteProvisionedThroughputSettings'];
  const read = deriveReadCapacityUnits(asRecord(rawRead), source);
  const write = deriveWriteCapacityUnits(asRecord(rawWrite), source);
  if (read === undefined) {
    reportUnresolvedProvisionedCapacity(
      rawRead,
      'Read',
      source,
      { appliedUnits: DEFAULT_CAPACITY_UNITS },
      diagnostics,
      {
        blockName:
          localReplica?.['ReadProvisionedThroughputSettings'] !== undefined
            ? 'Replicas[local].ReadProvisionedThroughputSettings'
            : TABLE_READ_PROVISIONED_KEY,
      },
      maskSecrets
    );
  }
  if (write === undefined) {
    reportUnresolvedProvisionedCapacity(
      rawWrite,
      'Write',
      source,
      { appliedUnits: DEFAULT_CAPACITY_UNITS },
      diagnostics,
      { blockName: 'WriteProvisionedThroughputSettings' },
      maskSecrets
    );
  }
  return {
    ReadCapacityUnits: read ?? DEFAULT_CAPACITY_UNITS,
    WriteCapacityUnits: write ?? DEFAULT_CAPACITY_UNITS,
  };
}

export function declaredCrossRegions(
  properties: Record<string, unknown>,
  region: string
): string[] {
  const replicas = properties['Replicas'];
  return (Array.isArray(replicas) ? replicas : [])
    .map((replica) => asRecord(replica)?.['Region'])
    .filter((name): name is string => typeof name === 'string' && name !== region);
}

export function writeSideScaled(bag: Record<string, unknown>): boolean {
  return (
    asRecord(bag[TABLE_WRITE_PROVISIONED_KEY])?.['WriteCapacityAutoScalingSettings'] !== undefined
  );
}

export function literalWriteSideMoves(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  region: string,
  live: TableDescription | undefined
): boolean {
  if (
    !staysProvisioned(properties, previousProperties, liveBillingModeOf(live)) ||
    writeSideScaled(properties)
  ) {
    return false;
  }
  if (writeSideScaled(previousProperties)) return true;
  if (live?.BillingModeSummary?.BillingMode === 'PAY_PER_REQUEST') return true;
  const change = readTableCapacityChange(properties, previousProperties, region, [], (t) => t);
  return (
    (change.write !== undefined &&
      change.write !== live?.ProvisionedThroughput?.WriteCapacityUnits) ||
    (change.read !== undefined && change.read !== live?.ProvisionedThroughput?.ReadCapacityUnits)
  );
}

/** An auto-scaled block yields nothing: the scaling policy owns that dimension. */
export function readTableCapacityChange(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  region: string,
  diagnostics: ThroughputDiagnostic[],
  maskSecrets: MaskerFn
): { read?: number; write?: number; readKeys: string[] } {
  const localBlockOf = (bag: Record<string, unknown>): unknown =>
    localReplicaEntry(bag, region)?.[TABLE_READ_PROVISIONED_KEY];
  const readBlockOf = (bag: Record<string, unknown>): unknown =>
    localBlockOf(bag) ?? bag[TABLE_READ_PROVISIONED_KEY];
  const literal = (
    block: unknown,
    previousBlock: unknown,
    side: 'Read' | 'Write',
    blockName: string
  ): number | undefined => {
    if (deepEqual(block, previousBlock)) return undefined;
    const settings = asRecord(block);
    if (settings?.[`${side}CapacityAutoScalingSettings`] !== undefined) return undefined;
    const units = coerceCfnInteger(settings?.[`${side}CapacityUnits`]);
    if (units === undefined) {
      reportUnresolvedProvisionedCapacity(
        block,
        side,
        'min',
        { suppressed: 'so cdkd sent no capacity for it and the old value stays on AWS' },
        diagnostics,
        { blockName },
        maskSecrets
      );
    }
    return units;
  };
  const read = literal(
    readBlockOf(properties),
    readBlockOf(previousProperties),
    'Read',
    localBlockOf(properties) !== undefined
      ? `Replicas[local].${TABLE_READ_PROVISIONED_KEY}`
      : TABLE_READ_PROVISIONED_KEY
  );
  const write = literal(
    properties[TABLE_WRITE_PROVISIONED_KEY],
    previousProperties[TABLE_WRITE_PROVISIONED_KEY],
    'Write',
    TABLE_WRITE_PROVISIONED_KEY
  );
  const declaredOnReplica =
    localBlockOf(properties) !== undefined || localBlockOf(previousProperties) !== undefined;
  const declaredOnTable =
    properties[TABLE_READ_PROVISIONED_KEY] !== undefined ||
    previousProperties[TABLE_READ_PROVISIONED_KEY] !== undefined;
  return {
    ...(read !== undefined && { read }),
    ...(write !== undefined && { write }),
    readKeys: [
      ...(declaredOnTable ? [TABLE_READ_PROVISIONED_KEY] : []),
      ...(declaredOnReplica ? ['Replicas'] : []),
    ],
  };
}

export const DEFAULT_CAPACITY_UNITS = 5;

export type DynamoDBScalableDimension =
  | 'dynamodb:table:WriteCapacityUnits'
  | 'dynamodb:table:ReadCapacityUnits'
  | 'dynamodb:index:WriteCapacityUnits'
  | 'dynamodb:index:ReadCapacityUnits';

const DYNAMODB_SCALABLE_DIMENSIONS: ReadonlySet<string> = new Set<DynamoDBScalableDimension>([
  'dynamodb:table:WriteCapacityUnits',
  'dynamodb:table:ReadCapacityUnits',
  'dynamodb:index:WriteCapacityUnits',
  'dynamodb:index:ReadCapacityUnits',
]);

export function isDynamoDBScalableDimension(value: unknown): value is DynamoDBScalableDimension {
  return typeof value === 'string' && DYNAMODB_SCALABLE_DIMENSIONS.has(value);
}

export interface AutoScalingTargetSpec {
  dimension: DynamoDBScalableDimension;
  indexName?: string;
  region: string;
  settings: Record<string, unknown>;
}

export function autoScalingTargetKey(spec: {
  dimension: DynamoDBScalableDimension;
  indexName?: string;
  region: string;
}): string {
  return `${spec.region}|${spec.dimension}|${spec.indexName ?? ''}`;
}

export function autoScalingResourceId(tableName: string, indexName?: string): string {
  return indexName ? `table/${tableName}/index/${indexName}` : `table/${tableName}`;
}

export const autoScalingRetryDelays: { sleep?: (ms: number) => Promise<void> } = {};

export const REPLICA_GONE_WAIT_ATTEMPTS = 600;

export const GLOBAL_TABLE_ACTIVE_WAIT_ATTEMPTS = 600;

export const VECTOR_INDEX_SETTLE_ATTEMPTS = 1800;

export const TABLE_GONE_WAIT_ATTEMPTS = 600;

export const replicaDeleteGoneWait = {
  maxWaitMs: TABLE_GONE_WAIT_ATTEMPTS * DYNAMODB_DELETE_POLL_COST_MS,
  pollIntervalMs: INDEX_SETTLE_POLL_INTERVAL_MS,
};

export const deleteTableRetryDelays: { sleep?: (ms: number) => Promise<void> } = {};

/** The API's per-page ceiling; over-asking risks a `ValidationException`. */
export const DESCRIBE_SCALABLE_TARGETS_BATCH = 50;

/**
 * Write targets live in the local region, read targets in each replica's. Skip a replica with no
 * `Region`; never default it.
 */
export function collectAutoScalingTargets(
  properties: Record<string, unknown>,
  localRegion: string
): AutoScalingTargetSpec[] {
  const specs: AutoScalingTargetSpec[] = [];

  const tableWrite = asRecord(
    asRecord(properties['WriteProvisionedThroughputSettings'])?.['WriteCapacityAutoScalingSettings']
  );
  if (tableWrite) {
    specs.push({
      dimension: 'dynamodb:table:WriteCapacityUnits',
      region: localRegion,
      settings: tableWrite,
    });
  }

  const cfnIndexes = properties['GlobalSecondaryIndexes'];
  if (Array.isArray(cfnIndexes)) {
    for (const entry of cfnIndexes) {
      const gsi = asRecord(entry);
      const indexName = gsi?.['IndexName'];
      if (!gsi || typeof indexName !== 'string') continue;
      const indexWrite = asRecord(
        asRecord(gsi['WriteProvisionedThroughputSettings'])?.['WriteCapacityAutoScalingSettings']
      );
      if (indexWrite) {
        specs.push({
          dimension: 'dynamodb:index:WriteCapacityUnits',
          indexName,
          region: localRegion,
          settings: indexWrite,
        });
      }
    }
  }

  const replicas = properties['Replicas'];
  if (Array.isArray(replicas)) {
    for (const replicaEntry of replicas) {
      const replica = asRecord(replicaEntry);
      const region = replica?.['Region'];
      if (!replica || typeof region !== 'string') continue;

      const replicaRead = asRecord(
        asRecord(replica['ReadProvisionedThroughputSettings'])?.['ReadCapacityAutoScalingSettings']
      );
      if (replicaRead) {
        specs.push({
          dimension: 'dynamodb:table:ReadCapacityUnits',
          region,
          settings: replicaRead,
        });
      }

      const replicaIndexes = replica['GlobalSecondaryIndexes'];
      if (!Array.isArray(replicaIndexes)) continue;
      for (const entry of replicaIndexes) {
        const replicaIndex = asRecord(entry);
        const indexName = replicaIndex?.['IndexName'];
        if (!replicaIndex || typeof indexName !== 'string') continue;
        const indexRead = asRecord(
          asRecord(replicaIndex['ReadProvisionedThroughputSettings'])?.[
            'ReadCapacityAutoScalingSettings'
          ]
        );
        if (indexRead) {
          specs.push({
            dimension: 'dynamodb:index:ReadCapacityUnits',
            indexName,
            region,
            settings: indexRead,
          });
        }
      }
    }
  }

  return specs;
}

/**
 * A same-named regional copy can stay DELETING for minutes after it leaves the source table's
 * `Replicas[]`.
 */
export const REPLICA_COPY_RELEASE_POLLS = 180;

export const REPLICA_COPY_RELEASE_POLL_MS = 5000;

/** DynamoDB refuses a second `DeletionProtectionEnabled` change within 15 s of the first. */
export const DELETION_PROTECTION_REFLIP_MS = 16_000;

/**
 * AWS allows 4 encryption changes per 24h, then one per 6h. The wraps withhold AWS's text, so
 * restate it.
 */
export function relayedEncryptionChangeLimit(withheldText: string): string {
  return /Encryption mode changes are limited/i.test(withheldText)
    ? ' AWS limits a table to 4 encryption changes in 24 hours, then one every 6 hours; ' +
        verboseAwareText(
          'retry the change later (--verbose shows when AWS allows the next one).',
          'retry the change later (the debug output shows when AWS allows the next one).'
        )
    : '';
}

export const KINESIS_DISABLE_UNSETTLED: ReadonlySet<string> = new Set([
  'ACTIVE',
  'ENABLING',
  'UPDATING',
  'DISABLING',
]);

export const REPLICA_PROTECTION_SETTLE_POLLS = 60;

export const REPLICA_PROTECTION_SETTLE_POLL_MS = 5000;

export const SETTLING_RETRY_ATTEMPTS = 8;

export const SETTLING_RETRY_INITIAL_MS = 2000;

export const REPLICA_COPY_RELEASE_ATTEMPTS = 3;

/** Match on the message: the class is a generic `ValidationException`. */
export function isReplicaCopyExistsRefusal(error: unknown): boolean {
  return (
    error instanceof Error && /one or more replicas already existed as tables/i.test(error.message)
  );
}

/**
 * Copy-on-write: the caller's bag is `previousState.properties`. Pass non-object entries
 * (unresolved intrinsics) through as-is.
 */
export function withdrawReplicaIndexBlocks(replicas: unknown): {
  replicas: unknown;
  changed: boolean;
  withdrawnRegions: string[];
} {
  if (!Array.isArray(replicas)) return { replicas, changed: false, withdrawnRegions: [] };
  let changed = false;
  const withdrawnRegions: string[] = [];
  const out = replicas.map((entry) => {
    const replica = asRecord(entry);
    if (!replica || !Object.prototype.hasOwnProperty.call(replica, 'GlobalSecondaryIndexes')) {
      return entry;
    }
    changed = true;
    const block = replica['GlobalSecondaryIndexes'];
    const region = replica['Region'];
    if (Array.isArray(block) && block.length > 0 && typeof region === 'string') {
      withdrawnRegions.push(region);
    }
    const copy = { ...replica };
    delete copy['GlobalSecondaryIndexes'];
    return copy;
  });
  return { replicas: changed ? out : replicas, changed, withdrawnRegions };
}

export const STREAM_SPECIFICATION_KEY = 'StreamSpecification';

/**
 * `create()`, `update()` and `canonicalizeDesiredProperties` must all use this predicate, or an
 * unchanged template redeploys forever.
 */
export function replicationImpliedStreamSpecification(
  properties: Record<string, unknown>
): { StreamViewType: 'NEW_AND_OLD_IMAGES' } | undefined {
  if (properties[STREAM_SPECIFICATION_KEY] !== undefined) return undefined;
  // Any `MultiRegionConsistency` must stop the fold: the SDK route strips the key from diff bags,
  // Cloud Control does not.
  if (properties['MultiRegionConsistency'] !== undefined) return undefined;
  const replicas = properties['Replicas'];
  if (!Array.isArray(replicas) || replicas.length <= 1) return undefined;
  return { StreamViewType: 'NEW_AND_OLD_IMAGES' };
}

export function collectDesiredKeyAttributeNames(
  properties: Record<string, unknown>,
  options?: { indexListKeys?: readonly ('GlobalSecondaryIndexes' | 'LocalSecondaryIndexes')[] }
): Set<string> {
  const names = new Set<string>();
  const addKeySchema = (value: unknown): void => {
    if (!Array.isArray(value)) return;
    for (const element of value) {
      const name = asRecord(element)?.['AttributeName'];
      if (typeof name === 'string') names.add(name);
    }
  };
  addKeySchema(properties['KeySchema']);
  const indexListKeys = options?.indexListKeys ?? [
    'GlobalSecondaryIndexes',
    'LocalSecondaryIndexes',
  ];
  for (const indexListKey of indexListKeys) {
    const indexes = properties[indexListKey];
    if (!Array.isArray(indexes)) continue;
    for (const index of indexes) {
      addKeySchema(asRecord(index)?.['KeySchema']);
    }
  }
  const vectorIndexes = properties['VectorIndexes'];
  if (Array.isArray(vectorIndexes)) {
    for (const index of vectorIndexes) addKeySchema(asRecord(index)?.['SearchSchema']);
  }
  return names;
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

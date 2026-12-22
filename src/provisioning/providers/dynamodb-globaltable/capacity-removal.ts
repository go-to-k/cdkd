import { asRecord } from './capacity.js';
import {
  staysProvisioned,
  writeSettingsRemovalRefusal,
  type BillingMode,
} from './billing-removal.js';

/**
 * While the table stays PROVISIONED, CloudFormation refuses removing a capacity; every
 * `*ProvisionedThroughputSettings` struct needs a row here.
 * cfn-verdict: ddb-gt-capacity-removal (dated in scripts/cfn-verdicts.ts, #8006)
 */
export const CAPACITY_REMOVAL_STRUCTS = {
  ReadProvisionedThroughputSettings: 'read',
  WriteProvisionedThroughputSettings: 'write',
  'GlobalSecondaryIndexes[].ReadProvisionedThroughputSettings': 'read',
  'GlobalSecondaryIndexes[].WriteProvisionedThroughputSettings': 'write',
  'Replicas[].ReadProvisionedThroughputSettings': 'read',
  'Replicas[].GlobalSecondaryIndexes[].ReadProvisionedThroughputSettings': 'read',
} as const satisfies Record<string, 'read' | 'write'>;

const READ = 'ReadProvisionedThroughputSettings';
const WRITE = 'WriteProvisionedThroughputSettings';
const READ_TAIL =
  `CloudFormation refuses it ("You must specify ReadCapacityUnits or ` +
  `ReadCapacityAutoScalingSettings for each global table replica and each of its GSIs when ` +
  `BillingMode is Provisioned")`;

/**
 * An empty block declares no read capacity; CloudFormation fails it like a removed one.
 * cfn-verdict: ddb-gt-capacity-removal (dated in scripts/cfn-verdicts.ts, #8006)
 */
export function declaresReadCapacity(block: unknown): boolean {
  const record = asRecord(block);
  return (
    record !== undefined &&
    (record['ReadCapacityUnits'] != null || record['ReadCapacityAutoScalingSettings'] != null)
  );
}

function declaresWriteSide(block: unknown): boolean {
  const record = asRecord(block);
  return (
    record !== undefined &&
    (record['WriteCapacityAutoScalingSettings'] != null || record['WriteCapacityUnits'] != null)
  );
}

function listOf(value: unknown): Record<string, unknown>[] {
  return (Array.isArray(value) ? value : [])
    .map((entry: unknown) => asRecord(entry))
    .filter((entry): entry is Record<string, unknown> => entry !== undefined);
}

function byKey(value: unknown, key: string): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  for (const entry of listOf(value)) {
    const name = entry[key];
    if (typeof name === 'string') out.set(name, entry);
  }
  return out;
}

function replicaIndexRead(replica: Record<string, unknown> | undefined, index: string): unknown {
  return byKey(replica?.['GlobalSecondaryIndexes'], 'IndexName').get(index)?.[READ];
}

function tableReadRefusal(
  properties: Record<string, unknown>,
  previous: Record<string, unknown>
): string | undefined {
  const desired = properties[READ];
  if (
    previous[READ] != null &&
    desired == null &&
    !listOf(properties['Replicas']).some((replica) => replica[READ] != null)
  ) {
    // cfn-verdict: ddb-gt-capacity-removal (dated in scripts/cfn-verdicts.ts, #8006)
    return (
      `${READ} cannot be removed from a PROVISIONED table with no replica ` +
      `declaring its own, as CloudFormation refuses it; keep it, declare it on the replica, or ` +
      `set BillingMode to PAY_PER_REQUEST`
    );
  }
  if (
    asRecord(desired) !== undefined &&
    !declaresReadCapacity(desired) &&
    declaresReadCapacity(previous[READ])
  ) {
    return (
      `${READ} no longer declares a read capacity on a table that stays PROVISIONED, and ` +
      `${READ_TAIL} even when every replica declares its own; keep its ReadCapacityUnits, ` +
      `remove the whole block, or set BillingMode to PAY_PER_REQUEST`
    );
  }
  return undefined;
}

function indexWriteRefusal(
  properties: Record<string, unknown>,
  previous: Record<string, unknown>
): string | undefined {
  const before = byKey(previous['GlobalSecondaryIndexes'], 'IndexName');
  const dropped = [...byKey(properties['GlobalSecondaryIndexes'], 'IndexName')]
    .filter(
      ([name, index]) =>
        declaresWriteSide(before.get(name)?.[WRITE]) && !declaresWriteSide(index[WRITE])
    )
    .map(([name]) => name);
  if (dropped.length === 0) return undefined;
  // cfn-verdict: ddb-gt-capacity-removal (dated in scripts/cfn-verdicts.ts, #8006)
  return (
    `GlobalSecondaryIndexes ${dropped.join(', ')}: ${WRITE} cannot be removed from an index of a ` +
    `table that stays PROVISIONED, as CloudFormation refuses it ("You must specify write ` +
    `AutoScale settings for the global table and each of its GSIs when BillingMode is ` +
    `Provisioned"); keep ${WRITE}.WriteCapacityAutoScalingSettings, or set BillingMode to ` +
    `PAY_PER_REQUEST`
  );
}

function indexReadRefusal(
  properties: Record<string, unknown>,
  previous: Record<string, unknown>
): string | undefined {
  const before = byKey(previous['GlobalSecondaryIndexes'], 'IndexName');
  const replicas = listOf(properties['Replicas']);
  const dropped = [...byKey(properties['GlobalSecondaryIndexes'], 'IndexName')]
    .filter(([name, index]) => {
      if (!declaresReadCapacity(before.get(name)?.[READ])) return false;
      const desired = index[READ];
      if (desired == null) {
        return replicas.some((replica) => !declaresReadCapacity(replicaIndexRead(replica, name)));
      }
      return !declaresReadCapacity(desired);
    })
    .map(([name]) => name);
  if (dropped.length === 0) return undefined;
  return (
    `GlobalSecondaryIndexes ${dropped.join(', ')}: ${READ} no longer declares a read capacity ` +
    `for every replica of the index on a table that stays PROVISIONED, and ${READ_TAIL}; keep ` +
    `its ReadCapacityUnits, or set BillingMode to PAY_PER_REQUEST`
  );
}

/**
 * The index-level read block covers only the deploy-region replica. With no `currentRegion` it may
 * cover any; `update()` asks again with the region.
 */
function replicaIndexReadRefusal(
  properties: Record<string, unknown>,
  previous: Record<string, unknown>,
  currentRegion: string | undefined
): string | undefined {
  const indexes = byKey(properties['GlobalSecondaryIndexes'], 'IndexName');
  const before = byKey(previous['Replicas'], 'Region');
  const dropped: string[] = [];
  for (const [region, replica] of byKey(properties['Replicas'], 'Region')) {
    for (const [name, prevEntry] of byKey(
      before.get(region)?.['GlobalSecondaryIndexes'],
      'IndexName'
    )) {
      const index = indexes.get(name);
      if (
        index !== undefined &&
        declaresReadCapacity(prevEntry[READ]) &&
        !declaresReadCapacity(replicaIndexRead(replica, name)) &&
        !(
          declaresReadCapacity(index[READ]) &&
          (currentRegion === undefined || region === currentRegion)
        )
      ) {
        dropped.push(`${region}/${name}`);
      }
    }
  }
  if (dropped.length === 0) return undefined;
  return (
    `Replicas[].GlobalSecondaryIndexes ${dropped.join(', ')}: ${READ} no longer declares a read ` +
    `capacity and no index-level read reaches that replica, on a table that stays ` +
    `PROVISIONED; ${READ_TAIL}. Keep the replica index's ReadCapacityUnits or ` +
    `ReadCapacityAutoScalingSettings, or set BillingMode to PAY_PER_REQUEST`
  );
}

/** cfn-verdict: ddb-gt-capacity-removal (dated in scripts/cfn-verdicts.ts, #8006) */
function replicaReadRefusal(
  properties: Record<string, unknown>,
  previous: Record<string, unknown>,
  currentRegion: string
): string | undefined {
  const topLevelCovers = declaresReadCapacity(properties[READ]);
  const before = byKey(previous['Replicas'], 'Region');
  const dropped = [...byKey(properties['Replicas'], 'Region')]
    .filter(
      ([region, replica]) =>
        !declaresReadCapacity(replica[READ]) &&
        !(topLevelCovers && region === currentRegion) &&
        declaresReadCapacity(before.get(region)?.[READ])
    )
    .map(([region]) => region);
  if (dropped.length === 0) return undefined;
  return (
    `Replicas ${dropped.join(', ')}: ReadProvisionedThroughputSettings no longer declares a read capacity, but every ` +
    `replica of a PROVISIONED table must declare its read capacity (CloudFormation fails the ` +
    `same update). Keep the replica's ReadCapacityUnits or ReadCapacityAutoScalingSettings`
  );
}

export function capacityRemovalRefusal(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown> | undefined,
  live?: BillingMode,
  currentRegion?: string
): string | undefined {
  if (previousProperties === undefined) return undefined;
  if (!staysProvisioned(properties, previousProperties, live)) return undefined;
  const tableLevel =
    tableReadRefusal(properties, previousProperties) ??
    writeSettingsRemovalRefusal(properties, previousProperties, live);
  if (tableLevel !== undefined) return tableLevel;
  if (previousProperties['BillingMode'] === 'PAY_PER_REQUEST') return undefined;
  return (
    indexWriteRefusal(properties, previousProperties) ??
    indexReadRefusal(properties, previousProperties) ??
    (currentRegion === undefined
      ? undefined
      : replicaReadRefusal(properties, previousProperties, currentRegion)) ??
    replicaIndexReadRefusal(properties, previousProperties, currentRegion)
  );
}

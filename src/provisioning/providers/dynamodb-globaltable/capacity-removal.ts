import { asRecord } from './capacity.js';
import {
  staysProvisioned,
  writeSettingsRemovalRefusal,
  type BillingMode,
} from './billing-removal.js';

/**
 * go-to-k/cdkd#7872: every capacity struct of an `AWS::DynamoDB::GlobalTable`
 * whose removal CloudFormation refuses while the table stays PROVISIONED, and
 * the one pre-AWS check that refuses it. CloudFormation fails the update with
 * "You must specify ReadCapacityUnits or ReadCapacityAutoScalingSettings for
 * each global table replica and each of its GSIs when BillingMode is
 * Provisioned" (read) or "You must specify write AutoScale settings for the
 * global table and each of its GSIs when BillingMode is Provisioned" (write),
 * and keeps the live capacity. cdkd used to apply the reduced template:
 * DynamoDB has no unset for a capacity, so a removed one either stayed or was
 * replaced by cdkd's `DEFAULT_CAPACITY_UNITS` (5), and a removed index write
 * auto-scaling was deregistered.
 *
 * Keyed by the schema fixture's spelling (`propertyShapes` of
 * tests/fixtures/cfn-schemas/AWS-DynamoDB-GlobalTable.json); the unit suite
 * pins that every `*ProvisionedThroughputSettings` struct there has a row, so
 * a new capacity struct cannot fall through.
 *
 * Only a removal on the template path is refused: a create has no recorded
 * side, a switch to `PAY_PER_REQUEST` is not a PROVISIONED table (the
 * CloudFormation messages are conditional on it), and a state-borne bag (a
 * rollback revert, `drift --revert`) has no template to fix.
 *
 * cfn-verdict: ddb-gt-capacity-removal (dated in scripts/cfn-verdicts.ts, #8006)
 */
export const CAPACITY_REMOVAL_STRUCTS = {
  /** go-to-k/cdkd#2762 (block removed, no replica declaring its own) + #7872 (`{}`, measured 2026-12-08). */
  ReadProvisionedThroughputSettings: 'read',
  /** go-to-k/cdkd#7538. */
  WriteProvisionedThroughputSettings: 'write',
  /** go-to-k/cdkd#7872 (`{}` refused even with every replica index declaring its own, measured 2026-12-08). */
  'GlobalSecondaryIndexes[].ReadProvisionedThroughputSettings': 'read',
  /** go-to-k/cdkd#7872 (`{}`, measured 2026-12-08). */
  'GlobalSecondaryIndexes[].WriteProvisionedThroughputSettings': 'write',
  /** go-to-k/cdkd#7749. */
  'Replicas[].ReadProvisionedThroughputSettings': 'read',
  /** go-to-k/cdkd#7872 (`{}` with no index-level read, measured 2026-12-08). */
  'Replicas[].GlobalSecondaryIndexes[].ReadProvisionedThroughputSettings': 'read',
} as const satisfies Record<string, 'read' | 'write'>;

const READ = 'ReadProvisionedThroughputSettings';
const WRITE = 'WriteProvisionedThroughputSettings';
const READ_TAIL =
  `CloudFormation refuses it ("You must specify ReadCapacityUnits or ` +
  `ReadCapacityAutoScalingSettings for each global table replica and each of its GSIs when ` +
  `BillingMode is Provisioned")`;

/**
 * Whether a `ReadProvisionedThroughputSettings` block declares a read
 * capacity: `ReadCapacityUnits` or `ReadCapacityAutoScalingSettings`. An empty
 * block declares none, and CloudFormation fails it like a removed one
 * (measured 2026-12-05, go-to-k/cdkd#7749; 2026-12-08, go-to-k/cdkd#7872).
 *
 * cfn-verdict: ddb-gt-capacity-removal (dated in scripts/cfn-verdicts.ts, #8006)
 */
export function declaresReadCapacity(block: unknown): boolean {
  const record = asRecord(block);
  return (
    record !== undefined &&
    (record['ReadCapacityUnits'] != null || record['ReadCapacityAutoScalingSettings'] != null)
  );
}

/** Whether an index write block declares auto-scaling or a literal `WriteCapacityUnits` (cdkd's extension, as at the table level). */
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

/** The table-level read block: removed with no replica declaring its own (#2762), or left declaring none (#7872). */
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

/** `GlobalSecondaryIndexes[].WriteProvisionedThroughputSettings` left without its auto-scaling (#7872). */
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

/**
 * `GlobalSecondaryIndexes[].ReadProvisionedThroughputSettings`: left declaring
 * none (refused even with every replica index declaring its own, measured), or
 * removed while some replica's entry for the index declares none (#7872).
 */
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
 * `Replicas[].GlobalSecondaryIndexes[].ReadProvisionedThroughputSettings`
 * removed or left declaring none while the index-level block declares none
 * either (#7872). An index the template drops is not a removal of its capacity.
 * The index-level block reaches only the deploy-region index (`gsi.ts` falls
 * back to it there; a cross-region override is built from the replica's entry
 * alone), so with the deploy region known it covers that replica only, as the
 * table-level read does for {@link replicaReadRefusal}. The region-free
 * pre-flight lets it cover any replica; `update()` asks again with the region.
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

/**
 * The refusal for a replica whose `ReadProvisionedThroughputSettings` the
 * template removed while the table stays PROVISIONED, or `undefined`
 * (go-to-k/cdkd#7749). CloudFormation fails the update for the deploy-region
 * replica and a cross-region one alike (measured 2026-12-05), and DynamoDB has
 * no call that drops a replica's capacity: cdkd used to send nothing, keep the
 * old capacity and record the removal. A replica the top-level read block
 * still covers (the legacy fallback, deploy region only) has lost nothing.
 * Needs the deploy region, so the region-free pre-flight skips it.
 *
 * cfn-verdict: ddb-gt-capacity-removal (dated in scripts/cfn-verdicts.ts, #8006)
 */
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

/**
 * The first capacity removal of {@link CAPACITY_REMOVAL_STRUCTS} CloudFormation
 * refuses, or `undefined`. `live` is the mode `DescribeTable` reports, for a
 * table whose record and template both declare none; the pre-flight passes
 * none (and no region), and `update()` asks again once it has read the table.
 */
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
  // A switch from on-demand is not a removal from a PROVISIONED table.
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

import { asRecord } from './capacity.js';
import { declaresNoWriteSide, type BillingMode } from './billing-removal.js';
import { declaresReadCapacity } from './capacity-removal.js';
import { deepEqual } from './gsi-diff.js';

const READ = 'ReadProvisionedThroughputSettings';
const WRITE = 'WriteProvisionedThroughputSettings';
const DEFAULTED = `no BillingMode is declared, which means PROVISIONED (CloudFormation's default)`;
const REMEDY = `Declare that capacity, or declare BillingMode: PAY_PER_REQUEST for an on-demand table`;

function entries(value: unknown): Record<string, unknown>[] {
  return (Array.isArray(value) ? value : [])
    .map((entry: unknown) => asRecord(entry))
    .filter((entry): entry is Record<string, unknown> => entry !== undefined);
}

function named(list: unknown, key: string, name: unknown): Record<string, unknown> | undefined {
  return entries(list).find((entry) => entry[key] === name);
}

/** An unresolved or malformed block is declared; the throughput diagnostics name it. */
function lacksRead(block: unknown): boolean {
  return block == null || (asRecord(block) !== undefined && !declaresReadCapacity(block));
}

function onDemandCeilings(properties: Record<string, unknown>): Map<string, unknown> {
  const out = new Map<string, unknown>();
  const take = (path: string, owner: Record<string, unknown>): void => {
    for (const key of ['ReadOnDemandThroughputSettings', 'WriteOnDemandThroughputSettings']) {
      if (owner[key] != null) out.set(`${path}${key}`, owner[key]);
    }
  };
  take('', properties);
  for (const index of entries(properties['GlobalSecondaryIndexes'])) {
    take(`GlobalSecondaryIndexes ${String(index['IndexName'])} `, index);
  }
  for (const replica of entries(properties['Replicas'])) {
    const region = `Replicas ${String(replica['Region'])} `;
    take(region, replica);
    for (const index of entries(replica['GlobalSecondaryIndexes'])) {
      take(`${region}GlobalSecondaryIndexes ${String(index['IndexName'])} `, index);
    }
  }
  return out;
}

function missingCapacity(
  properties: Record<string, unknown>,
  currentRegion: string | undefined
): string[] {
  const missing: string[] = [];
  if (declaresNoWriteSide(properties)) missing.push(`${WRITE}.WriteCapacityAutoScalingSettings`);
  const indexes = entries(properties['GlobalSecondaryIndexes']);
  for (const index of indexes) {
    if (declaresNoWriteSide(index) && index['ProvisionedThroughput'] == null) {
      missing.push(
        `GlobalSecondaryIndexes ${String(index['IndexName'])} ${WRITE}.WriteCapacityAutoScalingSettings`
      );
    }
  }
  for (const replica of entries(properties['Replicas'])) {
    const region = String(replica['Region']);
    const sharedReaches = currentRegion === undefined || region === currentRegion;
    if (lacksRead(replica[READ]) && !(sharedReaches && !lacksRead(properties[READ]))) {
      missing.push(`Replicas ${region} ${READ}`);
    }
    for (const index of indexes) {
      const own = named(replica['GlobalSecondaryIndexes'], 'IndexName', index['IndexName']);
      const shared = !lacksRead(index[READ]) || index['ProvisionedThroughput'] != null;
      if (lacksRead(own?.[READ]) && !(sharedReaches && shared)) {
        missing.push(
          `Replicas ${region} GlobalSecondaryIndexes ${String(index['IndexName'])} ${READ}`
        );
      }
    }
  }
  return missing;
}

/**
 * A template without `BillingMode` is PROVISIONED, and CloudFormation refuses one that leaves the
 * table, an index or a replica without the capacity that mode needs, or that sets an on-demand
 * ceiling. A table-level or index-level read reaches the deploy-region replica only; with no
 * `currentRegion` it may cover any, and the caller asks again with the region.
 * Gaps and unchanged ceilings `known` already has are left out: its table exists.
 */
export function undeclaredBillingCapacityRefusal(
  properties: Record<string, unknown>,
  currentRegion?: string,
  known?: Record<string, unknown>
): string | undefined {
  if (properties['BillingMode'] !== undefined) return undefined;
  const knownMissing = known === undefined ? [] : missingCapacity(known, currentRegion);
  const missing = missingCapacity(properties, currentRegion).filter(
    (gap) => !knownMissing.includes(gap)
  );
  const knownCeilings = known === undefined ? undefined : onDemandCeilings(known);
  const ceilings = [...onDemandCeilings(properties)]
    .filter(([path, block]) => !deepEqual(block, knownCeilings?.get(path)))
    .map(([path]) => path);
  // cfn-verdict: ddb-gt-undeclared-mode-capacity (dated in scripts/cfn-verdicts.ts, #8006)
  if (missing.length > 0) {
    return (
      `${DEFAULTED}, and a PROVISIONED table needs ${missing.join(', ')}, which the template does ` +
      `not declare; CloudFormation refuses it too. ${REMEDY}`
    );
  }
  if (ceilings.length === 0) return undefined;
  return (
    `${DEFAULTED}, and a PROVISIONED table takes no ${ceilings.join(', ')}; CloudFormation refuses ` +
    `it too. Remove it, or declare BillingMode: PAY_PER_REQUEST for an on-demand table`
  );
}

/** Only the members a PROVISIONED table uses, keyed by index and region. */
function provisionedCapacityOf(properties: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const take = (path: string, owner: Record<string, unknown>): void => {
    for (const key of [READ, WRITE, 'ProvisionedThroughput']) {
      if (owner[key] != null) out[`${path}/${key}`] = owner[key];
    }
  };
  take('', properties);
  for (const index of entries(properties['GlobalSecondaryIndexes'])) {
    take(`index:${String(index['IndexName'])}`, index);
  }
  for (const replica of entries(properties['Replicas'])) {
    const region = `region:${String(replica['Region'])}`;
    take(region, replica);
    for (const index of entries(replica['GlobalSecondaryIndexes'])) {
      take(`${region}/index:${String(index['IndexName'])}`, index);
    }
  }
  return out;
}

export type UndeclaredOnDemandCapacity = { changed: boolean; message: string };

/**
 * An older cdkd created a table with no `BillingMode` on demand whatever capacity it declared, and
 * an update keeps the live mode. An unchanged or removed capacity is reported; an added or changed
 * one cannot apply.
 */
export function undeclaredOnDemandCapacity(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  newBilling: BillingMode
): UndeclaredOnDemandCapacity | undefined {
  if (properties['BillingMode'] !== undefined || newBilling !== 'PAY_PER_REQUEST') return undefined;
  const desired = provisionedCapacityOf(properties);
  if (Object.keys(desired).length === 0) return undefined;
  const previous = provisionedCapacityOf(previousProperties);
  return {
    changed: Object.entries(desired).some(([path, block]) => !deepEqual(block, previous[path])),
    message:
      `the template declares provisioned capacity but no BillingMode, and the live table is ` +
      `PAY_PER_REQUEST, so that capacity is not in effect. This update keeps the live mode. ` +
      `Declare BillingMode: PROVISIONED to switch it and apply ` +
      `the capacity, or BillingMode: PAY_PER_REQUEST to keep it on demand`,
  };
}

/**
 * An on-demand table holds no replica read capacity, so a switch to PROVISIONED sends a replica's
 * even where the record already declares it. The deploy region's goes with the switch itself.
 */
export function withoutReplicaCapacity(
  properties: Record<string, unknown>,
  currentRegion: string
): Record<string, unknown> {
  if (!Array.isArray(properties['Replicas'])) return properties;
  return {
    ...properties,
    Replicas: properties['Replicas'].map((entry: unknown): unknown => {
      const replica = asRecord(entry);
      if (replica === undefined || replica['Region'] === currentRegion) return entry;
      const { [READ]: _read, ...rest } = replica;
      const indexes: unknown = rest['GlobalSecondaryIndexes'];
      if (!Array.isArray(indexes)) return rest;
      return {
        ...rest,
        GlobalSecondaryIndexes: indexes.map((index: unknown): unknown => {
          const record = asRecord(index);
          if (record === undefined) return index;
          const { [READ]: _indexRead, ...bare } = record;
          return bare;
        }),
      };
    }),
  };
}

/**
 * Whether PROVISIONED takes this record. Which region is the deploy's is not known here, so any one
 * replica may be the one a table-level or index-level read reaches.
 */
export function provisionedTakesRecord(properties: Record<string, unknown>): boolean {
  const record = { ...properties, BillingMode: undefined };
  const regions = entries(properties['Replicas']).map((replica) => String(replica['Region']));
  return (regions.length === 0 ? [undefined] : regions).some(
    (region) => undeclaredBillingCapacityRefusal(record, region) === undefined
  );
}

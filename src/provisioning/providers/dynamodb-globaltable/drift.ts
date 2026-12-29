import { coerceCfnBoolean } from '../../config-shape.js';
import { coerceWarmThroughput } from '../../dynamodb-warm-throughput.js';
import { canonicalizePre5381ReplicaBaseline } from '../../dynamodb-replica-settings.js';
import { DRIFT_STRIPPED_INDEX_MEMBERS } from './projection.js';
import { completeCapacityBaseline } from './capacity-baseline.js';
import { completeDeclaredReplicaMembers } from './replica-declared-members.js';
import { alignReplicaIndexInsights } from './replica-index-insights.js';
import { alignReplicaReadLimits, withoutBareReplicaIndexes } from './replica-read-limits.js';
import {
  canonicalizeStaleIndexList,
  desiredIndexEntriesByName,
} from '../dynamodb-table/indexes.js';
import { isPlainCapacityBlock } from '../dynamodb-table/table-helpers.js';
import { sentWarmThroughputMembers } from '../dynamodb-table/warm-throughput.js';
import {
  completeReplicaDefaults,
  completeAwsManagedReplicaKeys,
  completeLegacyLocalReplica,
  TABLE_READ_ON_DEMAND_KEY,
  TABLE_READ_PROVISIONED_KEY,
} from './replica-shape.js';
import { healedResetSentinels } from '../dynamodb-table/capacity.js';
import {
  STREAM_SPECIFICATION_KEY,
  replicationImpliedStreamSpecification,
  asRecord,
} from './capacity.js';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';
import { driftLookupsBarred } from '../../drift-lookup-scope.js';

const GLOBAL_TABLE_SEED_CAPACITY_PATHS: readonly string[] = [
  'WriteProvisionedThroughputSettings.WriteCapacityAutoScalingSettings.SeedCapacity',
  'GlobalSecondaryIndexes.*.WriteProvisionedThroughputSettings.WriteCapacityAutoScalingSettings.SeedCapacity',
  'Replicas.*.ReadProvisionedThroughputSettings.ReadCapacityAutoScalingSettings.SeedCapacity',
  'Replicas.*.GlobalSecondaryIndexes.*.ReadProvisionedThroughputSettings.ReadCapacityAutoScalingSettings.SeedCapacity',
];

export function getDriftUnknownPaths(
  this: DynamoDBGlobalTableProvider,
  _resourceType: string,
  properties?: Record<string, unknown>
): string[] {
  // SeedCapacity is write-only: no read returns it.
  const paths = ['TableType', ...GLOBAL_TABLE_SEED_CAPACITY_PATHS];
  // An absent or empty bag means nothing was recorded, not that keys are absent: compare by
  // default.
  if (properties === undefined || Object.keys(properties).length === 0) return paths;
  const mode = properties['BillingMode'];
  // With no mode, a declared block is in effect: cdkd creates that table PROVISIONED.
  if (
    mode === undefined ? properties[TABLE_READ_PROVISIONED_KEY] == null : mode !== 'PROVISIONED'
  ) {
    paths.push(TABLE_READ_PROVISIONED_KEY);
  }
  if (!coerceWarmThroughput(properties['WarmThroughput']).spec) paths.push('WarmThroughput');
  return paths;
}

/**
 * Only true sets belong here: KeySchema is order-significant, so sorting it would hide a real key
 * change.
 */
export function getDriftUnorderedPaths(
  this: DynamoDBGlobalTableProvider,
  _resourceType: string
): string[] {
  return [
    'AttributeDefinitions',
    'Replicas[]',
    'VectorIndexes',
    'GlobalSecondaryIndexes.Projection.NonKeyAttributes',
    'LocalSecondaryIndexes.Projection.NonKeyAttributes',
  ];
}

/** Old records hold raw SDK descriptions of the local indexes, counters included. */
export function canonicalizeDriftProperties(
  this: DynamoDBGlobalTableProvider,
  resourceType: string,
  properties: Record<string, unknown>
): Record<string, unknown> {
  if (resourceType !== 'AWS::DynamoDB::GlobalTable') return properties;
  const recorded = properties['LocalSecondaryIndexes'];
  const indexes = canonicalizeStaleIndexList(recorded);
  return indexes === recorded ? properties : { ...properties, LocalSecondaryIndexes: indexes };
}

/**
 * DescribeTable reports WarmThroughput on every index, declared or not; strip it unless the
 * template declares it.
 */
export function canonicalizeIndexWarmThroughput(
  bag: Record<string, unknown>,
  properties?: Record<string, unknown>
): Record<string, unknown> {
  let result = bag;
  for (const { listKey, member } of DRIFT_STRIPPED_INDEX_MEMBERS) {
    const list = result[listKey];
    if (!Array.isArray(list)) continue;
    const declared =
      properties === undefined ? undefined : desiredIndexEntriesByName(properties[listKey]);
    let changed = false;
    const canonical = list.map((element) => {
      const entry = asRecord(element);
      if (!entry || !(member in entry)) return element;
      const name = entry['IndexName'];
      const sent =
        declared !== undefined && typeof name === 'string'
          ? sentWarmThroughputMembers(declared.get(name)?.[member])
          : new Set<string>();
      const block = entry[member];
      if (sent.size > 0 && isPlainCapacityBlock(block)) {
        const coerced = coerceWarmThroughput(block).spec;
        const kept: Record<string, unknown> = {};
        let rewritten = false;
        for (const key of Object.keys(block)) {
          if (!sent.has(key)) continue;
          const numeric = coerced?.[key as keyof typeof coerced];
          kept[key] = numeric ?? block[key];
          if (kept[key] !== block[key]) rewritten = true;
        }
        if (!rewritten && Object.keys(kept).length === Object.keys(block).length) return element;
        changed = true;
        const copy = { ...entry };
        if (Object.keys(kept).length > 0) copy[member] = kept;
        else delete copy[member];
        return copy;
      }
      changed = true;
      const copy = { ...entry };
      delete copy[member];
      return copy;
    });
    if (changed) result = { ...result, [listKey]: canonical };
  }
  return result;
}

/** Apply to both diff sides and share the stream predicate with create() and update(). */
export function canonicalizeDesiredProperties(
  this: DynamoDBGlobalTableProvider,
  resourceType: string,
  properties: Record<string, unknown>
): Record<string, unknown> {
  if (resourceType !== 'AWS::DynamoDB::GlobalTable') return properties;
  const impliedStream = replicationImpliedStreamSpecification(properties);
  if (!impliedStream) return properties;
  return { ...properties, [STREAM_SPECIFICATION_KEY]: impliedStream };
}

/**
 * Complete legacy baselines' missing local replica; dropping it from the AWS side would make drift
 * --revert untag the table.
 */
export async function canonicalizeDriftPair(
  this: DynamoDBGlobalTableProvider,
  resourceType: string,
  rawBaseline: Record<string, unknown>,
  rawAws: Record<string, unknown>,
  properties?: Record<string, unknown>
): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
  if (resourceType !== 'AWS::DynamoDB::GlobalTable') return { baseline: rawBaseline, aws: rawAws };
  const baseline = canonicalizeIndexWarmThroughput(
    withoutResetSentinelCeilings(withoutEncryptionOff(rawBaseline, rawAws), rawAws),
    properties
  );
  const aws = canonicalizeIndexWarmThroughput(rawAws, properties);
  const localRegion = (await this.dynamoDBClient.config.region()) ?? '';
  const completed = completeLegacyLocalReplica(baseline, aws, localRegion);
  const converted = canonicalizePre5381ReplicaBaseline(
    completed,
    aws,
    localRegion,
    completed !== baseline
  );
  const members = completeDeclaredReplicaMembers(converted, rawBaseline, aws, properties);
  const defaulted = completeReplicaDefaults(members, aws);
  const keyed = await completeAwsManagedReplicaKeys(defaulted, aws, (arn) =>
    driftLookupsBarred() ? Promise.resolve(undefined) : this.kmsKeyManager(arn)
  );
  const capacity = completeCapacityBaseline(keyed, aws, properties);
  const limits = alignReplicaReadLimits(capacity, aws, properties, localRegion);
  const pair = alignReplicaIndexInsights(limits.baseline, limits.aws, properties);
  return {
    baseline: withoutBareReplicaIndexes(pair.baseline),
    aws: withoutBareReplicaIndexes(pair.aws),
  };
}

/** AWS returns nothing for a table without encryption; a baseline taken from the template says so. */
function withoutEncryptionOff(
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>
): Record<string, unknown> {
  const { SSESpecification: sse, ...rest } = baseline;
  return aws['SSESpecification'] === undefined &&
    coerceCfnBoolean(asRecord(sse)?.['SSEEnabled']) === false
    ? rest
    : baseline;
}

/**
 * A captured baseline can hold the -1 ceiling reset sentinel; drop it only where AWS holds no
 * ceiling.
 */
export function withoutResetSentinelCeilings(
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>
): Record<string, unknown> {
  let result = healCeilingBlock(baseline, aws, WRITE_ON_DEMAND_KEY, true);
  result = healCeilingBlock(result, aws, TABLE_READ_ON_DEMAND_KEY, false);
  result = healEntries(result, aws, 'GlobalSecondaryIndexes', 'IndexName', (gsi, live) =>
    healCeilingBlock(gsi, live, WRITE_ON_DEMAND_KEY, false)
  );
  return healEntries(result, aws, 'Replicas', 'Region', (replica, live) =>
    healEntries(
      healCeilingBlock(replica, live, TABLE_READ_ON_DEMAND_KEY, false),
      live,
      'GlobalSecondaryIndexes',
      'IndexName',
      (gsi, liveGsi) => healCeilingBlock(gsi, liveGsi, TABLE_READ_ON_DEMAND_KEY, false)
    )
  );
}

const WRITE_ON_DEMAND_KEY = 'WriteOnDemandThroughputSettings';

function healCeilingBlock(
  bag: Record<string, unknown>,
  live: Record<string, unknown>,
  key: string,
  keepEmpty: boolean
): Record<string, unknown> {
  const block = bag[key];
  const healed = healedResetSentinels(block, live[key]);
  if (healed === block) return bag;
  if (healed !== undefined || keepEmpty) return { ...bag, [key]: healed ?? {} };
  const { [key]: _dropped, ...rest } = bag;
  return rest;
}

function healEntries(
  bag: Record<string, unknown>,
  live: Record<string, unknown>,
  key: string,
  nameKey: string,
  heal: (entry: Record<string, unknown>, live: Record<string, unknown>) => Record<string, unknown>
): Record<string, unknown> {
  const list = bag[key];
  if (!Array.isArray(list)) return bag;
  const liveByName = new Map<unknown, Record<string, unknown>>();
  const liveList = live[key];
  if (Array.isArray(liveList)) {
    for (const entry of liveList) {
      if (isPlainCapacityBlock(entry)) liveByName.set(entry[nameKey], entry);
    }
  }
  let changed = false;
  const next = list.map((entry: unknown) => {
    if (!isPlainCapacityBlock(entry)) return entry;
    const healed = heal(entry, liveByName.get(entry[nameKey]) ?? {});
    if (healed !== entry) changed = true;
    return healed;
  });
  return changed ? { ...bag, [key]: next } : bag;
}

/**
 * Read-back omits SSESpecification for any non-ENABLED status, so reset only when the template
 * leaves encryption off.
 */
export function getDriftAbsentMeansDefaultKeys(
  this: DynamoDBGlobalTableProvider,
  resourceType: string,
  properties: Record<string, unknown>
): readonly string[] {
  if (resourceType !== 'AWS::DynamoDB::GlobalTable') return [];
  const declared = properties['SSESpecification'];
  if (declared === undefined) return ['SSESpecification'];
  return coerceCfnBoolean(asRecord(declared)?.['SSEEnabled']) === false ? ['SSESpecification'] : [];
}

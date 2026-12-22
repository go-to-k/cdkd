import {
  DescribeTableCommand,
  DescribeKinesisStreamingDestinationCommand,
  DescribeTimeToLiveCommand,
} from '@aws-sdk/client-dynamodb';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { coerceCfnBoolean } from '../../config-shape.js';
import type { ResourceNotFound } from '../../../types/resource.js';
import type { DynamoDBTableProvider } from '../dynamodb-table-provider.js';
import {
  canonicalizeStaleIndexDescription,
  declaresIndexList,
  desiredIndexEntriesByName,
  projectIndexesOnto,
} from './indexes.js';
import {
  CONTRIBUTOR_INSIGHTS_KEY,
  completeTableContributorInsightsBaseline,
} from '../../dynamodb-contributor-insights.js';
import { isPlainCapacityBlock } from './table-helpers.js';
import { healedResetSentinels } from './capacity.js';
import {
  declaresWarmThroughput,
  desiredBagIsInformative,
  sentWarmThroughputMembers,
  trimUnsentWarmMembers,
} from './warm-throughput.js';
import { rethrowIfThrottled } from '../../../deployment/guard-read-retry.js';

/**
 * Sets that AWS reorders. Never list `KeySchema` (order matters); the `[]` suffix sorts only the
 * list, not arrays inside each index.
 */
export function getDriftUnorderedPaths(
  this: DynamoDBTableProvider,
  resourceType: string
): string[] {
  if (resourceType !== 'AWS::DynamoDB::Table') return [];
  return [
    'AttributeDefinitions',
    'GlobalSecondaryIndexes[]',
    'LocalSecondaryIndexes[]',
    // A subtree entry: arrays inside each vector index are unordered too.
    'VectorIndexes',
  ];
}

/**
 * AWS reports computed `WarmThroughput` on every table and old baselines hold it, so ignore it,
 * and index lists, when undeclared.
 */
export function getDriftUnknownPaths(
  this: DynamoDBTableProvider,
  resourceType: string,
  properties?: Record<string, unknown>
): string[] {
  if (resourceType !== 'AWS::DynamoDB::Table') return [];
  const paths: string[] = [];
  if (!declaresWarmThroughput(properties)) paths.push('WarmThroughput');
  // Must use the same index-list predicate as the readback's matcher.
  if (desiredBagIsInformative(properties)) {
    for (const key of ['GlobalSecondaryIndexes', 'LocalSecondaryIndexes']) {
      if (properties !== undefined && !declaresIndexList(properties[key])) paths.push(key);
    }
  }
  return paths;
}

/**
 * Old records hold raw SDK index descriptions. Key only on SDK-only members; drop a
 * `WarmThroughput` carrying `Status` whole.
 */
export function canonicalizeDriftProperties(
  this: DynamoDBTableProvider,
  resourceType: string,
  properties: Record<string, unknown>
): Record<string, unknown> {
  if (resourceType !== 'AWS::DynamoDB::Table') return properties;
  let result = properties;
  // A template may spell this 'true' / 'false', while the readback reports a boolean.
  const protection = coerceCfnBoolean(result['DeletionProtectionEnabled']);
  if (protection !== undefined && protection !== result['DeletionProtectionEnabled']) {
    result = { ...result, DeletionProtectionEnabled: protection };
  }
  for (const listKey of ['GlobalSecondaryIndexes', 'LocalSecondaryIndexes']) {
    const list = result[listKey];
    if (!Array.isArray(list)) continue;
    let changed = false;
    const canonical = list.map((element) => {
      const next = canonicalizeStaleIndexDescription(element);
      if (next !== element) changed = true;
      return next;
    });
    if (changed) result = { ...result, [listKey]: canonical };
  }
  return result;
}

function healResetSentinelCeilings(
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>
): Record<string, unknown> {
  let result = withHealedCeiling(baseline, aws['OnDemandThroughput']);
  const key = 'GlobalSecondaryIndexes';
  const indexes = result[key];
  if (!Array.isArray(indexes)) return result;
  const awsByName = new Map<string, unknown>();
  const awsIndexes = aws[key];
  if (Array.isArray(awsIndexes)) {
    for (const entry of awsIndexes) {
      if (isPlainCapacityBlock(entry) && typeof entry['IndexName'] === 'string') {
        awsByName.set(entry['IndexName'], entry['OnDemandThroughput']);
      }
    }
  }
  let changed = false;
  const healed = indexes.map((entry: unknown) => {
    if (!isPlainCapacityBlock(entry) || typeof entry['IndexName'] !== 'string') return entry;
    const next = withHealedCeiling(entry, awsByName.get(entry['IndexName']));
    if (next !== entry) changed = true;
    return next;
  });
  if (changed) result = { ...result, [key]: healed };
  return result;
}

function withHealedCeiling(bag: Record<string, unknown>, live: unknown): Record<string, unknown> {
  const block = bag['OnDemandThroughput'];
  const ceilings = healedResetSentinels(block, live);
  if (ceilings === block) return bag;
  if (ceilings !== undefined) return { ...bag, OnDemandThroughput: ceilings };
  const { OnDemandThroughput: _dropped, ...rest } = bag;
  return rest;
}

/**
 * Trimming the baseline is safe for `drift --revert`: an omitted warm member is not a removal, and
 * AWS cannot lower or unset it.
 */
export async function canonicalizeDriftPair(
  this: DynamoDBTableProvider,
  resourceType: string,
  rawBaseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  properties?: Record<string, unknown>
): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
  if (resourceType !== 'AWS::DynamoDB::Table') return { baseline: rawBaseline, aws };
  // Heal before the declaration gate: a recorded `-1` needs healing whatever the declaration says.
  const baseline = healResetSentinelCeilings(rawBaseline, aws);
  if (properties === undefined) return { baseline, aws };
  let result = baseline;
  const tableWarm = trimUnsentWarmMembers(
    baseline['WarmThroughput'],
    sentWarmThroughputMembers(properties['WarmThroughput'])
  );
  if (tableWarm !== baseline['WarmThroughput']) {
    result = { ...result, WarmThroughput: tableWarm };
  }
  const key = 'GlobalSecondaryIndexes';
  const baselineIndexes = baseline[key];
  if (Array.isArray(baselineIndexes)) {
    const desiredByName = desiredIndexEntriesByName(properties[key]);
    let changed = false;
    const trimmed = baselineIndexes.map((entry: unknown) => {
      if (!isPlainCapacityBlock(entry) || typeof entry['IndexName'] !== 'string') return entry;
      const desired = desiredByName.get(entry['IndexName']);
      if (desired === undefined) return entry;
      const warm = trimUnsentWarmMembers(
        entry['WarmThroughput'],
        sentWarmThroughputMembers(desired['WarmThroughput'])
      );
      if (warm === entry['WarmThroughput']) return entry;
      changed = true;
      return { ...entry, WarmThroughput: warm };
    });
    if (changed) result = { ...result, [key]: trimmed };
  }
  const insights = completeTableContributorInsightsBaseline(result, aws, properties);
  if (insights !== undefined) result = { ...result, [CONTRIBUTOR_INSIGHTS_KEY]: insights };
  return { baseline: result, aws };
}

/**
 * PAY_PER_REQUEST reports 0/0 throughput. Read separately fetched settings strictly: a failed read
 * would converge them to "not set".
 */
export async function readUnsettled(
  this: DynamoDBTableProvider,
  physicalId: string,
  logicalId: string,
  resourceType: string,
  names: ReadonlySet<string>,
  recordedProperties?: Record<string, unknown>,
  desiredProperties?: Record<string, unknown>,
  attemptedItems?: ReadonlyMap<string, ReadonlySet<string>>
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const live = await this.readCurrentState(physicalId, logicalId, resourceType, recordedProperties);
  if (typeof live !== 'object' || live === null) return live;
  const out: Record<string, unknown> = { ...live };
  if (out['BillingMode'] === 'PAY_PER_REQUEST') delete out['ProvisionedThroughput'];
  // Project onto recorded or declared names: `applyGsiUpdates` deletes every previous index the
  // template lacks, even another tool's.
  if (names.has('GlobalSecondaryIndexes')) {
    out['GlobalSecondaryIndexes'] = projectIndexesOnto(
      out['GlobalSecondaryIndexes'],
      recordedProperties?.['GlobalSecondaryIndexes'],
      desiredProperties?.['GlobalSecondaryIndexes'],
      attemptedItems?.get('GlobalSecondaryIndexes')
    );
    if (out['GlobalSecondaryIndexes'] === undefined) delete out['GlobalSecondaryIndexes'];
  }
  if (names.has('VectorIndexes')) {
    out['VectorIndexes'] = projectIndexesOnto(
      out['VectorIndexes'],
      recordedProperties?.['VectorIndexes'],
      desiredProperties?.['VectorIndexes'],
      attemptedItems?.get('VectorIndexes')
    );
    if (out['VectorIndexes'] === undefined) delete out['VectorIndexes'];
  }
  const strict = async (key: string, read: () => Promise<unknown>): Promise<void> => {
    if (!names.has(key)) return;
    const value = await read();
    if (value === undefined) delete out[key];
    else out[key] = value;
  };
  await strict('PointInTimeRecoverySpecification', () =>
    this.readPointInTimeRecovery(physicalId, true)
  );
  await strict('TimeToLiveSpecification', () => this.readTimeToLive(physicalId, true));
  await strict('KinesisStreamSpecification', () =>
    this.readKinesisStreamSpecification(physicalId, true)
  );
  await strict('ContributorInsightsSpecification', () =>
    this.readTableContributorInsights(physicalId, true)
  );
  if (names.has('ResourcePolicy')) {
    const table = (
      await this.dynamoDBClient.send(new DescribeTableCommand({ TableName: physicalId }))
    ).Table;
    if (!table?.TableArn) {
      throw new ProvisioningError(
        `DescribeTable returned no TableArn for the table, which reading its unsettled ResourcePolicy needs`,
        resourceType,
        logicalId,
        physicalId
      );
    }
    const tableArn = table.TableArn;
    await strict('ResourcePolicy', () => this.readTableResourcePolicy(physicalId, tableArn, true));
  }
  return out;
}

/**
 * `WarmThroughput` is deliberately not "moving": its UPDATING lasts ~10 min after a raise, and AWS
 * accepts a re-send meanwhile.
 */
export async function unsettledInTransition(
  this: DynamoDBTableProvider,
  physicalId: string,
  _logicalId: string,
  _resourceType: string,
  names: ReadonlySet<string>
): Promise<ReadonlySet<string>> {
  const SEPARATE = new Set([
    'Tags',
    'PointInTimeRecoverySpecification',
    'TimeToLiveSpecification',
    'ResourcePolicy',
    'KinesisStreamSpecification',
    'ContributorInsightsSpecification',
  ]);
  try {
    const table = (
      await this.dynamoDBClient.send(new DescribeTableCommand({ TableName: physicalId }))
    ).Table;
    const moving = new Set<string>();
    if (
      table?.TableStatus === 'CREATING' ||
      table?.TableStatus === 'UPDATING' ||
      table?.TableStatus === 'DELETING'
    ) {
      for (const name of names) if (!SEPARATE.has(name)) moving.add(name);
    }
    if (
      names.has('GlobalSecondaryIndexes') &&
      (table?.GlobalSecondaryIndexes ?? []).some(
        (index) =>
          index.IndexStatus === 'CREATING' ||
          index.IndexStatus === 'UPDATING' ||
          index.IndexStatus === 'DELETING'
      )
    ) {
      moving.add('GlobalSecondaryIndexes');
    }
    const sse = table?.SSEDescription?.Status;
    if (
      names.has('SSESpecification') &&
      (sse === 'ENABLING' || sse === 'DISABLING' || sse === 'UPDATING')
    ) {
      moving.add('SSESpecification');
    }
    if (names.has('TimeToLiveSpecification')) {
      const ttl = (
        await this.dynamoDBClient.send(new DescribeTimeToLiveCommand({ TableName: physicalId }))
      ).TimeToLiveDescription?.TimeToLiveStatus;
      // DISABLING can last an hour and only ends disabled, so it is not treated as moving.
      if (ttl === 'ENABLING') moving.add('TimeToLiveSpecification');
    }
    if (names.has('KinesisStreamSpecification')) {
      const destinations =
        (
          await this.dynamoDBClient.send(
            new DescribeKinesisStreamingDestinationCommand({ TableName: physicalId })
          )
        ).KinesisDataStreamDestinations ?? [];
      if (
        destinations.some(
          (d) =>
            d.DestinationStatus === 'ENABLING' ||
            d.DestinationStatus === 'DISABLING' ||
            d.DestinationStatus === 'UPDATING'
        )
      ) {
        moving.add('KinesisStreamSpecification');
      }
    }
    return moving;
  } catch (error) {
    rethrowIfThrottled(error);
    return names;
  }
}

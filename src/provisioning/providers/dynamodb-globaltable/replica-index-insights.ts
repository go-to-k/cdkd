import { AsyncLocalStorage } from 'node:async_hooks';
import {
  DescribeContributorInsightsCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-dynamodb';
import { rethrowIfDeadlineStopped } from '../../../deployment/resource-deadline.js';
import type { ReadCurrentStateContext } from '../../../types/resource.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import {
  CONTRIBUTOR_INSIGHTS_KEY,
  indexDeclaresContributorInsights,
  indexEntriesByName,
  readContributorInsightsSpec,
} from '../../dynamodb-contributor-insights.js';
import { reverseMapReplicaContributorInsights } from '../../dynamodb-replica-settings.js';
import { noteUnreadKeys, unreadCause } from '../../unread-keys.js';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';
import { asRecord } from './capacity.js';
import { strictFor } from './projection.js';
import { localReplicaEntry } from './replica-shape.js';

type Bag = Record<string, unknown>;

const INDEXES = 'GlobalSecondaryIndexes';

/** The `Replicas` values `readUnsettled` compares. Without a store, the read's own properties. */
export const replicaIndexInsightSides = new AsyncLocalStorage<readonly unknown[]>();

/** Region to index name to the first usable declared block. */
function declaredInsights(sides: readonly unknown[]): Map<string, Map<string, unknown>> {
  const declared = new Map<string, Map<string, unknown>>();
  for (const side of sides) {
    if (!Array.isArray(side)) continue;
    for (const replica of side) {
      const region = asRecord(replica)?.['Region'];
      if (typeof region !== 'string') continue;
      const byIndex = declared.get(region) ?? new Map<string, unknown>();
      for (const [name, index] of indexEntriesByName(asRecord(replica)?.[INDEXES])) {
        if (indexDeclaresContributorInsights(index) && !byIndex.has(name)) {
          byIndex.set(name, index[CONTRIBUTOR_INSIGHTS_KEY]);
        }
      }
      if (byIndex.size > 0) declared.set(region, byIndex);
    }
  }
  return declared;
}

/** The declared block as the read spells it. */
function declaredAsRead(spec: unknown): Bag | undefined {
  const read = readContributorInsightsSpec(spec, CONTRIBUTOR_INSIGHTS_KEY);
  if (read.kind !== 'usable') return undefined;
  return {
    Enabled: read.enabled,
    ...(read.enabled && read.mode !== undefined && { Mode: read.mode }),
  };
}

function insightsOf(
  properties: Record<string, unknown>,
  region: string,
  indexName: string
): unknown {
  return indexEntriesByName(localReplicaEntry(properties, region)?.[INDEXES]).get(indexName)?.[
    CONTRIBUTOR_INSIGHTS_KEY
  ];
}

/** Asks only for indexes that declare insights: any other table pays no call. */
export async function attachDeclaredReplicaIndexInsights(
  this: DynamoDBGlobalTableProvider,
  read: {
    tableName: string;
    currentRegion: string;
    replicas: Bag[];
    indexNames: ReadonlySet<unknown>;
    properties: Record<string, unknown> | undefined;
    context: ReadCurrentStateContext | undefined;
  }
): Promise<void> {
  const { tableName, context, properties } = read;
  const declared = declaredInsights(
    replicaIndexInsightSides.getStore() ?? [properties?.['Replicas']]
  );
  if (declared.size === 0) return;
  const baseline = context?.previousBaseline ?? context?.driftBaseline;
  await Promise.all(
    read.replicas.map(async (entry) => {
      const region = entry['Region'];
      const byIndex = typeof region === 'string' ? declared.get(region) : undefined;
      if (typeof region !== 'string' || byIndex === undefined) return;
      const client =
        region === read.currentRegion ? this.dynamoDBClient : this.getRegionalClient(region);
      const blocks = new Map<string, unknown>();
      let warned = false;
      for (const [indexName, spec] of byIndex) {
        if (!read.indexNames.has(indexName)) continue;
        try {
          const live = await client.send(
            new DescribeContributorInsightsCommand({ TableName: tableName, IndexName: indexName })
          );
          blocks.set(
            indexName,
            reverseMapReplicaContributorInsights(
              live.ContributorInsightsStatus,
              live.ContributorInsightsMode,
              spec
            )
          );
        } catch (err) {
          rethrowIfDeadlineStopped(err);
          if (strictFor('Replicas')) {
            if (err instanceof ResourceNotFoundException) continue;
            throw err;
          }
          this.logger.debug(
            safeMsg`Could not read the ContributorInsights of an index of the ${region} replica of ${tableName}: ${describeAwsFailure(err).detail}`
          );
          if (context?.afterOwnWrite === true) {
            blocks.set(indexName, declaredAsRead(spec));
            continue;
          }
          blocks.set(
            indexName,
            baseline === undefined ? declaredAsRead(spec) : insightsOf(baseline, region, indexName)
          );
          // No index name: it can come from a NoEcho parameter.
          noteUnreadKeys(context, [`Replicas (index ${CONTRIBUTOR_INSIGHTS_KEY}, ${region})`]);
          if (warned) continue;
          warned = true;
          this.logger.warn(
            safeMsg`The ${CONTRIBUTOR_INSIGHTS_KEY} of an index of the ${region} replica of ${tableName} was not read (${unreadCause(err, 'dynamodb:DescribeContributorInsights')}), so it is not compared.`
          );
        }
      }
      const indexes = [...((entry[INDEXES] as Bag[] | undefined) ?? [])];
      for (const [indexName, block] of blocks) {
        if (block === undefined) continue;
        const at = indexes.findIndex((index) => index['IndexName'] === indexName);
        const index = { ...(indexes[at] ?? { IndexName: indexName }) };
        index[CONTRIBUTOR_INSIGHTS_KEY] = block;
        if (at === -1) indexes.push(index);
        else indexes[at] = index;
      }
      if (indexes.length > 0) entry[INDEXES] = indexes;
    })
  );
}

/**
 * A snapshot taken before the read asked for these blocks lacks them. It takes the declared value,
 * not the live one, so a change made outside is still reported.
 */
export function completeReplicaIndexInsightsBaseline(
  baseline: Bag,
  aws: Bag,
  properties: Bag | undefined
): Bag {
  const replicas = baseline['Replicas'];
  const declared = declaredInsights([properties?.['Replicas']]);
  if (declared.size === 0 || !Array.isArray(replicas)) return baseline;
  const tableIndexes = indexEntriesByName(baseline[INDEXES]);
  let changed = false;
  const completed = replicas.map((replica: unknown) => {
    const entry = asRecord(replica);
    const region = entry?.['Region'];
    const byIndex = typeof region === 'string' ? declared.get(region) : undefined;
    if (entry === undefined || typeof region !== 'string' || byIndex === undefined) return replica;
    const recorded = entry[INDEXES];
    const indexes: unknown[] = Array.isArray(recorded) ? [...recorded] : [];
    let filled = false;
    for (const [indexName, spec] of byIndex) {
      if (!tableIndexes.has(indexName)) continue;
      if (insightsOf(baseline, region, indexName) !== undefined) continue;
      if (insightsOf(aws, region, indexName) === undefined) continue;
      const at = indexes.findIndex((index) => asRecord(index)?.['IndexName'] === indexName);
      const index = {
        ...(asRecord(indexes[at]) ?? { IndexName: indexName }),
        [CONTRIBUTOR_INSIGHTS_KEY]: declaredAsRead(spec),
      };
      if (at === -1) indexes.push(index);
      else indexes[at] = index;
      filled = true;
    }
    if (!filled) return replica;
    changed = true;
    return { ...entry, [INDEXES]: indexes };
  });
  return changed ? { ...baseline, Replicas: completed } : baseline;
}

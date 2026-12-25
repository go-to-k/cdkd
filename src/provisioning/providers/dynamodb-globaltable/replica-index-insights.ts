import { AsyncLocalStorage } from 'node:async_hooks';
import {
  DescribeContributorInsightsCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-dynamodb';
import { rethrowIfDeadlineStopped } from '../../../deployment/resource-deadline.js';
import { SECRET_MASK } from '../../../deployment/secret-redaction/pairs.js';
import { valueMentionsDynamicReference } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import type { ReadCurrentStateContext } from '../../../types/resource.js';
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

/**
 * A record keeps a secret as a mask or a reference, so a read taken from it cannot tell which index
 * or value is meant, while the capture could.
 */
function insightsUnreadable(properties: Bag | undefined, region: unknown): boolean {
  if (typeof region !== 'string') return false;
  const indexes = localReplicaEntry(properties ?? {}, region)?.[INDEXES];
  return (
    Array.isArray(indexes) &&
    indexes.some((index: unknown) => {
      const { IndexName: name, [CONTRIBUTOR_INSIGHTS_KEY]: spec } = asRecord(index) ?? {};
      if (spec === undefined || spec === null) return false;
      const text = JSON.stringify([name, spec]);
      return text.includes(SECRET_MASK) || valueMentionsDynamicReference(text);
    })
  );
}

const unreadLabel = (region: string): string =>
  `Replicas (index ${CONTRIBUTOR_INSIGHTS_KEY}, ${region})`;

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
  const sides = replicaIndexInsightSides.getStore();
  const unreadable = new Set<unknown>();
  if (sides === undefined) {
    for (const { Region: region } of read.replicas) {
      if (!insightsUnreadable(properties, region)) continue;
      unreadable.add(region);
      noteUnreadKeys(context, [unreadLabel(region as string)]);
      this.logger.warn(
        safeMsg`The ${CONTRIBUTOR_INSIGHTS_KEY} of the indexes of the ${region as string} replica of ${tableName} is not compared: the state record keeps the name or the block of one as a secret, so cdkd cannot tell which index or value is meant.`
      );
    }
  }
  const declared = declaredInsights(sides ?? [properties?.['Replicas']]);
  if (declared.size === 0) return;
  const baseline = context?.driftBaseline;
  const afterOwnWrite = context?.afterOwnWrite === true;
  await Promise.all(
    read.replicas.map(async (entry) => {
      const region = entry['Region'];
      const byIndex = typeof region === 'string' ? declared.get(region) : undefined;
      if (typeof region !== 'string' || byIndex === undefined || unreadable.has(region)) return;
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
          const block = reverseMapReplicaContributorInsights(
            live.ContributorInsightsStatus,
            live.ContributorInsightsMode,
            spec
          );
          // `FAILED`, or a status the SDK does not know, maps to nothing: count it as off.
          blocks.set(
            indexName,
            block ??
              (strictFor('Replicas')
                ? undefined
                : afterOwnWrite
                  ? declaredAsRead(spec)
                  : { Enabled: false })
          );
        } catch (err) {
          rethrowIfDeadlineStopped(err);
          if (strictFor('Replicas')) {
            if (err instanceof ResourceNotFoundException) continue;
            throw err;
          }
          this.logger.debug(
            safeMsg`Could not read the ContributorInsights of an index of the ${region} replica of ${tableName}: ${unreadCause(err, 'dynamodb:DescribeContributorInsights')}`
          );
          if (afterOwnWrite) {
            blocks.set(indexName, declaredAsRead(spec));
            continue;
          }
          blocks.set(
            indexName,
            baseline === undefined ? declaredAsRead(spec) : insightsOf(baseline, region, indexName)
          );
          // No index name: it can come from a NoEcho parameter.
          noteUnreadKeys(context, [unreadLabel(region)]);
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

/** Leaves the insights out of a replica's indexes, and an index that held nothing else. */
function withoutInsights(bag: Bag, properties: Bag | undefined): Bag {
  const replicas = bag['Replicas'];
  if (!Array.isArray(replicas)) return bag;
  let changed = false;
  const stripped = replicas.map((replica: unknown) => {
    const entry = asRecord(replica);
    const indexes = entry?.[INDEXES];
    if (!Array.isArray(indexes) || !insightsUnreadable(properties, entry?.['Region'])) {
      return replica;
    }
    changed = true;
    const kept = indexes
      .map((index: unknown) => {
        const { [CONTRIBUTOR_INSIGHTS_KEY]: _insights, ...rest } = asRecord(index) ?? {};
        return rest;
      })
      .filter((index) => Object.keys(index).some((key) => key !== 'IndexName'));
    const { [INDEXES]: _indexes, ...rest } = entry!;
    return kept.length > 0 ? { ...rest, [INDEXES]: kept } : rest;
  });
  return changed ? { ...bag, Replicas: stripped } : bag;
}

/** AWS answers no mode for insights that are off, so a declared one is no difference. */
function withoutDisabledMode(holder: Bag): Bag {
  const spec = asRecord(holder[CONTRIBUTOR_INSIGHTS_KEY]);
  const read = readContributorInsightsSpec(spec, CONTRIBUTOR_INSIGHTS_KEY);
  if (spec === undefined || read.kind !== 'usable' || read.enabled || !('Mode' in spec)) {
    return holder;
  }
  const { Mode: _unused, ...rest } = spec;
  return { ...holder, [CONTRIBUTOR_INSIGHTS_KEY]: rest };
}

export function alignReplicaIndexInsights(
  baseline: Bag,
  aws: Bag,
  properties: Bag | undefined
): { baseline: Bag; aws: Bag } {
  const live = withoutInsights(aws, properties);
  const recorded = completeReplicaIndexInsightsBaseline(
    withoutInsights(baseline, properties),
    live,
    properties
  );
  const replicas = recorded['Replicas'];
  if (!Array.isArray(replicas)) return { baseline: recorded, aws: live };
  let changed = false;
  const settled = replicas.map((replica: unknown) => {
    const entry = asRecord(replica);
    if (entry === undefined) return replica;
    let next = withoutDisabledMode(entry);
    const indexes = next[INDEXES];
    if (Array.isArray(indexes)) {
      const kept = indexes.map((index: unknown) => {
        const one = asRecord(index);
        return one === undefined ? index : withoutDisabledMode(one);
      });
      if (kept.some((index, i) => index !== indexes[i])) next = { ...next, [INDEXES]: kept };
    }
    if (next !== entry) changed = true;
    return next;
  });
  return { baseline: changed ? { ...recorded, Replicas: settled } : recorded, aws: live };
}

/**
 * A snapshot taken before the read asked for these blocks lacks them. It takes the declared value,
 * so a change made outside is still reported.
 */
function completeReplicaIndexInsightsBaseline(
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
    if (
      entry === undefined ||
      typeof region !== 'string' ||
      byIndex === undefined ||
      insightsUnreadable(properties, region)
    ) {
      return replica;
    }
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

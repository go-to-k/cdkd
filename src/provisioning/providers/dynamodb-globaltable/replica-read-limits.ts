import type { TableDescription } from '@aws-sdk/client-dynamodb';
import type { ReadCurrentStateContext } from '../../../types/resource.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { coerceCfnInteger } from '../../config-shape.js';
import { indexEntriesByName } from '../../dynamodb-contributor-insights.js';
import { noteUnreadKeys } from '../../unread-keys.js';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';
import { asRecord } from './capacity.js';
import { strictFor } from './projection.js';
import { replicaIndexInsightSides } from './replica-index-insights.js';
import {
  recordHides,
  recordHidesIndexMember,
  withoutHiddenIndexMember,
} from './replica-secret-members.js';
import { localReplicaEntry, TABLE_READ_ON_DEMAND_KEY as LIMIT } from './replica-shape.js';
import { ON_DEMAND_LIMIT_RESET } from './throughput.js';

type Bag = Record<string, unknown>;

const INDEXES = 'GlobalSecondaryIndexes';

function declaredLimit(holder: unknown): Bag | undefined {
  const units = coerceCfnInteger(asRecord(asRecord(holder)?.[LIMIT])?.['MaxReadRequestUnits']);
  return units === undefined ? undefined : { MaxReadRequestUnits: units };
}

const hidesTableLimit = (properties: Bag | undefined, region: unknown): boolean =>
  typeof region === 'string' && recordHides(localReplicaEntry(properties ?? {}, region)?.[LIMIT]);

/**
 * The declared read limits of a replica in another Region, from that Region's own description: the
 * `OnDemandThroughputOverride` of the deploy Region is absent when both Regions have one limit.
 */
export function attachDeclaredReplicaReadLimits(
  this: DynamoDBGlobalTableProvider,
  entry: Bag,
  regional: TableDescription | undefined,
  properties: Bag | undefined,
  context: ReadCurrentStateContext | undefined
): void {
  const region = entry['Region'];
  if (regional === undefined || typeof region !== 'string') return;
  const sides = replicaIndexInsightSides.getStore();
  const fromRecord = sides === undefined;
  const hidden = {
    table: fromRecord && hidesTableLimit(properties, region),
    indexes: fromRecord && recordHidesIndexMember(properties, region, LIMIT),
  };
  if (hidden.table || hidden.indexes) {
    noteUnreadKeys(context, [
      ...(hidden.table ? [`Replicas (${LIMIT}, ${region})`] : []),
      ...(hidden.indexes ? [`Replicas (index ${LIMIT}, ${region})`] : []),
    ]);
    this.logger.warn(
      safeMsg`The ${LIMIT} of the ${region} replica of ${regional.TableName ?? 'the table'} is not compared in full: the state record keeps a limit or the name of its index as a secret, so cdkd cannot tell which index or value is meant.`
    );
  }
  const declared = (sides ?? [properties?.['Replicas']]).flatMap((side) => {
    const replica = localReplicaEntry({ Replicas: side }, region);
    return replica === undefined ? [] : [replica];
  });
  // No limit is spelled as the value that asks for none, so that it differs from "not read".
  const live = (units: number | undefined): Bag | undefined =>
    units === undefined && strictFor('Replicas')
      ? undefined
      : { MaxReadRequestUnits: units ?? ON_DEMAND_LIMIT_RESET };
  if (!hidden.table && declared.some((replica) => declaredLimit(replica) !== undefined)) {
    const limit = live(regional.OnDemandThroughput?.MaxReadRequestUnits);
    if (limit !== undefined) entry[LIMIT] = limit;
  }
  if (hidden.indexes) return;
  const limited = new Set(
    declared.flatMap((replica) =>
      [...indexEntriesByName(replica[INDEXES])]
        .filter(([, index]) => declaredLimit(index) !== undefined)
        .map(([name]) => name)
    )
  );
  const indexes = (regional.GlobalSecondaryIndexes ?? []).flatMap((index) => {
    if (index.IndexName === undefined || !limited.has(index.IndexName)) return [];
    const limit = live(index.OnDemandThroughput?.MaxReadRequestUnits);
    return limit === undefined ? [] : [{ IndexName: index.IndexName, [LIMIT]: limit }];
  });
  if (indexes.length > 0) entry[INDEXES] = indexes;
}

function withoutHiddenLimits(bag: Bag, properties: Bag | undefined, localRegion: string): Bag {
  const replicas = bag['Replicas'];
  if (!Array.isArray(replicas)) return bag;
  const kept = replicas.map((replica: unknown) => {
    const entry = asRecord(replica);
    const region = entry?.['Region'];
    if (entry === undefined || region === localRegion) return replica;
    let next = entry;
    if (LIMIT in entry && hidesTableLimit(properties, region)) {
      const { [LIMIT]: _hidden, ...rest } = entry;
      next = rest;
    }
    const [stripped] = withoutHiddenIndexMember({ Replicas: [next] }, properties, LIMIT)[
      'Replicas'
    ] as unknown[];
    return stripped;
  });
  return kept.some((replica, i) => replica !== replicas[i]) ? { ...bag, Replicas: kept } : bag;
}

/**
 * A snapshot taken before the read answered these limits lacks them. It takes the declared value,
 * so a change made outside is still reported.
 */
export function alignReplicaReadLimits(
  rawBaseline: Bag,
  rawAws: Bag,
  properties: Bag | undefined,
  localRegion: string
): { baseline: Bag; aws: Bag } {
  const baseline = withoutHiddenLimits(rawBaseline, properties, localRegion);
  const aws = withoutHiddenLimits(rawAws, properties, localRegion);
  const replicas = baseline['Replicas'];
  if (!Array.isArray(replicas)) return { baseline, aws };
  const completed = replicas.map((replica: unknown) => {
    const entry = asRecord(replica);
    const region = entry?.['Region'];
    if (entry === undefined || typeof region !== 'string' || region === localRegion) return replica;
    const live = localReplicaEntry(aws, region);
    const declared = localReplicaEntry(properties ?? {}, region);
    if (live === undefined || declared === undefined) return replica;
    let next = entry;
    const limit = declaredLimit(declared);
    if (entry[LIMIT] === undefined && live[LIMIT] !== undefined && limit !== undefined) {
      next = { ...next, [LIMIT]: limit };
    }
    const declaredIndexes = indexEntriesByName(declared[INDEXES]);
    const indexes: unknown[] = Array.isArray(entry[INDEXES]) ? [...entry[INDEXES]] : [];
    let filled = false;
    for (const [name, index] of indexEntriesByName(live[INDEXES])) {
      const indexLimit = declaredLimit(declaredIndexes.get(name));
      if (index[LIMIT] === undefined || indexLimit === undefined) continue;
      const at = indexes.findIndex((one) => asRecord(one)?.['IndexName'] === name);
      const recorded = asRecord(indexes[at]) ?? { IndexName: name };
      if (recorded[LIMIT] !== undefined) continue;
      filled = true;
      const whole = { ...recorded, [LIMIT]: indexLimit };
      if (at === -1) indexes.push(whole);
      else indexes[at] = whole;
    }
    return filled ? { ...next, [INDEXES]: indexes } : next;
  });
  return {
    baseline: completed.some((replica, i) => replica !== replicas[i])
      ? { ...baseline, Replicas: completed }
      : baseline,
    aws,
  };
}

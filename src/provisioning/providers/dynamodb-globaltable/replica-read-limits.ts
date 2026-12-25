import type { TableDescription } from '@aws-sdk/client-dynamodb';
import type { ReadCurrentStateContext } from '../../../types/resource.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { coerceCfnInteger } from '../../config-shape.js';
import { indexEntriesByName } from '../../dynamodb-contributor-insights.js';
import { noteSecretKeys } from '../../unread-keys.js';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';
import { asRecord } from './capacity.js';
import { deepEqual } from './gsi-diff.js';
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
  const units = coerceCfnInteger(unitsOf(holder));
  return units === undefined ? undefined : { MaxReadRequestUnits: units };
}

const hidesTableLimit = (properties: Bag | undefined, region: unknown): boolean =>
  typeof region === 'string' && recordHides(localReplicaEntry(properties ?? {}, region)?.[LIMIT]);

const unitsOf = (holder: unknown): unknown =>
  asRecord(asRecord(holder)?.[LIMIT])?.['MaxReadRequestUnits'];

/** In the declared type: the redaction puts a reference back only over a string. */
const spelledAs = (units: number, declared: unknown): unknown =>
  typeof declared === 'string' ? String(units) : units;

/** An update sends a replica's limits only when its entry changed; what it cannot tell is not sent. */
function sentByThisWrite(
  entry: Bag | undefined,
  region: string,
  context: ReadCurrentStateContext | undefined
): boolean {
  if (context?.afterOwnWrite !== true) return false;
  const previous = localReplicaEntry(context.previousProperties ?? {}, region);
  return previous === undefined || (!recordHides(previous) && !deepEqual(previous, entry));
}

/**
 * The declared read limits of a replica in another Region, from that Region's own description: the
 * `OnDemandThroughputOverride` of the deploy Region is absent when both Regions have one limit.
 */
export function attachDeclaredReplicaReadLimits(
  this: DynamoDBGlobalTableProvider,
  entry: Bag,
  regional: TableDescription | undefined,
  properties: Bag | undefined,
  context: ReadCurrentStateContext | undefined,
  replica: { served: boolean; notRead: () => void }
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
    noteSecretKeys(context, [
      ...(hidden.table ? [`Replicas (${LIMIT}, ${region})`] : []),
      ...(hidden.indexes ? [`Replicas (index ${LIMIT}, ${region})`] : []),
    ]);
    this.logger.warn(
      safeMsg`The ${LIMIT} of the ${region} replica of ${regional.TableName ?? 'the table'} is not compared in full: the state record keeps a limit or the name of its index as a secret, so cdkd cannot tell which index or value is meant.`
    );
  }
  const declared = (sides ?? [properties?.['Replicas']]).flatMap((side) => {
    const entries = localReplicaEntry({ Replicas: side }, region);
    return entries === undefined ? [] : [entries];
  });
  const strict = strictFor('Replicas');
  const sent = sentByThisWrite(declared[0], region, context);
  let missing = false;
  const read = (holders: unknown[], answered: number | undefined): Bag | undefined => {
    const holder = holders.find((one) => declaredLimit(one) !== undefined);
    if (holder === undefined) return undefined;
    const raw = unitsOf(holder);
    // An answer right after the write can be the replaced one, and a later one another writer's.
    if (sent) return { MaxReadRequestUnits: raw };
    const units = answered === ON_DEMAND_LIMIT_RESET ? undefined : answered;
    if (units !== undefined) return { MaxReadRequestUnits: spelledAs(units, raw) };
    if (strict && declaredLimit(holders[0])?.['MaxReadRequestUnits'] !== ON_DEMAND_LIMIT_RESET) {
      return undefined;
    }
    missing = true;
    // No limit is spelled as the value that asks for none, so that it differs from "not read".
    return { MaxReadRequestUnits: spelledAs(ON_DEMAND_LIMIT_RESET, raw) };
  };
  const limit = hidden.table
    ? undefined
    : read(declared, regional.OnDemandThroughput?.MaxReadRequestUnits);
  const byName = declared.map((entry) => indexEntriesByName(entry[INDEXES]));
  const indexes = hidden.indexes
    ? []
    : (regional.GlobalSecondaryIndexes ?? []).flatMap((index) => {
        if (index.IndexName === undefined) return [];
        const name = index.IndexName;
        const indexLimit = read(
          byName.map((entries) => entries.get(name)),
          index.OnDemandThroughput?.MaxReadRequestUnits
        );
        return indexLimit === undefined ? [] : [{ IndexName: name, [LIMIT]: indexLimit }];
      });
  const listed = new Set(regional.GlobalSecondaryIndexes?.map((index) => index.IndexName));
  const unlisted = byName.some((entries) =>
    [...entries].some(([name, index]) => !listed.has(name) && declaredLimit(index) !== undefined)
  );
  // A replica AWS is still creating may not show its limits or its indexes yet.
  if ((missing || (unlisted && !hidden.indexes)) && !replica.served) {
    replica.notRead();
    return;
  }
  if (limit !== undefined) entry[LIMIT] = limit;
  if (indexes.length > 0) entry[INDEXES] = indexes;
}

/** A limit in digits as the number it means, on both sides. */
function withNumericLimit(holder: Bag): Bag {
  const limit = typeof unitsOf(holder) === 'string' ? declaredLimit(holder) : undefined;
  return limit === undefined
    ? holder
    : { ...holder, [LIMIT]: { ...asRecord(holder[LIMIT]), ...limit } };
}

function comparable(bag: Bag, properties: Bag | undefined, localRegion: string): Bag {
  const replicas = bag['Replicas'];
  if (!Array.isArray(replicas)) return bag;
  const kept = replicas.map((replica: unknown) => {
    const entry = asRecord(replica);
    const region = entry?.['Region'];
    if (entry === undefined || region === localRegion) return replica;
    let next = withNumericLimit(entry);
    if (LIMIT in entry && hidesTableLimit(properties, region)) {
      const { [LIMIT]: _hidden, ...rest } = entry;
      next = rest;
    }
    const indexes: unknown = next[INDEXES];
    if (Array.isArray(indexes) && indexes.some((index) => typeof unitsOf(index) === 'string')) {
      const numeric = indexes.map((index: unknown) => {
        const one = asRecord(index);
        return one === undefined ? index : withNumericLimit(one);
      });
      next = { ...next, [INDEXES]: numeric };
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
  const baseline = comparable(rawBaseline, properties, localRegion);
  const aws = comparable(rawAws, properties, localRegion);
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

/** An index that names nothing but itself declares nothing; CDK renders one per replica. */
export function withoutBareReplicaIndexes(bag: Bag): Bag {
  const replicas = bag['Replicas'];
  if (!Array.isArray(replicas)) return bag;
  const kept = replicas.map((replica: unknown) => {
    const entry = asRecord(replica);
    const indexes: unknown = entry?.[INDEXES];
    if (entry === undefined || !Array.isArray(indexes)) return replica;
    const holding = indexes.filter((index: unknown) => {
      const keys = Object.keys(asRecord(index) ?? {});
      return keys.length !== 1 || keys[0] !== 'IndexName';
    });
    if (holding.length === indexes.length) return replica;
    const { [INDEXES]: _indexes, ...rest } = entry;
    return holding.length > 0 ? { ...rest, [INDEXES]: holding } : rest;
  });
  return kept.some((replica, i) => replica !== replicas[i]) ? { ...bag, Replicas: kept } : bag;
}

import type { MirroredMember } from '../../../types/resource.js';
import { coerceCfnInteger } from '../../config-shape.js';
import { desiredIndexEntriesByName } from '../dynamodb-table/indexes.js';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';
import { asRecord } from './capacity.js';
import { deepEqual } from './gsi-diff.js';
import {
  TABLE_READ_ON_DEMAND_KEY,
  TABLE_READ_PROVISIONED_KEY,
  localReplicaEntry,
} from './replica-shape.js';

type Bag = Record<string, unknown>;

/** No ceiling, by either spelling: absent, or the value that resets one. */
const NO_LIMIT = -1;

/** One read block as AWS reports it, against what `declared` makes it. */
function holdsBlock(key: string, declared: unknown, provisioned: boolean, live: unknown): boolean {
  const onDemand = key === TABLE_READ_ON_DEMAND_KEY;
  const sent = onDemand === provisioned ? undefined : asRecord(declared);
  const unit = onDemand ? 'MaxReadRequestUnits' : 'ReadCapacityUnits';
  const value = sent?.[unit] === undefined ? NO_LIMIT : coerceCfnInteger(sent[unit]);
  if (value === undefined) return false;
  if (value === NO_LIMIT) return live === undefined;
  const now = asRecord(live);
  return now !== undefined && Object.keys(now).length === 1 && now[unit] === value;
}

/** The read settings the template declares outside `Replicas`. A null name is the table level. */
function declaredReads(
  properties: Bag,
  read: Bag
): { mode: unknown; of: (name: string | null) => Bag; names: string[] } {
  const indexes = desiredIndexEntriesByName(properties['GlobalSecondaryIndexes']);
  return {
    // A table an earlier cdkd created without a mode may be on demand.
    mode: properties['BillingMode'] ?? read['BillingMode'],
    of: (name) => (name === null ? properties : (indexes.get(name) ?? {})),
    names: [...indexes.keys()],
  };
}

/**
 * AWS holds one read setting, which the table level or its index declares and the deploy Region's
 * replica shows. Another Region's replica is sent only its own.
 */
export async function getMirroredMembers(
  this: DynamoDBGlobalTableProvider,
  resourceType: string,
  properties: Bag,
  sentFrom: readonly Bag[],
  read: Bag
): Promise<MirroredMember[]> {
  if (resourceType !== 'AWS::DynamoDB::GlobalTable' || sentFrom.length === 0) return [];
  const now = declaredReads(properties, read);
  if (now.mode !== 'PROVISIONED' && now.mode !== 'PAY_PER_REQUEST') return [];
  const provisioned = now.mode === 'PROVISIONED';
  const region = await this.dynamoDBClient.config.region();
  const replica = localReplicaEntry(properties, region);
  if (replica === undefined) return [];
  const own = desiredIndexEntriesByName(replica['GlobalSecondaryIndexes']);
  const before = sentFrom.map((from) => declaredReads(from, read));
  const names = [null, ...new Set([now, ...before].flatMap((side) => side.names))];
  return names.flatMap((name) =>
    [TABLE_READ_ON_DEMAND_KEY, TABLE_READ_PROVISIONED_KEY]
      .filter((key) => (name === null ? replica : own.get(name))?.[key] === undefined)
      .filter((key) =>
        before.some(
          (was) => was.mode !== now.mode || !deepEqual(was.of(name)[key], now.of(name)[key])
        )
      )
      .map((key) => ({
        path: [
          'Replicas',
          { by: 'Region', is: region },
          ...(name === null
            ? []
            : [
                'GlobalSecondaryIndexes',
                { by: 'IndexName', is: name, leftOutEmpty: true as const },
              ]),
          key,
        ],
        holdsDeclared: (live: unknown) => holdsBlock(key, now.of(name)[key], provisioned, live),
      }))
  );
}

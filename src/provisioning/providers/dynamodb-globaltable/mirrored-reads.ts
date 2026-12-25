import type { MirroredMember } from '../../../types/resource.js';
import { coerceCfnBoolean, coerceCfnInteger } from '../../config-shape.js';
import { desiredIndexEntriesByName } from '../dynamodb-table/indexes.js';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';
import { asRecord } from './capacity.js';
import { TABLE_READ_ON_DEMAND_KEY, TABLE_READ_PROVISIONED_KEY } from './replica-shape.js';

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
  const now = asRecord(live);
  if (value === NO_LIMIT) return live === undefined || now?.[unit] === NO_LIMIT;
  return now !== undefined && Object.keys(now).length === 1 && now[unit] === value;
}

const isEncrypted = (properties: Bag): boolean =>
  coerceCfnBoolean(asRecord(properties['SSESpecification'])?.['SSEEnabled']) === true;

/**
 * What `Replicas` shows of a value declared elsewhere, and what an index loses with the billing mode. AWS holds one read setting, which the table
 * level or its index declares and the deploy Region's replica shows. Another Region's replica is
 * sent only its own.
 */
export async function getMirroredMembers(
  this: DynamoDBGlobalTableProvider,
  resourceType: string,
  properties: Bag,
  sentFrom: readonly Bag[],
  read: Bag
): Promise<MirroredMember[]> {
  if (resourceType !== 'AWS::DynamoDB::GlobalTable') return [];
  // A table an earlier cdkd created without a mode may be on demand.
  const mode = properties['BillingMode'] ?? read['BillingMode'];
  if (mode !== 'PROVISIONED' && mode !== 'PAY_PER_REQUEST') return [];
  const localRegion = await this.dynamoDBClient.config.region();
  const newMode = sentFrom.some((from) => from['BillingMode'] !== properties['BillingMode']);
  // `canonicalizeDriftPair` answers for a table with encryption on.
  const decrypted = !isEncrypted(properties) && sentFrom.some(isEncrypted);
  const indexes = desiredIndexEntriesByName(properties['GlobalSecondaryIndexes']);
  const before = sentFrom.map((from) => ({
    table: from,
    indexes: desiredIndexEntriesByName(from['GlobalSecondaryIndexes']),
  }));
  const names = [
    null,
    ...new Set([indexes, ...before.map((from) => from.indexes)].flatMap((map) => [...map.keys()])),
  ];
  const removed = (name: string | null, key: string, region: string): boolean =>
    newMode ||
    (name !== null && !indexes.has(name)) ||
    (region === localRegion &&
      before.some(
        (from) => (name === null ? from.table : from.indexes.get(name))?.[key] !== undefined
      ));
  // The other mode's write block of an index goes with the mode.
  const dropped =
    mode === 'PROVISIONED'
      ? 'WriteOnDemandThroughputSettings'
      : 'WriteProvisionedThroughputSettings';
  const writes = (newMode ? [...indexes.keys()] : []).map((is): MirroredMember => ({
    path: ['GlobalSecondaryIndexes', { by: 'IndexName', is }, dropped],
    holdsDeclared: (live) => live === undefined,
  }));
  const replicas = Array.isArray(properties['Replicas']) ? properties['Replicas'] : [];
  const reads = replicas.flatMap((entry) => {
    const replica = asRecord(entry);
    const region = replica?.['Region'];
    if (replica === undefined || typeof region !== 'string') return [];
    const at = ['Replicas', { by: 'Region', is: region }] as const;
    const own = desiredIndexEntriesByName(replica['GlobalSecondaryIndexes']);
    const blocks = names.flatMap((name) =>
      [TABLE_READ_ON_DEMAND_KEY, TABLE_READ_PROVISIONED_KEY].flatMap((key) => {
        const ownBlock = (name === null ? replica : own.get(name))?.[key];
        const shared =
          region === localRegion ? (name === null ? properties : indexes.get(name)) : {};
        const declared = ownBlock ?? shared?.[key];
        if (declared === undefined && !removed(name, key, region)) return [];
        const index = { by: 'IndexName', is: name ?? '', leftOutEmpty: true as const };
        return [
          {
            path: [...at, ...(name === null ? [] : ['GlobalSecondaryIndexes', index]), key],
            holdsDeclared: (live: unknown) =>
              holdsBlock(key, declared, mode === 'PROVISIONED', live),
          },
        ];
      })
    );
    return decrypted && replica['SSESpecification'] === undefined
      ? [
          ...blocks,
          {
            path: [...at, 'SSESpecification'],
            holdsDeclared: (live: unknown) => live === undefined,
          },
        ]
      : blocks;
  });
  return [...writes, ...reads];
}

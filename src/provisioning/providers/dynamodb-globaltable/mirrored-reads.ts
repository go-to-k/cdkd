import type { MirroredMember } from '../../../types/resource.js';
import { coerceCfnBoolean, coerceCfnInteger } from '../../config-shape.js';
import { desiredIndexEntriesByName } from '../dynamodb-table/indexes.js';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';
import { asRecord } from './capacity.js';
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

/**
 * What `Replicas` shows of a value declared elsewhere. AWS holds one read setting, which the table level or its index declares and the deploy Region's
 * replica shows. Another Region's replica is sent only its own.
 */
export async function getMirroredMembers(
  this: DynamoDBGlobalTableProvider,
  resourceType: string,
  properties: Bag,
  baseline: Bag,
  read: Bag
): Promise<MirroredMember[]> {
  if (resourceType !== 'AWS::DynamoDB::GlobalTable') return [];
  // A table an earlier cdkd created without a mode may be on demand.
  const mode = properties['BillingMode'] ?? read['BillingMode'];
  if (mode !== 'PROVISIONED' && mode !== 'PAY_PER_REQUEST') return [];
  const localRegion = await this.dynamoDBClient.config.region();
  const indexes = desiredIndexEntriesByName(properties['GlobalSecondaryIndexes']);
  const replicas = Array.isArray(properties['Replicas']) ? properties['Replicas'] : [];
  return replicas.flatMap((entry) => {
    const replica = asRecord(entry);
    const region = replica?.['Region'];
    if (replica === undefined || typeof region !== 'string') return [];
    const own = desiredIndexEntriesByName(replica['GlobalSecondaryIndexes']);
    // The baseline may name an index the template no longer has.
    const recorded = localReplicaEntry(baseline, region)?.['GlobalSecondaryIndexes'];
    const names = new Set([...indexes.keys(), ...desiredIndexEntriesByName(recorded).keys()]);
    // Encryption is on or off for the whole table; `canonicalizeDriftPair` answers for "on".
    const encrypted = coerceCfnBoolean(asRecord(properties['SSESpecification'])?.['SSEEnabled']);
    const unencrypted =
      replica['SSESpecification'] === undefined && encrypted !== true
        ? [
            {
              path: ['Replicas', { by: 'Region', is: region }, 'SSESpecification'],
              holdsDeclared: (live: unknown) => live === undefined,
            },
          ]
        : [];
    const reads = [null, ...names].flatMap((name) =>
      [TABLE_READ_ON_DEMAND_KEY, TABLE_READ_PROVISIONED_KEY].flatMap((key) => {
        const ownBlock = (name === null ? replica : own.get(name))?.[key];
        if (ownBlock === undefined && region !== localRegion) return [];
        const declared = ownBlock ?? (name === null ? properties : indexes.get(name))?.[key];
        const index = { by: 'IndexName', is: name ?? '', leftOutEmpty: true as const };
        return [
          {
            path: [
              'Replicas',
              { by: 'Region', is: region },
              ...(name === null ? [] : ['GlobalSecondaryIndexes', index]),
              key,
            ],
            holdsDeclared: (live: unknown) =>
              holdsBlock(key, declared, mode === 'PROVISIONED', live),
          },
        ];
      })
    );
    return [...unencrypted, ...reads];
  });
}

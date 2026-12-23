import type { MirroredMember } from '../../../types/resource.js';
import { coerceCfnBoolean, coerceCfnInteger } from '../../config-shape.js';
import { desiredIndexEntriesByName } from '../dynamodb-table/indexes.js';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';
import { asRecord } from './capacity.js';
import { TABLE_READ_ON_DEMAND_KEY, TABLE_READ_PROVISIONED_KEY } from './replica-shape.js';

type Bag = Record<string, unknown>;

/** No ceiling, by either spelling: absent, or the value that resets one. */
const NO_LIMIT = -1;

/** Whether AWS's scaling block is the declared one. SeedCapacity is write-only. */
function holdsScaling(live: unknown, declared: unknown): boolean {
  const [now, sent] = [asRecord(live), asRecord(declared)];
  if (now === undefined || sent === undefined) {
    // An undeclared `DisableScaleIn` reads back as false.
    return declared === undefined ? live === undefined || live === false : same(live, declared);
  }
  return [...new Set([...Object.keys(now), ...Object.keys(sent)])]
    .filter((key) => key !== 'SeedCapacity')
    .every((key) => holdsScaling(now[key], sent[key]));
}

const same = (live: unknown, declared: unknown): boolean =>
  live === declared ||
  (typeof live === 'number' && typeof declared === 'string' && live === Number(declared)) ||
  (typeof live === 'boolean' && live === coerceCfnBoolean(declared));

/** One read block as AWS reports it, against what `declared` makes it. */
function holdsBlock(key: string, declared: unknown, provisioned: boolean, live: unknown): boolean {
  const onDemand = key === TABLE_READ_ON_DEMAND_KEY;
  const sent = onDemand === provisioned ? undefined : asRecord(declared);
  if (sent !== undefined && !onDemand && sent['ReadCapacityAutoScalingSettings'] !== undefined) {
    const name = 'ReadCapacityAutoScalingSettings';
    const now = asRecord(live);
    return (
      now !== undefined && Object.keys(now).length === 1 && holdsScaling(now[name], sent[name])
    );
  }
  const unit = onDemand ? 'MaxReadRequestUnits' : 'ReadCapacityUnits';
  const value = sent?.[unit] === undefined ? NO_LIMIT : coerceCfnInteger(sent[unit]);
  if (value === undefined) return false;
  if (value === NO_LIMIT) return live === undefined;
  const now = asRecord(live);
  return now !== undefined && Object.keys(now).length === 1 && now[unit] === value;
}

const listOf = (value: unknown): Bag[] =>
  Array.isArray(value) ? value.map(asRecord).filter((entry) => entry !== undefined) : [];

/** AWS holds one read setting, which the table level or its index declares and `Replicas` shows. */
export function getMirroredMembers(
  this: DynamoDBGlobalTableProvider,
  resourceType: string,
  properties: Bag,
  baseline: Bag
): MirroredMember[] {
  if (resourceType !== 'AWS::DynamoDB::GlobalTable') return [];
  const mode = properties['BillingMode'] ?? 'PROVISIONED';
  if (mode !== 'PROVISIONED' && mode !== 'PAY_PER_REQUEST') return [];
  const provisioned = mode === 'PROVISIONED';
  const indexes = desiredIndexEntriesByName(properties['GlobalSecondaryIndexes']);
  const earlier = listOf(baseline['Replicas']);
  return listOf(properties['Replicas']).flatMap((replica) => {
    const region = replica['Region'];
    if (typeof region !== 'string') return [];
    const own = desiredIndexEntriesByName(replica['GlobalSecondaryIndexes']);
    const at = { by: 'Region', is: region };
    // The baseline may name an index the template no longer has.
    const names = new Set([
      ...indexes.keys(),
      ...listOf(
        earlier.find((entry) => entry['Region'] === region)?.['GlobalSecondaryIndexes']
      ).flatMap(({ IndexName }) => (typeof IndexName === 'string' ? [IndexName] : [])),
    ]);
    return [TABLE_READ_ON_DEMAND_KEY, TABLE_READ_PROVISIONED_KEY].flatMap((key) => [
      ...(replica[key] === undefined
        ? [
            {
              path: ['Replicas', at, key],
              holdsDeclared: (live: unknown) => holdsBlock(key, properties[key], provisioned, live),
            },
          ]
        : []),
      ...[...names]
        .filter((name) => own.get(name)?.[key] === undefined)
        .map((name) => ({
          path: ['Replicas', at, 'GlobalSecondaryIndexes', { by: 'IndexName', is: name }, key],
          holdsDeclared: (live: unknown) =>
            holdsBlock(key, indexes.get(name)?.[key], provisioned, live),
        })),
    ]);
  });
}

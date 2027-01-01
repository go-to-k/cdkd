import type { ResourceState } from '../../types/state.js';
import { recordInlinePolicyKeys } from '../inline-policy-claims.js';
import { nameKey, PRINCIPAL_NAME_FIELDS, principalKindOf } from '../inline-policy-claims/names.js';
import { isReplacementOp } from './plan/classify.js';
import type { CompletedOperation } from './types.js';
import { recordSetKey } from '../../provisioning/providers/route53/record-set-key.js';
import { isRedactedRecordedValue } from '../../provisioning/redacted-delete-address.js';

type Op = {
  logicalId: string;
  changeType?: string;
  resourceType?: string;
  physicalId?: string | undefined;
  previousState?: ResourceState | undefined;
  attemptedProperties?: Record<string, unknown> | undefined;
};

const ANY = '*';

const readable = (value: unknown): string =>
  typeof value === 'string' &&
  value !== '' &&
  !value.includes('{{resolve:') &&
  !isRedactedRecordedValue(value)
    ? value
    : ANY;

const listKeys = (family: string, list: unknown): string[][] =>
  Array.isArray(list) ? list.map((v) => [family, readable(v)]) : [[family, ANY]];

/** The targets a recorded id names, comma-separated; none when the id names nothing. */
const idKeys = (family: string, id: unknown): string[][] =>
  typeof id === 'string' && id !== ''
    ? id
        .split(',')
        .filter((t) => t !== '')
        .map((t) => [family, readable(t)])
    : [];

/** The zone a record set is in, by id; a zone named only by name keys as `ANY`. */
function zoneOf(props: Record<string, unknown>): string {
  const id = readable(props['HostedZoneId']);
  return id === ANY ? ANY : id.replace(/^\/?hostedzone\//, '');
}

/** The AWS-side objects, other than inline policies, a record writes in place, one slot each. */
function slotKeys(record: ResourceState | undefined): string[][] {
  if (record === undefined || record === null || typeof record !== 'object') return [];
  const props = record.properties ?? {};
  switch (record.resourceType) {
    case 'AWS::Route53::RecordSet':
      return [['r53', zoneOf(props), recordSetKey(props) ?? ANY]];
    case 'AWS::Route53::RecordSetGroup': {
      const zone = zoneOf(props);
      const sets = props['RecordSets'];
      if (!Array.isArray(sets)) return [['r53', zone, ANY]];
      return sets.map((r) =>
        typeof r === 'object' && r !== null && !Array.isArray(r)
          ? ['r53', zone, recordSetKey(r as Record<string, unknown>) ?? ANY]
          : ['r53', zone, ANY]
      );
    }
    case 'AWS::SQS::QueuePolicy':
      return [
        ...listKeys('sqs-policy', props['Queues']),
        ...idKeys('sqs-policy', record.physicalId),
        ...idKeys('sqs-policy', record.attributes?.['cdkd:WrittenQueues']),
      ];
    case 'AWS::SQS::QueueInlinePolicy':
      return [['sqs-policy', readable(props['Queue'])], ...idKeys('sqs-policy', record.physicalId)];
    case 'AWS::SNS::TopicPolicy':
      return [
        ...listKeys('sns-policy', props['Topics']),
        ...idKeys('sns-policy', record.physicalId),
      ];
    case 'AWS::SNS::TopicInlinePolicy':
      return [
        ['sns-policy', readable(props['TopicArn'])],
        ...idKeys('sns-policy', record.physicalId),
      ];
    case 'AWS::S3::BucketPolicy':
      return [['s3-policy', readable(props['Bucket'])], ...idKeys('s3-policy', record.physicalId)];
    case 'AWS::EC2::SubnetNetworkAclAssociation':
      return [['subnet-nacl', readable(props['SubnetId'])]];
    case 'AWS::EC2::SubnetRouteTableAssociation':
      return [['subnet-route-table', readable(props['SubnetId'])]];
    default:
      return [];
  }
}

function recordKeys(record: ResourceState | undefined): string[][] {
  return [
    ...recordInlinePolicyKeys(record, true).map((k) => JSON.parse(k) as string[]),
    ...slotKeys(record),
  ];
}

/** Every record an op's replay may write or remove: its current one, its old one, its attempt. */
function opKeys(op: Op, stateResources: Readonly<Record<string, ResourceState>>): string[][] {
  const current = Object.hasOwn(stateResources, op.logicalId)
    ? stateResources[op.logicalId]
    : undefined;
  const attempted =
    op.attemptedProperties !== undefined && op.resourceType !== undefined
      ? ({
          resourceType: op.resourceType,
          physicalId: op.physicalId ?? '',
          properties: op.attemptedProperties,
        } as ResourceState)
      : undefined;
  const keys = [...recordKeys(current), ...recordKeys(op.previousState), ...recordKeys(attempted)];
  // Deleting a principal deletes every inline policy on it, listed or not.
  const kind = principalKindOf(op.resourceType ?? current?.resourceType ?? '');
  if (kind !== undefined && principalDeleted(op, current)) {
    const named = [op.physicalId, current?.physicalId].filter(
      (id): id is string => typeof id === 'string' && id !== ''
    );
    for (const id of new Set(named)) keys.push([kind, nameKey(id), ANY]);
    // A failed CREATE with no id: the name it asked for, or any when unreadable.
    if (named.length === 0 && op.attemptedProperties !== undefined) {
      const asked = readable(op.attemptedProperties[PRINCIPAL_NAME_FIELDS[kind]]);
      keys.push([kind, asked === ANY ? ANY : nameKey(asked), ANY]);
    }
  }
  return keys;
}

/** Whether the op's replay deletes the principal: a CREATE it takes back, or a replacement. */
function principalDeleted(op: Op, current: ResourceState | undefined): boolean {
  if (op.changeType === 'CREATE')
    return current !== undefined || op.attemptedProperties !== undefined;
  return op.attemptedProperties === undefined
    ? isReplacementOp(op as CompletedOperation)
    : op.previousState !== undefined && op.previousState.physicalId !== op.physicalId;
}

const meets = (a: string, b: string): boolean => a === ANY || b === ANY || a === b;
const collide = (a: readonly string[][], b: readonly string[][]): boolean =>
  a.some((ka) =>
    b.some(
      (kb) => ka.length === kb.length && ka[0] === kb[0] && ka.every((p, i) => meets(p, kb[i]!))
    )
  );

/**
 * For each op, the other ops whose records (current, old or attempted) may name one AWS-side object
 * written in place: an inline policy on a principal, a Route 53 record set, a queue's, topic's or
 * bucket's policy, a subnet's ACL or route table. Replaying one while the other stays writes over
 * or removes what the other's record holds.
 */
export function sharedNameNeighbours(
  ops: readonly Op[],
  stateResources: Readonly<Record<string, ResourceState>>
): Map<string, string[]> {
  const keysOf = new Map<string, string[][]>();
  for (const op of ops) {
    const keys = opKeys(op, stateResources);
    if (keys.length > 0) keysOf.set(op.logicalId, [...(keysOf.get(op.logicalId) ?? []), ...keys]);
  }
  const out = new Map<string, string[]>();
  for (const [a, ka] of keysOf)
    for (const [b, kb] of keysOf)
      if (a !== b && collide(ka, kb)) out.set(a, [...(out.get(a) ?? []), b]);
  return out;
}

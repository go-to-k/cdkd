import type { ResourceState } from '../../types/state.js';
import { recordInlinePolicyKeys } from '../inline-policy-claims.js';
import {
  nameKey,
  POLICY_LIST_FIELDS,
  PRINCIPAL_NAME_FIELDS,
  principalKindOf,
} from '../inline-policy-claims/names.js';
import { isReplacementOp } from './plan/classify.js';
import type { CompletedOperation } from './types.js';
import { recordSetKey } from '../../provisioning/providers/route53/record-set-key.js';
import { isRedactedRecordedValue } from '../../provisioning/redacted-delete-address.js';
import { mentionsDynamicReference } from '../secret-redaction/recorded-secrecy.js';
import { TREE_SHARED_TYPES } from '../shared-id-types.js';
import {
  cascadeParentTypes,
  lambdaFunctionNameOf,
  parentNamingProperties,
} from '../child-of-recreated-parent.js';

type Op = {
  logicalId: string;
  changeType?: string;
  resourceType?: string;
  physicalId?: string | undefined;
  previousState?: ResourceState | undefined;
  attemptedProperties?: Record<string, unknown> | undefined;
};

const ANY = '*';
/** A literal nothing can spell: a masked, referenced or too-deep value, which may name any id. */
const OPAQUE = '\u0000opaque';

const readable = (value: unknown): string =>
  typeof value === 'string' &&
  value !== '' &&
  !mentionsDynamicReference(value) &&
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

/** Shared types keyed by the object they write; every other shared type keys as `[type, ANY]`. */
export const SLOT_ROW_TYPES: ReadonlySet<string> = new Set([
  'AWS::IAM::Policy',
  'AWS::Route53::RecordSet',
  'AWS::Route53::RecordSetGroup',
  'AWS::SQS::QueuePolicy',
  'AWS::SNS::TopicPolicy',
  'AWS::EC2::SubnetNetworkAclAssociation',
  'AWS::EC2::SubnetRouteTableAssociation',
  'AWS::IAM::UserToGroupAddition',
]);

/** The AWS-side objects, other than inline policies, a record writes in place, one slot each. */
function slotKeys(record: ResourceState | undefined): string[][] {
  if (record === undefined || record === null || typeof record !== 'object') return [];
  const props = record.properties ?? {};
  if (TREE_SHARED_TYPES.has(record.resourceType) && !SLOT_ROW_TYPES.has(record.resourceType))
    return [[record.resourceType, ANY]];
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
    case 'AWS::IAM::ManagedPolicy': {
      const arn = readable(record.physicalId);
      return (['role', 'group', 'user'] as const).flatMap((kind) => {
        const listed = props[POLICY_LIST_FIELDS[kind]];
        if (listed === undefined || listed === null) return [];
        const principals = Array.isArray(listed) ? (listed as unknown[]) : [undefined];
        return principals.map((p) => ['managed', kind, nameKey(p), arn]);
      });
    }
    case 'AWS::IAM::UserToGroupAddition': {
      const group = nameKey(props['GroupName']);
      const users = props['Users'];
      return Array.isArray(users)
        ? users.map((u) => ['membership', group, nameKey(u)])
        : [['membership', group, ANY]];
    }
    default: {
      const kind = principalKindOf(record.resourceType);
      if (kind === undefined) return [];
      const principal = nameKey(record.physicalId);
      const arns = props['ManagedPolicyArns'];
      const managed =
        arns === undefined || arns === null
          ? []
          : Array.isArray(arns)
            ? arns.map((a) => ['managed', kind, principal, readable(a)])
            : [['managed', kind, principal, ANY]];
      // A user's `Groups` writes the memberships a `UserToGroupAddition` writes too.
      const groups = kind === 'user' ? props['Groups'] : undefined;
      const memberships =
        groups === undefined || groups === null
          ? []
          : Array.isArray(groups)
            ? groups.map((g) => ['membership', nameKey(g), principal])
            : [['membership', ANY, principal]];
      return [...managed, ...memberships];
    }
  }
}

/** The slot family whose objects a delete of this type takes with it. */
const PARENT_SLOTS: Readonly<Record<string, string>> = {
  'AWS::SQS::Queue': 'sqs-policy',
  'AWS::SNS::Topic': 'sns-policy',
  'AWS::S3::Bucket': 's3-policy',
};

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
  // Deleting a principal or a parent deletes what is written on it, listed or not.
  const type = op.resourceType ?? current?.resourceType ?? '';
  const kind = principalKindOf(type);
  const parent = PARENT_SLOTS[type];
  if (cascadeDeletes(op, current)) {
    const named = [op.physicalId, current?.physicalId].filter(
      (id): id is string => typeof id === 'string' && id !== ''
    );
    // A failed CREATE with no id: the name it asked for, or any when unreadable.
    const asked =
      named.length === 0 && op.attemptedProperties !== undefined && kind !== undefined
        ? [readable(op.attemptedProperties[PRINCIPAL_NAME_FIELDS[kind]])]
        : [];
    if (named.length === 0 && op.attemptedProperties !== undefined && parent !== undefined)
      keys.push([parent, ANY]);
    for (const id of new Set([...named, ...asked])) {
      if (parent !== undefined) keys.push([parent, readable(id)]);
      if (kind !== undefined)
        keys.push([kind, nameKey(id), ANY], ['managed', kind, nameKey(id), ANY]);
    }
  }
  return keys;
}

/** Whether the op's replay deletes a principal or a parent, which takes what is written on it. */
const CASCADE_PARENT_TYPES = cascadeParentTypes();
function cascadeDeletes(op: Op, current: ResourceState | undefined): boolean {
  const type = op.resourceType ?? current?.resourceType ?? '';
  return (
    (principalKindOf(type) !== undefined ||
      PARENT_SLOTS[type] !== undefined ||
      CASCADE_PARENT_TYPES.has(type)) &&
    replayDeletes(op, current)
  );
}

/**
 * Whether a child's records are of a type a delete of `parentType` takes (the measured child
 * table). By type, not by name: a child can name its parent by spellings the ids do not show.
 */
function childOfType(child: ReadonlyArray<string | undefined>, parentType: string): boolean {
  return child.some(
    (type) =>
      !KEYED_CHILD_TYPES.has(type ?? '') &&
      parentNamingProperties(type ?? '').some(({ parentTypes }) => parentTypes.includes(parentType))
  );
}

/** Children whose slot keys already meet their parent's delete keys, an unreadable name as any. */
export const KEYED_CHILD_TYPES: ReadonlySet<string> = new Set([
  'AWS::IAM::Policy',
  'AWS::IAM::RolePolicy',
  'AWS::IAM::UserPolicy',
  'AWS::IAM::GroupPolicy',
  'AWS::SQS::QueuePolicy',
  'AWS::SQS::QueueInlinePolicy',
  'AWS::SNS::TopicPolicy',
  'AWS::SNS::TopicInlinePolicy',
  'AWS::S3::BucketPolicy',
]);

const LAMBDA_PARENT_TYPES: ReadonlySet<string> = new Set([
  'AWS::Lambda::Function',
  'AWS::Lambda::Alias',
  'AWS::Lambda::Version',
]);

/** Whether the op's replay deletes its resource: a CREATE it takes back, or a replacement. */
function replayDeletes(op: Op, current: ResourceState | undefined): boolean {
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
 * Every readable string a record holds in its properties, however deep, case-folded for every id
 * (IAM names ignore case; elsewhere it over-holds). A value matches an id only whole; a masked or
 * referenced one may be any id, and adds `OPAQUE`; a bare `*` names nothing.
 */
function literals(value: unknown, out: Set<string>, depth = 0): void {
  if (typeof value === 'string') {
    if (value !== '' && value !== ANY)
      out.add(readable(value) === ANY ? OPAQUE : value.toLowerCase());
  } else if (value !== null && typeof value === 'object') {
    if (depth >= 32) out.add(OPAQUE);
    else for (const v of Object.values(value)) literals(v, out, depth + 1);
  }
}

/** Whether the naming op's current record lists the named one: the dependency rule holds that. */
function recordedEdge(
  a: string,
  b: string,
  stateResources: Readonly<Record<string, ResourceState>>
): boolean {
  const record = Object.hasOwn(stateResources, a) ? stateResources[a] : undefined;
  return Array.isArray(record?.dependencies) && record.dependencies.includes(b);
}

/**
 * The ids an op's resource answers to: its physical ids and `Arn`, or with `all`, every string
 * attribute it records too (a URL, a queue name), which over-holds only.
 */
function idsOf(op: Op, current: ResourceState | undefined, all: boolean): string[] {
  return [op.physicalId, current, op.previousState].flatMap((v) => {
    const r = typeof v === 'object' && v !== null ? v : undefined;
    const attributes = r?.attributes ?? {};
    const ids =
      r === undefined
        ? [v]
        : [r.physicalId, ...(all ? Object.values(attributes) : [attributes['Arn']])];
    return ids.filter((id): id is string => typeof id === 'string' && readable(id) !== ANY);
  });
}

/** Each recorded resource's logical ids by `[type, id]`, an id its exact physical id or `Arn`. */
function recordIdsByType(
  stateResources: Readonly<Record<string, ResourceState>>
): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const [logicalId, r] of Object.entries(stateResources)) {
    if (r === null || typeof r !== 'object') continue;
    for (const id of [r.physicalId, r.attributes?.['Arn']]) {
      if (typeof id !== 'string' || readable(id) === ANY) continue;
      const key = JSON.stringify([r.resourceType, id]);
      out.set(key, (out.get(key) ?? new Set()).add(logicalId));
    }
  }
  return out;
}

/** An op's own ids (physical id, `Arn`), each under the type of the record that holds it. */
function typedOwnIds(op: Op, current: ResourceState | undefined): Array<[string, string]> {
  const out: Array<[string, unknown]> = [
    [op.resourceType ?? current?.resourceType ?? '', op.physicalId],
  ];
  for (const r of [current, op.previousState])
    if (r !== undefined && r !== null && typeof r === 'object')
      out.push([r.resourceType, r.physicalId], [r.resourceType, r.attributes?.['Arn']]);
  return out.filter(
    (e): e is [string, string] => typeof e[1] === 'string' && readable(e[1]) !== ANY
  );
}

/**
 * What a neighbour is to an op: a writer of one object (`slot`), the same resource (`twin`), a
 * parent whose delete may take it or a child it may take, the function it names or an op naming
 * its function, an op an unreadable value of its own may name or one whose unreadable value may
 * name it, or an op its record names or one whose record names it.
 */
export type ShareHow =
  | 'slot'
  | 'twin'
  | 'parent'
  | 'child'
  | 'function'
  | 'names-function'
  | 'may-name'
  | 'unreadable'
  | 'named'
  | 'names';

/**
 * For each op, the other ops whose records (current, old or attempted) may name one AWS-side object
 * written in place: an inline policy on a principal, a Route 53 record set, a queue's, topic's or
 * bucket's policy, a subnet's ACL or route table, a managed policy attachment, any object of another
 * shared type; an op of the same type and id; an op whose record names another's resource by a
 * literal id (no recorded dependency), both ways, or by an unreadable one, a principal or parent.
 */
export function sharedNameNeighbours(
  ops: readonly Op[],
  stateResources: Readonly<Record<string, ResourceState>>
): Map<string, Map<string, ShareHow>> {
  const keysOf = new Map<string, string[][]>();
  const byId = new Map<string, Set<string>>();
  const byOwnId = new Map<string, Set<string>>();
  const named = new Map<string, Set<string>>();
  const acting = new Set<string>();
  const childTypes = new Map<string, Array<string | undefined>>();
  const parentType = new Map<string, string>();
  const lambdaNames = new Map<string, Set<string>>();
  const ownIds = new Map<string, Set<string>>();
  const typeOf = new Map<string, string | undefined>();
  const childRecords = new Map<string, Array<[string, Record<string, unknown> | undefined]>>();
  const idsLower = new Map<string, Set<string>>();
  const unnamedCreate = new Set<string>();
  for (const op of ops) {
    const current = Object.hasOwn(stateResources, op.logicalId)
      ? stateResources[op.logicalId]
      : undefined;
    const keys = opKeys(op, stateResources);
    if (keys.length > 0) keysOf.set(op.logicalId, [...(keysOf.get(op.logicalId) ?? []), ...keys]);
    // A completed CREATE whose record is gone sends nothing: no one reads what it would touch.
    const acts =
      op.changeType !== 'CREATE' || current !== undefined || op.attemptedProperties !== undefined;
    if (acts) {
      acting.add(op.logicalId);
      for (const id of idsOf(op, current, true).map((i) => i.toLowerCase()))
        byId.set(id, (byId.get(id) ?? new Set()).add(op.logicalId));
      // Records of one type under one id write one object; a row type's id may not be whole.
      for (const [type, id] of typedOwnIds(op, current)) {
        if (SLOT_ROW_TYPES.has(type)) continue;
        const key = JSON.stringify([type, id]);
        byOwnId.set(key, (byOwnId.get(key) ?? new Set()).add(op.logicalId));
      }
    }
    // A Lambda function, alias or version op that acts: any reader naming its function is a neighbour.
    const opType = op.resourceType ?? current?.resourceType ?? '';
    if (acts && LAMBDA_PARENT_TYPES.has(opType)) {
      const asked = op.attemptedProperties?.['FunctionName'];
      const names = [op.physicalId, current?.physicalId, op.previousState?.physicalId, asked]
        .filter((id): id is string => typeof id === 'string' && readable(id) !== ANY)
        .flatMap((id) => lambdaFunctionNameOf(id.toLowerCase()) ?? []);
      lambdaNames.set(op.logicalId, new Set([...(lambdaNames.get(op.logicalId) ?? []), ...names]));
    }
    childTypes.set(op.logicalId, [
      ...(childTypes.get(op.logicalId) ?? []),
      current?.resourceType,
      op.previousState?.resourceType,
      op.attemptedProperties === undefined ? undefined : op.resourceType,
    ]);
    if (cascadeDeletes(op, current)) {
      const type = op.resourceType ?? current?.resourceType ?? '';
      parentType.set(op.logicalId, type);
    }
    const found = named.get(op.logicalId) ?? new Set<string>();
    for (const r of [current?.properties, op.previousState?.properties, op.attemptedProperties])
      literals(r, found);
    named.set(op.logicalId, found);
    childRecords.set(op.logicalId, [
      ...(childRecords.get(op.logicalId) ?? []),
      ...(current === undefined
        ? []
        : [[current.resourceType, current.properties] as [string, Record<string, unknown>]]),
      ...(op.previousState === undefined
        ? []
        : [
            [op.previousState.resourceType, op.previousState.properties] as [
              string,
              Record<string, unknown>,
            ],
          ]),
      ...(op.attemptedProperties === undefined || op.resourceType === undefined
        ? []
        : [[op.resourceType, op.attemptedProperties] as [string, Record<string, unknown>]]),
    ]);
    idsLower.set(
      op.logicalId,
      new Set([
        ...(idsLower.get(op.logicalId) ?? []),
        ...idsOf(op, current, true).map((i) => i.toLowerCase()),
      ])
    );
    if (
      op.changeType === 'CREATE' &&
      (typeof op.physicalId !== 'string' || readable(op.physicalId) === ANY)
    )
      unnamedCreate.add(op.logicalId);
    const own = idsOf(op, current, false);
    ownIds.set(op.logicalId, new Set([...(ownIds.get(op.logicalId) ?? []), ...own]));
    typeOf.set(op.logicalId, op.resourceType ?? current?.resourceType);
  }
  const out = new Map<string, Map<string, ShareHow>>();
  // A record's own id names another record of its type only when both hold that exact id: a copy,
  // which the twin rule links unless the type's id is not whole.
  const sameRecordedName = (a: string, b: string, value: string): boolean =>
    typeOf.get(a) === typeOf.get(b) &&
    [...(ownIds.get(a) ?? [])].some(
      (id) => id.toLowerCase() === value && (ownIds.get(b)?.has(id) ?? false)
    );
  // `toB` is what b is to a, `toA` what a is to b; the first rule linking a pair names it.
  const link = (a: string, b: string, toB: ShareHow, toA: ShareHow): void => {
    if (a === b) return;
    const fromA = out.get(a) ?? new Map<string, ShareHow>();
    const fromB = out.get(b) ?? new Map<string, ShareHow>();
    if (!fromA.has(b)) fromA.set(b, toB);
    if (!fromB.has(a)) fromB.set(a, toA);
    out.set(a, fromA).set(b, fromB);
  };
  for (const [a, ka] of keysOf)
    for (const [b, kb] of keysOf) if (collide(ka, kb)) link(a, b, 'slot', 'slot');
  for (const twins of byOwnId.values())
    for (const a of twins) for (const b of twins) link(a, b, 'twin', 'twin');
  const parentIds = recordIdsByType(stateResources);
  // A child whose every record names another recorded parent by its exact id or `Arn` names none
  // of b's copies, which are matched in any case.
  const namesOtherParent = (a: string, b: string, type: string): boolean => {
    if (unnamedCreate.has(b)) return false;
    const values: string[] = [];
    for (const [childType, props] of childRecords.get(a) ?? [])
      for (const { property, parentTypes } of parentNamingProperties(childType)) {
        if (!parentTypes.includes(type)) continue;
        const value = props?.[property];
        if (typeof value !== 'string' || readable(value) === ANY) return false;
        values.push(value);
      }
    return (
      values.length > 0 &&
      values.every(
        (v) =>
          !(idsLower.get(b)?.has(v.toLowerCase()) ?? false) &&
          [...(parentIds.get(JSON.stringify([type, v])) ?? [])].some((id) => id !== b)
      )
    );
  };
  for (const [a, types] of childTypes)
    for (const [b, type] of parentType)
      if (childOfType(types, type) && !namesOtherParent(a, b, type)) link(a, b, 'parent', 'child');
  // A value naming a function, by any address form or qualifier, reads what that function's op writes.
  const fnNamed = new Map(
    [...named].map(([a, found]) => [
      a,
      new Set([...found].flatMap((v) => (v === OPAQUE ? [] : (lambdaFunctionNameOf(v) ?? [])))),
    ])
  );
  for (const [a, fns] of fnNamed)
    for (const [b, names] of lambdaNames)
      if ([...names].some((n) => fns.has(n))) link(a, b, 'function', 'names-function');
  for (const [a, found] of named) {
    // An unreadable value may name any resource: whatever acts may write or take what it names.
    if (found.has(OPAQUE)) for (const b of acting) link(a, b, 'may-name', 'unreadable');
    for (const value of found)
      for (const b of byId.get(value) ?? [])
        if (!sameRecordedName(a, b, value) && !recordedEdge(a, b, stateResources))
          link(a, b, 'named', 'names');
  }
  return out;
}

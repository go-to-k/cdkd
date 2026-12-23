/**
 * A sibling record whose value is redacted cannot be matched to the member it wrote, so a live
 * member that may be its own is never compared, printed, reverted or stored as the parent's.
 */
import { scalarText } from '../comparable-scalars.js';
import { isRedactedRecordedValue } from '../redacted-delete-address.js';
import {
  cfnIngressPortValue,
  declaresEgressRules,
  sgCidrKey,
  sgProtocolKey,
} from '../sg-rule-identity.js';
import type { ReadCurrentStateContext } from '../../types/resource.js';
import { SG_PEER_KEYS, recordedRuleIdOf, sgRuleOwnershipIdentity } from '../sg-sibling-rules.js';
import {
  SIBLING_OWNED_ROWS,
  analyzerName,
  bareZoneId,
  ecsClusterNameOf,
  getAt,
  isPlainRecord,
  textOf,
  withAt,
} from './rows.js';

export interface RedactedSiblingRecord {
  resourceType: string;
  physicalId?: string | undefined;
  properties?: Record<string, unknown> | undefined;
  attributes?: Readonly<Record<string, unknown>> | undefined;
  /** An earlier copy of a record that is still there, so a member the parent declares is its own. */
  past?: true;
}

type Siblings = Readonly<Record<string, RedactedSiblingRecord>> | undefined;
type Bag = Record<string, unknown>;
type SgKey = 'SecurityGroupIngress' | 'SecurityGroupEgress';

const SG_PARENT = 'AWS::EC2::SecurityGroup';

interface MemberField {
  name: string;
  fold?: true;
  read?: (properties: Record<string, unknown>, physicalId: string | undefined) => unknown;
}

export interface RedactedSiblingSpec {
  child: string;
  parent: string;
  key: string;
  parentFields: readonly string[];
  /** Any one readable field is enough to name the parent. */
  alternatives?: true;
  parentIds?: (physicalId: string) => string[];
  refId?: (reference: string) => string;
  foldParent?: true;
  applies?: (properties: Record<string, unknown>) => boolean;
  /** Absent: the sibling owns the whole key. */
  fields?: readonly MemberField[];
  scalarMembers?: true;
  /** An undeclared IAM grant stays reported unless the sibling hides the grant itself. */
  grant?: true;
  emptyMeansAbsent?: boolean;
  /** A whole key the parent may declare too, told apart by statement id. */
  statementId?: string;
  /** Properties of the parent that make AWS choose the value itself. */
  chosenByAws?: readonly string[];
}

type RowKey = `${string}|${string}|${string}`;
type RowSpec = Omit<
  RedactedSiblingSpec,
  'child' | 'parent' | 'key' | 'parentIds' | 'emptyMeansAbsent'
>;

const hookName: MemberField = {
  name: 'LifecycleHookName',
  read: (properties, physicalId) => {
    const parts = typeof physicalId === 'string' ? physicalId.split('|') : [];
    return properties['LifecycleHookName'] ?? (parts.length === 2 ? parts[1] : undefined);
  },
};

// IAM policy names are unique on a principal whatever their case, so the document decides nothing.
const inlinePolicy = (parentField: string): RowSpec => ({
  parentFields: [parentField],
  foldParent: true,
  fields: [{ name: 'PolicyName', fold: true }],
  grant: true,
});

const ROW_SPECS: Readonly<Record<RowKey, RowSpec>> = {
  'AWS::ECS::ClusterCapacityProviderAssociations|AWS::ECS::Cluster|CapacityProviders': {
    parentFields: ['Cluster'],
    refId: ecsClusterNameOf,
  },
  'AWS::ECS::ClusterCapacityProviderAssociations|AWS::ECS::Cluster|DefaultCapacityProviderStrategy':
    { parentFields: ['Cluster'], refId: ecsClusterNameOf },
  'AWS::SNS::Subscription|AWS::SNS::Topic|Subscription': {
    parentFields: ['TopicArn'],
    fields: [{ name: 'Protocol' }, { name: 'Endpoint' }],
  },
  'AWS::AutoScaling::LifecycleHook|AWS::AutoScaling::AutoScalingGroup|LifecycleHookSpecificationList':
    { parentFields: ['AutoScalingGroupName'], fields: [hookName] },
  'AWS::EMR::InstanceGroupConfig|AWS::EMR::Cluster|Instances.TaskInstanceGroups': {
    parentFields: ['JobFlowId'],
    fields: [{ name: 'Name' }, { name: 'InstanceType' }],
    applies: (p) => p['InstanceRole'] === 'TASK' || isRedactedRecordedValue(p['InstanceRole']),
  },
  'AWS::EMR::InstanceFleetConfig|AWS::EMR::Cluster|Instances.TaskInstanceFleets': {
    parentFields: ['ClusterId'],
    fields: [{ name: 'Name' }],
    applies: (p) =>
      p['InstanceFleetType'] === 'TASK' || isRedactedRecordedValue(p['InstanceFleetType']),
  },
  'AWS::EC2::VolumeAttachment|AWS::EC2::Instance|Volumes': {
    parentFields: ['InstanceId'],
    fields: [{ name: 'VolumeId' }],
  },
  'AWS::EC2::NetworkInterfaceAttachment|AWS::EC2::Instance|NetworkInterfaces': {
    parentFields: ['InstanceId'],
    fields: [{ name: 'NetworkInterfaceId' }, { name: 'DeviceIndex' }],
  },
  'AWS::EC2::EIPAssociation|AWS::EC2::EIP|InstanceId': {
    parentFields: ['AllocationId', 'EIP'],
    alternatives: true,
  },
  'AWS::Route53::QueryLoggingConfig|AWS::Route53::HostedZone|QueryLoggingConfig': {
    parentFields: ['HostedZoneId'],
    refId: bareZoneId,
  },
  'AWS::AccessAnalyzer::ArchiveRule|AWS::AccessAnalyzer::Analyzer|ArchiveRules': {
    parentFields: ['AnalyzerName'],
    refId: analyzerName,
    fields: [{ name: 'RuleName' }],
  },
  'AWS::IAM::Policy|AWS::IAM::Role|Policies': inlinePolicy('Roles'),
  'AWS::IAM::Policy|AWS::IAM::User|Policies': inlinePolicy('Users'),
  'AWS::IAM::Policy|AWS::IAM::Group|Policies': inlinePolicy('Groups'),
  'AWS::IAM::RolePolicy|AWS::IAM::Role|Policies': inlinePolicy('RoleName'),
  'AWS::IAM::UserPolicy|AWS::IAM::User|Policies': inlinePolicy('UserName'),
  'AWS::IAM::GroupPolicy|AWS::IAM::Group|Policies': inlinePolicy('GroupName'),
};

export const REDACTED_SIBLING_SPECS: readonly RedactedSiblingSpec[] = [
  ...SIBLING_OWNED_ROWS.flatMap((row): RedactedSiblingSpec[] => {
    const spec = ROW_SPECS[`${row.child}|${row.parent}|${row.key}`];
    if (spec === undefined) return [];
    return [
      {
        ...spec,
        child: row.child,
        parent: row.parent,
        key: row.key,
        ...(row.parentIds && { parentIds: row.parentIds }),
        ...(row.emptyMeansAbsent && { emptyMeansAbsent: true }),
      },
    ];
  }),
  {
    child: 'AWS::IAM::UserToGroupAddition',
    parent: 'AWS::IAM::User',
    key: 'Groups',
    parentFields: ['Users'],
    foldParent: true,
    fields: [{ name: 'GroupName', fold: true }],
    scalarMembers: true,
    grant: true,
  },
  {
    child: 'Custom::S3BucketNotifications',
    parent: 'AWS::S3::Bucket',
    key: 'NotificationConfiguration',
    parentFields: ['BucketName'],
  },
  {
    child: 'AWS::Events::EventBusPolicy',
    parent: 'AWS::Events::EventBus',
    key: 'Policy',
    parentFields: ['EventBusName'],
    statementId: 'StatementId',
  },
  {
    child: 'AWS::EC2::SubnetCidrBlock',
    parent: 'AWS::EC2::Subnet',
    key: 'Ipv6CidrBlock',
    parentFields: ['SubnetId'],
    chosenByAws: ['Ipv6IpamPoolId', 'Ipv6NetmaskLength'],
  },
  {
    child: 'AWS::EC2::VPCEncryptionControl',
    parent: 'AWS::EC2::VPC',
    key: 'VpcEncryptionControl',
    parentFields: ['VpcId'],
  },
  ...(['SecurityGroupIngress', 'SecurityGroupEgress'] as const).map((key): RedactedSiblingSpec => ({
    child: `AWS::EC2::${key}`,
    parent: SG_PARENT,
    key,
    parentFields: ['GroupId'],
    fields: [],
  })),
];

export const SPECS_BY_PARENT = new Map<string, RedactedSiblingSpec[]>();
for (const spec of REDACTED_SIBLING_SPECS) {
  SPECS_BY_PARENT.set(spec.parent, [...(SPECS_BY_PARENT.get(spec.parent) ?? []), spec]);
}
const PARENT_FIELDS = new Map<string, Set<string>>();
for (const spec of REDACTED_SIBLING_SPECS) {
  const fields =
    PARENT_FIELDS.get(spec.child) ?? new Set(spec.parent === SG_PARENT ? ['GroupName'] : []);
  for (const field of spec.parentFields) fields.add(field);
  PARENT_FIELDS.set(spec.child, fields);
}

export type Match = 'yes' | 'maybe' | 'no';

interface Claim {
  logicalId: string;
  record: RedactedSiblingRecord;
  properties: Bag;
  parentKnown: boolean;
  /** Redacted somewhere other than in what names the parent, so the member may show a secret. */
  secretInMember: boolean;
  secretFields: string[];
}

interface ClaimedKey {
  spec: RedactedSiblingSpec;
  path: string[];
  claims: Claim[];
}

const isSg = (spec: RedactedSiblingSpec): boolean => spec.parent === SG_PARENT;
const directionOf = (spec: RedactedSiblingSpec): 'ingress' | 'egress' =>
  (spec.key as SgKey) === 'SecurityGroupIngress' ? 'ingress' : 'egress';

const foldedText = (value: unknown, fold: true | undefined): unknown => {
  const text = scalarText(value);
  return fold && typeof text === 'string' ? text.toLowerCase() : text;
};

/** `undefined` when the record cannot tell whether it names this parent. */
export function namesParent(
  spec: RedactedSiblingSpec,
  properties: Bag,
  parentId: string,
  groupNames: readonly unknown[]
): boolean | undefined {
  const ids = new Set(
    (spec.parentIds?.(parentId) ?? [parentId]).map((id) => foldedText(id, spec.foldParent))
  );
  const refs = spec.parentFields
    .flatMap((field) => {
      const value = properties[field];
      return Array.isArray(value) ? value : [value];
    })
    .filter((ref) => ref !== undefined && ref !== null);
  if (isSg(spec) && refs.length === 0) {
    const name = properties['GroupName'];
    if (name === undefined || name === null) return false;
    if (isRedactedRecordedValue(name) || groupNames.length === 0) return undefined;
    return groupNames.includes(name) ? undefined : false;
  }
  const readable = refs.filter(
    (ref): ref is string => typeof ref === 'string' && !isRedactedRecordedValue(ref)
  );
  if (
    readable.some((ref) => ids.has(foldedText(spec.refId ? spec.refId(ref) : ref, spec.foldParent)))
  ) {
    return true;
  }
  if (spec.alternatives && readable.length > 0) return false;
  return readable.length === refs.length ? false : undefined;
}

export const identityKeys = (spec: RedactedSiblingSpec): ReadonlySet<string> =>
  new Set(
    isSg(spec)
      ? ['IpProtocol', 'FromPort', 'ToPort', ...SG_PEER_KEYS[directionOf(spec)]]
      : (spec.fields ?? []).map((f) => f.name)
  );

function secretFieldsOf(
  spec: RedactedSiblingSpec,
  properties: Bag,
  physicalId: string | undefined
): string[] {
  if (!isSg(spec)) {
    return (spec.fields ?? [])
      .filter((f) =>
        isRedactedRecordedValue(f.read ? f.read(properties, physicalId) : properties[f.name])
      )
      .map((f) => f.name);
  }
  const out = [...identityKeys(spec)].filter((key) => isRedactedRecordedValue(properties[key]));
  // AWS reports the named group by id.
  return out.includes('SourceSecurityGroupName') ? [...out, 'SourceSecurityGroupId'] : out;
}

function claimsOn(
  parentType: string,
  parentId: string | undefined,
  siblings: Siblings,
  groupNames: readonly unknown[] = []
): ClaimedKey[] {
  const specs = SPECS_BY_PARENT.get(parentType);
  if (specs === undefined || typeof parentId !== 'string' || parentId === '') return [];
  const redacted = Object.entries(siblings ?? {}).filter(
    ([, record]) =>
      PARENT_FIELDS.has(record.resourceType) &&
      isPlainRecord(record.properties) &&
      isRedactedRecordedValue(record.properties)
  );
  if (redacted.length === 0) return [];
  const byKey = new Map<string, ClaimedKey>();
  for (const spec of specs) {
    for (const [logicalId, record] of redacted) {
      const properties = record.properties!;
      if (record.resourceType !== spec.child || spec.applies?.(properties) === false) continue;
      const named = namesParent(spec, properties, parentId, groupNames);
      if (named === false) continue;
      const naming = PARENT_FIELDS.get(spec.child)!;
      const secretInMember = Object.entries(properties).some(
        ([key, value]) => !naming.has(key) && isRedactedRecordedValue(value)
      );
      if (!secretInMember && (named === true || spec.grant)) continue;
      const entry = byKey.get(spec.key) ?? { spec, path: spec.key.split('.'), claims: [] };
      byKey.set(spec.key, entry);
      entry.claims.push({
        logicalId,
        record,
        properties,
        parentKnown: named === true,
        secretInMember,
        secretFields: secretFieldsOf(spec, properties, record.physicalId),
      });
    }
  }
  return [...byKey.values()];
}

/** `moved`: the rule may have been given another protocol or port outside cdkd. */
function matchSgRule(
  source: Bag,
  rule: Bag,
  direction: 'ingress' | 'egress',
  moved: boolean
): Match {
  let unsure = moved;
  const hidden = (key: string): boolean =>
    isRedactedRecordedValue(source[key]) || isRedactedRecordedValue(rule[key]);
  if (moved || hidden('IpProtocol')) unsure = true;
  else if (sgProtocolKey(source['IpProtocol']) !== sgProtocolKey(rule['IpProtocol'])) return 'no';
  // EC2 reports no ports for a protocol that has none, whatever the rule declared.
  if (rule['FromPort'] != null || rule['ToPort'] != null) {
    for (const key of ['FromPort', 'ToPort']) {
      const [a, b] = [cfnIngressPortValue(source[key]), cfnIngressPortValue(rule[key])];
      if (moved || hidden(key) || Number.isNaN(a) || Number.isNaN(b)) unsure = true;
      else if (a !== b) return 'no';
    }
  } else if (source['FromPort'] != null || source['ToPort'] != null) unsure = true;
  const named = source['SourceSecurityGroupName'] != null;
  for (const key of SG_PEER_KEYS[direction]) {
    const [a, b] = [source[key] ?? null, rule[key] ?? null];
    if (named && key.startsWith('SourceSecurityGroup')) {
      if (
        key === 'SourceSecurityGroupId' &&
        b === null &&
        rule['SourceSecurityGroupName'] == null
      ) {
        return 'no';
      }
      unsure = true;
      continue;
    }
    if (a === null && b === null) continue;
    if (a === null || b === null) return 'no';
    // EC2 keeps the id over a change of address too: the secret description is still on the rule.
    const described = hidden('Description') && (rule['Description'] ?? '') !== '';
    if (hidden(key) || (moved && described)) unsure = true;
    else if (
      key.startsWith('Cidr') ? sgCidrKey(a) !== sgCidrKey(b) : scalarText(a) !== scalarText(b)
    )
      return 'no';
  }
  return unsure ? 'maybe' : 'yes';
}

export function matchMember(
  spec: RedactedSiblingSpec,
  source: Bag,
  physicalId: string | undefined,
  member: Bag,
  moved = false
): Match {
  if (isSg(spec)) return matchSgRule(source, member, directionOf(spec), moved);
  let unsure = false;
  for (const field of spec.fields ?? []) {
    const want = field.read ? field.read(source, physicalId) : source[field.name];
    const have = member[field.name];
    if (
      want == null ||
      have == null ||
      isRedactedRecordedValue(want) ||
      isRedactedRecordedValue(have)
    )
      unsure = true;
    else if (foldedText(want, field.fold) !== foldedText(have, field.fold)) return 'no';
  }
  return unsure ? 'maybe' : 'yes';
}

export function memberBag(spec: RedactedSiblingSpec, member: unknown): Bag | undefined {
  if (spec.scalarMembers) return { [spec.fields![0]!.name]: member };
  return isPlainRecord(member) ? member : undefined;
}

function identityOf(spec: RedactedSiblingSpec, member: unknown): string | undefined {
  const bag = memberBag(spec, member);
  if (bag === undefined) return undefined;
  if (isSg(spec)) return sgRuleOwnershipIdentity(bag, directionOf(spec));
  const values = (spec.fields ?? []).map((f) => bag[f.name]);
  if (values.some((v) => v == null || isRedactedRecordedValue(v))) return undefined;
  return JSON.stringify((spec.fields ?? []).map((f) => foldedText(bag[f.name], f.fold)));
}

const DEFAULT_EGRESS = [{ CidrIp: '0.0.0.0/0' }, { CidrIpv6: '::/0' }].map((peer) =>
  sgRuleOwnershipIdentity({ IpProtocol: '-1', ...peer }, 'egress')
);

/**
 * The one decision every caller applies:
 * - `parent` / `other`: certainly the parent's, or certainly no redacted sibling's. Compared,
 *   printed, stored and reverted.
 * - `sibling` / `shared`: may be a redacted sibling's (`shared`: may be one the parent declares
 *   too). Never stored, never removed by a revert; compared only where the read told the two apart.
 */
type Answer = 'parent' | 'other' | 'sibling' | 'shared';

export function declaredMatches(
  { spec, path }: Pick<ClaimedKey, 'spec' | 'path'>,
  properties: Bag | undefined,
  bag: Bag
): Match[] {
  const own = getAt(properties, path);
  return (Array.isArray(own) ? own : []).flatMap((entry) => {
    const declared = memberBag(spec, entry);
    const match = declared && matchMember(spec, declared, undefined, bag);
    return match === undefined || match === 'no' ? [] : [match];
  });
}

/** AWS adds this rule, with no description, to every group that declares no egress. */
export function isDefaultEgress(
  { spec, path }: Pick<ClaimedKey, 'spec' | 'path'>,
  properties: Bag | undefined,
  bag: Bag
): boolean {
  return (
    spec.key === 'SecurityGroupEgress' &&
    !declaresEgressRules(getAt(properties, path)) &&
    (bag['Description'] ?? '') === '' &&
    DEFAULT_EGRESS.includes(identityOf(spec, bag))
  );
}

function answerFor(
  claimed: ClaimedKey,
  properties: Bag | undefined,
  member: unknown,
  moved: ReadonlySet<string> = new Set()
): Answer {
  const { spec, claims } = claimed;
  const bag = memberBag(spec, member);
  if (bag === undefined) return 'other';
  if (isDefaultEgress(claimed, properties, bag)) return 'parent';
  const matches = claims.map((c) => ({
    claim: c,
    match: matchMember(spec, c.properties, c.record.physicalId, bag, moved.has(c.logicalId)),
  }));
  if (matches.every((m) => m.match === 'no')) return 'other';
  const own = declaredMatches(claimed, properties, bag);
  const matched = (match: Match): Claim[] => claims.filter((_c, i) => matches[i]!.match === match);
  const possible = matched('maybe').filter((c) => c.record.past !== true);
  if (own.includes('yes')) {
    if (!showsOnlyDeclared(claimed, properties, bag, possible, true)) return 'shared';
    if (showsOnlyDeclared(claimed, properties, bag, matched('yes'))) return 'parent';
  }
  // A certain match with the sibling too means its secret sits elsewhere in this very member.
  const siblingCertain = matches.some(
    (m) => m.match === 'yes' && m.claim.secretInMember && m.claim.record.past !== true
  );
  if (own.includes('yes') && !siblingCertain) return 'parent';
  return own.length > 0 ? 'shared' : 'sibling';
}

const declaredEntries = (claimed: ClaimedKey, properties: Bag | undefined): unknown[] => {
  const own = getAt(properties, claimed.path);
  return Array.isArray(own) ? own : [];
};

/** The member holds what the parent declares wherever a certain, or only `possible`, sibling hides it. */
function showsOnlyDeclared(
  claimed: ClaimedKey,
  properties: Bag | undefined,
  member: Bag,
  siblings: readonly Claim[],
  possible = false
): boolean {
  const { spec } = claimed;
  const identity = identityKeys(spec);
  const naming = PARENT_FIELDS.get(spec.child)!;
  return declaredEntries(claimed, properties).some((entry) => {
    const declared = memberBag(spec, entry);
    if (declared === undefined || matchMember(spec, declared, undefined, member) !== 'yes') {
      return false;
    }
    const same = (key: string): boolean =>
      textOf(member[key] ?? '', key === 'PolicyDocument') ===
      textOf(declared[key] ?? '', key === 'PolicyDocument');
    if (Object.keys({ ...member, ...declared }).every(same)) return true;
    return siblings.every((c) =>
      Object.entries(c.properties)
        .filter(([key, value]) => !naming.has(key) && isRedactedRecordedValue(value))
        .every(([key]) =>
          possible
            ? identity.has(key) || same(key)
            : (key in member || key in declared || key === 'Description') && same(key)
        )
    );
  });
}

const mayBeSiblings = (answer: Answer): boolean => answer === 'sibling' || answer === 'shared';

/**
 * The siblings whose rule may have left the protocol and ports they record: EC2 keeps a rule's id
 * while those change. Another rule on the recorded port proves nothing, so without the id this is
 * every one of them, and any rule with the same kind of peer may be theirs.
 */
function movedSiblings({ spec, claims }: ClaimedKey): Set<string> {
  return new Set(isSg(spec) ? claims.filter((c) => c.secretInMember).map((c) => c.logicalId) : []);
}

function showsNoSecret({ spec, claims }: ClaimedKey, member: unknown): boolean {
  const bag = memberBag(spec, member)!;
  return claims
    .filter((c) => matchMember(spec, c.properties, c.record.physicalId, bag, isSg(spec)) !== 'no')
    .every(
      (c) =>
        c.secretFields.length > 0 &&
        c.secretFields.every((f) => bag[f] == null || isRedactedRecordedValue(bag[f]))
    );
}

export function statementsOf(value: unknown): { policy: Bag; statements: unknown[] } | undefined {
  let policy = value;
  if (typeof policy === 'string') {
    try {
      policy = JSON.parse(policy) as unknown;
    } catch {
      return undefined;
    }
  }
  if (!isPlainRecord(policy)) return undefined;
  const statement = policy['Statement'];
  // A policy may hold its only statement without a list.
  const statements = isPlainRecord(statement) ? [statement] : statement;
  if (!Array.isArray(statements)) return undefined;
  return { policy: { ...policy, Statement: statements }, statements };
}

/** A key the sibling owns whole: what of `value` is certainly not the sibling's. */
function splitWhole(
  { spec, path, claims }: ClaimedKey,
  properties: Bag | undefined,
  value: unknown
): { kept: unknown; siblings: unknown[] } {
  const declared = getAt(properties, path);
  if (value === undefined || declared === undefined) return { kept: undefined, siblings: [] };
  const isDocument = spec.statementId !== undefined;
  if (
    !isRedactedRecordedValue(declared) &&
    textOf(declared, isDocument) === textOf(value, isDocument)
  ) {
    return { kept: value, siblings: [] };
  }
  const ids = claims.map((c) => (spec.statementId ? c.properties[spec.statementId] : undefined));
  const split = statementsOf(value);
  if (
    split === undefined ||
    ids.some((id) => typeof id !== 'string' || isRedactedRecordedValue(id)) ||
    split.statements.some((s) => !isPlainRecord(s) || typeof s['Sid'] !== 'string')
  ) {
    return { kept: undefined, siblings: [] };
  }
  const own = new Set((statementsOf(declared)?.statements ?? []).map((s) => textOf(s)));
  const isSibling = (s: unknown): boolean => ids.includes(sidOf(s)) && !own.has(textOf(s));
  const siblings = split.statements.filter(isSibling);
  if (siblings.length === 0) return { kept: value, siblings };
  return { kept: withStatements(value, (s) => !isSibling(s)), siblings };
}

export const sidOf = (statement: unknown): unknown => (statement as Bag | null)?.['Sid'];

/** A policy with only the statements `keep` takes and `added`, as text where it was text. */
export function withStatements(
  value: unknown,
  keep: (statement: unknown) => boolean,
  added: readonly unknown[] = []
): unknown {
  const split = statementsOf(value);
  if (split === undefined) return value;
  const policy = { ...split.policy, Statement: [...split.statements.filter(keep), ...added] };
  return typeof value === 'string' ? JSON.stringify(policy) : policy;
}

function withMembers(
  bag: Bag,
  claimed: ClaimedKey,
  properties: Bag | undefined,
  kept: unknown[]
): Bag {
  const absent =
    kept.length === 0 &&
    claimed.spec.emptyMeansAbsent === true &&
    getAt(properties, claimed.path) === undefined;
  return withAt(bag, claimed.path, absent ? undefined : kept);
}

/**
 * For a bag about to be stored: a member that may hold a sibling's secret is left out. `read`: the
 * bag is a fresh readback, so a security-group rule may be a sibling's on any port.
 */
export function withoutRedactedSiblingMembers(
  resourceType: string,
  physicalId: string | undefined,
  bag: Bag,
  properties: Bag | undefined,
  siblings: Siblings,
  read?: { previous: Readonly<Bag> | undefined; context: ReadCurrentStateContext | undefined }
): Bag {
  let out = bag;
  for (const found of claimsOn(resourceType, physicalId, siblings, groupNamesOf(properties, bag))) {
    const claims = found.claims.filter((c) => c.secretInMember);
    const value = getAt(out, found.path);
    if (value === undefined || claims.length === 0) continue;
    const claimed = { ...found, claims };
    if (claimed.spec.fields === undefined) {
      const { kept } = splitWhole(claimed, properties, value);
      if (kept !== value) out = withAt(out, claimed.path, kept);
      continue;
    }
    if (!Array.isArray(value)) continue;
    // The EC2 provider's read told the rules apart by id, unless it followed cdkd's own write.
    const unfiltered =
      read && (!readFiltered(claimed.spec, read.context) || read.context?.afterOwnWrite === true);
    const keep = unfiltered
      ? storable(claimed, properties, read.previous)
      : (m: unknown): boolean => !mayBeSiblings(answerFor(claimed, properties, m));
    const kept = value.filter((m) => keep(m) || showsNoSecret(claimed, m));
    if (kept.length !== value.length) {
      out = withMembers(out, claimed, properties, kept);
    }
  }
  return out;
}

/** A rule only its ports tell apart from a moved sibling's counts as known if it was recorded. */
function storable(
  claimed: ClaimedKey,
  properties: Bag | undefined,
  previous: Readonly<Bag> | undefined
): (member: unknown) => boolean {
  const moved = movedSiblings(claimed);
  const recorded = getAt(previous, claimed.path);
  const known = new Set(
    Array.isArray(recorded) ? recorded.map((m) => identityOf(claimed.spec, m)) : []
  );
  return (member) => {
    if (mayBeSiblings(answerFor(claimed, properties, member))) return false;
    if (moved.size === 0 || !mayBeSiblings(answerFor(claimed, properties, member, moved))) {
      return true;
    }
    const id = identityOf(claimed.spec, member);
    return id !== undefined && known.has(id);
  };
}

export function groupNamesOf(...bags: Array<Bag | undefined>): unknown[] {
  return bags
    .map((bag) => bag?.['GroupName'])
    .filter((name) => typeof name === 'string' && !isRedactedRecordedValue(name));
}

/**
 * The EC2 provider's read already left out what it could not prove to be the group's, by rule id
 * where it had one; only a `shared` rule is left to the caller.
 */
function readFiltered(
  spec: RedactedSiblingSpec,
  context: ReadCurrentStateContext | undefined
): boolean {
  return isSg(spec) && context?.ccApiRead !== true;
}

export interface RedactedSiblingComparison {
  baseline: Bag;
  aws: Bag;
  /** Live members left out of the comparison. */
  hidden: ReadonlyMap<string, readonly unknown[]>;
  /** Every live member a revert must leave alone, compared or not. */
  held: ReadonlyMap<string, readonly unknown[]>;
  /** The keys where a held member is compared, so stays reported after a revert. */
  reported: readonly string[];
}

/**
 * `baseline` has its secrets resolved. A member only its unresolved record can name is the
 * parent's own secret and stays compared.
 */
export function stripRedactedSiblingMembers(
  resourceType: string,
  physicalId: string | undefined,
  baseline: Bag,
  aws: Bag,
  properties: Bag | undefined,
  context: ReadCurrentStateContext | undefined
): RedactedSiblingComparison {
  let out = { baseline, aws };
  const hidden = new Map<string, readonly unknown[]>();
  const held = new Map<string, readonly unknown[]>();
  const reported: string[] = [];
  const names = groupNamesOf(properties, aws);
  for (const claimed of claimsOn(resourceType, physicalId, context?.siblings, names)) {
    const { spec, path } = claimed;
    const live = getAt(out.aws, path);
    const recorded = getAt(out.baseline, path);
    if (spec.fields === undefined) {
      const l = splitWhole(claimed, properties, live);
      const r = splitWhole(claimed, properties, recorded);
      // A statement AWS holds with another value under the same id is no longer the recorded one.
      const taken = l.siblings.map(sidOf);
      if (taken.length > 0) r.kept = withStatements(r.kept, (s) => !taken.includes(sidOf(s)));
      const undecided =
        (live !== undefined && l.kept === undefined) ||
        (recorded !== undefined && r.kept === undefined);
      if (live !== undefined && (undecided || l.kept !== live)) hidden.set(spec.key, [live]);
      if (!undecided && l.siblings.length > 0) held.set(`${spec.key}.Statement`, l.siblings);
      out = {
        baseline: withAt(out.baseline, path, undecided ? undefined : r.kept),
        aws: withAt(out.aws, path, undecided ? undefined : l.kept),
      };
      continue;
    }
    const filtered = readFiltered(spec, context);
    const list = Array.isArray(live) ? (live as unknown[]) : undefined;
    const moved = filtered ? undefined : movedSiblings(claimed);
    const idsIn = (members: unknown): Set<string | undefined> =>
      new Set(Array.isArray(members) ? members.map((m) => identityOf(spec, m)) : []);
    const written = idsIn(getAt(context?.driftBaseline ?? properties, path));
    const recordedIds = idsIn(recorded);
    const ownSecret = (m: unknown): boolean => {
      const id = identityOf(spec, m);
      return id !== undefined && recordedIds.has(id) && !written.has(id);
    };
    const settled = (m: unknown): Answer => {
      const answer = answerFor(claimed, properties, m, moved);
      return answer === 'shared' && ownSecret(m) ? 'parent' : answer;
    };
    const ambiguous = (list ?? []).filter((m) => mayBeSiblings(settled(m)));
    const left = filtered ? ambiguous.filter((m) => settled(m) === 'shared') : ambiguous;
    const keptLive = list?.filter((m) => !left.includes(m));
    if (ambiguous.length > 0) held.set(spec.key, ambiguous);
    if (keptLive !== undefined && left.length > 0) {
      hidden.set(spec.key, left);
      out = { ...out, aws: withMembers(out.aws, claimed, properties, keptLive) };
    }
    const liveIds = idsIn(keptLive);
    const isLive = (m: unknown): boolean => {
      const id = identityOf(spec, m);
      return id !== undefined && liveIds.has(id);
    };
    if (ambiguous.some((m) => !left.includes(m) && !recordedIds.has(identityOf(spec, m)))) {
      reported.push(spec.key);
    }
    if (!Array.isArray(recorded)) continue;
    const leftIds = idsIn(left);
    leftIds.delete(undefined);
    const keptRecorded = (recorded as unknown[]).filter((m) => {
      // One name or rule is one object in AWS, so the live one left out is this one too.
      if (leftIds.has(identityOf(spec, m))) return false;
      const answer = settled(m);
      if (answer === 'parent' || isLive(m)) return true;
      if (answer !== 'other') return false;
      // A rule the group does not declare and AWS lost may be a sibling's, recorded once moved.
      return !isSg(spec) || !isPlainRecord(m) || declaredMatches(claimed, properties, m).length > 0;
    });
    if (keptRecorded.length !== recorded.length) {
      out = { ...out, baseline: withMembers(out.baseline, claimed, properties, keptRecorded) };
    }
  }
  return { ...out, hidden, held, reported };
}

/**
 * A revert that rewrites a list sends back each live member that may be a redacted sibling's, in
 * place of a recorded one with the same identity.
 */
export function redactedSiblingRevertDesired(
  resourceType: string,
  physicalId: string | undefined,
  desired: Bag,
  aws: Bag,
  properties: Bag | undefined,
  context: ReadCurrentStateContext | undefined
): Bag {
  const compared = stripRedactedSiblingMembers(
    resourceType,
    physicalId,
    desired,
    aws,
    properties,
    context
  );
  let out = compared.baseline;
  for (const [key, members] of compared.held) {
    const path = key.split('.');
    const policy = path[1] === 'Statement' ? statementsOf(out[path[0]!])?.policy : undefined;
    if (policy) out = { ...out, [path[0]!]: policy };
    const list = getAt(out, path) ?? [];
    if (!Array.isArray(list))
      throw new Error(`${key} is not a list, so its members cannot be kept`);
    const spec = SPECS_BY_PARENT.get(resourceType)?.find((s) => s.key === key);
    const idOf = (m: unknown): unknown => (spec === undefined ? sidOf(m) : identityOf(spec, m));
    const heldIds = new Set(members.map(idOf));
    heldIds.delete(undefined);
    const texts = new Set(members.map((m) => JSON.stringify(m)));
    const others = (list as unknown[]).filter(
      (m) => texts.has(JSON.stringify(m)) || !heldIds.has(idOf(m))
    );
    const present = new Set(others.map((m) => JSON.stringify(m)));
    const missing = members.filter((m) => !present.has(JSON.stringify(m)));
    if (missing.length > 0 || others.length < list.length) {
      out = withAt(out, path, [...others, ...missing]);
    }
  }
  return out;
}

/** The keys a revert leaves reported, for the summary to name. */
export function redactedSiblingsWithheld(
  resourceType: string,
  physicalId: string | undefined,
  baseline: Bag,
  aws: Bag,
  properties: Bag | undefined,
  context: ReadCurrentStateContext | undefined
): Array<{ path: string; reason: string }> {
  const args = [resourceType, physicalId, baseline, aws, properties, context] as const;
  return stripRedactedSiblingMembers(...args).reported.map((path) => ({
    path,
    reason: `a live ${path} member matches a separate record that holds a redacted value, so it was kept. Declare it on this resource, or remove it in AWS yourself.`,
  }));
}

/**
 * The siblings that limit the comparison, by key; never a value. `uncompared`: keys drift skips, so
 * a member the rule id told apart from a sibling's is not reported either.
 */
export function redactedSiblingLimits(
  resourceType: string,
  physicalId: string | undefined,
  aws: Bag,
  properties: Bag | undefined,
  context: ReadCurrentStateContext | undefined,
  uncompared: readonly string[] = []
): Array<{ key: string; siblings: string[] }> {
  const { hidden, held } = stripRedactedSiblingMembers(
    resourceType,
    physicalId,
    {},
    aws,
    properties,
    context
  );
  const names = groupNamesOf(properties, aws);
  return claimsOn(resourceType, physicalId, context?.siblings, names).flatMap(
    ({ spec, claims }) => {
      const limiting =
        hidden.has(spec.key) || (uncompared.includes(spec.key) && held.has(spec.key))
          ? claims.filter((c) => spec.fields !== undefined || !c.parentKnown)
          : readFiltered(spec, context)
            ? claims.filter(
                (c) => c.secretFields.length > 0 && recordedRuleIdOf(c.record) === undefined
              )
            : [];
      return limiting.length === 0
        ? []
        : [{ key: spec.key, siblings: limiting.map((c) => c.logicalId) }];
    }
  );
}

export interface RedactedSiblingRuleId {
  id: string;
  /** False when the record may name another group: then an id this group lacks settles it. */
  onThisGroup: boolean;
}

/** By logical id, each redacted sibling that may be on this group and records a rule id. */
export function redactedSiblingSgRuleIds(
  groupId: string,
  groupName: string | undefined,
  siblings: Siblings
): Map<string, RedactedSiblingRuleId> {
  const out = new Map<string, RedactedSiblingRuleId>();
  const names = groupNamesOf({ GroupName: groupName });
  for (const { claims } of claimsOn(SG_PARENT, groupId, siblings, names)) {
    for (const claim of claims) {
      const id = recordedRuleIdOf(claim.record);
      if (id !== undefined && (claim.secretInMember || !claim.parentKnown)) {
        out.set(claim.logicalId, { id, onThisGroup: claim.parentKnown });
      }
    }
  }
  return out;
}

/**
 * Drops each live rule that may be a redacted sibling's, bar the siblings found by rule id.
 * `rules`: those no readable sibling owns.
 */
export function withoutUndecidedSiblingSgRules(
  key: SgKey,
  rules: Bag[],
  groupId: string,
  groupName: string | undefined,
  properties: Bag | undefined,
  context: ReadCurrentStateContext | undefined,
  decided: ReadonlySet<string>
): Bag[] {
  const names = groupNamesOf({ GroupName: groupName });
  const found = claimsOn(SG_PARENT, groupId, context?.siblings, names).find(
    (c) => c.spec.key === key
  );
  const claims = found?.claims.filter((c) => !decided.has(c.logicalId)) ?? [];
  if (found === undefined || claims.length === 0) return rules;
  const open = { ...found, claims };
  const previous = context?.previousBaseline ?? context?.driftBaseline;
  const keep = storable(open, properties, previous);
  // A rule the group may declare itself is left to the caller, which holds its resolved value.
  return rules.filter((rule) => keep(rule) || answerFor(open, properties, rule) === 'shared');
}

type StoredRecord = RedactedSiblingRecord & { observedProperties?: Bag | undefined };

/** The redacted records of `records` that can own a member of another record. */
export function redactedSiblingsAmong(
  records: Iterable<readonly [string, unknown]>
): Record<string, RedactedSiblingRecord> {
  const out: Record<string, RedactedSiblingRecord> = {};
  for (const [logicalId, record] of records) {
    if (
      isPlainRecord(record) &&
      typeof record['resourceType'] === 'string' &&
      PARENT_FIELDS.has(record['resourceType']) &&
      isRedactedRecordedValue(record['properties'])
    ) {
      out[logicalId] = record as unknown as RedactedSiblingRecord;
    }
  }
  return out;
}

export function storedBaselineWithoutRedactedSiblings(
  record: unknown,
  siblings: Record<string, RedactedSiblingRecord>,
  read?: Parameters<typeof withoutRedactedSiblingMembers>[5]
): Bag | undefined {
  if (!isPlainRecord(record) || !SPECS_BY_PARENT.has(record['resourceType'] as string)) {
    return undefined;
  }
  const { resourceType, physicalId, observedProperties, properties } =
    record as unknown as StoredRecord;
  if (!isPlainRecord(observedProperties)) return undefined;
  const next = withoutRedactedSiblingMembers(
    resourceType,
    physicalId,
    observedProperties,
    isPlainRecord(properties) ? properties : undefined,
    siblings,
    read
  );
  return next === observedProperties ? undefined : next;
}

/**
 * A sibling record whose value is redacted cannot be matched to the member it wrote, so a live
 * member that may be its own is never compared, printed, reverted or stored as the parent's.
 */
import { hasOwnKey } from '../../utils/own-keys.js';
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
  isPlainRecord,
} from './rows.js';

export interface RedactedSiblingRecord {
  resourceType: string;
  physicalId?: string | undefined;
  properties?: Record<string, unknown> | undefined;
  attributes?: Readonly<Record<string, unknown>> | undefined;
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
    fields: [{ name: 'NetworkInterfaceId' }],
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
  },
  {
    child: 'AWS::EC2::SubnetCidrBlock',
    parent: 'AWS::EC2::Subnet',
    key: 'Ipv6CidrBlock',
    parentFields: ['SubnetId'],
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

const SPECS_BY_PARENT = new Map<string, RedactedSiblingSpec[]>();
for (const spec of REDACTED_SIBLING_SPECS) {
  SPECS_BY_PARENT.set(spec.parent, [...(SPECS_BY_PARENT.get(spec.parent) ?? []), spec]);
}
const CHILD_TYPES: ReadonlySet<string> = new Set(REDACTED_SIBLING_SPECS.map((s) => s.child));

type Match = 'yes' | 'maybe' | 'no';

interface Claim {
  logicalId: string;
  record: RedactedSiblingRecord;
  properties: Bag;
  parentKnown: boolean;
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

function getAt(bag: unknown, path: readonly string[]): unknown {
  let node: unknown = bag;
  for (const segment of path) {
    if (!isPlainRecord(node) || !hasOwnKey(node, segment)) return undefined;
    node = node[segment];
  }
  return node;
}

function withAt(bag: Bag, path: readonly string[], value: unknown): Bag {
  const [head, ...rest] = path;
  if (head === undefined) return bag;
  if (rest.length > 0) {
    const child = bag[head];
    return isPlainRecord(child) ? { ...bag, [head]: withAt(child, rest, value) } : bag;
  }
  if (value !== undefined) return { ...bag, [head]: value };
  const { [head]: _removed, ...kept } = bag;
  return kept;
}

const foldedText = (value: unknown, fold: true | undefined): unknown => {
  const text = scalarText(value);
  return fold && typeof text === 'string' ? text.toLowerCase() : text;
};

/** `undefined` when the record cannot tell whether it names this parent. */
function namesParent(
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
  const out = ['IpProtocol', 'FromPort', 'ToPort', ...SG_PEER_KEYS[directionOf(spec)]].filter(
    (key) => isRedactedRecordedValue(properties[key])
  );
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
      CHILD_TYPES.has(record.resourceType) &&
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
      if (named === undefined && spec.grant) {
        const own = Object.entries(properties).filter(([key]) => !spec.parentFields.includes(key));
        if (!isRedactedRecordedValue(Object.fromEntries(own))) continue;
      }
      const entry = byKey.get(spec.key) ?? { spec, path: spec.key.split('.'), claims: [] };
      byKey.set(spec.key, entry);
      entry.claims.push({
        logicalId,
        record,
        properties,
        parentKnown: named === true,
        secretFields: secretFieldsOf(spec, properties, record.physicalId),
      });
    }
  }
  return [...byKey.values()];
}

function matchSgRule(source: Bag, rule: Bag, direction: 'ingress' | 'egress'): Match {
  let unsure = false;
  const hidden = (key: string): boolean =>
    isRedactedRecordedValue(source[key]) || isRedactedRecordedValue(rule[key]);
  if (hidden('IpProtocol')) unsure = true;
  else if (sgProtocolKey(source['IpProtocol']) !== sgProtocolKey(rule['IpProtocol'])) return 'no';
  // EC2 reports no ports for a protocol that has none, whatever the rule declared.
  if (rule['FromPort'] != null || rule['ToPort'] != null) {
    for (const key of ['FromPort', 'ToPort']) {
      const [a, b] = [cfnIngressPortValue(source[key]), cfnIngressPortValue(rule[key])];
      if (hidden(key) || Number.isNaN(a) || Number.isNaN(b)) unsure = true;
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
    if (hidden(key)) unsure = true;
    else if (
      key.startsWith('Cidr') ? sgCidrKey(a) !== sgCidrKey(b) : scalarText(a) !== scalarText(b)
    )
      return 'no';
  }
  return unsure ? 'maybe' : 'yes';
}

function matchMember(
  spec: RedactedSiblingSpec,
  source: Bag,
  physicalId: string | undefined,
  member: Bag
): Match {
  if (isSg(spec)) return matchSgRule(source, member, directionOf(spec));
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

function memberBag(spec: RedactedSiblingSpec, member: unknown): Bag | undefined {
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
 * `shared`: the parent declares a redacted member too, and nothing tells the two apart.
 */
type Ownership = 'parent' | 'sibling' | 'shared';

function ownershipOf(
  { spec, path, claims }: ClaimedKey,
  properties: Bag | undefined,
  member: unknown
): Ownership {
  const bag = memberBag(spec, member);
  if (bag === undefined) return 'parent';
  if (!claims.some((c) => matchMember(spec, c.properties, c.record.physicalId, bag) !== 'no')) {
    return 'parent';
  }
  const own = getAt(properties, path);
  // AWS adds this rule to every group that declares no egress, so it is never a sibling's secret.
  if (
    spec.key === 'SecurityGroupEgress' &&
    !declaresEgressRules(own) &&
    DEFAULT_EGRESS.includes(identityOf(spec, member))
  ) {
    return 'parent';
  }
  let shared = false;
  for (const entry of Array.isArray(own) ? own : []) {
    const declared = memberBag(spec, entry);
    if (declared === undefined) continue;
    const match = matchMember(spec, declared, undefined, bag);
    if (match === 'no') continue;
    if (match === 'yes' || secretFieldsOf(spec, declared, undefined).length === 0) return 'parent';
    shared = true;
  }
  return shared ? 'shared' : 'sibling';
}

function showsNoSecret({ spec, claims }: ClaimedKey, member: unknown): boolean {
  const bag = memberBag(spec, member)!;
  return claims
    .filter((c) => matchMember(spec, c.properties, c.record.physicalId, bag) !== 'no')
    .every(
      (c) =>
        c.secretFields.length > 0 &&
        c.secretFields.every((f) => bag[f] == null || isRedactedRecordedValue(bag[f]))
    );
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

/** For a bag about to be stored: a member that may hold a sibling's secret is left out. */
export function withoutRedactedSiblingMembers(
  resourceType: string,
  physicalId: string | undefined,
  bag: Bag,
  properties: Bag | undefined,
  siblings: Siblings
): Bag {
  let out = bag;
  for (const claimed of claimsOn(
    resourceType,
    physicalId,
    siblings,
    groupNamesOf(properties, bag)
  )) {
    const value = getAt(out, claimed.path);
    if (value === undefined) continue;
    if (claimed.spec.fields === undefined) {
      if (getAt(properties, claimed.path) === undefined) out = withAt(out, claimed.path, undefined);
      continue;
    }
    if (!Array.isArray(value)) continue;
    const kept = value.filter(
      (m) => ownershipOf(claimed, properties, m) === 'parent' || showsNoSecret(claimed, m)
    );
    if (kept.length !== value.length) out = withMembers(out, claimed, properties, kept);
  }
  return out;
}

function groupNamesOf(...bags: Array<Bag | undefined>): unknown[] {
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
  hidden: ReadonlyMap<string, readonly unknown[]>;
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
  const names = groupNamesOf(properties, aws);
  for (const claimed of claimsOn(resourceType, physicalId, context?.siblings, names)) {
    const { spec, path } = claimed;
    const live = getAt(out.aws, path);
    const recorded = getAt(out.baseline, path);
    if (spec.fields === undefined) {
      if (getAt(properties, path) !== undefined) continue;
      if (live !== undefined) hidden.set(spec.key, [live]);
      out = {
        baseline: recorded === undefined ? out.baseline : withAt(out.baseline, path, undefined),
        aws: live === undefined ? out.aws : withAt(out.aws, path, undefined),
      };
      continue;
    }
    const idsIn = (list: unknown): Set<string | undefined> =>
      new Set(Array.isArray(list) ? list.map((m) => identityOf(spec, m)) : []);
    const written = idsIn(getAt(context?.driftBaseline ?? properties, path));
    const recordedIds = idsIn(recorded);
    const ownSecret = (m: unknown): boolean => {
      const id = identityOf(spec, m);
      return id !== undefined && recordedIds.has(id) && !written.has(id);
    };
    const comparable = (m: unknown): boolean => {
      const ownership = ownershipOf(claimed, properties, m);
      if (ownership === 'parent') return true;
      return ownership === 'shared' ? ownSecret(m) : readFiltered(spec, context);
    };
    const keptLive = Array.isArray(live) ? live.filter(comparable) : undefined;
    if (keptLive !== undefined && keptLive.length !== (live as unknown[]).length) {
      hidden.set(
        spec.key,
        (live as unknown[]).filter((m) => !keptLive.includes(m))
      );
      out = { ...out, aws: withMembers(out.aws, claimed, properties, keptLive) };
    }
    if (!Array.isArray(recorded)) continue;
    const liveIds = idsIn(keptLive);
    const keptRecorded = recorded.filter((m) => {
      const ownership = ownershipOf(claimed, properties, m);
      if (ownership === 'parent' || (ownership === 'shared' && ownSecret(m))) return true;
      const id = identityOf(spec, m);
      return id !== undefined && liveIds.has(id);
    });
    if (keptRecorded.length !== recorded.length) {
      out = { ...out, baseline: withMembers(out.baseline, claimed, properties, keptRecorded) };
    }
  }
  return { ...out, hidden };
}

/** A revert that rewrites a list sends back each live member the comparison left out. */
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
  for (const [key, members] of compared.hidden) {
    const path = key.split('.');
    const spec = SPECS_BY_PARENT.get(resourceType)?.find((s) => s.key === key);
    if (spec?.fields === undefined) continue;
    const list = getAt(out, path);
    if (list !== undefined && !Array.isArray(list)) continue;
    const present = new Set((list ?? []).map((m) => JSON.stringify(m)));
    const missing = members.filter((m) => !present.has(JSON.stringify(m)));
    if (missing.length > 0) out = withAt(out, path, [...(list ?? []), ...missing]);
  }
  return out;
}

/** The siblings that limit the comparison, by key; never a value. */
export function redactedSiblingLimits(
  resourceType: string,
  physicalId: string | undefined,
  aws: Bag,
  properties: Bag | undefined,
  context: ReadCurrentStateContext | undefined
): Array<{ key: string; siblings: string[] }> {
  const { hidden } = stripRedactedSiblingMembers(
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
      const limiting = hidden.has(spec.key)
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

/** Logical id to recorded rule id, for each redacted sibling that may be on this group. */
export function redactedSiblingSgRuleIds(
  groupId: string,
  groupName: string | undefined,
  siblings: Siblings
): Map<string, string> {
  const out = new Map<string, string>();
  for (const { claims } of claimsOn(
    SG_PARENT,
    groupId,
    siblings,
    groupNamesOf({ GroupName: groupName })
  )) {
    for (const claim of claims) {
      const id = recordedRuleIdOf(claim.record);
      if (id !== undefined && claim.secretFields.length > 0) out.set(claim.logicalId, id);
    }
  }
  return out;
}

/** Drops each live rule that may be a redacted sibling's, bar the siblings found by rule id. */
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
  for (const claimed of claimsOn(SG_PARENT, groupId, context?.siblings, names)) {
    if (claimed.spec.key !== key) continue;
    const claims = claimed.claims.filter((c) => !decided.has(c.logicalId));
    const open = { ...claimed, claims };
    return rules.filter((rule) => ownershipOf(open, properties, rule) !== 'sibling');
  }
  return rules;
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
      CHILD_TYPES.has(record['resourceType']) &&
      isRedactedRecordedValue(record['properties'])
    ) {
      out[logicalId] = record as unknown as RedactedSiblingRecord;
    }
  }
  return out;
}

export function storedBaselineWithoutRedactedSiblings(
  record: unknown,
  siblings: Record<string, RedactedSiblingRecord>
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
    siblings
  );
  return next === observedProperties ? undefined : next;
}

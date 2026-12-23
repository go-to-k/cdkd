import { hasOwnKey } from '../../utils/own-keys.js';
import { isRedactedRecordedValue } from '../redacted-delete-address.js';
import { scalarText } from '../comparable-scalars.js';

export interface SiblingWrite {
  parent: string;
  member?: string;
}

export interface SiblingOwnedRow {
  child: string;
  parent: string;
  key: string;
  writes: (properties: Record<string, unknown>, physicalId: string | undefined) => SiblingWrite[];
  identity?: (element: unknown) => string | undefined;
  parentIds?: (physicalId: string) => string[];
  emptyMeansAbsent?: boolean;
  unwrittenIsEmptyObject?: boolean;
  nameOf?: (element: unknown) => string | undefined;
  memberName?: (member: string) => string | undefined;
  memberValue?: (member: string) => unknown;
}

export type MemberCounts = ReadonlyMap<string, number>;

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function plainString(value: unknown): string | undefined {
  const text = scalarText(value);
  return typeof text === 'string' && text !== '' && !isRedactedRecordedValue(text)
    ? text
    : undefined;
}

/**
 * The ARN's account and region need no check: ECS refuses an association whose cluster is in
 * another account or region.
 */
function clusterWrites(properties: Record<string, unknown>): SiblingWrite[] {
  const cluster = plainString(properties['Cluster']);
  if (cluster === undefined) return [];
  return [{ parent: ecsClusterNameOf(cluster) }];
}

export function ecsClusterNameOf(cluster: string): string {
  return /^arn:[^:]+:ecs:[^:]*:[^:]*:cluster\/(.+)$/.exec(cluster)?.[1] ?? cluster;
}

function snsSubscriptionIdentity(element: unknown): string | undefined {
  if (!isPlainRecord(element)) return undefined;
  const protocol = plainString(element['Protocol']);
  const endpoint = plainString(element['Endpoint']);
  return protocol === undefined || endpoint === undefined
    ? undefined
    : JSON.stringify([protocol, endpoint]);
}

function snsSubscriptionWrites(properties: Record<string, unknown>): SiblingWrite[] {
  const topic = plainString(properties['TopicArn']);
  const member = snsSubscriptionIdentity(properties);
  return topic === undefined || member === undefined ? [] : [{ parent: topic, member }];
}

export function canonicalJson(value: unknown): string | undefined {
  let doc = value;
  if (typeof doc === 'string') {
    try {
      doc = JSON.parse(doc) as unknown;
    } catch {
      return undefined;
    }
  }
  if (doc === undefined || isRedactedRecordedValue(doc)) return undefined;
  const sort = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(sort)
      : isPlainRecord(v)
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, sort(v[k])])
          )
        : v;
  return JSON.stringify(sort(doc));
}

/**
 * Unlike `canonicalJson`, tells two redacted values and two plain strings apart. A number and its
 * string are one value; `document`: so are a JSON document and its text.
 */
export function textOf(value: unknown, document = false): string {
  let doc = value;
  if (typeof doc === 'number' || typeof doc === 'boolean') doc = String(doc);
  if (document && typeof doc === 'string') {
    try {
      doc = JSON.parse(doc) as unknown;
    } catch {
      // Not a document: compared as it is.
    }
  }
  return JSON.stringify(doc, (_key, v: unknown) =>
    isPlainRecord(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
      : v
  );
}

export function getAt(bag: unknown, path: readonly string[]): unknown {
  let node: unknown = bag;
  for (const segment of path) {
    if (!isPlainRecord(node) || !hasOwnKey(node, segment)) return undefined;
    node = node[segment];
  }
  return node;
}

export function withAt(
  bag: Record<string, unknown>,
  path: readonly string[],
  value: unknown
): Record<string, unknown> {
  const [head, ...rest] = path;
  if (head === undefined) return bag;
  if (rest.length > 0) {
    const child = bag[head];
    if (isPlainRecord(child)) return { ...bag, [head]: withAt(child, rest, value) };
    if (value === undefined) return bag;
    if (child !== undefined)
      throw new Error(`${head} is not an object, so its members cannot be kept`);
    return { ...bag, [head]: withAt({}, rest, value) };
  }
  if (value !== undefined) return { ...bag, [head]: value };
  const { [head]: _removed, ...kept } = bag;
  return kept;
}

/** Lower case, like the principal of the IAM rows: IAM compares names ignoring case. */
function inlinePolicyName(element: unknown): string | undefined {
  return isPlainRecord(element) ? plainString(element['PolicyName'])?.toLowerCase() : undefined;
}

function inlinePolicyMemberName(member: string): string | undefined {
  try {
    const name = (JSON.parse(member) as unknown[])[0];
    return typeof name === 'string' ? name : undefined;
  } catch {
    return undefined;
  }
}

function inlinePolicyMemberValue(member: string): unknown {
  try {
    const [name, doc] = JSON.parse(member) as unknown[];
    if (typeof name !== 'string' || typeof doc !== 'string') return undefined;
    return { PolicyName: name, PolicyDocument: JSON.parse(doc) as unknown };
  } catch {
    return undefined;
  }
}

function inlinePolicyIdentity(element: unknown): string | undefined {
  if (!isPlainRecord(element)) return undefined;
  const name = inlinePolicyName(element);
  const doc = canonicalJson(element['PolicyDocument']);
  return name === undefined || doc === undefined ? undefined : JSON.stringify([name, doc]);
}

function iamPolicyWrites(field: 'Roles' | 'Users' | 'Groups') {
  return (properties: Record<string, unknown>): SiblingWrite[] => {
    const member = inlinePolicyIdentity(properties);
    const names = properties[field];
    if (member === undefined || !Array.isArray(names)) return [];
    return names.flatMap((n) => {
      const parent = plainString(n)?.toLowerCase();
      return parent === undefined ? [] : [{ parent, member }];
    });
  };
}

function standalonePolicyWrites(field: 'RoleName' | 'UserName' | 'GroupName') {
  return (properties: Record<string, unknown>): SiblingWrite[] => {
    const member = inlinePolicyIdentity(properties);
    const parent = plainString(properties[field])?.toLowerCase();
    return member === undefined || parent === undefined ? [] : [{ parent, member }];
  };
}

function eipAssociationWrites(properties: Record<string, unknown>): SiblingWrite[] {
  const parent = plainString(properties['AllocationId']) ?? plainString(properties['EIP']);
  return parent === undefined ? [] : [{ parent }];
}

function lifecycleHookWrites(
  properties: Record<string, unknown>,
  physicalId: string | undefined
): SiblingWrite[] {
  const group = plainString(properties['AutoScalingGroupName']);
  const fromId = typeof physicalId === 'string' ? physicalId.split('|') : [];
  const name =
    plainString(properties['LifecycleHookName']) ??
    (fromId.length === 2 && fromId[0] === group ? plainString(fromId[1]) : undefined);
  return group === undefined || name === undefined ? [] : [{ parent: group, member: name }];
}

function lifecycleHookIdentity(element: unknown): string | undefined {
  return isPlainRecord(element) ? plainString(element['LifecycleHookName']) : undefined;
}

function emrGroupIdentity(element: unknown): string | undefined {
  if (!isPlainRecord(element)) return undefined;
  const name = plainString(element['Name']);
  const type = plainString(element['InstanceType']);
  return name === undefined || type === undefined ? undefined : JSON.stringify([name, type]);
}

function emrGroupWrites(properties: Record<string, unknown>): SiblingWrite[] {
  const cluster = plainString(properties['JobFlowId']);
  const member = properties['InstanceRole'] === 'TASK' ? emrGroupIdentity(properties) : undefined;
  return cluster === undefined || member === undefined ? [] : [{ parent: cluster, member }];
}

function emrFleetIdentity(element: unknown): string | undefined {
  return isPlainRecord(element) ? plainString(element['Name']) : undefined;
}

function emrFleetWrites(properties: Record<string, unknown>): SiblingWrite[] {
  const cluster = plainString(properties['ClusterId']);
  const member =
    properties['InstanceFleetType'] === 'TASK' ? emrFleetIdentity(properties) : undefined;
  return cluster === undefined || member === undefined ? [] : [{ parent: cluster, member }];
}

function instanceAttachmentWrites(idField: 'VolumeId' | 'NetworkInterfaceId') {
  return (properties: Record<string, unknown>): SiblingWrite[] => {
    const instance = plainString(properties['InstanceId']);
    const member = plainString(properties[idField]);
    return instance === undefined || member === undefined ? [] : [{ parent: instance, member }];
  };
}

function instanceAttachmentIdentity(idField: 'VolumeId' | 'NetworkInterfaceId') {
  return (element: unknown): string | undefined =>
    isPlainRecord(element) ? plainString(element[idField]) : undefined;
}

export function bareZoneId(id: string): string {
  return id.replace(/^\/hostedzone\//, '');
}

function queryLoggingConfigWrites(properties: Record<string, unknown>): SiblingWrite[] {
  const zone = plainString(properties['HostedZoneId']);
  return zone === undefined ? [] : [{ parent: bareZoneId(zone) }];
}

export function analyzerName(ref: string): string {
  const at = ref.indexOf(':analyzer/');
  return at < 0 ? ref : ref.slice(at + ':analyzer/'.length);
}

function archiveRuleIdentity(element: unknown): string | undefined {
  return isPlainRecord(element) ? plainString(element['RuleName']) : undefined;
}

function archiveRuleWrites(properties: Record<string, unknown>): SiblingWrite[] {
  const analyzer = plainString(properties['AnalyzerName']);
  const member = archiveRuleIdentity(properties);
  return analyzer === undefined || member === undefined
    ? []
    : [{ parent: analyzerName(analyzer), member }];
}

const iamParentIds = (physicalId: string): string[] => [physicalId.toLowerCase()];

const PRINCIPALS = [
  ['AWS::IAM::Role', 'Roles', 'AWS::IAM::RolePolicy', 'RoleName'],
  ['AWS::IAM::User', 'Users', 'AWS::IAM::UserPolicy', 'UserName'],
  ['AWS::IAM::Group', 'Groups', 'AWS::IAM::GroupPolicy', 'GroupName'],
] as const;

export const SIBLING_OWNED_ROWS: readonly SiblingOwnedRow[] = [
  {
    child: 'AWS::ECS::ClusterCapacityProviderAssociations',
    parent: 'AWS::ECS::Cluster',
    key: 'CapacityProviders',
    writes: clusterWrites,
  },
  {
    child: 'AWS::ECS::ClusterCapacityProviderAssociations',
    parent: 'AWS::ECS::Cluster',
    key: 'DefaultCapacityProviderStrategy',
    writes: clusterWrites,
  },
  {
    child: 'AWS::SNS::Subscription',
    parent: 'AWS::SNS::Topic',
    key: 'Subscription',
    writes: snsSubscriptionWrites,
    identity: snsSubscriptionIdentity,
  },
  {
    child: 'AWS::AutoScaling::LifecycleHook',
    parent: 'AWS::AutoScaling::AutoScalingGroup',
    key: 'LifecycleHookSpecificationList',
    writes: lifecycleHookWrites,
    identity: lifecycleHookIdentity,
  },
  {
    child: 'AWS::EMR::InstanceGroupConfig',
    parent: 'AWS::EMR::Cluster',
    key: 'Instances.TaskInstanceGroups',
    writes: emrGroupWrites,
    identity: emrGroupIdentity,
    emptyMeansAbsent: true,
  },
  {
    child: 'AWS::EMR::InstanceFleetConfig',
    parent: 'AWS::EMR::Cluster',
    key: 'Instances.TaskInstanceFleets',
    writes: emrFleetWrites,
    identity: emrFleetIdentity,
    emptyMeansAbsent: true,
  },
  {
    child: 'AWS::EC2::VolumeAttachment',
    parent: 'AWS::EC2::Instance',
    key: 'Volumes',
    writes: instanceAttachmentWrites('VolumeId'),
    identity: instanceAttachmentIdentity('VolumeId'),
  },
  {
    child: 'AWS::EC2::NetworkInterfaceAttachment',
    parent: 'AWS::EC2::Instance',
    key: 'NetworkInterfaces',
    writes: instanceAttachmentWrites('NetworkInterfaceId'),
    identity: instanceAttachmentIdentity('NetworkInterfaceId'),
  },
  {
    child: 'AWS::EC2::EIPAssociation',
    parent: 'AWS::EC2::EIP',
    key: 'InstanceId',
    writes: eipAssociationWrites,
    parentIds: (physicalId) => physicalId.split('|').filter((part) => part !== ''),
  },
  {
    child: 'AWS::Route53::QueryLoggingConfig',
    parent: 'AWS::Route53::HostedZone',
    key: 'QueryLoggingConfig',
    writes: queryLoggingConfigWrites,
    parentIds: (physicalId) => [bareZoneId(physicalId)],
    unwrittenIsEmptyObject: true,
  },
  {
    child: 'AWS::AccessAnalyzer::ArchiveRule',
    parent: 'AWS::AccessAnalyzer::Analyzer',
    key: 'ArchiveRules',
    writes: archiveRuleWrites,
    identity: archiveRuleIdentity,
    parentIds: (physicalId) => [analyzerName(physicalId)],
  },
  ...PRINCIPALS.flatMap(([parent, field, standalone, nameField]) => [
    {
      child: 'AWS::IAM::Policy',
      parent,
      key: 'Policies',
      writes: iamPolicyWrites(field),
      identity: inlinePolicyIdentity,
      parentIds: iamParentIds,
      nameOf: inlinePolicyName,
      memberName: inlinePolicyMemberName,
      memberValue: inlinePolicyMemberValue,
    },
    {
      child: standalone,
      parent,
      key: 'Policies',
      writes: standalonePolicyWrites(nameField),
      identity: inlinePolicyIdentity,
      parentIds: iamParentIds,
      nameOf: inlinePolicyName,
      memberName: inlinePolicyMemberName,
      memberValue: inlinePolicyMemberValue,
    },
  ]),
];

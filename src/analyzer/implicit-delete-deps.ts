import * as cc from '../provisioning/cc-top-level-removals.js';
import { anomalyBandDeleteEdges } from './anomaly-band-delete-edges.js';
import { apiGatewayTargetId, retainedApiGatewayChild } from './api-gateway-retained-references.js';
import { connectCampaignDeleteEdges } from './connect-campaign-delete-edges.js';
import { lambdaVpcNames, namesVpcTarget } from './lambda-vpc-deps.js';
import { literalUsersOfAccessKeyRecord } from './access-key-user-edge.js';

/**
 * Type pairs are advisory: one closing a cycle is dropped. Never add a pair over a type any
 * resource can depend on; use a per-resource edge.
 */
export const IMPLICIT_DELETE_DEPENDENCIES: Record<string, readonly string[]> = {
  // NAT before IGW and its attachment: until the NAT releases its EIP, EC2 rejects the detach
  // (`mapped public address(es)`).
  'AWS::EC2::InternetGateway': ['AWS::EC2::VPCGatewayAttachment', 'AWS::EC2::NatGateway'],

  'AWS::EC2::VPCGatewayAttachment': ['AWS::EC2::NatGateway'],

  'AWS::Events::EventBus': ['AWS::Events::Rule'],

  'AWS::Athena::WorkGroup': ['AWS::Athena::NamedQuery'],

  'AWS::CloudFront::ResponseHeadersPolicy': ['AWS::CloudFront::Distribution'],
  'AWS::CloudFront::CachePolicy': ['AWS::CloudFront::Distribution'],
  'AWS::CloudFront::OriginAccessControl': ['AWS::CloudFront::Distribution'],

  'AWS::EC2::VPC': [
    'AWS::EC2::Subnet',
    'AWS::EC2::SecurityGroup',
    'AWS::EC2::InternetGateway',
    'AWS::EC2::EgressOnlyInternetGateway',
    'AWS::EC2::VPCGatewayAttachment',
    'AWS::EC2::RouteTable',
  ],

  'AWS::EC2::Subnet': ['AWS::EC2::SubnetRouteTableAssociation'],

  'AWS::EC2::RouteTable': ['AWS::EC2::Route', 'AWS::EC2::SubnetRouteTableAssociation'],

  'AWS::EC2::SecurityGroup': ['AWS::EC2::SecurityGroupIngress', 'AWS::EC2::SecurityGroupEgress'],

  // Lambda removes a VPC event source mapping's ENIs only while its role exists, so the mapping is
  // deleted before the role.
  'AWS::IAM::Role': ['AWS::Lambda::EventSourceMapping'],
};

/** Own keys only: `type` can come from a state file (`constructor`). */
export function typesDeletedBefore(type: string): readonly string[] {
  return Object.prototype.hasOwnProperty.call(IMPLICIT_DELETE_DEPENDENCIES, type)
    ? IMPLICIT_DELETE_DEPENDENCIES[type]!
    : [];
}

export interface ImplicitDeleteEdge {
  before: string;
  after: string;
}

export const cleanupRetainedRefs = Symbol('cleanupRetainedRefs');
const cleanupTargetArn = Symbol('cleanupTargetArn');
const cleanupApiTarget = Symbol('cleanupApiTarget');

export interface CleanupTarget {
  readonly [cleanupTargetArn]?: string;
  readonly [cleanupApiTarget]?: string;
}

export interface DeleteOrderingResource extends CleanupTarget {
  resourceType: string;
  physicalId?: string;
  attributes?: Record<string, unknown>;
  properties?: Record<string, unknown>;
  observedProperties?: Record<string, unknown>;
  [cleanupRetainedRefs]?: ReadonlySet<string>;
  dependencies?: readonly string[];
}

const IAM_ROLE_POLICY_TYPES: ReadonlySet<string> = new Set([
  'AWS::IAM::Policy',
  'AWS::IAM::RolePolicy',
  'AWS::IAM::ManagedPolicy',
]);

function isCustomResourceType(type: string): boolean {
  return type === 'AWS::CloudFormation::CustomResource' || type.startsWith('Custom::');
}

function recordedDependencies(resource: DeleteOrderingResource | undefined): readonly string[] {
  const deps: unknown = resource?.dependencies;
  return Array.isArray(deps) ? deps.filter((d): d is string => typeof d === 'string') : [];
}

const ALARM_RULE_FUNCTION_REGEX = /\b(?:ALARM|OK|INSUFFICIENT_DATA)\s*\(\s*([^)]*?)\s*\)/gi;

export function extractReferencedAlarmNames(alarmRule: string): string[] {
  const names = new Set<string>();
  for (const match of alarmRule.matchAll(ALARM_RULE_FUNCTION_REGEX)) {
    let arg = (match[1] ?? '').trim();
    if (arg.length === 0) continue;
    if ((arg.startsWith('"') && arg.endsWith('"')) || (arg.startsWith("'") && arg.endsWith("'"))) {
      arg = arg.slice(1, -1);
    }
    if (arg.length === 0) continue;
    const arnAlarmMatch = /:alarm:(.+)$/.exec(arg);
    if (arnAlarmMatch?.[1]) {
      names.add(arnAlarmMatch[1]);
    } else {
      names.add(arg);
    }
  }
  return [...names];
}

export function computeImplicitDeleteEdges(
  resources: Record<string, DeleteOrderingResource>,
  context: Record<string, DeleteOrderingResource> = resources,
  existing: readonly ImplicitDeleteEdge[] = []
): ImplicitDeleteEdge[] {
  const edges = [...existing];
  for (const kind of IMPLICIT_DELETE_EDGE_KINDS) {
    for (const edge of kind.compute(resources, context, edges)) edges.push(edge);
  }
  return existing.length === 0 ? edges : edges.slice(existing.length);
}

export interface ImplicitDeleteEdgeKind {
  readonly name: string;
  readonly compute: (
    resources: Record<string, DeleteOrderingResource>,
    context: Record<string, DeleteOrderingResource>,
    existing: readonly ImplicitDeleteEdge[]
  ) => ImplicitDeleteEdge[];
}

export const IMPLICIT_DELETE_EDGE_KINDS: readonly ImplicitDeleteEdgeKind[] = [
  { name: 'composite-alarm-rule', compute: (r, c, e) => computeAlarmRuleEdges(r, c, e) },
  { name: 'access-key-literal-user', compute: (r, c, e) => computeAccessKeyUserEdges(r, c, e) },
  {
    name: 'custom-resource-runtime',
    compute: (r, c, e) => computeCustomResourceRuntimeEdges(r, c, e),
  },
  { name: 'ecs-service-runtime', compute: (r, c, e) => computeEcsServiceRuntimeEdges(r, c, e) },
  { name: 'nat-held-address', compute: (r, c, e) => computeNatHeldAddressEdges(r, c, e) },
  { name: 'stage-canary', compute: (r, c, e) => computeStageCanaryEdges(r, c, e) },
  { name: 'lambda-vpc-eni', compute: (r, c, e) => computeLambdaVpcEdges(r, c, e) },
  {
    name: 'connect-campaigns',
    compute: (r, c, e) => connectCampaignDeleteEdges(r, cycleSafeEdgeAdder(c, e)),
  },
  { name: 'retained-reference', compute: computeRetainedReferenceEdges },
  {
    name: 'anomaly-band-alarm',
    compute: (r, c, e) => anomalyBandDeleteEdges(r, cycleSafeEdgeAdder(c, e)),
  },
];

export type DeleteBefore = Map<string, Set<string>>;

function addDeleteBefore(before: DeleteBefore, first: string, then: string): void {
  let set = before.get(first);
  if (!set) before.set(first, (set = new Set()));
  set.add(then);
}

function deletedAfter(before: DeleteBefore, from: string, to: string): boolean {
  const seen = new Set<string>([from]);
  const queue = [from];
  while (queue.length > 0) {
    const id = queue.pop()!;
    if (id === to) return true;
    for (const next of before.get(id) ?? []) {
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return false;
}

function reachable(before: DeleteBefore, from: string): Set<string> {
  const seen = new Set<string>();
  const queue = [from];
  while (queue.length > 0) {
    for (const next of before.get(queue.pop()!) ?? []) {
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return seen;
}

function cycleSafeEdgeAdder(
  context: Record<string, DeleteOrderingResource>,
  existing: readonly ImplicitDeleteEdge[]
): { add: (first: string, then: string) => void; edges: ImplicitDeleteEdge[] } {
  const edges: ImplicitDeleteEdge[] = [];
  let before: DeleteBefore | undefined;
  const buildBefore = (): DeleteBefore => {
    const built: DeleteBefore = new Map();
    for (const [id, r] of Object.entries(context)) {
      if (typeof r !== 'object' || r === null) continue;
      for (const dep of recordedDependencies(r)) addDeleteBefore(built, id, dep);
    }
    for (const edge of existing) addDeleteBefore(built, edge.before, edge.after);
    return built;
  };
  const add = (first: string, then: string): void => {
    if (then === first) return;
    before ??= buildBefore();
    if (before.get(first)?.has(then)) return;
    if (deletedAfter(before, then, first)) return;
    addDeleteBefore(before, first, then);
    edges.push({ before: first, after: then });
  };
  return { add, edges };
}

export function advisoryTypePairEdges(
  resources: Record<string, Pick<DeleteOrderingResource, 'resourceType'>>,
  before: DeleteBefore
): { edges: ImplicitDeleteEdge[]; dropped: ImplicitDeleteEdge[] } {
  const edges: ImplicitDeleteEdge[] = [];
  const dropped: ImplicitDeleteEdge[] = [];
  const byType = new Map<string, string[]>();
  for (const [id, r] of Object.entries(resources)) {
    if (typeof r !== 'object' || r === null || typeof r.resourceType !== 'string') continue;
    const ids = byType.get(r.resourceType) ?? [];
    ids.push(id);
    byType.set(r.resourceType, ids);
  }
  for (const [laterType, earlierTypes] of Object.entries(IMPLICIT_DELETE_DEPENDENCIES)) {
    const later = byType.get(laterType);
    if (!later) continue;
    for (const then of later) {
      let after: Set<string> | undefined;
      for (const earlierType of earlierTypes) {
        for (const first of byType.get(earlierType) ?? []) {
          if (first === then || before.get(first)?.has(then)) continue;
          after ??= reachable(before, then);
          if (after.has(first)) {
            dropped.push({ before: first, after: then });
            continue;
          }
          addDeleteBefore(before, first, then);
          edges.push({ before: first, after: then });
        }
      }
    }
  }
  return { edges, dropped };
}

function computeLambdaVpcEdges(
  resources: Record<string, DeleteOrderingResource>,
  context: Record<string, DeleteOrderingResource>,
  existing: readonly ImplicitDeleteEdge[]
): ImplicitDeleteEdge[] {
  const functions: Array<[string, ReadonlySet<string>]> = [];
  const targets: string[] = [];
  for (const [id, r] of Object.entries(resources)) {
    if (typeof r !== 'object' || r === null) continue;
    if (r.resourceType === 'AWS::EC2::Subnet' || r.resourceType === 'AWS::EC2::SecurityGroup') {
      targets.push(id);
    } else {
      const named = lambdaVpcNames(r);
      if (named.size > 0) functions.push([id, named]);
    }
  }
  if (functions.length === 0 || targets.length === 0) return [];
  const adder = cycleSafeEdgeAdder(context, existing);
  for (const [fnId, named] of functions) {
    for (const targetId of targets) {
      if (namesVpcTarget(named, targetId, resources[targetId])) adder.add(fnId, targetId);
    }
  }
  return adder.edges;
}

/**
 * A regional NAT gateway can hold an EIP its record no longer names, and ReleaseAddress refuses an
 * address in use.
 */
function computeNatHeldAddressEdges(
  resources: Record<string, DeleteOrderingResource>,
  context: Record<string, DeleteOrderingResource>,
  existing: readonly ImplicitDeleteEdge[]
): ImplicitDeleteEdge[] {
  const natGateways: string[] = [];
  const addresses: string[] = [];
  for (const [id, r] of Object.entries(resources)) {
    if (typeof r !== 'object' || r === null) continue;
    if (r.resourceType === 'AWS::EC2::NatGateway') {
      if (r.properties?.['ConnectivityType'] !== 'private') natGateways.push(id);
    } else if (r.resourceType === 'AWS::EC2::EIP') {
      const instanceId: unknown = r.properties?.['InstanceId'];
      if (typeof instanceId !== 'string' || instanceId === '') addresses.push(id);
    }
  }
  if (natGateways.length === 0 || addresses.length === 0) return [];
  const adder = cycleSafeEdgeAdder(context, existing);
  for (const natId of natGateways) {
    for (const addressId of addresses) adder.add(natId, addressId);
  }
  return adder.edges;
}

function hasCanary(bag: Record<string, unknown> | undefined): boolean {
  const canary: unknown = bag?.['CanarySetting'];
  return typeof canary === 'object' && canary !== null && !Array.isArray(canary);
}

/**
 * A canary can point at a deployment no record names, which blocks its delete: any canary stage
 * precedes all deployments of its API.
 */
function computeStageCanaryEdges(
  resources: Record<string, DeleteOrderingResource>,
  context: Record<string, DeleteOrderingResource>,
  existing: readonly ImplicitDeleteEdge[]
): ImplicitDeleteEdge[] {
  const deployments = new Map<string, string[]>();
  const stages: Array<{ id: string; restApiId: string }> = [];
  for (const [id, r] of Object.entries(resources)) {
    if (typeof r !== 'object' || r === null) continue;
    const restApiId: unknown = r.properties?.['RestApiId'];
    if (typeof restApiId !== 'string') continue;
    if (r.resourceType === 'AWS::ApiGateway::Deployment') {
      deployments.set(restApiId, [...(deployments.get(restApiId) ?? []), id]);
    } else if (
      r.resourceType === 'AWS::ApiGateway::Stage' &&
      (hasCanary(r.properties) || hasCanary(r.observedProperties))
    ) {
      stages.push({ id, restApiId });
    }
  }
  if (stages.length === 0 || deployments.size === 0) return [];
  const adder = cycleSafeEdgeAdder(context, existing);
  for (const stage of stages) {
    for (const deploymentId of deployments.get(stage.restApiId) ?? []) {
      adder.add(stage.id, deploymentId);
    }
  }
  return adder.edges;
}

const typedId = (type: string, id: string): string => `${type}|${id}`;

// Logs `Arn` adds ":*" to logGroupArn; strip it only from a complete log group ARN, never a
// stream.
function canonicalArn(arn: string): string {
  return /^arn:[^:]+:logs:[^:]+:[^:]+:log-group:[^:*]+:\*$/.test(arn) ? arn.slice(0, -2) : arn;
}

function recordedTargetArn(target: DeleteOrderingResource): string | undefined {
  if (target[cleanupTargetArn] !== undefined) return target[cleanupTargetArn];
  const { physicalId, resourceType, attributes } = target;
  if (!attributes || typeof physicalId !== 'string' || physicalId.startsWith('arn:'))
    return undefined;
  const type = resourceType.split('::').pop();
  let arn =
    attributes['Arn'] ?? attributes['ARN'] ?? attributes[`${type}Arn`] ?? attributes[`${type}ARN`];
  if (resourceType === 'AWS::Logs::LogGroup' && arn === undefined) {
    // Imports can have only the identity token, <logGroupArn>@<creationTime>.
    const identity = attributes['LogGroupIdentity'];
    if (typeof identity === 'string') arn = /^(.+)@[1-9]\d*$/.exec(identity)?.[1];
  }
  if (typeof arn !== 'string' || !arn.startsWith('arn:')) return undefined;
  const own = canonicalArn(arn);
  switch (resourceType) {
    case 'AWS::Logs::LogGroup':
      return own.endsWith(`:log-group:${physicalId}`) ? own : undefined;
    case 'AWS::KMS::Key':
    case 'AWS::KMS::ReplicaKey':
      return own.endsWith(`:key/${physicalId}`) ? own : undefined;
    case 'AWS::KMS::Alias':
      return own.endsWith(`:${physicalId}`) ? own : undefined;
    default:
      return own;
  }
}

/** The id a holder names when the physical id has another form. */
function otherTargetId(target: DeleteOrderingResource): string | undefined {
  if (target.resourceType !== 'AWS::EC2::EIP') return apiGatewayTargetId(target);
  // <public ip>|<allocation id>, or only the allocation id with the address in PublicIp.
  const id = target.physicalId;
  if (typeof id !== 'string') return undefined;
  const ip = id.includes('|') ? id.slice(0, id.indexOf('|')) : target.attributes?.['PublicIp'];
  return typeof ip === 'string' ? ip : undefined;
}

export function projectCleanupTarget(target: DeleteOrderingResource): CleanupTarget {
  const arn = recordedTargetArn(target);
  const scoped = target[cleanupApiTarget] ?? otherTargetId(target);
  return {
    ...(arn !== undefined && { [cleanupTargetArn]: arn }),
    ...(scoped !== undefined && { [cleanupApiTarget]: scoped }),
  };
}

function targetReferenceKeys(target: DeleteOrderingResource): string[] {
  const id = target.physicalId;
  if (typeof id !== 'string') return [];
  const keys = [typedId(target.resourceType, id)];
  const scoped = target[cleanupApiTarget] ?? otherTargetId(target);
  if (scoped !== undefined) keys.push(typedId(target.resourceType, scoped));
  // DMS stores a subnet group name in lower case; the record may keep the template's spelling.
  if (target.resourceType === 'AWS::DMS::ReplicationSubnetGroup' && id !== id.toLowerCase()) {
    keys.push(typedId(target.resourceType, id.toLowerCase()));
  }
  const arn = id.startsWith('arn:') ? canonicalArn(id) : recordedTargetArn(target);
  if (arn !== undefined) {
    keys.push(arn);
    if (arn !== id) keys.push(typedId(target.resourceType, arn));
  }
  return keys;
}

export function namesRetainedTarget(
  references: ReadonlySet<string>,
  target: DeleteOrderingResource
): boolean {
  return references.size > 0 && targetReferenceKeys(target).some((key) => references.has(key));
}

const SG: readonly [string, RegExp] = ['AWS::EC2::SecurityGroup', /^sg-[a-f0-9]+$/];
const SUBNET: readonly [string, RegExp] = ['AWS::EC2::Subnet', /^subnet-[a-f0-9]+$/];
const CERT: readonly [string, RegExp] = ['AWS::Transfer::Certificate', /^cert-[a-f0-9]+$/];
const DOMAIN: readonly [string, RegExp] = ['AWS::SecurityAgent::TargetDomain', /^td-[a-f0-9-]+$/];
const RETAINED_ID_LISTS = new Map<string, ReadonlyMap<string, readonly [string, RegExp]>>([
  ['AWS::AmazonMQ::Broker', new Map([['SecurityGroups', SG]])],
  ['AWS::DocDB::DBCluster', new Map([['VpcSecurityGroupIds', SG]])],
  ['AWS::DMS::ReplicationInstance', new Map([['VpcSecurityGroupIds', SG]])],
  ['AWS::EC2::ClientVpnEndpoint', new Map([['SecurityGroupIds', SG]])],
  ['AWS::ElastiCache::CacheCluster', new Map([['VpcSecurityGroupIds', SG]])],
  ['AWS::ElastiCache::ServerlessCache', new Map([['SecurityGroupIds', SG]])],
  ['AWS::MemoryDB::Cluster', new Map([['SecurityGroupIds', SG]])],
  ['AWS::RDS::DBProxy', new Map([['VpcSecurityGroupIds', SG]])],
  ['AWS::RDS::DBProxyEndpoint', new Map([['VpcSecurityGroupIds', SG]])],
  ['AWS::Redshift::Cluster', new Map([['VpcSecurityGroupIds', SG]])],
  ['AWS::SageMaker::Domain', new Map([['SubnetIds', SUBNET]])],
  ['AWS::SecurityAgent::AgentSpace', new Map([['TargetDomainIds', DOMAIN]])],
  ['AWS::Transfer::Profile', new Map([['CertificateIds', CERT]])],
]);

type ArnPath = readonly [targetType: string, ...members: string[]];
/** Kept properties that hold the ARNs of one type in members, or (no member) in the value itself. */
const RETAINED_ARN_PATHS = new Map<string, ReadonlyMap<string, readonly ArnPath[]>>([
  [
    'AWS::ElasticLoadBalancingV2::Listener',
    new Map<string, readonly ArnPath[]>([
      ['MutualAuthentication', [['AWS::ElasticLoadBalancingV2::TrustStore', 'TrustStoreArn']]],
    ]),
  ],
  [
    'AWS::Elasticsearch::Domain',
    new Map<string, readonly ArnPath[]>([
      [
        'DomainEndpointOptions',
        [['AWS::CertificateManager::Certificate', 'CustomEndpointCertificateArn']],
      ],
    ]),
  ],
  [
    'AWS::OpenSearchService::Domain',
    new Map<string, readonly ArnPath[]>([
      [
        'DomainEndpointOptions',
        [['AWS::CertificateManager::Certificate', 'CustomEndpointCertificateArn']],
      ],
    ]),
  ],
  [
    'AWS::IVSChat::Room',
    new Map<string, readonly ArnPath[]>([
      ['LoggingConfigurationIdentifiers', [['AWS::IVSChat::LoggingConfiguration']]],
    ]),
  ],
  [
    'AWS::MediaConnect::FlowSource',
    new Map<string, readonly ArnPath[]>([
      ['GatewayBridgeSource', [['AWS::MediaConnect::Bridge', 'BridgeArn']]],
    ]),
  ],
  [
    'AWS::MSK::Cluster',
    new Map<string, readonly ArnPath[]>([
      ['ConfigurationInfo', [['AWS::MSK::Configuration', 'Arn']]],
    ]),
  ],
  [
    'AWS::NetworkSecurityManager::Deployment',
    new Map<string, readonly ArnPath[]>([
      ['AssociatedPolicyList', [['AWS::NetworkSecurityManager::Policy', 'PolicyArn']]],
      ['AssociatedScopeList', [['AWS::NetworkSecurityManager::Scope', 'ScopeArn']]],
    ]),
  ],
  [
    'AWS::NetworkSecurityManager::Policy',
    new Map<string, readonly ArnPath[]>([
      [
        'AssociatedTemplateAndRuleList',
        [
          ['AWS::NetworkSecurityManager::Template', 'TemplateArn'],
          ['AWS::NetworkSecurityManager::Rule', 'RuleArn'],
        ],
      ],
    ]),
  ],
  [
    'AWS::NetworkSecurityManager::Template',
    new Map<string, readonly ArnPath[]>([
      ['AssociatedRuleList', [['AWS::NetworkSecurityManager::Rule', 'RuleArn']]],
    ]),
  ],
  [
    'AWS::Transfer::Connector',
    new Map<string, readonly ArnPath[]>([
      [
        'EgressConfig',
        [['AWS::VpcLattice::ResourceConfiguration', 'VpcLattice', 'ResourceConfigurationArn']],
      ],
    ]),
  ],
]);

/** Kept references whose name does not end in Id(s) or Arn(s). */
const RETAINED_OTHER_KEYS: ReadonlyMap<string, string> = new Map([
  ['AWS::DMS::InstanceProfile', 'SubnetGroupIdentifier'],
  ['AWS::Redshift::Cluster', 'ElasticIp'],
  ['AWS::WorkSpaces::Workspace', 'VolumeEncryptionKey'],
]);

/** Kept objects that hold a bare id in one member. */
const RETAINED_ID_MEMBERS: ReadonlyMap<
  string,
  { readonly key: string; readonly type: string; readonly member: string }
> = new Map([
  [
    'AWS::AppStream::Fleet',
    { key: 'DomainJoinInfo', type: 'AWS::AppStream::DirectoryConfig', member: 'DirectoryName' },
  ],
  [
    'AWS::WorkSpaces::Directory',
    {
      key: 'WorkspaceCreationProperties',
      type: 'AWS::EC2::SecurityGroup',
      member: 'CustomSecurityGroupId',
    },
  ],
]);

function addArnsAt(
  result: Set<string>,
  type: string,
  value: unknown,
  path: readonly string[]
): void {
  if (Array.isArray(value)) {
    for (const item of value) addArnsAt(result, type, item, path);
  } else if (path.length > 0) {
    if (typeof value === 'object' && value !== null) {
      addArnsAt(result, type, (value as Record<string, unknown>)[path[0]!], path.slice(1));
    }
  } else if (typeof value === 'string' && value.startsWith('arn:')) {
    result.add(typedId(type, canonicalArn(value)));
  }
}

/** Keep ARNs intact: extracting an id could select another account's or region's key. */
function addRetainedId(
  result: Set<string>,
  resource: DeleteOrderingResource,
  key: string,
  value: unknown
): void {
  const list = RETAINED_ID_LISTS.get(resource.resourceType)?.get(key);
  if (list) {
    for (const id of Array.isArray(value) ? value : [value]) {
      if (typeof id === 'string' && list[1].test(id)) result.add(typedId(list[0], id));
    }
    return;
  }
  const paths = RETAINED_ARN_PATHS.get(resource.resourceType)?.get(key);
  if (paths) {
    for (const [type, ...members] of paths) addArnsAt(result, type, value, members);
    return;
  }
  const nested = RETAINED_ID_MEMBERS.get(resource.resourceType);
  if (nested?.key === key) {
    const id = (value as Record<string, unknown> | null)?.[nested.member];
    if (typeof id === 'string' && id !== '') result.add(typedId(nested.type, id));
    return;
  }
  if (typeof value !== 'string') return;
  switch (`${resource.resourceType}.${key}`) {
    // The value is the bare group id; the group records an ARN of the same Connect instance.
    case 'AWS::Connect::SecurityProfile.AllowedAccessControlHierarchyGroupId': {
      const instance =
        /^(arn:[^:]+:connect:[^:]+:[^:]+:instance\/[a-f0-9-]+)\/security-profile\//.exec(
          resource.physicalId ?? ''
        )?.[1];
      if (instance !== undefined && /^[a-f0-9-]{36}$/.test(value)) {
        result.add(typedId('AWS::Connect::UserHierarchyGroup', `${instance}/agent-group/${value}`));
      }
      break;
    }
    case 'AWS::DMS::InstanceProfile.SubnetGroupIdentifier':
      if (/^[a-z0-9._-]+$/i.test(value)) {
        result.add(typedId('AWS::DMS::ReplicationSubnetGroup', value.toLowerCase()));
      }
      break;
    case 'AWS::Redshift::Cluster.ElasticIp':
      if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(value)) result.add(typedId('AWS::EC2::EIP', value));
      break;
    case 'AWS::EC2::ClientVpnEndpoint.VpcId':
      if (/^vpc-[a-f0-9]+$/.test(value)) result.add(typedId('AWS::EC2::VPC', value));
      break;
    case 'AWS::Route53Resolver::ResolverRule.ResolverEndpointId':
      if (/^rslvr-(?:in|out)-[a-z0-9]+$/.test(value)) {
        result.add(typedId('AWS::Route53Resolver::ResolverEndpoint', value));
      }
      break;
    case 'AWS::EC2::VPNConnection.TransitGatewayId':
    case 'AWS::NetworkFirewall::Firewall.TransitGatewayId':
      if (/^tgw-[a-f0-9]+$/.test(value)) result.add(typedId('AWS::EC2::TransitGateway', value));
      break;
    case 'AWS::EC2::VPNConnection.VpnGatewayId':
      if (/^vgw-[a-f0-9]+$/.test(value)) result.add(typedId('AWS::EC2::VPNGateway', value));
      break;
    case 'AWS::NetworkManager::Device.SiteId': {
      const network =
        resource.observedProperties?.['GlobalNetworkId'] ??
        resource.properties?.['GlobalNetworkId'];
      if (
        typeof network === 'string' &&
        /^global-network-[a-f0-9]+$/.test(network) &&
        /^site-[a-f0-9]+$/.test(value)
      ) {
        result.add(typedId('AWS::NetworkManager::Site', `${network}|${value}`));
      }
      break;
    }
    case 'AWS::EC2::TransitGateway.AssociationDefaultRouteTableId':
    case 'AWS::EC2::TransitGateway.PropagationDefaultRouteTableId':
      if (/^tgw-rtb-[a-f0-9]+$/.test(value)) {
        result.add(typedId('AWS::EC2::TransitGatewayRouteTable', value));
      }
      break;
    case 'AWS::ApiGateway::Stage.ClientCertificateId':
    case 'AWS::ApiGatewayV2::Stage.ClientCertificateId':
      if (/^[a-z0-9]+$/.test(value))
        result.add(typedId('AWS::ApiGateway::ClientCertificate', value));
      break;
    // A WebSocket API links through a REST API VPC link, an HTTP API through its own.
    case 'AWS::ApiGatewayV2::Integration.ConnectionId':
      if (/^[a-z0-9]+$/.test(value)) {
        result.add(typedId('AWS::ApiGateway::VpcLink', value));
        result.add(typedId('AWS::ApiGatewayV2::VpcLink', value));
      }
      break;
    case 'AWS::EC2::Instance.HostId':
      if (/^h-[a-f0-9]+$/.test(value)) result.add(typedId('AWS::EC2::Host', value));
      break;
    case 'AWS::DocDB::DBCluster.MasterUserSecretKmsKeyId':
    case 'AWS::KinesisVideo::Stream.KmsKeyId':
    case 'AWS::Logs::LogAnomalyDetector.KmsKeyId':
    case 'AWS::RDS::DBCluster.PerformanceInsightsKmsKeyId':
    case 'AWS::RDS::DBInstance.PerformanceInsightsKMSKeyId':
    case 'AWS::Redshift::Cluster.KmsKeyId':
    case 'AWS::RedshiftServerless::Namespace.KmsKeyId':
    case 'AWS::SecretsManager::Secret.KmsKeyId':
    case 'AWS::WorkSpaces::Workspace.VolumeEncryptionKey':
      if (
        /^(?:arn:[^:]+:kms:[^:]+:[^:]+:key\/)?(?:mrk-[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.test(
          value
        )
      ) {
        result.add(typedId('AWS::KMS::Key', value));
        result.add(typedId('AWS::KMS::ReplicaKey', value));
      } else if (/^(?:arn:[^:]+:kms:[^:]+:[^:]+:)?alias\/[a-zA-Z0-9/_-]+$/.test(value)) {
        result.add(typedId('AWS::KMS::Alias', value));
      }
      break;
  }
}

export function retainedReferences(resource: DeleteOrderingResource): ReadonlySet<string> {
  const result = new Set<string>();
  const observed = resource.observedProperties;
  if (!observed) return result;
  const measured = cc.CC_TOP_LEVEL_REMOVALS.get(resource.resourceType);
  if (!measured) return result;
  for (const [key, row] of Object.entries(measured)) {
    if (
      !cc.keepsRemovedValue(row) ||
      (Object.hasOwn(resource.properties ?? {}, key) &&
        cc.declaresCcProperty(resource.properties?.[key])) ||
      !Object.hasOwn(observed, key)
    ) {
      continue;
    }
    const value = observed[key];
    const child = retainedApiGatewayChild(resource, key, value);
    if (child) {
      result.add(typedId(...child));
      continue;
    }
    if (
      /ids?$|^SecurityGroups$/i.test(key) ||
      RETAINED_ARN_PATHS.get(resource.resourceType)?.has(key) ||
      RETAINED_OTHER_KEYS.get(resource.resourceType) === key ||
      RETAINED_ID_MEMBERS.get(resource.resourceType)?.key === key
    ) {
      addRetainedId(result, resource, key, value);
      continue;
    }
    if (!/arn(?:s|list)?$/i.test(key)) continue;
    for (const arn of Array.isArray(value) ? value : [value]) {
      if (typeof arn !== 'string' || !arn.startsWith('arn:')) continue;
      if (resource.resourceType === 'AWS::Logs::LogAnomalyDetector' && key === 'LogGroupArnList') {
        result.add(typedId('AWS::Logs::LogGroup', canonicalArn(arn)));
      } else {
        result.add(canonicalArn(arn));
      }
    }
  }
  return result;
}

export function computeRetainedReferenceEdges(
  resources: Record<string, DeleteOrderingResource>,
  context: Record<string, DeleteOrderingResource> = resources,
  existing: readonly ImplicitDeleteEdge[] = []
): ImplicitDeleteEdge[] {
  const holders = new Map<string, string[]>();
  for (const [id, resource] of Object.entries(resources)) {
    if (typeof resource !== 'object' || resource === null) continue;
    const references = resource[cleanupRetainedRefs] ?? retainedReferences(resource);
    for (const reference of references) {
      const ids = holders.get(reference);
      if (ids) ids.push(id);
      else holders.set(reference, [id]);
    }
  }
  if (holders.size === 0) return [];
  const adder = cycleSafeEdgeAdder(context, existing);
  for (const [id, resource] of Object.entries(resources)) {
    if (typeof resource?.physicalId !== 'string') continue;
    for (const key of targetReferenceKeys(resource)) {
      for (const holder of holders.get(key) ?? []) adder.add(holder, id);
    }
  }
  return adder.edges;
}

function computeAlarmRuleEdges(
  resources: Record<string, DeleteOrderingResource>,
  context: Record<string, DeleteOrderingResource>,
  existing: readonly ImplicitDeleteEdge[]
): ImplicitDeleteEdge[] {
  const adder = cycleSafeEdgeAdder(context, existing);

  const alarmTypes = new Set(['AWS::CloudWatch::Alarm', 'AWS::CloudWatch::CompositeAlarm']);
  const nameToLogicalIds = new Map<string, string[]>();
  for (const [logicalId, resource] of Object.entries(resources)) {
    if (!alarmTypes.has(resource.resourceType)) continue;
    const alarmName =
      typeof resource.properties?.['AlarmName'] === 'string'
        ? (resource.properties['AlarmName'] as string)
        : resource.physicalId;
    if (alarmName)
      nameToLogicalIds.set(alarmName, [...(nameToLogicalIds.get(alarmName) ?? []), logicalId]);
  }

  for (const [logicalId, resource] of Object.entries(resources)) {
    if (resource.resourceType !== 'AWS::CloudWatch::CompositeAlarm') continue;
    const alarmRule = resource.properties?.['AlarmRule'];
    if (typeof alarmRule !== 'string') continue;

    for (const referencedName of extractReferencedAlarmNames(alarmRule)) {
      for (const referencedLogicalId of nameToLogicalIds.get(referencedName) ?? []) {
        if (referencedLogicalId === logicalId) continue;
        adder.add(logicalId, referencedLogicalId);
      }
    }
  }

  return adder.edges;
}

/** A key whose recorded (resolved) `UserName` names a same-stack user is deleted before it. */
function computeAccessKeyUserEdges(
  resources: Record<string, DeleteOrderingResource>,
  context: Record<string, DeleteOrderingResource>,
  existing: readonly ImplicitDeleteEdge[]
): ImplicitDeleteEdge[] {
  const adder = cycleSafeEdgeAdder(context, existing);
  for (const logicalId of Object.keys(resources)) {
    for (const userId of literalUsersOfAccessKeyRecord(resources, logicalId)) {
      adder.add(logicalId, userId);
    }
  }
  return adder.edges;
}

const HANDLER_TYPES: ReadonlySet<string> = new Set([
  'AWS::Lambda::Function',
  'AWS::Lambda::Alias',
  'AWS::Lambda::Version',
  'AWS::StepFunctions::StateMachine',
]);

const HANDLER_NETWORK_PATH_TYPES: ReadonlySet<string> = new Set([
  'AWS::EC2::VPCEndpoint',
  'AWS::EC2::NatGateway',
  'AWS::EC2::Route',
  'AWS::EC2::SubnetRouteTableAssociation',
  'AWS::EC2::InternetGateway',
  'AWS::EC2::VPCGatewayAttachment',
  'AWS::EC2::EgressOnlyInternetGateway',
  'AWS::EC2::SecurityGroupEgress',
  'AWS::EC2::NetworkAclEntry',
  'AWS::EC2::SubnetNetworkAclAssociation',
  'AWS::EC2::TransitGatewayAttachment',
  'AWS::EC2::TransitGatewayVpcAttachment',
  'AWS::EC2::TransitGatewayRoute',
  'AWS::EC2::TransitGatewayRouteTableAssociation',
  'AWS::EC2::TransitGatewayRouteTablePropagation',
  'AWS::EC2::VPCDHCPOptionsAssociation',
  'AWS::EC2::VPCPeeringConnection',
  'AWS::EC2::GatewayRouteTableAssociation',
  'AWS::EC2::VPNGatewayRoutePropagation',
  'AWS::EC2::CarrierGateway',
  'AWS::NetworkFirewall::Firewall',
  'AWS::Route53Resolver::ResolverRuleAssociation',
]);

function isVpcHandler(
  handler: DeleteOrderingResource,
  own: (id: string) => DeleteOrderingResource | undefined
): boolean {
  if (handler.resourceType !== 'AWS::Lambda::Function') return false;
  const vpcConfig: unknown = handler.properties?.['VpcConfig'];
  if (typeof vpcConfig === 'object' && vpcConfig !== null) {
    const subnets: unknown = (vpcConfig as Record<string, unknown>)['SubnetIds'];
    if (Array.isArray(subnets) && subnets.length > 0) return true;
  }
  return recordedDependencies(handler).some((d) => own(d)?.resourceType === 'AWS::EC2::Subnet');
}

type OwnResource = (id: string) => DeleteOrderingResource | undefined;

function ownResource(
  bag: Record<string, DeleteOrderingResource>,
  id: string
): DeleteOrderingResource | undefined {
  return Object.prototype.hasOwnProperty.call(bag, id) && typeof bag[id] === 'object'
    ? (bag[id] ?? undefined)
    : undefined;
}

/** What running code loses when it is deleted first: its role's policies and its network path. */
function runtimeTargets(
  resources: Record<string, DeleteOrderingResource>,
  inContext: OwnResource
): { policiesOfRole: Map<string, string[]>; networkPath: string[] } {
  const policiesOfRole = new Map<string, string[]>();
  const networkPath: string[] = [];
  for (const [id, r] of Object.entries(resources)) {
    if (typeof r !== 'object' || r === null) continue;
    if (HANDLER_NETWORK_PATH_TYPES.has(r.resourceType)) networkPath.push(id);
    if (!IAM_ROLE_POLICY_TYPES.has(r.resourceType)) continue;
    for (const roleId of recordedDependencies(r)) {
      if (inContext(roleId)?.resourceType !== 'AWS::IAM::Role') continue;
      const list = policiesOfRole.get(roleId) ?? [];
      list.push(id);
      policiesOfRole.set(roleId, list);
    }
  }
  return { policiesOfRole, networkPath };
}

function vpcReach(
  context: Record<string, DeleteOrderingResource>,
  inContext: OwnResource
): {
  vpcsOf: (id: string) => ReadonlySet<string>;
  targetVpcs: (id: string) => ReadonlySet<string>;
} {
  const vpcsOfMemo = new Map<string, ReadonlySet<string>>();
  const vpcsOf = (start: string): ReadonlySet<string> => {
    const cached = vpcsOfMemo.get(start);
    if (cached) return cached;
    const vpcs = new Set<string>();
    const seen = new Set<string>([start]);
    const queue = [start];
    while (queue.length > 0) {
      const id = queue.pop()!;
      const r = inContext(id);
      if (r?.resourceType === 'AWS::EC2::VPC') {
        vpcs.add(id);
        continue;
      }
      for (const dep of recordedDependencies(r)) {
        if (!seen.has(dep)) {
          seen.add(dep);
          queue.push(dep);
        }
      }
    }
    vpcsOfMemo.set(start, vpcs);
    return vpcs;
  };
  const targetVpcs = (id: string): ReadonlySet<string> => {
    const vpcs = vpcsOf(id);
    if (vpcs.size > 0 || inContext(id)?.resourceType !== 'AWS::EC2::InternetGateway') return vpcs;
    const viaAttachments = new Set<string>();
    for (const [otherId, other] of Object.entries(context)) {
      if (typeof other !== 'object' || other === null) continue;
      if (other.resourceType !== 'AWS::EC2::VPCGatewayAttachment') continue;
      if (!recordedDependencies(other).includes(id)) continue;
      for (const vpc of vpcsOf(otherId)) viaAttachments.add(vpc);
    }
    return viaAttachments;
  };
  return { vpcsOf, targetVpcs };
}

/**
 * A custom resource's handler runs during its Delete, so its role's policies and VPC network path
 * must be deleted after it.
 */
function computeCustomResourceRuntimeEdges(
  resources: Record<string, DeleteOrderingResource>,
  context: Record<string, DeleteOrderingResource>,
  existing: readonly ImplicitDeleteEdge[]
): ImplicitDeleteEdge[] {
  const inContext = (id: string) => ownResource(context, id);

  const customResources = Object.entries(resources).filter(
    ([, r]) => typeof r === 'object' && r !== null && isCustomResourceType(r.resourceType)
  );
  if (customResources.length === 0) return [];

  const { policiesOfRole, networkPath } = runtimeTargets(resources, inContext);
  if (policiesOfRole.size === 0 && networkPath.length === 0) return [];

  const { add: addEdge, edges } = cycleSafeEdgeAdder(context, existing);

  const { vpcsOf, targetVpcs } = vpcReach(context, inContext);

  for (const [crId, cr] of customResources) {
    const handlers = new Set<string>();
    const queue = recordedDependencies(cr).filter((d) =>
      HANDLER_TYPES.has(inContext(d)?.resourceType ?? '')
    );
    while (queue.length > 0) {
      const id = queue.pop()!;
      if (handlers.has(id)) continue;
      handlers.add(id);
      for (const dep of recordedDependencies(inContext(id))) {
        if (HANDLER_TYPES.has(inContext(dep)?.resourceType ?? '')) queue.push(dep);
      }
    }
    let inVpc = false;
    const handlerVpcs = new Set<string>();
    for (const handlerId of handlers) {
      const handler = inContext(handlerId)!;
      if (isVpcHandler(handler, inContext)) {
        inVpc = true;
        // Only VpcConfig subnets and security groups: other dependencies can name a resource in
        // another VPC.
        for (const dep of recordedDependencies(handler)) {
          const type = inContext(dep)?.resourceType;
          if (type !== 'AWS::EC2::Subnet' && type !== 'AWS::EC2::SecurityGroup') continue;
          for (const vpc of vpcsOf(dep)) handlerVpcs.add(vpc);
        }
      }
      for (const roleId of recordedDependencies(handler)) {
        for (const policyId of policiesOfRole.get(roleId) ?? []) addEdge(crId, policyId);
      }
    }
    if (!inVpc) continue;
    for (const targetId of networkPath) {
      const vpcs = targetVpcs(targetId);
      if (vpcs.size === 0 || [...vpcs].some((vpc) => handlerVpcs.has(vpc))) {
        addEdge(crId, targetId);
      }
    }
  }
  return edges;
}

const FARGATE_PROVIDERS: ReadonlySet<unknown> = new Set(['FARGATE', 'FARGATE_SPOT']);

const INSTANCE_ROLE_PATH_TYPES: ReadonlySet<string> = new Set([
  'AWS::EC2::LaunchTemplate',
  'AWS::AutoScaling::LaunchConfiguration',
  'AWS::IAM::InstanceProfile',
  'AWS::IAM::Role',
]);

function onlyFargate(strategy: unknown): boolean {
  return (
    Array.isArray(strategy) &&
    strategy.length > 0 &&
    strategy.every((item: unknown) =>
      FARGATE_PROVIDERS.has((item as Record<string, unknown> | null)?.['CapacityProvider'])
    )
  );
}

/**
 * A deleted service stays DRAINING until the ECS agent of its instance reports the tasks stopped,
 * so the instance's role policies and VPC network path must be deleted after it.
 */
function computeEcsServiceRuntimeEdges(
  resources: Record<string, DeleteOrderingResource>,
  context: Record<string, DeleteOrderingResource>,
  existing: readonly ImplicitDeleteEdge[]
): ImplicitDeleteEdge[] {
  const services = Object.entries(resources).filter(
    ([, r]) => r?.resourceType === 'AWS::ECS::Service' && r.properties?.['LaunchType'] !== 'FARGATE'
  );
  if (services.length === 0) return [];
  const inContext = (id: string) => ownResource(context, id);
  const { policiesOfRole, networkPath } = runtimeTargets(resources, inContext);
  const typeOf = (id: string) => inContext(id)?.resourceType;
  // From the context: an endpoint that stays still loses its rule. A group of another stack is
  // known by its id alone.
  const endpointGroups = new Set<unknown>(
    Object.keys(context)
      .filter((id) => typeOf(id) === 'AWS::EC2::VPCEndpoint')
      .flatMap((id): unknown[] => {
        const endpoint = inContext(id);
        // AWS picks the VPC's default group when none is declared.
        const groupIds =
          endpoint?.properties?.['SecurityGroupIds'] ??
          endpoint?.observedProperties?.['SecurityGroupIds'];
        return [
          ...recordedDependencies(inContext(id)).filter(
            (dep) => typeOf(dep) === 'AWS::EC2::SecurityGroup'
          ),
          ...(Array.isArray(groupIds) ? (groupIds as unknown[]) : []),
        ];
      })
  );
  const endpointRules = Object.keys(resources).filter((id) => {
    if (typeOf(id) !== 'AWS::EC2::SecurityGroupIngress') return false;
    const rule = inContext(id);
    const groupId = rule?.properties?.['GroupId'];
    return (
      (typeof groupId === 'string' && endpointGroups.has(groupId)) ||
      recordedDependencies(rule).some((dep) => endpointGroups.has(dep))
    );
  });
  const targets = [...networkPath, ...endpointRules];
  if (policiesOfRole.size === 0 && targets.length === 0) return [];
  const { add, edges } = cycleSafeEdgeAdder(context, existing);
  const { vpcsOf, targetVpcs } = vpcReach(context, inContext);

  const reach = (start: string, follow?: ReadonlySet<string>): string[] => {
    const seen = new Set<string>([start]);
    for (const id of seen) {
      for (const dep of recordedDependencies(inContext(id))) {
        if (!follow || follow.has(typeOf(dep) ?? '')) seen.add(dep);
      }
    }
    return [...seen];
  };
  const associations = Object.keys(context).filter(
    (id) => typeOf(id) === 'AWS::ECS::ClusterCapacityProviderAssociations'
  );

  for (const [serviceId, service] of services) {
    const direct = reach(serviceId);
    const own = recordedDependencies(service);
    // A service can name a provider by its plain name, or no capacity at all: the cluster knows both.
    const ofCluster = service.properties?.['LaunchType']
      ? []
      : associations.filter((id) =>
          recordedDependencies(inContext(id)).some(
            (dep) => typeOf(dep) === 'AWS::ECS::Cluster' && own.includes(dep)
          )
        );
    // A later change of the cluster's default leaves the service on the strategy it was created with.
    const strategies = [
      service.properties?.['CapacityProviderStrategy'] ??
        service.observedProperties?.['CapacityProviderStrategy'],
      ...ofCluster.map((id) => inContext(id)?.properties?.['DefaultCapacityProviderStrategy']),
    ];
    if (onlyFargate(strategies.find((strategy) => strategy != null))) continue;
    // A group that does not wait for the service is deleted beside it, which ends the instances and
    // the drain.
    const groups = new Set(
      [...direct, ...ofCluster.flatMap((id) => reach(id))].filter(
        (id) => typeOf(id) === 'AWS::AutoScaling::AutoScalingGroup'
      )
    );
    for (const groupId of groups) {
      for (const roleId of reach(groupId, INSTANCE_ROLE_PATH_TYPES)) {
        for (const policyId of policiesOfRole.get(roleId) ?? []) add(serviceId, policyId);
      }
      // Only the group's own subnets: user data can name a resource in another VPC.
      const groupVpcs = new Set(
        recordedDependencies(inContext(groupId))
          .filter((dep) => typeOf(dep) === 'AWS::EC2::Subnet')
          .flatMap((dep) => [...vpcsOf(dep)])
      );
      for (const targetId of targets) {
        const vpcs = targetVpcs(targetId);
        if (vpcs.size === 0 || [...vpcs].some((vpc) => groupVpcs.has(vpc))) {
          add(serviceId, targetId);
        }
      }
    }
  }
  return edges;
}

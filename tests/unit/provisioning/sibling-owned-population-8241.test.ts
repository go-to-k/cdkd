import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vite-plus/test';
import {
  SIBLING_OWNED_ROWS,
  SIBLING_WRITE_PAIRS,
} from '../../../src/provisioning/sibling-owned-members.js';
import { EC2_AUTO_SCALING_WRITERS } from '../../../src/provisioning/sibling-owned-members/scaling-owned.js';
import { isNonProvisionable } from '../../../src/provisioning/unsupported-types.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';
import { READ_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/read-only-snapshot.generated.js';

/**
 * go-to-k/cdkd#8241: the sibling-owned pair table (#6610, `SIBLING_WRITE_PAIRS`)
 * and the EC2 Auto Scaling writers (#7510, `EC2_AUTO_SCALING_WRITERS`) held
 * to a population read from `@aws-cdk/aws-service-spec`, not to the pairs an
 * audit happened to examine. #7510 got past the hand-written table.
 *
 * A CANDIDATE pair (child C, parent P) is one where C names P — a
 * `relationshipRefs` entry at any depth, or, within P's service, a property spelled
 * `<P>`/`<P>s`/`<P>Id`/`<P>Name`/`<P>Arn`... or P's one primary identifier —
 * or C shares P's service, and one of these says C sets what P models:
 *  - shape: a struct reached from P's properties has at least two members,
 *    and at least half its members, that are C's own top-level properties
 *    (an `AWS::SNS::Subscription` against the topic's `Subscription[]`);
 *  - top (C names P): a top-level property of both, other than a create-only
 *    scalar of P, which nothing writes after P exists (`EIPAssociation`
 *    `InstanceId`);
 *  - name (C names P): a P property containing C's type name, less a
 *    trailing `Association` / `Attachment` / `Config` ... (`NetworkInterfaces`
 *    for `NetworkInterfaceAttachment`), or the rest of C's name after P's
 *    (`EventBusPolicy` -> `Policy`).
 * Generic members (`Tags`, `Name`, `Description` ...) never count.
 *
 * Every candidate carries a verdict: a `SIBLING_WRITE_PAIRS` entry, a
 * {@link REVIEWED} reason, a mechanical verdict ({@link mechanicalVerdict}),
 * or a line of {@link BASELINE_FILE}, which only shrinks. A spec bump that
 * adds a candidate fails here until someone classifies it.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../..');
const BASELINE_FILE = 'scripts/sibling-owned-unreviewed-baseline.txt';
const BASELINE_CEILING = 360;
const ASG = 'AWS::AutoScaling::AutoScalingGroup';

/** Member names too common to say one type sets another's property. */
const GENERIC = new Set([
  'Tags',
  'Tag',
  'TagSpecifications',
  'Name',
  'Description',
  'Id',
  'Arn',
  'Type',
  'Status',
  'Enabled',
  'Region',
  'Mode',
  'Version',
]);

interface SpecProperty {
  readonly type: SpecType;
  readonly causesReplacement?: string;
  readonly relationshipRefs?: ReadonlyArray<{ readonly cloudFormationType: string }>;
}
type SpecType =
  | { readonly type: 'array' | 'map'; readonly element: SpecType }
  | { readonly type: 'union'; readonly types: readonly SpecType[] }
  | { readonly type: 'ref'; readonly reference: { readonly $ref: string } }
  | { readonly type: string };
interface SpecResource {
  readonly cloudFormationType: string;
  readonly primaryIdentifier?: readonly string[];
  readonly properties: Record<string, SpecProperty>;
}
interface SpecDb {
  all(kind: 'resource'): readonly SpecResource[];
  get(kind: 'typeDefinition', id: string): { readonly properties: Record<string, SpecProperty> };
}

function loadSpec(): SpecDb {
  const require = createRequire(import.meta.url);
  const { loadAwsServiceSpecSync } = require('@aws-cdk/aws-service-spec') as {
    loadAwsServiceSpecSync: () => SpecDb;
  };
  return loadAwsServiceSpecSync();
}

const service = (type: string): string => type.split('::').slice(0, 2).join('::');
const shortName = (type: string): string => type.split('::')[2] ?? '';
const SCALAR = new Set(['string', 'number', 'integer', 'boolean', 'json', 'date-time']);
const REFERENCE_SUFFIX = /^(Ids?|Names?|Arns?|ARNs?|Identifiers?)?$/;
const CHILD_SUFFIX = /(Associations?|Attachment|Configuration|Config|Addition|Specification)$/;

/** A parent struct C's members may fill: its property path (`[]` an array item) and member names. */
interface Shape {
  readonly path: string;
  readonly names: ReadonlySet<string>;
}

function shapesOf(spec: SpecDb, resource: SpecResource): Shape[] {
  const out: Shape[] = [];
  const visit = (props: Record<string, SpecProperty>, prefix: string, seen: ReadonlySet<string>): void => {
    for (const [key, prop] of Object.entries(props)) {
      const leaf = (t: SpecType, path: string): void => {
        if ('element' in t) leaf(t.element, `${path}${t.type === 'array' ? '[]' : '{}'}`);
        else if ('types' in t) for (const member of t.types) leaf(member, path);
        else if ('reference' in t) {
          const id = t.reference.$ref;
          if (seen.has(id) || seen.size > 4) return;
          const def = spec.get('typeDefinition', id).properties;
          out.push({ path, names: new Set(Object.keys(def)) });
          visit(def, path, new Set([...seen, id]));
        }
      };
      leaf(prop.type, prefix ? `${prefix}.${key}` : key);
    }
  };
  visit(resource.properties, '', new Set());
  return out;
}

/** C's top-level properties that name P. */
function linkProperties(child: SpecResource, parent: SpecResource): string[] {
  const p = parent.cloudFormationType;
  const s = shortName(p);
  const ids = parent.primaryIdentifier ?? [];
  return Object.entries(child.properties)
    .filter(([key, prop]) => {
      if ((prop.relationshipRefs ?? []).some((r) => r.cloudFormationType === p)) return true;
      if (service(p) !== service(child.cloudFormationType)) return false;
      return (
        (key.startsWith(s) && REFERENCE_SUFFIX.test(key.slice(s.length))) ||
        key === `${s}s` ||
        (ids.length === 1 && ids[0] === key && !GENERIC.has(key))
      );
    })
    .map(([key]) => key);
}

/** The types C names below its top level (a `relationshipRefs` entry inside a struct). */
function nestedReferences(spec: SpecDb, resource: SpecResource): Set<string> {
  const out = new Set<string>();
  const visit = (props: Record<string, SpecProperty>, seen: ReadonlySet<string>, depth: number): void => {
    for (const prop of Object.values(props)) {
      if (depth > 0) for (const ref of prop.relationshipRefs ?? []) out.add(ref.cloudFormationType);
      const leaf = (t: SpecType): void => {
        if ('element' in t) leaf(t.element);
        else if ('types' in t) t.types.forEach(leaf);
        else if ('reference' in t && !seen.has(t.reference.$ref)) {
          visit(spec.get('typeDefinition', t.reference.$ref).properties, new Set([...seen, t.reference.$ref]), depth + 1);
        }
      };
      leaf(prop.type);
    }
  };
  visit(resource.properties, new Set(), 0);
  return out;
}

/** One candidate: its signals, and the parent paths they point at (for {@link mechanicalVerdict}). */
interface Candidate {
  readonly signals: string[];
  readonly parentPaths: string[];
}

function deriveCandidates(spec: SpecDb): Map<string, Candidate> {
  const resources = spec.all('resource').filter((r) => !r.cloudFormationType.startsWith('AWS::Serverless::'));
  const byType = new Map(resources.map((r) => [r.cloudFormationType, r]));
  const byService = new Map<string, string[]>();
  for (const r of resources) {
    const list = byService.get(service(r.cloudFormationType)) ?? [];
    list.push(r.cloudFormationType);
    byService.set(service(r.cloudFormationType), list);
  }
  const shapeCache = new Map<string, Shape[]>();
  const shapes = (type: string): Shape[] => {
    let s = shapeCache.get(type);
    if (s === undefined) shapeCache.set(type, (s = shapesOf(spec, byType.get(type)!)));
    return s;
  };
  const out = new Map<string, Candidate>();
  for (const child of resources) {
    const c = child.cloudFormationType;
    const parents = new Set(byService.get(service(c)) ?? []);
    for (const prop of Object.values(child.properties)) {
      for (const ref of prop.relationshipRefs ?? []) parents.add(ref.cloudFormationType);
    }
    const nested = nestedReferences(spec, child);
    for (const t of nested) parents.add(t);
    parents.delete(c);
    for (const p of [...parents].sort()) {
      const parent = byType.get(p);
      if (parent === undefined) continue;
      const links = linkProperties(child, parent);
      const own = Object.keys(child.properties).filter((k) => !GENERIC.has(k) && !links.includes(k));
      const signals: string[] = [];
      const parentPaths: string[] = [];
      for (const shape of shapes(p)) {
        const overlap = own.filter((k) => shape.names.has(k));
        if (overlap.length >= 2 && overlap.length * 2 >= shape.names.size) {
          signals.push(`shape:${shape.path}`);
          parentPaths.push(shape.path);
        }
      }
      if (links.length > 0 || nested.has(p)) {
        const pProps = parent.properties;
        const mutable = (k: string): boolean =>
          !(pProps[k]!.causesReplacement === 'yes' && SCALAR.has(pProps[k]!.type.type));
        for (const k of own.filter((n) => n in pProps && mutable(n))) {
          signals.push(`top:${k}`);
          parentPaths.push(k);
        }
        const stem = shortName(c).replace(CHILD_SUFFIX, '').toLowerCase();
        const rest = shortName(c).startsWith(shortName(p)) ? shortName(c).slice(shortName(p).length) : '';
        for (const k of Object.keys(pProps)) {
          const lower = k.toLowerCase();
          if ((stem.length >= 4 && lower.includes(stem)) || (rest.length >= 4 && lower.startsWith(rest.toLowerCase()))) {
            signals.push(`name:${k}`);
            parentPaths.push(k);
          }
        }
      }
      if (signals.length > 0) out.set(`${c} ${p}`, { signals, parentPaths: [...new Set(parentPaths)] });
    }
  }
  return out;
}

const COVERAGE = JSON.parse(readFileSync(resolve(REPO, 'docs/_generated/provider-coverage.json'), 'utf8')) as {
  readonly tier1: readonly string[];
};
const SDK_PROVIDER_TYPES = new Set(COVERAGE.tier1);

/** Whether `path` (`A.B[].C`) is, or sits under, one of `paths`. */
function covered(path: string, paths: readonly (readonly string[])[] | undefined): boolean {
  // The registry snapshots spell an array or map item `*`.
  const segments = path.replace(/\[\]|\{\}/g, '.*').split('.');
  return (paths ?? []).some((p) => p.length <= segments.length && p.every((s, i) => s === segments[i]));
}

/**
 * A verdict read from the code and the registry, not reviewed by hand:
 *  - cdkd refuses to create the child or the parent (`isNonProvisionable`);
 *  - the parent has no SDK provider, so Cloud Control reads it, and every
 *    parent path the signals point at is write-only (a Cloud Control read
 *    never returns it) or read-only (drift never compares it, #6485).
 */
function mechanicalVerdict(pair: string, candidate: Candidate): string | undefined {
  const [child, parent] = pair.split(' ') as [string, string];
  if (isNonProvisionable(child) || isNonProvisionable(parent)) return 'not provisionable';
  return candidate.parentPaths.every((path) => unreturned(parent, path))
    ? 'parent paths write-only or read-only in Cloud Control'
    : undefined;
}

/** Whether a Cloud Control-only `parent` never returns, or drift never compares, `path`. */
function unreturned(parent: string, path: string): boolean {
  if (SDK_PROVIDER_TYPES.has(parent)) return false;
  return covered(path, WRITE_ONLY_PATHS_SNAPSHOT.get(parent)) || covered(path, READ_ONLY_PATHS_SNAPSHOT.get(parent));
}

/** The (child, parent) pairs a `SIBLING_WRITE_PAIRS` entry names: `A / B` lists, `(dimension)` dropped. */
function expand(spec: string): string[] {
  const [first, ...rest] = spec.replace(/ \(.*\)$/, '').split(' / ');
  const prefix = first!.split('::').slice(0, 2).join('::');
  return [first!, ...rest.map((r) => (r.includes('::') ? r : `${prefix}::${r}`))];
}

/** A parent path's top-level property. */
/** A path's property segments: `A.B[].C` and `A.B[Name].C` read `A B C`. */
const segmentsOf = (path: string): string[] =>
  path
    .replace(/\[[^\]]*\]|\{\}/g, '')
    .split('.')
    .filter((s) => s !== '');

/**
 * Per recorded (child, parent): each verdict, and the parent property paths
 * its entries name. A recorded pair covers only the flagged paths at or below
 * those paths; a flag anywhere else (or on a pair whose key is `-`) is an open
 * entry of its own.
 */
const RECORDED = new Map<string, string[]>();
const RECORDED_KEYS = new Map<string, Set<string>>();
for (const pair of SIBLING_WRITE_PAIRS) {
  if (pair.parent === '-') continue;
  // A `-` key names no property: each flagged path of that pair needs its own review.
  const keys = pair.key === '-' ? [] : pair.key.split(' / ').map((k) => segmentsOf(k).join('.'));
  for (const c of expand(pair.child)) {
    for (const p of expand(pair.parent)) {
      const id = `${c} ${p}`;
      RECORDED.set(id, [...(RECORDED.get(id) ?? []), pair.verdict]);
      const set = RECORDED_KEYS.get(id) ?? new Set<string>();
      for (const k of keys) set.add(k);
      RECORDED_KEYS.set(id, set);
    }
  }
}

/**
 * Flagged paths of a RECORDED pair that no recorded key covers, reviewed by
 * hand: `<child> <parent> <path>` and why the child does not write it.
 */
const REVIEWED_PATHS: Readonly<Record<string, string>> = {
  'AWS::DocDB::DBCluster AWS::DocDB::GlobalCluster DeletionProtection':
    "a member's deletion protection does not set the global cluster's protection",
  'AWS::Neptune::DBCluster AWS::Neptune::GlobalCluster DeletionProtection':
    "a member's deletion protection does not set the global cluster's protection",
  'AWS::RDS::DBCluster AWS::RDS::GlobalCluster DeletionProtection':
    "a member's deletion protection does not set the global cluster's protection",
  'AWS::Neptune::DBCluster AWS::Neptune::GlobalCluster EngineVersion':
    'a joining member must match the global version, it does not upgrade the global cluster',
  'AWS::RDS::DBCluster AWS::RDS::GlobalCluster EngineVersion':
    'a joining member must match the global version, it does not upgrade the global cluster',
  'AWS::RDS::DBCluster AWS::RDS::GlobalCluster EngineLifecycleSupport':
    'joining does not set the global extended support policy',
  'AWS::AutoScaling::ScalingPolicy AWS::AutoScaling::AutoScalingGroup Cooldown':
    "the policy's own Cooldown; the group's is never written by a policy",
  'AWS::EC2::SecurityGroupEgress AWS::EC2::SecurityGroup SecurityGroupIngress[]':
    'an egress rule writes the egress list only; the shape match is the shared rule struct',
  'AWS::EC2::SecurityGroupIngress AWS::EC2::SecurityGroup SecurityGroupEgress[]':
    'an ingress rule writes the ingress list only; the shape match is the shared rule struct',
  'AWS::EC2::VPCCidrBlock AWS::EC2::VPC CidrBlock':
    "a secondary block; the VPC's CidrBlock is its primary block, which the VPC read emits alone",
  'AWS::EC2::VolumeAttachment AWS::EC2::Instance PropagateTagsToVolumeOnCreation':
    'name match on Volume; an attachment never sets the flag',
  'AWS::EMR::InstanceFleetConfig AWS::EMR::Cluster Instances.CoreInstanceFleet':
    'a standalone fleet is a TASK fleet (CloudFormation takes no other type); the core fleet is the cluster\'s own',
  'AWS::EMR::InstanceFleetConfig AWS::EMR::Cluster Instances.MasterInstanceFleet':
    'a standalone fleet is a TASK fleet; the master fleet is the cluster\'s own',
  'AWS::EMR::InstanceGroupConfig AWS::EMR::Cluster Instances.CoreInstanceGroup':
    'a standalone group is a TASK group (the row keys on InstanceRole TASK); the core group is the cluster\'s own',
  'AWS::EMR::InstanceGroupConfig AWS::EMR::Cluster Instances.MasterInstanceGroup':
    'a standalone group is a TASK group; the master group is the cluster\'s own',
  'AWS::EMR::InstanceGroupConfig AWS::EMR::Cluster Instances.CoreInstanceFleet.InstanceTypeConfigs[]':
    'shared instance-type struct; a group writes no fleet',
  'AWS::EMR::InstanceGroupConfig AWS::EMR::Cluster Instances.MasterInstanceFleet.InstanceTypeConfigs[]':
    'shared instance-type struct; a group writes no fleet',
  'AWS::EMR::InstanceGroupConfig AWS::EMR::Cluster Instances.TaskInstanceFleets[].InstanceTypeConfigs[]':
    'shared instance-type struct; a group writes no fleet',
  'AWS::Lambda::EventSourceMapping AWS::Lambda::Function KmsKeyArn':
    "the mapping's own filter-criteria key; it never writes the function's",
  'AWS::Lambda::EventSourceMapping AWS::Lambda::Function LoggingConfig':
    "the mapping's own logging; it never writes the function's",
  'AWS::EC2::SubnetCidrBlock AWS::EC2::Subnet CidrBlock':
    "name match; a SubnetCidrBlock adds an IPv6 block only, and the subnet's IPv4 CidrBlock is its own (create-only)",
  'AWS::IAM::ManagedPolicy AWS::IAM::Group Path': "each resource's own IAM path",
  'AWS::IAM::ManagedPolicy AWS::IAM::User Path': "each resource's own IAM path",
  'AWS::IAM::ManagedPolicy AWS::IAM::User Groups':
    "the policy's Groups names groups it attaches to; it never writes a user's membership",
  'AWS::IAM::Policy AWS::IAM::User Groups':
    "the policy's Groups names groups it attaches to; it never writes a user's membership",
  'AWS::IAM::Policy AWS::IAM::Role ManagedPolicyArns': 'an inline policy attaches no managed policy',
  'AWS::IAM::Policy AWS::IAM::User ManagedPolicyArns': 'an inline policy attaches no managed policy',
  'AWS::IAM::Policy AWS::IAM::Group ManagedPolicyArns': 'an inline policy attaches no managed policy',
  'AWS::IAM::Policy AWS::IAM::Role AssumeRolePolicyDocument': 'an inline policy never writes the trust policy',
  'AWS::IAM::RolePolicy AWS::IAM::Role AssumeRolePolicyDocument': 'an inline policy never writes the trust policy',
};

/** A recorded pair's flagged paths no recorded key covers. */
function unrecordedPaths(pair: string, candidate: Candidate): string[] {
  const keys = RECORDED_KEYS.get(pair);
  if (keys === undefined) return [];
  const parent = pair.split(' ')[1]!;
  const under = (path: string): boolean => {
    const segments = segmentsOf(path);
    return [...keys].some((key) => {
      const k = key.split('.');
      return k.length <= segments.length && k.every((s, i) => s === segments[i]);
    });
  };
  return candidate.parentPaths.filter((path) => !under(path) && !unreturned(parent, path));
}

/** A recorded pair's uncovered paths without a {@link REVIEWED_PATHS} reason. */
function openPaths(pair: string, candidate: Candidate): string[] {
  return unrecordedPaths(pair, candidate).filter((path) => !(`${pair} ${path}` in REVIEWED_PATHS));
}

/**
 * Candidates reviewed by hand and found not to be a sibling write, each with
 * why and the flagged parent paths the review saw (space-separated, sorted):
 * a spec bump that flags another path reopens the pair. A pair that does
 * collide is a `SIBLING_OWNED_ROWS` row instead.
 */
const REVIEWED: Readonly<Record<string, { readonly paths: string; readonly why: string }>> = {
  'AWS::EC2::Instance AWS::EC2::CapacityReservationFleet': {
    paths: 'InstanceTypeSpecifications[]',
    why: 'an instance consumes reserved capacity but only the fleet sets its instance type specifications',
  },
  'AWS::EC2::Instance AWS::EC2::NatGateway': {
    paths: 'AvailabilityZoneAddresses[]',
    why: 'an instance can trigger automatic zone expansion, but readback only includes explicit allocations when automatic expansion is disabled',
  },
  'AWS::RedshiftServerless::Workgroup AWS::RedshiftServerless::ExpressConfiguration': {
    paths: 'ConfigParameters MaxCapacity',
    why: 'the workgroup controls its own compute settings independently of the service-managed express-default endpoint',
  },
  'AWS::BedrockAgentCore::Policy AWS::BedrockAgentCore::PolicyEngine': {
    paths: 'PolicyInformationProviderConfiguration',
    why: 'policies use the providers that CreatePolicyEngine or UpdatePolicyEngine registers',
  },
  'AWS::CodeConnections::Connection AWS::CodeConnections::Host': {
    paths: 'ProviderEndpoint',
    why: 'a GitHub Enterprise Cloud data-residency tenant URL does not configure a self-managed host endpoint',
  },
  'AWS::SNS::Topic AWS::SNS::Subscription': {
    paths: 'TopicArn',
    why: 'reverse direction: a topic writes nothing into a subscription',
  },
  'AWS::IAM::RolePolicy AWS::IAM::Policy': {
    paths: 'PolicyDocument',
    why: 'two inline-policy writers share PolicyDocument; neither is the other\'s parent',
  },
  'AWS::IAM::UserPolicy AWS::IAM::Policy': {
    paths: 'PolicyDocument',
    why: 'two inline-policy writers share PolicyDocument; neither is the other\'s parent',
  },
  'AWS::IAM::GroupPolicy AWS::IAM::Policy': {
    paths: 'PolicyDocument',
    why: 'two inline-policy writers share PolicyDocument; neither is the other\'s parent',
  },
  'AWS::IAM::RolePolicy AWS::IAM::User': {
    paths: 'Policies[]',
    why: 'a RolePolicy names a role only (RoleName); the shape match is the shared inline-policy struct',
  },
  'AWS::IAM::RolePolicy AWS::IAM::Group': {
    paths: 'Policies[]',
    why: 'a RolePolicy names a role only (RoleName); the shape match is the shared inline-policy struct',
  },
  'AWS::IAM::UserPolicy AWS::IAM::Role': {
    paths: 'Policies[]',
    why: 'a UserPolicy names a user only (UserName)',
  },
  'AWS::IAM::UserPolicy AWS::IAM::Group': {
    paths: 'Policies[]',
    why: 'a UserPolicy names a user only (UserName)',
  },
  'AWS::IAM::GroupPolicy AWS::IAM::Role': {
    paths: 'Policies[]',
    why: 'a GroupPolicy names a group only (GroupName)',
  },
  'AWS::IAM::GroupPolicy AWS::IAM::User': {
    paths: 'Policies[]',
    why: 'a GroupPolicy names a group only (GroupName)',
  },
  'AWS::Lambda::Permission AWS::IAM::Role': {
    paths: 'PermissionsBoundary',
    why: 'name match on PermissionsBoundary; a permission writes the function policy only',
  },
  'AWS::Lambda::Permission AWS::IAM::User': {
    paths: 'PermissionsBoundary',
    why: 'name match on PermissionsBoundary; a permission writes the function policy only',
  },
  'AWS::EC2::SecurityGroupIngress AWS::EC2::TrafficMirrorFilterRule': {
    paths: 'DestinationPortRange SourcePortRange',
    why: 'shared FromPort/ToPort shape; an ingress rule writes its security group only',
  },
  'AWS::EC2::SecurityGroupEgress AWS::EC2::TrafficMirrorFilterRule': {
    paths: 'DestinationPortRange SourcePortRange',
    why: 'shared FromPort/ToPort shape; an egress rule writes its security group only',
  },
  'AWS::EC2::SecurityGroupIngress AWS::EC2::NetworkInsightsPath': {
    paths: 'FilterAtDestination.DestinationPortRange FilterAtDestination.SourcePortRange FilterAtSource.DestinationPortRange FilterAtSource.SourcePortRange',
    why: 'shared port-range shape; an ingress rule writes its security group only',
  },
  'AWS::EC2::SecurityGroupEgress AWS::EC2::NetworkInsightsPath': {
    paths: 'FilterAtDestination.DestinationPortRange FilterAtDestination.SourcePortRange FilterAtSource.DestinationPortRange FilterAtSource.SourcePortRange',
    why: 'shared port-range shape; an egress rule writes its security group only',
  },
  'AWS::EC2::SecurityGroupIngress AWS::EC2::VerifiedAccessEndpoint': {
    paths: 'CidrOptions.PortRanges[] LoadBalancerOptions.PortRanges[] NetworkInterfaceOptions.PortRanges[]',
    why: 'shared port-range shape; an ingress rule writes its security group only',
  },
  'AWS::EC2::SecurityGroupEgress AWS::EC2::VerifiedAccessEndpoint': {
    paths: 'CidrOptions.PortRanges[] LoadBalancerOptions.PortRanges[] NetworkInterfaceOptions.PortRanges[]',
    why: 'shared port-range shape; an egress rule writes its security group only',
  },
  'AWS::EC2::SecurityGroup AWS::EC2::SecurityGroupIngress': {
    paths: 'SourceSecurityGroupId SourceSecurityGroupName SourceSecurityGroupOwnerId',
    why: 'reverse direction of the #6418 helper pair',
  },
  'AWS::EC2::SecurityGroup AWS::EC2::SecurityGroupEgress': {
    paths: 'DestinationSecurityGroupId',
    why: 'reverse direction of the #6418 helper pair',
  },
  'AWS::EC2::VolumeAttachment AWS::EC2::Volume': {
    paths: 'SourceVolumeId VolumeInitializationRate VolumeType',
    why: 'name match on Volume* members; the attachment changes the instance\'s volumes, not the volume\'s properties',
  },
  'AWS::EC2::NetworkInterface AWS::EC2::Instance': {
    paths: 'NetworkInterfaces[]',
    why: 'an interface is attached by NetworkInterfaceAttachment, whose row covers the instance',
  },
  'AWS::EC2::Volume AWS::EC2::Instance': {
    paths: 'BlockDeviceMappings[].Ebs',
    why: 'a volume is attached by VolumeAttachment, whose row covers the instance',
  },
  'AWS::ECS::Cluster AWS::ECS::CapacityProvider': {
    paths: 'ClusterName',
    why: 'reverse direction: a cluster writes nothing into a capacity provider',
  },
  'AWS::AutoScaling::AutoScalingGroup AWS::AutoScaling::WarmPool': {
    paths: 'AutoScalingGroupName MinSize',
    why: 'reverse direction: a group writes nothing into its warm pool',
  },
  'AWS::AutoScaling::WarmPool AWS::AutoScaling::AutoScalingGroup': {
    paths: 'MinSize',
    why: 'a warm pool keeps its own MinSize; the group read emits no warm pool and its sizes are not the pool\'s',
  },
  'AWS::AutoScaling::ScheduledAction AWS::AutoScaling::WarmPool': {
    paths: 'MinSize',
    why: 'a scheduled action sets the group\'s sizes, not the warm pool\'s',
  },
  'AWS::Route53::HostedZone AWS::Route53::QueryLoggingConfig': {
    paths: 'HostedZoneId',
    why: 'reverse direction: a zone writes nothing into a standalone config',
  },
  'AWS::AccessAnalyzer::Analyzer AWS::AccessAnalyzer::ArchiveRule': {
    paths: 'AnalyzerName',
    why: 'reverse direction: an analyzer writes nothing into a standalone rule',
  },
  'AWS::RAM::PrincipalAssociation AWS::RAM::ResourceShare': {
    paths: 'AllowExternalPrincipals Principals',
    why: 'the share\'s Principals are write-only (Cloud Control never reads them back); AllowExternalPrincipals is the share\'s own flag',
  },
  'AWS::RAM::ResourceAssociation AWS::RAM::ResourceShare': {
    paths: 'ResourceArns ResourceShareConfiguration',
    why: 'the share\'s ResourceArns are write-only; ResourceShareConfiguration is the share\'s own',
  },
  'AWS::RAM::SourceAssociation AWS::RAM::ResourceShare': {
    paths: 'ResourceArns ResourceShareConfiguration Sources',
    why: 'the share\'s Sources and ResourceArns are write-only; ResourceShareConfiguration is the share\'s own',
  },
  'AWS::SNS::Topic AWS::Lambda::Function': {
    paths: 'TracingConfig',
    why: 'an inline subscription endpoint names the function; the topic writes nothing into it',
  },
  'AWS::SNS::Topic AWS::SQS::Queue': {
    paths: 'ContentBasedDeduplication KmsMasterKeyId MaximumMessageSize',
    why: 'an inline subscription endpoint names the queue; the topic writes nothing into it',
  },
  'AWS::Lambda::Function AWS::SNS::Topic': {
    paths: 'TracingConfig',
    why: 'a dead-letter or destination target names the topic; the function writes nothing into it',
  },
  'AWS::ApiGateway::ApiKey AWS::ApiGateway::RestApi': {
    paths: 'ApiKeySourceType',
    why: 'StageKeys name the API; the key writes nothing into it (usage plans hold the association)',
  },
  'AWS::DynamoDB::Table AWS::DynamoDB::GlobalTable': {
    paths: 'AttributeDefinitions BillingMode GlobalSecondaryIndexes GlobalTableSourceArn GlobalTableWitnesses KeySchema LocalSecondaryIndexes Replicas[] SSESpecification StreamSpecification TableName TableType TimeToLiveSpecification VectorIndexes WarmThroughput',
    why: 'two table types sharing a shape; a table writes no global table',
  },
  'AWS::DynamoDB::GlobalTable AWS::DynamoDB::Table': {
    paths: 'AttributeDefinitions BillingMode GlobalSecondaryIndexes KeySchema LocalSecondaryIndexes SSESpecification StreamSpecification TimeToLiveSpecification VectorIndexes WarmThroughput',
    why: 'two table types sharing a shape; a global table writes no table',
  },
  'AWS::Route53::RecordSet AWS::Route53::RecordSetGroup': {
    paths: 'RecordSets[]',
    why: 'a record set writes its zone, never a record set group',
  },
  'AWS::Route53::RecordSetGroup AWS::Route53::RecordSet': {
    paths: 'Comment',
    why: 'a record set group writes its zone, never a record set',
  },
};

/**
 * Pairs `SIBLING_WRITE_PAIRS` records that the derivation does not reach,
 * each with why; checked to stay unreached, so a derivation that starts
 * reaching one drops it here.
 */
const UNDERIVED: Readonly<Record<string, string>> = {
  'Custom::S3BucketNotifications AWS::S3::Bucket': 'a custom resource; the spec has no Custom:: types',
  'AWS::IAM::UserToGroupAddition AWS::IAM::User': 'writes the user\'s Groups through the group side; no member name in common',
  'AWS::IAM::UserToGroupAddition AWS::IAM::Group': 'the group holds no member list',
  'AWS::ECS::CapacityProvider AWS::AutoScaling::AutoScalingGroup': 'writes DesiredCapacity through ECS-managed scaling (the ASG writer population below holds it)',
};

function readBaseline(): string[] {
  return readFileSync(resolve(REPO, BASELINE_FILE), 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));
}

/**
 * Every type that names an Auto Scaling group at any depth: a
 * `relationshipRefs` entry, or a key containing `AutoScalingGroup` (any
 * case), or `Asg` / `Asgs`. Each is an EC2 Auto Scaling writer, a table row,
 * an {@link ASG_NOT_A_WRITER} entry, or a baseline line.
 */
function asgReferrers(spec: SpecDb): string[] {
  const out: string[] = [];
  for (const resource of spec.all('resource')) {
    const type = resource.cloudFormationType;
    if (type === ASG || type.startsWith('AWS::Serverless::')) continue;
    let hit = false;
    const visit = (props: Record<string, SpecProperty>, seen: ReadonlySet<string>): void => {
      for (const [key, prop] of Object.entries(props)) {
        if (hit) return;
        if (
          (prop.relationshipRefs ?? []).some((r) => r.cloudFormationType === ASG) ||
          /AutoScalingGroup|^Asgs?$/i.test(key)
        ) {
          hit = true;
          return;
        }
        const leaf = (t: SpecType): void => {
          if ('element' in t) leaf(t.element);
          else if ('types' in t) t.types.forEach(leaf);
          else if ('reference' in t && !seen.has(t.reference.$ref)) {
            visit(spec.get('typeDefinition', t.reference.$ref).properties, new Set([...seen, t.reference.$ref]));
          }
        };
        leaf(prop.type);
      }
    };
    visit(resource.properties, new Set());
    if (hit) out.push(type);
  }
  return out.sort();
}

const ASG_NOT_A_WRITER: Readonly<Record<string, string>> = {
  'AWS::AutoScaling::WarmPool': 'sizes its own pool; the group read emits no warm pool',
  'AWS::ImageBuilder::InfrastructureConfiguration': 'names a group to launch build instances from; writes nothing into it',
  'AWS::SSM::Association': 'a target value may name a group; an association runs documents on instances',
};

const SPEC = loadSpec();
const CANDIDATES = deriveCandidates(SPEC);
const REFERRERS = asgReferrers(SPEC);
const WRITERS = new Set(EC2_AUTO_SCALING_WRITERS.map((w) => w.child));
const ASG_ROWS = new Set(SIBLING_OWNED_ROWS.filter((r) => r.parent === ASG).map((r) => r.child));

/** The pair candidates no verdict covers, as baseline lines. */
const OPEN_PAIRS = [...CANDIDATES].flatMap(([pair, c]) => {
  if (RECORDED.has(pair)) return openPaths(pair, c).map((path) => `${pair} ${path}`);
  if (pair in REVIEWED || mechanicalVerdict(pair, c) !== undefined) return [];
  return [pair];
});
/** The group referrers no verdict covers, as baseline lines. */
const OPEN_REFERRERS = REFERRERS.filter(
  (type) => !WRITERS.has(type) && !ASG_ROWS.has(type) && !(type in ASG_NOT_A_WRITER)
).map((type) => `${type} ${ASG}`);

describe('sibling-owned pair population (#8241)', () => {
  const candidates = CANDIDATES;

  it('derives the known pairs from the spec, through each signal', () => {
    const signal = (pair: string, kind: string): boolean =>
      candidates.get(pair)?.signals.some((s) => s.startsWith(`${kind}:`)) === true;
    expect(signal('AWS::SNS::Subscription AWS::SNS::Topic', 'shape')).toBe(true);
    expect(signal('AWS::EMR::InstanceGroupConfig AWS::EMR::Cluster', 'shape')).toBe(true);
    expect(signal('AWS::ECS::ClusterCapacityProviderAssociations AWS::ECS::Cluster', 'top')).toBe(true);
    expect(signal('AWS::EC2::EIPAssociation AWS::EC2::EIP', 'top')).toBe(true);
    expect(signal('AWS::EC2::NetworkInterfaceAttachment AWS::EC2::Instance', 'name')).toBe(true);
    expect(signal('AWS::Events::EventBusPolicy AWS::Events::EventBus', 'name')).toBe(true);
    // The two pairs this population found unhandled.
    expect(signal('AWS::Route53::QueryLoggingConfig AWS::Route53::HostedZone', 'name')).toBe(true);
    expect(signal('AWS::AccessAnalyzer::ArchiveRule AWS::AccessAnalyzer::Analyzer', 'shape')).toBe(true);
    // A create-only scalar of the parent is no signal: a subnet's VpcId.
    expect(candidates.has('AWS::EC2::Subnet AWS::EC2::RouteTable')).toBe(false);
    for (const kind of ['shape', 'top', 'name']) {
      expect([...candidates.values()].filter((c) => c.signals.some((s) => s.startsWith(`${kind}:`))).length).toBeGreaterThan(80);
    }
    expect(candidates.size).toBeGreaterThan(400);
  });

  it('reaches every pair SIBLING_WRITE_PAIRS handles, but the UNDERIVED ones', () => {
    // A scalable target's pairs are held to the SDK's dimension enum instead
    // (`sibling-owned-scaling-7510.test.ts`): its ResourceId names no type.
    const handled = [...RECORDED]
      .filter(([pair, v]) => v.some((x) => x !== 'none') && !pair.startsWith('AWS::ApplicationAutoScaling::ScalableTarget '))
      .map(([pair]) => pair);
    expect(handled.length).toBeGreaterThan(20);
    const missed = handled.filter((pair) => !candidates.has(pair) && !(pair in UNDERIVED));
    expect(missed, 'a handled pair the derivation no longer reaches').toEqual([]);
    const reached = Object.keys(UNDERIVED).filter((pair) => candidates.has(pair));
    expect(reached, 'an UNDERIVED pair the derivation now reaches: drop it from UNDERIVED').toEqual([]);
    expect(Object.keys(UNDERIVED).filter((pair) => !RECORDED.has(pair)), 'an UNDERIVED pair no longer recorded').toEqual([]);
  });

  it('keeps every REVIEWED pair a candidate with no other verdict', () => {
    const stale = Object.entries(REVIEWED).filter(([pair, r]) => {
      const c = candidates.get(pair);
      return (
        c === undefined ||
        RECORDED.has(pair) ||
        mechanicalVerdict(pair, c) !== undefined ||
        [...c.parentPaths].sort().join(' ') !== r.paths
      );
    });
    const flagged = new Set(
      [...candidates].flatMap(([pair, c]) => unrecordedPaths(pair, c).map((path) => `${pair} ${path}`))
    );
    expect(
      Object.keys(REVIEWED_PATHS).filter((entry) => !flagged.has(entry)),
      'a REVIEWED_PATHS entry no longer flagged on a recorded pair: remove it'
    ).toEqual([]);
    expect(
      stale.map(([pair]) => pair),
      'a REVIEWED pair that is no candidate, has another verdict, or is flagged on other paths: review it again'
    ).toEqual([]);
    expect([...candidates].filter(([pair, c]) => mechanicalVerdict(pair, c) !== undefined).length).toBeGreaterThan(20);
  });
});

describe('EC2 Auto Scaling writer population (#7510, #8241)', () => {
  it('derives the known writers', () => {
    for (const type of WRITERS) expect(REFERRERS).toContain(type);
    expect(REFERRERS).toContain('AWS::AutoScaling::LifecycleHook');
    expect(REFERRERS).toContain('AWS::CodeDeploy::DeploymentGroup');
    expect(REFERRERS.length).toBeGreaterThanOrEqual(8);
  });

  it('keeps every ASG_NOT_A_WRITER type a referrer', () => {
    expect(Object.keys(ASG_NOT_A_WRITER).filter((t) => !REFERRERS.includes(t))).toEqual([]);
    expect(Object.keys(ASG_NOT_A_WRITER).filter((t) => WRITERS.has(t) || ASG_ROWS.has(t))).toEqual([]);
  });
});

describe(`${BASELINE_FILE} (#8241)`, () => {
  const baseline = readBaseline();
  const open = new Set([...OPEN_PAIRS, ...OPEN_REFERRERS]);

  it('holds every entry with no verdict', () => {
    const lines = new Set(baseline);
    expect(
      [...open].filter((entry) => !lines.has(entry)),
      'an entry with no verdict. A pair: a SIBLING_OWNED_ROWS row (it collides), a SIBLING_WRITE_PAIRS ' +
        "'none' entry naming the parent read, or a REVIEWED reason here. A type naming an Auto Scaling " +
        'group: an EC2_AUTO_SCALING_WRITERS entry or an ASG_NOT_A_WRITER reason'
    ).toEqual([]);
  });

  it('only shrinks, and holds nothing with a verdict', () => {
    expect(new Set(baseline).size, `${BASELINE_FILE} lists an entry twice`).toBe(baseline.length);
    expect(
      baseline.filter((entry) => !open.has(entry)),
      'a line that is no longer an open entry: remove it'
    ).toEqual([]);
    expect(baseline.length, 'lower BASELINE_CEILING with the baseline').toBe(BASELINE_CEILING);
  });
});

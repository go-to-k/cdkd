/**
 * Removing a whole schema-mutable property, or switching its flag off, replaces only with a row in
 * MEASURED_REMOVAL_REPLACEMENTS.
 */

import {
  createOnlyChangeRequiresReplacement,
  valueAtPath,
} from '../../provisioning/create-only-properties.js';
import { coerceCfnBoolean } from '../../provisioning/config-shape.js';
import { SPEC_REPLACEMENT_PATHS } from './spec-replacement-properties.generated.js';

export interface RemovalReplacement {
  readonly refs: readonly number[];
  readonly measured: string;
  readonly onlyWhenEnabled?: true;
  /**
   * Replace only if the removed value (true) or its named member (string) was a true flag or
   * non-empty list.
   */
  readonly onlyWhenSet?: true | string;
  /** Replace only while the desired template leaves this sibling unset. */
  readonly onlyWhileUndeclared?: string;
  /**
   * CloudFormation's measured replacement when the block stays and its `onlyWhenSet` member goes
   * from true to false. Switching the member on is not covered.
   */
  readonly switchedOff?: { readonly refs: readonly number[]; readonly measured: string };
}

export const MEASURED_REMOVAL_REPLACEMENTS: ReadonlyMap<string, RemovalReplacement> = new Map<
  string,
  RemovalReplacement
>([
  [
    'AWS::CloudFront::KeyValueStore#ImportSource',
    {
      refs: [8047],
      measured: 'CloudFormation replaced the store ("a custom-named resource requires replacing")',
    },
  ],
  [
    'AWS::EC2::NetworkInterface#EnablePrimaryIpv6',
    {
      refs: [8040],
      onlyWhenEnabled: true,
      measured:
        'Removing true replaced the ENI. Removing false failed with Cannot disable primary IPv6, with or without an IPv6 address.',
    },
  ],
  [
    'AWS::EC2::NetworkInterface#ConnectionTrackingSpecification',
    {
      refs: [8040],
      measured:
        'CloudFormation replaced the interface (new ENI ID, tracking settings cleared). Cloud Control rejected the in-place removal as not updatable.',
    },
  ],
  [
    'AWS::ElasticLoadBalancing::LoadBalancer#HealthCheck',
    {
      refs: [8079],
      measured:
        'CloudFormation replaced the load balancer (new physical id, default TCP:80 health check); a change is in place',
    },
  ],
  [
    'AWS::ElastiCache::ReplicationGroup#AuthToken',
    {
      refs: [8081, 8116],
      measured:
        'CloudFormation replaces the group (fails the update on a named one: "a custom-named resource requires replacing"); a change is in place',
    },
  ],
  ...(['AWS::OpenSearchService::Domain', 'AWS::Elasticsearch::Domain'] as const).flatMap((type) =>
    (
      [
        ['NodeToNodeEncryptionOptions', 'Enabled', 'node-to-node encryption off'],
        ['EncryptionAtRestOptions', 'Enabled', 'encryption at rest off'],
        ['VPCOptions', 'SubnetIds', 'a public endpoint'],
      ] as const
    ).map(([prop, member, result]): [string, RemovalReplacement] => [
      [type, prop].join('#'),
      {
        refs: type === 'AWS::Elasticsearch::Domain' ? [8875] : [8709],
        onlyWhenSet: member,
        measured: `CloudFormation replaced the domain (new domain with ${result}, old one deleted).`,
        ...(member === 'Enabled' && {
          switchedOff: {
            refs: [8881],
            measured: `CloudFormation replaced the domain when Enabled went from true to false (two stacks); Cloud Control refused the in-place update as not updatable`,
          },
        }),
      },
    ])
  ),
  // UpdatePolicy EnableVersionUpgrade keeps a version change in place (version-upgrade-policy.ts).
  [
    'AWS::Elasticsearch::Domain#ElasticsearchVersion',
    {
      refs: [8875],
      measured:
        'CloudFormation sent CreateElasticsearchDomain for a new domain without a version; the create failed because the default version lacks node-to-node encryption',
    },
  ],
  [
    'AWS::Route53Resolver::ResolverRule#DomainName',
    {
      refs: [8875],
      measured:
        'CloudFormation sent CreateResolverRule for a new rule without a domain name; Route 53 Resolver refused it for a FORWARD rule',
    },
  ],
  [
    'AWS::SageMaker::Domain#VpcId',
    {
      refs: [8875],
      measured:
        'CloudFormation failed on creating a new domain ("VpcId is required ... for Domain creation"); Cloud Control refused the in-place removal',
    },
  ],
  // CloudFormation fails the removal while the required endpoint identifier stays the same.
  // cfn-verdict: rds-cluster-endpoint-member-removal (dated in scripts/cfn-verdicts.ts, #8006)
  // One member list replacing the other stays in place: RDS asks only for either list.
  ...(
    [
      ['StaticMembers', 'ExcludedMembers'],
      ['ExcludedMembers', 'StaticMembers'],
    ] as const
  ).map(([prop, sibling]): [string, RemovalReplacement] => [
    ['AWS::RDS::DBClusterEndpoint', prop].join('#'),
    {
      refs: [8875],
      onlyWhenSet: true,
      onlyWhileUndeclared: sibling,
      measured:
        'CloudFormation planned a replacement and refused it ("a custom-named resource requires replacing"); Cloud Control refused the in-place removal',
    },
  ]),
  [
    'AWS::Wisdom::KnowledgeBase#VectorIngestionConfiguration',
    {
      refs: [8875],
      measured:
        'CloudFormation failed on creating a second knowledge base ("Name is already in use"); Cloud Control refused the in-place removal',
    },
  ],
  [
    'AWS::RDS::DBCluster#AvailabilityZones',
    {
      refs: [8709],
      onlyWhenSet: true,
      measured:
        'CloudFormation replaced the cluster (new physical id, two pairs); Cloud Control refused the in-place update as "Resource is immutable"',
    },
  ],
  ...(['ModelCard', 'SourceUri'] as const).map((prop): [string, RemovalReplacement] => [
    ['AWS::SageMaker::ModelPackage', prop].join('#'),
    {
      refs: [8040],
      measured: `CloudFormation created a new package version without ${prop}. Cloud Control rejected the in-place removal as not updatable.`,
    },
  ]),
  [
    'AWS::CertificateManager::Certificate#ValidationMethod',
    {
      refs: [8079],
      measured:
        "cdkd's provider re-creates the certificate on the removal (new ARN), so the diff shows it as one; CloudFormation unmeasured (validation cannot be probed)",
    },
  ],
  [
    'AWS::Events::Rule#EventBusName',
    {
      refs: [8079],
      measured:
        'CloudFormation replaced a rule on a custom bus when EventBusName was removed (new rule on the default bus, old one deleted)',
    },
  ],
  [
    'AWS::Lambda::Function#DurableConfig',
    {
      refs: [7038],
      measured:
        'UpdateFunctionConfiguration keeps the live config on a removal and has no reset payload',
    },
  ],
  // The predicate gates this row, and also replaces when the name is emptied.
  [
    'AWS::IVS::AdConfiguration#Name',
    {
      refs: [9004],
      measured:
        'CloudFormation replaced the ad configuration (new ARN, empty name); a change to another name was in place. Cloud Control refused the in-place removal as not updatable',
    },
  ],
  [
    'AWS::BedrockAgentCore::Runtime#WorkloadIdentityTemplateArn',
    { refs: [7855], measured: 'CloudFormation replaced the runtime on the removal' },
  ],
  [
    'AWS::DynamoDB::GlobalTable#LocalSecondaryIndexes',
    {
      refs: [5489],
      measured: 'CloudFormation replaced the table when a declared list was removed',
    },
  ],
  [
    'AWS::DynamoDB::Table#LocalSecondaryIndexes',
    {
      refs: [8635],
      measured:
        'CloudFormation replaced the table (new physical id) when a declared list was removed; Cloud Control refused the in-place update',
    },
  ],
  [
    'AWS::IoT::ThingGroup#QueryString',
    {
      refs: [9101],
      measured:
        'CloudFormation replaced the thing group (new physical id) when the query was removed, and when one was added; a new query was in place. Cloud Control refused the in-place removal and addition as not updatable',
    },
  ],
  // The predicate gates this row: a block holding only Mqtt5Configuration is removed in place.
  // cfn-verdict: iot-thing-type-mqtt5-only-props-removal (dated in scripts/cfn-verdicts.ts, #8006)
  [
    'AWS::IoT::ThingType#ThingTypeProperties',
    {
      refs: [8799],
      measured:
        'CloudFormation replaced the thing type (new physical id) when a block holding a description and searchable attributes was removed; Cloud Control refused the in-place update. Removing a description-only or an attributes-only block is unmeasured and follows the #7083 predicate',
    },
  ],
  [
    'AWS::Logs::LogGroup#LogGroupClass',
    {
      refs: [8058, 8648],
      measured:
        'CloudFormation replaced the log group (new physical id, STANDARD) when INFREQUENT_ACCESS was removed; Cloud Control refused the in-place update',
    },
  ],
  [
    'AWS::EC2::Instance#SecurityGroupIds',
    {
      refs: [5446],
      measured: 'CloudFormation replaced an instance with no SubnetId on the removal',
    },
  ],
  [
    'AWS::EC2::Instance#BlockDeviceMappings',
    { refs: [5446], measured: 'CloudFormation replaced the instance on the removal' },
  ],
  [
    'AWS::EC2::Instance#Tenancy',
    { refs: [5630], measured: 'CloudFormation replaced the instance when `default` was removed' },
  ],
  [
    'AWS::EC2::Instance#PrivateDnsNameOptions',
    { refs: [5630], measured: 'CloudFormation replaced the instance when the block was removed' },
  ],
  [
    'AWS::RDS::DBInstance#AvailabilityZone',
    {
      refs: [7044, 7713],
      measured: 'CloudFormation replaced a single-AZ instance when the zone was removed',
    },
  ],
  [
    'AWS::ElastiCache::CacheCluster#AZMode',
    {
      refs: [5558],
      measured:
        'CloudFormation replaced a single-az memcached cluster when AZMode was removed with no zone list',
    },
  ],
  [
    'AWS::ElastiCache::CacheCluster#PreferredAvailabilityZones',
    {
      refs: [5558],
      measured:
        'CloudFormation replaced a single-az memcached cluster when the zone list was removed',
    },
  ],
  ...(['Attachments', 'DocumentFormat', 'Requires', 'TargetType', 'VersionName'] as const).map(
    (prop): [string, RemovalReplacement] => [
      ['AWS::SSM::Document', prop].join('#'),
      {
        refs: [6568],
        measured: 'the handler replaces the document on any change under UpdateMethod Replace',
      },
    ]
  ),
]);

export function isRemoval(oldValue: unknown, newValue: unknown): boolean {
  return oldValue !== undefined && oldValue !== null && newValue === undefined;
}

export function removalMeasuredToReplace(
  resourceType: string,
  path: readonly string[],
  oldValue?: unknown,
  desiredProperties?: Readonly<Record<string, unknown>>
): boolean {
  const row = MEASURED_REMOVAL_REPLACEMENTS.get([resourceType, path.join('.')].join('#'));
  if (row === undefined) return false;
  if (row.onlyWhenEnabled && coerceCfnBoolean(oldValue) !== true) return false;
  if (
    row.onlyWhileUndeclared !== undefined &&
    isDeclaredList(desiredProperties?.[row.onlyWhileUndeclared])
  ) {
    return false;
  }
  if (row.onlyWhenSet === undefined) return true;
  if (row.onlyWhenSet === true) return isSet(oldValue);
  return isSet(memberOf(oldValue, row.onlyWhenSet));
}

/** The dotted path of the flag this change switches off, if CloudFormation replaces on that. */
export function switchedOffReplacingMember(
  resourceType: string,
  topLevelKey: string,
  oldValue: unknown,
  newValue: unknown
): string | undefined {
  const row = MEASURED_REMOVAL_REPLACEMENTS.get([resourceType, topLevelKey].join('#'));
  if (row?.switchedOff === undefined || typeof row.onlyWhenSet !== 'string') return undefined;
  const member = row.onlyWhenSet;
  // Both sides must be known: an unresolved intrinsic is judged again once the deploy resolves it,
  // and a kept block that only drops the member is not measured to replace.
  return coerceCfnBoolean(memberOf(oldValue, member)) === true &&
    coerceCfnBoolean(memberOf(newValue, member)) === false
    ? [topLevelKey, member].join('.')
    : undefined;
}

function memberOf(block: unknown, member: string): unknown {
  if (block === null || typeof block !== 'object' || Array.isArray(block)) return undefined;
  return (block as Record<string, unknown>)[member];
}

/** An unresolved intrinsic counts as declared: the change then stays in place. */
function isDeclaredList(value: unknown): boolean {
  return Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null;
}

function isSet(value: unknown): boolean {
  return Array.isArray(value) ? value.length > 0 : coerceCfnBoolean(value) === true;
}

type Equal = (a: unknown, b: unknown) => boolean;

function isSpecPath(resourceType: string, path: readonly string[]): boolean {
  return (SPEC_REPLACEMENT_PATHS.get(resourceType) ?? []).some(
    (spec) => spec.length === path.length && spec.every((segment, i) => segment === path[i])
  );
}

function removedAt(path: readonly string[], oldValue: unknown, newValue: unknown): boolean {
  if (!isRemoval(oldValue, newValue)) return false;
  if (path.length === 1) return true;
  const before = valueAtPath(oldValue, path.slice(1));
  return before.resolved && before.value !== undefined && before.value !== null;
}

export function createOnlyPathsChangeReplaces(
  resourceType: string,
  paths: ReadonlyArray<readonly string[]>,
  topLevelKey: string,
  oldValue: unknown,
  newValue: unknown,
  equal: Equal,
  desiredProperties?: Readonly<Record<string, unknown>>
): boolean {
  return paths.some(
    (path) =>
      path[0] === topLevelKey &&
      createOnlyChangeRequiresReplacement([path], topLevelKey, oldValue, newValue, equal) &&
      !(
        isSpecPath(resourceType, path) &&
        removedAt(path, oldValue, newValue) &&
        !removalMeasuredToReplace(resourceType, path, oldValue, desiredProperties)
      )
  );
}

export function handVerdictReplacesOnRemoval(
  resourceType: string,
  paths: ReadonlyArray<readonly string[]>,
  topLevelKey: string,
  oldValue: unknown,
  equal: Equal,
  desiredProperties?: Readonly<Record<string, unknown>>
): boolean {
  if (removalMeasuredToReplace(resourceType, [topLevelKey], oldValue, desiredProperties)) {
    return true;
  }
  const schemaPaths = paths.filter((path) => !isSpecPath(resourceType, path));
  return createOnlyChangeRequiresReplacement(schemaPaths, topLevelKey, oldValue, undefined, equal);
}

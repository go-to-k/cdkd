/**
 * Removing a whole schema-mutable property replaces only with a row in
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
  ...(
    [
      ['NodeToNodeEncryptionOptions', 'Enabled', 'node-to-node encryption off'],
      ['EncryptionAtRestOptions', 'Enabled', 'encryption at rest off'],
      ['VPCOptions', 'SubnetIds', 'a public endpoint'],
    ] as const
  ).map(([prop, member, result]): [string, RemovalReplacement] => [
    ['AWS::OpenSearchService::Domain', prop].join('#'),
    {
      refs: [8709],
      onlyWhenSet: member,
      measured: `CloudFormation replaced the domain (new domain with ${result}, old one deleted).`,
    },
  ]),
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
  oldValue?: unknown
): boolean {
  const row = MEASURED_REMOVAL_REPLACEMENTS.get([resourceType, path.join('.')].join('#'));
  if (row === undefined) return false;
  if (row.onlyWhenEnabled && coerceCfnBoolean(oldValue) !== true) return false;
  if (row.onlyWhenSet === undefined) return true;
  if (row.onlyWhenSet === true) return isSet(oldValue);
  const block = oldValue;
  if (block === null || typeof block !== 'object' || Array.isArray(block)) return false;
  return isSet((block as Record<string, unknown>)[row.onlyWhenSet]);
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
  equal: Equal
): boolean {
  return paths.some(
    (path) =>
      path[0] === topLevelKey &&
      createOnlyChangeRequiresReplacement([path], topLevelKey, oldValue, newValue, equal) &&
      !(
        isSpecPath(resourceType, path) &&
        removedAt(path, oldValue, newValue) &&
        !removalMeasuredToReplace(resourceType, path, oldValue)
      )
  );
}

export function handVerdictReplacesOnRemoval(
  resourceType: string,
  paths: ReadonlyArray<readonly string[]>,
  topLevelKey: string,
  oldValue: unknown,
  equal: Equal
): boolean {
  if (removalMeasuredToReplace(resourceType, [topLevelKey], oldValue)) return true;
  const schemaPaths = paths.filter((path) => !isSpecPath(resourceType, path));
  return createOnlyChangeRequiresReplacement(schemaPaths, topLevelKey, oldValue, undefined, equal);
}

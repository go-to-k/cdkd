/**
 * The REMOVAL arm of the replace-or-update decision (go-to-k/cdkd#8079).
 *
 * A `replace` verdict for a property the registry schema leaves mutable is
 * a verdict on a CHANGED value: a hand `replacementProperties` entry, a
 * spec-replacement path (`spec-replacement-properties.generated.ts`), or a
 * `conditionalReplacements` predicate. A REMOVAL of that property (declared
 * before, absent now) is a different template edit. CloudFormation sends it
 * as an update, and the handler decides what it means: it may keep the value
 * (an `AWS::AppConfig::ConfigurationProfile`'s `Type`, #8079; an RDS
 * instance's `PerformanceInsightsKMSKeyId`, #7713), or CloudFormation may
 * replace (a KeyValueStore's `ImportSource`, #8047).
 *
 * So a removal of a schema-mutable property replaces only when a removal was
 * measured to replace: a row of {@link MEASURED_REMOVAL_REPLACEMENTS}. Every
 * other removal is planned in place, as CloudFormation does. A property the
 * schema makes create-only is not this module's: CloudFormation replaces on
 * any change of it, a removal included, and the schema path decides.
 *
 * A row may also add a replacement no change rule makes: a Classic ELB's
 * `HealthCheck` and an ElastiCache replication group's write-only
 * `AuthToken` (#8116) are updated in place on a change, and replaced on a
 * removal.
 *
 * Only a removal of the WHOLE top-level property is gated. A nested spec
 * member removed while its block stays keeps the replacement: the Cloud
 * Control update would carry that create-only member back from the live
 * model, keeping the value without saying so (unmeasured either way).
 *
 * `tests/unit/analyzer/replacement-removal-arm.test.ts` drives every
 * replace-deciding rule and spec path through the diff × {change, removal}
 * and holds each removal to this rule (in place unless a create-only path or
 * a row here replaces), so a change to the gate fails there. A new rule is
 * planned in place on a removal until a measurement adds its row.
 */

import {
  createOnlyChangeRequiresReplacement,
  valueAtPath,
} from '../../provisioning/create-only-properties.js';
import { coerceCfnBoolean } from '../../provisioning/config-shape.js';
import { SPEC_REPLACEMENT_PATHS } from './spec-replacement-properties.generated.js';

/** Why a removal of `<Type>#<path>` is measured to replace. */
export interface RemovalReplacement {
  /** Issues holding the CloudFormation A/B (or the handler quote). */
  readonly refs: readonly number[];
  /** What was measured, in one line. */
  readonly measured: string;
  /** A disabled flag has a different removal verdict. */
  readonly onlyWhenEnabled?: true;
  /**
   * Only a removal of a set value replaces: a `true` flag (CFn boolean
   * spelling) or a non-empty list, at the removed value itself (`true`) or at
   * this member of the removed block. Removing an unset one changes nothing.
   */
  readonly onlyWhenSet?: true | string;
}

/** `<Type>#<dotted path>` -> the measurement that its removal replaces. */
export const MEASURED_REMOVAL_REPLACEMENTS: ReadonlyMap<string, RemovalReplacement> = new Map<
  string,
  RemovalReplacement
>([
  // --- spec-replacement paths
  [
    'AWS::CloudFront::KeyValueStore#ImportSource',
    {
      refs: [8047],
      measured: 'CloudFormation replaced the store ("a custom-named resource requires replacing")',
    },
  ],
  // --- removal-only replacements (no change rule)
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
  // Write-only: a change rotates the token in place (#7083), and Cloud
  // Control keeps the token on a removal, since the read model never holds it.
  // Stateful: the replacement stays behind --force-stateful-recreation, and a
  // named group's create-first collides, as CloudFormation's update fails.
  [
    'AWS::ElastiCache::ReplicationGroup#AuthToken',
    {
      refs: [8081, 8116],
      measured:
        'CloudFormation replaces the group (fails the update on a named one: "a custom-named resource requires replacing"); a change is in place',
    },
  ],
  // Cloud Control refused each in-place removal (NotUpdatable; "Domain is not
  // updated to desired config" for VPCOptions). Stateful: the replacement
  // stays behind --force-stateful-recreation.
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
  // Both conditional create-only fields were removed independently.
  ...(['ModelCard', 'SourceUri'] as const).map((prop): [string, RemovalReplacement] => [
    ['AWS::SageMaker::ModelPackage', prop].join('#'),
    {
      refs: [8040],
      measured: `CloudFormation created a new package version without ${prop}. Cloud Control rejected the in-place removal as not updatable.`,
    },
  ]),
  // --- hand replacementProperties whose removal was measured
  // AWS::AppSync::GraphQLApi ApiType / Visibility are not listed: their removal is planned
  // in place and the provider's update() refuses it (#8112, #8113).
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
  // --- conditionalReplacements predicates whose removal arm was measured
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
  // The predicate (`thingTypeReplacingMemberChanged`) gates this row: a block
  // that held only Mqtt5Configuration is removed in place, and CloudFormation
  // failed that update too ("Must specify thing type properties").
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
  // The schema lists these under `conditionalCreateOnlyProperties`, and the
  // handler replaces on any change of them under the default
  // `UpdateMethod: Replace`, a removal included; measured on a `Content`
  // change (#6568).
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

/** A property declared before and absent now. */
export function isRemoval(oldValue: unknown, newValue: unknown): boolean {
  return oldValue !== undefined && oldValue !== null && newValue === undefined;
}

/** Whether a removal of `path` on `resourceType` was measured to replace. */
export function removalMeasuredToReplace(
  resourceType: string,
  path: readonly string[],
  oldValue?: unknown
): boolean {
  const row = MEASURED_REMOVAL_REPLACEMENTS.get([resourceType, path.join('.')].join('#'));
  // Without an old value, only unconditional replacements leave the audit.
  if (row === undefined) return false;
  if (row.onlyWhenEnabled && coerceCfnBoolean(oldValue) !== true) return false;
  if (row.onlyWhenSet === undefined) return true;
  if (row.onlyWhenSet === true) return isSet(oldValue);
  const block = oldValue;
  if (block === null || typeof block !== 'object' || Array.isArray(block)) return false;
  return isSet((block as Record<string, unknown>)[row.onlyWhenSet]);
}

/** A `true` flag or a non-empty list. */
function isSet(value: unknown): boolean {
  return Array.isArray(value) ? value.length > 0 : coerceCfnBoolean(value) === true;
}

type Equal = (a: unknown, b: unknown) => boolean;

/** Whether `path` is one of the type's spec-replacement paths (schema-mutable). */
function isSpecPath(resourceType: string, path: readonly string[]): boolean {
  return (SPEC_REPLACEMENT_PATHS.get(resourceType) ?? []).some(
    (spec) => spec.length === path.length && spec.every((segment, i) => segment === path[i])
  );
}

/**
 * Whether the whole top-level property was removed while the value at `path`
 * under it was declared.
 */
function removedAt(path: readonly string[], oldValue: unknown, newValue: unknown): boolean {
  if (!isRemoval(oldValue, newValue)) return false;
  if (path.length === 1) return true;
  const before = valueAtPath(oldValue, path.slice(1));
  return before.resolved && before.value !== undefined && before.value !== null;
}

/**
 * {@link createOnlyChangeRequiresReplacement} over `paths` (the schema's
 * create-only paths unioned with the spec-replacement paths), except that a
 * spec-replacement path whose value was REMOVED replaces only when that
 * removal was measured to.
 */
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

/**
 * Whether a hand rule's `replace` verdict holds for a REMOVAL of `topLevelKey`
 * (declared as `oldValue`, absent now): when the removal was measured to
 * replace, or when the schema itself makes a path under the key create-only
 * (CloudFormation replaces on any change of it, a removal included).
 */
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

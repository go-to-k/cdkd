/**
 * Pre-flight rule: a resource must declare every top-level property its
 * schema lists as `required` (issue
 * [#7571](https://github.com/go-to-k/cdkd/issues/7571)).
 *
 * CloudFormation refuses such a template at change-set creation, before any
 * handler runs (`Required property [AuthType] not found`). cdkd forwarded it
 * and the provider filled in a default: an `AWS::Lambda::Url` without
 * `AuthType` became a PUBLIC function URL (and an update removing it flipped
 * an `AWS_IAM` URL to public); an `AWS::IAM::InstanceProfile` without `Roles`
 * detached the role from running instances. The sibling of
 * {@link ./nested-required}, at the same layer for the same reasons: it runs
 * on every deploy, NO_CHANGE resources included, before anything is written.
 *
 * cfn-verdict: top-level-required-types (dated in scripts/cfn-verdicts.ts, #8006)
 *
 * ## Refuse only what CloudFormation refuses
 *
 * - A property is ABSENT when its key is missing, or when its value is
 *   `{ Ref: AWS::NoValue }`, or an `Fn::If` whose branch selected by THIS
 *   deploy's condition values is absent (recursively). Conditions are already
 *   evaluated when pre-flight runs (they pruned the resource set), and
 *   CloudFormation applies its check to the same resolved template.
 * - Every other value is PRESENT: a literal of any kind (`null` and `''`
 *   included — the provider's own value checks own those), any other
 *   intrinsic, and an `Fn::If` naming a condition this deploy has no value
 *   for. Every doubt passes through: a false refusal blocks a valid deploy
 *   with no escape hatch, a missed one reaches the provider as before.
 * - A `Properties` block that is itself an intrinsic is skipped; an ABSENT
 *   `Properties` block lacks every required property.
 * - Custom resources and types without a schema fixture have no table entry
 *   and are never checked.
 * - A required NAME property cdkd generates itself (a top-level
 *   `FALLBACK_NAME_RULES` entry, go-to-k/cdkd#5095: `AWS::CodeCommit::Repository`
 *   `RepositoryName`, `AWS::IAM::Policy` `PolicyName`, ...) is never missing.
 *   CloudFormation refuses such a template, but cdkd names the resource on both
 *   routes on purpose; refusing it would break deployments that work today
 *   (no-regression over parity, recorded here).
 * - {@link CFN_ENFORCED_TOP_LEVEL_TYPES} gates the check: a schema's
 *   `required` list is not evidence CloudFormation enforces it (the nested
 *   check measured two types where it did not).
 *
 * ## No override flag, by design
 *
 * The violation is in the TEMPLATE, CloudFormation rejects it too, and the
 * cfn-verdict: top-level-required-types (dated in scripts/cfn-verdicts.ts, #8006)
 * remedy (declare the property) is always available.
 */
import { hasOwnKey } from '../utils/own-keys.js';
import { FALLBACK_NAME_RULES } from './resource-name/fallback-rules.js';
import { TOP_LEVEL_REQUIRED } from './top-level-required.generated.js';

/**
 * Types whose top-level `required` list CloudFormation was MEASURED to enforce
 * (us-east-1, 2026-12-02): a CREATE change set of a template declaring the
 * type with `Properties: {}` FAILED with `Required property [X] not found`
 * naming EVERY property of the generated list (88 of the 109 types with a
 * list; no other validation error fired). One of the 88 is left out on
 * purpose: `AWS::Lambda::MicrovmImage` lists 13 required properties, and the
 * `lambda-microvm-image` / `local-start-microvm-from-state` fixtures deploy
 * through cdkd today without five of them (`AdditionalOsCapabilities`,
 * `BaseImageVersion`, `EgressNetworkConnectors`, `Hooks`, `Logging`), so
 * refusing would break working deploys (no-regression over parity). The same
 * holds for an UPDATE removing one (go-to-k/cdkd#7538, 2026-12-04: each of the
 * nine required build properties removed alone failed `Required property [X]
 * not found` before any build): cdkd rebuilds with the property omitted. A
 * version is built from what the call sends (a removed KmsKeyIdentifier was
 * measured to fall back to the AWS owned key), so this reaches the state a
 * fresh deploy of that template reaches; the nine rebuilt values themselves
 * were not read back. Also measured: an `Fn::If` whose
 * false condition selects `AWS::NoValue` was refused the same way, the true
 * branch accepted.
 *
 * Eight more types are enforced by an EXECUTION-time measurement
 * (us-east-1, 2026-12-02): an UPDATE change set removing each listed property
 * from a deployed resource was created, but executing it failed in the
 * handler ("Property X cannot be empty.", "Model validation failed (#:
 * required key [X] not found)", a service error) and the stack rolled back:
 * ApiGateway Method, EC2 SecurityGroup + SecurityGroupIngress, IAM AccessKey
 * + UserToGroupAddition, KMS Alias, Lambda EventSourceMapping, Step Functions
 * StateMachine, and (go-to-k/cdkd#7538, 2026-12-03: `Properties validation
 * failed ... required key [InstanceCount] not found`, the task group kept its
 * instance) EMR InstanceGroupConfig, whose other three required keys were not
 * measured: they are create-only and `AddInstanceGroups` requires them, and
 * EMR Cluster (go-to-k/cdkd#7538, 2026-12-03: each of `Instances`,
 * `JobFlowRole`, `Name` and `ServiceRole` removed alone failed `Properties
 * validation failed ... required key [X] not found`, the cluster kept
 * WAITING). cdkd refuses earlier than CloudFormation with the same net
 * outcome: nothing changes.
 *
 * Not measured either way (the change set was created and no execution was
 * measured), so not checked: Budgets Budget, CloudFormation Stack, EFS
 * AccessPoint, EMR InstanceFleetConfig, ELBv2
 * Listener + ListenerCertificate, FSx FileSystem, GameLift GameServerGroup,
 * RDS DBProxy + DBProxyTargetGroup, WAFv2 WebACL. A type added to the table
 * later is not checked until it is measured, and a schema refresh that
 * changes a measured type's list fails `top-level-required.test.ts`
 * (`MEASURED_REQUIRED`) until it is re-measured.
 *
 * cfn-verdict: top-level-required-types (dated in scripts/cfn-verdicts.ts, #8006)
 */
export const CFN_ENFORCED_TOP_LEVEL_TYPES: ReadonlySet<string> = new Set([
  'AWS::ApiGateway::Authorizer',
  'AWS::ApiGateway::Deployment',
  'AWS::ApiGateway::Method',
  'AWS::ApiGateway::Resource',
  'AWS::ApiGateway::Stage',
  'AWS::ApiGatewayV2::Authorizer',
  'AWS::ApiGatewayV2::Integration',
  'AWS::ApiGatewayV2::Route',
  'AWS::ApiGatewayV2::Stage',
  'AWS::AppConfig::Environment',
  'AWS::AppSync::ApiKey',
  'AWS::AppSync::DataSource',
  'AWS::AppSync::GraphQLApi',
  'AWS::AppSync::GraphQLSchema',
  'AWS::AppSync::Resolver',
  'AWS::AutoScaling::AutoScalingGroup',
  'AWS::BedrockAgentCore::Evaluator',
  'AWS::BedrockAgentCore::Runtime',
  'AWS::CertificateManager::Certificate',
  'AWS::CloudFront::CloudFrontOriginAccessIdentity',
  'AWS::CloudFront::Distribution',
  'AWS::CloudFront::OriginAccessControl',
  'AWS::CloudTrail::Trail',
  'AWS::CodeBuild::Project',
  'AWS::CodeCommit::Repository',
  'AWS::Connect::Instance',
  'AWS::DocDB::DBInstance',
  'AWS::DocDB::DBSubnetGroup',
  'AWS::DynamoDB::GlobalTable',
  'AWS::DynamoDB::Table',
  'AWS::EC2::NetworkAcl',
  'AWS::EC2::NetworkAclEntry',
  'AWS::EC2::Route',
  'AWS::EC2::RouteTable',
  'AWS::EC2::SecurityGroup',
  'AWS::EC2::SecurityGroupIngress',
  'AWS::EC2::Subnet',
  'AWS::EC2::SubnetNetworkAclAssociation',
  'AWS::EC2::SubnetRouteTableAssociation',
  'AWS::EC2::VPCEndpoint',
  'AWS::EC2::VPCGatewayAttachment',
  'AWS::EC2::VPNGatewayRoutePropagation',
  'AWS::EFS::MountTarget',
  'AWS::EMR::Cluster',
  'AWS::EMR::InstanceGroupConfig',
  'AWS::ElastiCache::CacheCluster',
  'AWS::ElastiCache::SubnetGroup',
  'AWS::Events::Archive',
  'AWS::Events::EventBus',
  'AWS::Glue::Connection',
  'AWS::Glue::Crawler',
  'AWS::Glue::Database',
  'AWS::Glue::Job',
  'AWS::Glue::SecurityConfiguration',
  'AWS::Glue::Table',
  'AWS::Glue::Trigger',
  'AWS::IAM::AccessKey',
  'AWS::IAM::InstanceProfile',
  'AWS::IAM::ManagedPolicy',
  'AWS::IAM::Policy',
  'AWS::IAM::Role',
  'AWS::IAM::UserToGroupAddition',
  'AWS::KMS::Alias',
  'AWS::Kinesis::StreamConsumer',
  'AWS::Lambda::EventInvokeConfig',
  'AWS::Lambda::EventSourceMapping',
  'AWS::Lambda::Function',
  'AWS::Lambda::LayerVersion',
  'AWS::Lambda::NetworkConnector',
  'AWS::Lambda::Permission',
  'AWS::Lambda::Url',
  'AWS::Lambda::WebFunctionEndpoint',
  'AWS::Lambda::WebFunctionRevision',
  'AWS::Lightsail::Alarm',
  'AWS::Logs::Delivery',
  'AWS::Logs::DeliveryDestination',
  'AWS::Logs::DeliverySource',
  'AWS::Neptune::DBInstance',
  'AWS::Neptune::DBSubnetGroup',
  'AWS::Pipes::Pipe',
  'AWS::RDS::DBProxyEndpoint',
  'AWS::RDS::DBSubnetGroup',
  'AWS::Route53::RecordSet',
  'AWS::S3::BucketPolicy',
  'AWS::S3Express::DirectoryBucket',
  'AWS::S3Tables::Namespace',
  'AWS::S3Tables::Table',
  'AWS::S3Tables::TableBucket',
  'AWS::SNS::Subscription',
  'AWS::SNS::TopicPolicy',
  'AWS::SQS::QueuePolicy',
  'AWS::SSM::Parameter',
  'AWS::Scheduler::Schedule',
  'AWS::ServiceDiscovery::HttpNamespace',
  'AWS::ServiceDiscovery::PrivateDnsNamespace',
  'AWS::ServiceDiscovery::PublicDnsNamespace',
  'AWS::StepFunctions::StateMachine',
]);

/** One resource missing one or more required top-level properties. */
export interface TopLevelRequiredViolation {
  readonly resourceType: string;
  /** The required properties the resource does not declare, sorted. */
  readonly missing: readonly string[];
}

/** A single-key object whose key is `Ref` or `Fn::*`. */
function isUnresolvedIntrinsic(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && (keys[0] === 'Ref' || keys[0]!.startsWith('Fn::'));
}

/**
 * True when `value` resolves to nothing on this deploy: `AWS::NoValue`, or an
 * `Fn::If` whose selected branch does. An `Fn::If` on a condition missing
 * from `conditions` is not decided here (PRESENT). Shared with the
 * undeclared-property check (`undeclared-properties.ts`, #7573).
 */
export function resolvesToNoValue(
  value: unknown,
  conditions: Readonly<Record<string, boolean>> | undefined
): boolean {
  if (!isUnresolvedIntrinsic(value)) return false;
  if (hasOwnKey(value, 'Ref')) return value['Ref'] === 'AWS::NoValue';
  if (!hasOwnKey(value, 'Fn::If')) return false;
  const args = value['Fn::If'];
  if (!Array.isArray(args) || args.length !== 3 || typeof args[0] !== 'string') return false;
  const name = args[0];
  if (conditions === undefined || !hasOwnKey(conditions, name)) return false;
  const verdict = conditions[name];
  if (typeof verdict !== 'boolean') return false;
  return resolvesToNoValue(verdict ? args[1] : args[2], conditions);
}

/** True for the top-level name property cdkd generates for `resourceType` (#5095). */
function isGeneratedName(resourceType: string, property: string): boolean {
  const rule = hasOwnKey(FALLBACK_NAME_RULES, resourceType)
    ? FALLBACK_NAME_RULES[resourceType]
    : undefined;
  return rule !== undefined && rule.nestedIn === undefined && rule.nameProperty === property;
}

/**
 * The required top-level properties this resource does not declare, or
 * `undefined` when it declares them all (or is not checked). `required`
 * defaults to the generated list gated by {@link CFN_ENFORCED_TOP_LEVEL_TYPES};
 * tests pass their own to reach every shape.
 */
export function findTopLevelRequiredViolation(
  resourceType: string,
  templateProperties: unknown,
  conditions: Readonly<Record<string, boolean>> | undefined,
  required: readonly string[] | undefined = CFN_ENFORCED_TOP_LEVEL_TYPES.has(resourceType)
    ? TOP_LEVEL_REQUIRED.get(resourceType)
    : undefined
): TopLevelRequiredViolation | undefined {
  if (!required || required.length === 0) return undefined;
  let bag: Record<string, unknown>;
  if (templateProperties === undefined || templateProperties === null) {
    bag = {};
  } else if (
    typeof templateProperties !== 'object' ||
    Array.isArray(templateProperties) ||
    isUnresolvedIntrinsic(templateProperties)
  ) {
    return undefined;
  } else {
    bag = templateProperties as Record<string, unknown>;
  }
  const missing = required
    .filter((name) => !isGeneratedName(resourceType, name))
    .filter((name) => !hasOwnKey(bag, name) || resolvesToNoValue(bag[name], conditions))
    .sort();
  return missing.length > 0 ? { resourceType, missing } : undefined;
}

/** Render one violation as a per-resource error line. */
export function buildTopLevelRequiredMessage(
  logicalId: string,
  violation: TopLevelRequiredViolation
): string {
  return (
    `  - ${logicalId} (${violation.resourceType}): missing required ` +
    `${violation.missing.length === 1 ? 'property' : 'properties'} ${violation.missing.join(', ')}`
  );
}

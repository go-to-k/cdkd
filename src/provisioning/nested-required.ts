/**
 * Pre-flight rule: a PRESENT nested property block must carry every member its
 * schema definition lists as `required` (issue
 * [#1802](https://github.com/go-to-k/cdkd/issues/1802)).
 *
 * CloudFormation refuses such a block before it touches AWS. cdkd forwarded
 * it, and where the service API replaces the nested struct wholesale the
 * result was a silent change to a live setting: a kept
 * `AWS::ECS::Service.DeploymentConfiguration.DeploymentCircuitBreaker` without
 * `Rollback` flipped the live `rollback` from true to false. Cloud Control
 * validates against the same schema server-side, so the gap is SDK-provider
 * scoped; running the check for every resource is correct-but-redundant on the
 * Cloud Control route. Same layer and same reasons as
 * {@link ./mutually-exclusive-properties}: pre-flight runs on every deploy, not
 * only when the provider is called.
 *
 * cfn-verdict: nested-required-types (dated in scripts/cfn-verdicts.ts, #8006)
 *
 * ## Refuse only what CloudFormation refuses
 *
 * - An ABSENT block is never a violation — only a present one missing a member.
 * - Pre-flight runs BEFORE intrinsic resolution, so any value along the path
 *   that is an unresolved intrinsic (`Fn::If`, `Ref`, ...) is UNKNOWN and its
 *   subtree is skipped. A member is present when its KEY is, whatever the value
 *   (`false`, `0`, `null`, or an intrinsic that may resolve to
 *   `AWS::NoValue`). Every doubt passes through: a false refusal blocks a valid
 *   deploy with no escape hatch, a missed one reaches AWS as it did before.
 * - {@link CFN_ENFORCED_TYPES} (whole types) and {@link CFN_ENFORCED_PATHS}
 *   (single paths) gate the check, with `CFN_REFUSED_NESTED_REQUIRED`: per
 *   path of EVERY registry type, the members a CREATE change set named as
 *   missing (#8099; before it, only the 154 schema-fixture types were
 *   checked); {@link CFN_ENFORCED_COMBINATOR_PATHS} and
 *   {@link CFN_ENFORCED_ORPHAN_PATHS} add measured paths the schema reaches
 *   only through a combinator or an unreferenced definition. A schema's `required`
 *   list is NOT evidence that CloudFormation enforces it: measured, CFn accepted
 *   an `AWS::Logs::LogGroup` tag with neither `Key` nor `Value`, and sent an
 *   `AWS::EC2::SecurityGroup` ingress rule without `IpProtocol` to the EC2 API.
 *
 * ## No override flag, by design
 *
 * The violation is in the TEMPLATE, CloudFormation rejects it too, and the
 * cfn-verdict: nested-required-types (dated in scripts/cfn-verdicts.ts, #8006)
 * remedy (declare the missing member) is always available.
 */
import { hasOwnKey } from '../utils/own-keys.js';
import {
  CFN_REFUSED_NESTED_REQUIRED,
  NESTED_REQUIRED,
  NESTED_REQUIRED_IN_COMBINATORS,
  NESTED_REQUIRED_IN_ORPHANS,
} from './nested-required.generated.js';
import { decodePathTrie } from './path-trie.js';

/**
 * Types whose nested `required` lists CloudFormation was MEASURED to enforce.
 * One template per type declared
 * every nested block of `NESTED_REQUIRED` empty; a type is listed only when
 * CloudFormation refused EVERY missing member the table predicts:
 *
 * - 64 types by early validation of a CREATE change set (nothing provisioned):
 *   `PROPERTY_VALIDATION` / "Required property [X] not found".
 * - 7 types early validation passed, refused at execution before any API call:
 *   `Model validation failed` / `Properties validation failed` /
 *   `Property validation failure` (ECS Service + TaskDefinition, EFS
 *   AccessPoint, Lambda EventSourceMapping, Step Functions StateMachine,
 *   API Gateway Method, AppSync GraphQLApi).
 * - 7 types with no registry handler, refused at execution by CloudFormation's
 *   own `Property validation failure` list (Budgets Budget, CloudWatch
 *   AnomalyDetector, CodeBuild Project, DocDB DBCluster + DBInstance, FSx
 *   FileSystem, Glue Table).
 *
 * Re-measured on CREATE and UPDATE by #7908, one resource per top-level path:
 * the first measurement put every path on one resource, and a failing
 * resource reports only its first error. Nothing was refused on one phase and
 * accepted on the other, so the check needs no phase. Where only SOME paths of
 * a type are refused by a schema check, those paths are in
 * {@link CFN_ENFORCED_PATHS} (ECR Repository, EFS FileSystem, KinesisFirehose
 * DeliveryStream; KMS Key and Pipes Pipe too, every path of theirs measured
 * but listed by path so a path a schema refresh adds is not refused
 * unmeasured). Measured NOT enforced by a schema check on any path (a
 * handler or service error, an accepted template, or a non-blocking
 * `Properties validation failed` event before the handler still ran):
 * ApiGatewayV2 Route, CloudFormation Stack, EC2 SecurityGroup (its `Tags`
 * refusal "Tag key names must be specified." names no member), ELBv2 Listener,
 * Logs LogGroup, Route53 HostedZone, WAFv2 WebACL. Left out because
 * CloudFormation reports only the FIRST missing member
 * (`Property X cannot be empty.`), so the rest of the table was not confirmed:
 * EMR Cluster, InstanceFleetConfig (InstanceGroupConfig's paths were measured
 * later, at early validation, and are listed by path). Every other registry
 * type is covered by the change-set measurement of #8099
 * (`CFN_REFUSED_NESTED_REQUIRED`), which refuses per path only the members
 * CloudFormation named.
 *
 * cfn-verdict: nested-required-types (dated in scripts/cfn-verdicts.ts, #8006)
 */
export const CFN_ENFORCED_TYPES: ReadonlySet<string> = new Set([
  'AWS::ApiGateway::Deployment',
  'AWS::ApiGateway::Method',
  'AWS::ApiGateway::Stage',
  'AWS::AppSync::DataSource',
  'AWS::AppSync::GraphQLApi',
  'AWS::AppSync::Resolver',
  'AWS::AutoScaling::AutoScalingGroup',
  'AWS::BedrockAgentCore::Evaluator',
  'AWS::BedrockAgentCore::Runtime',
  'AWS::Budgets::Budget',
  'AWS::CertificateManager::Certificate',
  'AWS::CloudFront::CloudFrontOriginAccessIdentity',
  'AWS::CloudFront::Distribution',
  'AWS::CloudFront::OriginAccessControl',
  'AWS::CloudTrail::Trail',
  'AWS::CloudWatch::Alarm',
  'AWS::CloudWatch::AnomalyDetector',
  'AWS::CodeBuild::Project',
  'AWS::CodeCommit::Repository',
  'AWS::Cognito::UserPool',
  'AWS::DLM::LifecyclePolicy',
  'AWS::DocDB::DBCluster',
  'AWS::DocDB::DBInstance',
  'AWS::DocDB::DBSubnetGroup',
  'AWS::DynamoDB::GlobalTable',
  'AWS::DynamoDB::Table',
  'AWS::EC2::EIP',
  'AWS::EC2::Instance',
  'AWS::EC2::InternetGateway',
  'AWS::EC2::NatGateway',
  'AWS::EC2::NetworkAcl',
  'AWS::EC2::RouteTable',
  'AWS::EC2::Subnet',
  'AWS::EC2::VPC',
  'AWS::ECS::Service',
  'AWS::ECS::TaskDefinition',
  'AWS::EFS::AccessPoint',
  'AWS::ElastiCache::CacheCluster',
  'AWS::ElastiCache::SubnetGroup',
  'AWS::ElasticLoadBalancingV2::LoadBalancer',
  'AWS::ElasticLoadBalancingV2::TargetGroup',
  'AWS::Events::EventBus',
  'AWS::Events::Rule',
  'AWS::FSx::FileSystem',
  'AWS::Glue::Connection',
  'AWS::Glue::Table',
  'AWS::Glue::Trigger',
  'AWS::IAM::Group',
  'AWS::IAM::Role',
  'AWS::IAM::User',
  'AWS::Kinesis::Stream',
  'AWS::Kinesis::StreamConsumer',
  'AWS::Lambda::EventInvokeConfig',
  'AWS::Lambda::EventSourceMapping',
  'AWS::Lambda::Function',
  'AWS::Lambda::LayerVersion',
  'AWS::Lambda::MicrovmImage',
  'AWS::Neptune::DBCluster',
  'AWS::Neptune::DBInstance',
  'AWS::Neptune::DBSubnetGroup',
  'AWS::RDS::DBCluster',
  'AWS::RDS::DBInstance',
  'AWS::RDS::DBSubnetGroup',
  'AWS::Route53::RecordSet',
  'AWS::S3::Bucket',
  'AWS::S3Express::DirectoryBucket',
  'AWS::S3Tables::Table',
  'AWS::S3Tables::TableBucket',
  'AWS::S3Vectors::VectorBucket',
  'AWS::SNS::Topic',
  'AWS::SQS::Queue',
  'AWS::Scheduler::Schedule',
  'AWS::SecretsManager::Secret',
  'AWS::ServiceDiscovery::HttpNamespace',
  'AWS::ServiceDiscovery::PrivateDnsNamespace',
  'AWS::ServiceDiscovery::PublicDnsNamespace',
  'AWS::ServiceDiscovery::Service',
  'AWS::StepFunctions::StateMachine',
]);

/**
 * Paths of types NOT in {@link CFN_ENFORCED_TYPES} whose nested `required`
 * members CloudFormation was MEASURED to enforce, path by path (issue
 * [#7908](https://github.com/go-to-k/cdkd/issues/7908)). A path a later schema
 * refresh adds is not listed, so it passes until measured.
 *
 * - KMS Key `Tags` and the ECR / EFS / Firehose paths: an empty block was
 *   refused before any API call (`Model validation failed`) on a CREATE AND on
 *   an UPDATE, and both refusals named every required member of the path.
 * - Pipes Pipe, every one of its 23 paths: 18 CREATE change sets refused at
 *   early validation (`PROPERTY_VALIDATION`), naming the missing members
 *   (recorded in the issue). UPDATEs dropping one member of a struct were
 *   refused too, stage not recorded (#7683 batch 8).
 *
 * On ECR, EFS and Firehose the type's other paths were
 * refused by the service or handler instead (`Tags: [{}]` gives
 * `InternalFailure` "null" on all three types), or the refusal did not name
 * them. Firehose names only some violations per stream ("N schema violations
 * found"), so a deeper struct of a listed destination stays unchecked. Its
 * same-destination UPDATE was measured for the S3, ExtendedS3, HTTP and
 * Kinesis-source structs. For the others the update changed a valid S3
 * stream's destination, because the destination itself needs paid or external
 * infrastructure.
 *
 * Added by #7950 (#7683 batch 9, real-AWS A/B, then one CREATE change set per
 * struct in us-east-1, none executed):
 *
 * - EMR InstanceGroupConfig, every one of its 10 paths: each empty struct was
 *   refused at early validation (`PROPERTY_VALIDATION`), naming every
 *   required member. (#7908 left the type out because an execution-stage
 *   refusal named only the first member; early validation names them all.)
 * - GameLift GameServerGroup `AutoScalingPolicy.TargetTrackingConfiguration`:
 *   an update dropping `TargetValue` failed in the registry handler
 *   (`Model validation failed`), and cdkd reported success. Its other paths
 *   are not measured.
 * - Firehose `ProcessingConfiguration.Processors.*.Parameters.*` and the
 *   `KMSEncryptionConfig` under an `S3Configuration` / `S3BackupConfiguration`,
 *   on the OpenSearch Serverless, OpenSearch, Elasticsearch, ExtendedS3,
 *   Iceberg and Redshift destinations: `Model validation failed`, before any
 *   service call (ExtendedS3 on UPDATE, the others on CREATE). The
 *   HttpEndpoint, Snowflake and Splunk copies of these structs are not
 *   measured.
 *
 * cfn-verdict: nested-required-paths (dated in scripts/cfn-verdicts.ts, #8006)
 */
export const CFN_ENFORCED_PATHS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [
    'AWS::ECR::Repository',
    new Set(['EncryptionConfiguration', 'ImageTagMutabilityExclusionFilters']),
  ],
  ['AWS::EFS::FileSystem', new Set(['BackupPolicy'])],
  [
    'AWS::EMR::InstanceGroupConfig',
    new Set([
      'AutoScalingPolicy',
      'AutoScalingPolicy.Constraints',
      'AutoScalingPolicy.Rules',
      'AutoScalingPolicy.Rules.Action',
      'AutoScalingPolicy.Rules.Action.SimpleScalingPolicyConfiguration',
      'AutoScalingPolicy.Rules.Trigger',
      'AutoScalingPolicy.Rules.Trigger.CloudWatchAlarmDefinition',
      'AutoScalingPolicy.Rules.Trigger.CloudWatchAlarmDefinition.Dimensions',
      'EbsConfiguration.EbsBlockDeviceConfigs',
      'EbsConfiguration.EbsBlockDeviceConfigs.VolumeSpecification',
    ]),
  ],
  ['AWS::GameLift::GameServerGroup', new Set(['AutoScalingPolicy.TargetTrackingConfiguration'])],
  ['AWS::KMS::Key', new Set(['Tags'])],
  [
    'AWS::KinesisFirehose::DeliveryStream',
    new Set([
      'AmazonOpenSearchServerlessDestinationConfiguration.ProcessingConfiguration.Processors.Parameters',
      'AmazonOpenSearchServerlessDestinationConfiguration.S3Configuration.EncryptionConfiguration.KMSEncryptionConfig',
      'AmazonopensearchserviceDestinationConfiguration.DocumentIdOptions',
      'AmazonopensearchserviceDestinationConfiguration.ProcessingConfiguration.Processors.Parameters',
      'AmazonopensearchserviceDestinationConfiguration.S3Configuration.EncryptionConfiguration.KMSEncryptionConfig',
      'DatabaseSourceConfiguration.DatabaseSourceAuthenticationConfiguration.SecretsManagerConfiguration',
      'DatabaseSourceConfiguration.DatabaseSourceVPCConfiguration',
      'ElasticsearchDestinationConfiguration.DocumentIdOptions',
      'ElasticsearchDestinationConfiguration.ProcessingConfiguration.Processors.Parameters',
      'ElasticsearchDestinationConfiguration.S3Configuration.EncryptionConfiguration.KMSEncryptionConfig',
      'ExtendedS3DestinationConfiguration',
      'ExtendedS3DestinationConfiguration.EncryptionConfiguration.KMSEncryptionConfig',
      'ExtendedS3DestinationConfiguration.ProcessingConfiguration.Processors.Parameters',
      'ExtendedS3DestinationConfiguration.S3BackupConfiguration.EncryptionConfiguration.KMSEncryptionConfig',
      'HttpEndpointDestinationConfiguration.EndpointConfiguration',
      'HttpEndpointDestinationConfiguration.SecretsManagerConfiguration',
      'IcebergDestinationConfiguration.ProcessingConfiguration.Processors.Parameters',
      'IcebergDestinationConfiguration.S3Configuration.EncryptionConfiguration.KMSEncryptionConfig',
      'KinesisStreamSourceConfiguration',
      'RedshiftDestinationConfiguration.CopyCommand',
      'RedshiftDestinationConfiguration.ProcessingConfiguration.Processors.Parameters',
      'RedshiftDestinationConfiguration.S3BackupConfiguration.EncryptionConfiguration.KMSEncryptionConfig',
      'RedshiftDestinationConfiguration.S3Configuration.EncryptionConfiguration.KMSEncryptionConfig',
      'RedshiftDestinationConfiguration.SecretsManagerConfiguration',
      'S3DestinationConfiguration',
      'S3DestinationConfiguration.EncryptionConfiguration.KMSEncryptionConfig',
      'SnowflakeDestinationConfiguration.SecretsManagerConfiguration',
      'SnowflakeDestinationConfiguration.SnowflakeVpcConfiguration',
      'SplunkDestinationConfiguration.SecretsManagerConfiguration',
    ]),
  ],
  [
    'AWS::Pipes::Pipe',
    new Set([
      'SourceParameters.ActiveMQBrokerParameters',
      'SourceParameters.DynamoDBStreamParameters',
      'SourceParameters.KinesisStreamParameters',
      'SourceParameters.ManagedStreamingKafkaParameters',
      'SourceParameters.RabbitMQBrokerParameters',
      'SourceParameters.SelfManagedKafkaParameters',
      'TargetParameters.BatchJobParameters',
      'TargetParameters.BatchJobParameters.ContainerOverrides.ResourceRequirements',
      'TargetParameters.EcsTaskParameters',
      'TargetParameters.EcsTaskParameters.CapacityProviderStrategy',
      'TargetParameters.EcsTaskParameters.NetworkConfiguration.AwsvpcConfiguration',
      'TargetParameters.EcsTaskParameters.Overrides.ContainerOverrides.EnvironmentFiles',
      'TargetParameters.EcsTaskParameters.Overrides.ContainerOverrides.ResourceRequirements',
      'TargetParameters.EcsTaskParameters.Overrides.EphemeralStorage',
      'TargetParameters.EcsTaskParameters.Tags',
      'TargetParameters.KinesisStreamParameters',
      'TargetParameters.RedshiftDataParameters',
      'TargetParameters.SageMakerPipelineParameters.PipelineParameterList',
      'TargetParameters.TimestreamParameters',
      'TargetParameters.TimestreamParameters.DimensionMappings',
      'TargetParameters.TimestreamParameters.MultiMeasureMappings',
      'TargetParameters.TimestreamParameters.MultiMeasureMappings.MultiMeasureAttributeMappings',
      'TargetParameters.TimestreamParameters.SingleMeasureMappings',
    ]),
  ],
]);

/**
 * Paths of `NESTED_REQUIRED_IN_COMBINATORS` (a struct the schema declares only
 * inside a `oneOf` / `anyOf` arm or an `allOf` member) whose `required` list
 * CloudFormation was MEASURED to enforce. Kept apart from
 * {@link CFN_ENFORCED_TYPES}: a type's whole-type measurement emptied only
 * the blocks of `NESTED_REQUIRED`, so a combinator path a schema refresh adds
 * passes until measured, even on a type enforced whole (issue
 * [#7953](https://github.com/go-to-k/cdkd/issues/7953)). Every combinator and
 * orphan path is accounted for by a measured refusal here, an unrefused or
 * unreachable path in the population test, or a line of
 * `scripts/preflight-unmeasured-baseline.txt`, so a path a refresh adds fails
 * `preflight-verdict-population-8241.test.ts` until measured (#8241).
 *
 * BedrockAgentCore Runtime's `PrivateEndpoint` declares `ManagedVpcResource`
 * and `SelfManagedLatticeResource` only in its arms. Every member of each was
 * refused at early validation (`Required property [X] not found`) by a CREATE
 * change set (us-east-1, none executed), and the #7683 batch 9 A/B saw cdkd
 * send each one: AWS answered with a `ValidationException` or an HTTP 500
 * (issue [#7950](https://github.com/go-to-k/cdkd/issues/7950)).
 *
 * cfn-verdict: nested-required-paths (dated in scripts/cfn-verdicts.ts, #8006)
 */
export const CFN_ENFORCED_COMBINATOR_PATHS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  // #8330: an empty block at each of these paths failed early validation.
  // The GatewayTarget probes did not report any missing members.
  [
    'AWS::BedrockAgentCore::Gateway',
    new Set([
      'AuthorizerConfiguration.CustomJWTAuthorizer',
      'AuthorizerConfiguration.CustomJWTAuthorizer.CertificateConfigurations.S3',
      'AuthorizerConfiguration.CustomJWTAuthorizer.CertificateConfigurations.SecretsManager',
      'AuthorizerConfiguration.CustomJWTAuthorizer.CustomClaims',
      'AuthorizerConfiguration.CustomJWTAuthorizer.CustomClaims.AuthorizingClaimMatchValue',
      'AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpoint.ManagedVpcResource',
      'InterceptorConfigurations.Interceptor.Lambda',
    ]),
  ],
  [
    'AWS::BedrockAgentCore::Runtime',
    new Set([
      'AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpoint.ManagedVpcResource',
      'AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpoint.SelfManagedLatticeResource',
      'AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpointOverrides.PrivateEndpoint.ManagedVpcResource',
      'AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpointOverrides.PrivateEndpoint.SelfManagedLatticeResource',
    ]),
  ],
  // #8389: an empty block at each of these paths failed early validation.
  [
    'AWS::CleanRooms::IntermediateTable',
    new Set([
      'AnalysisRules.Policy.V1.Custom',
      'AnalysisRules.Policy.V1.Custom.AggregationThresholds',
      'AnalysisRules.Policy.V1.Custom.AggregationThresholds.OutputColumnThresholds',
      'AnalysisRules.Policy.V1.Custom.ComparisonControls',
      'AnalysisRules.Policy.V1.Custom.DifferentialPrivacy',
      'AnalysisRules.Policy.V1.Custom.DifferentialPrivacy.Columns',
      'PopulationAnalysisConfiguration.JobParameters',
    ]),
  ],
  // #8460: an empty block at each of these paths failed early validation.
  [
    'AWS::SES::MailManagerRuleSet',
    new Set([
      'Rules.Actions.AddHeader',
      'Rules.Actions.Archive',
      'Rules.Actions.Bounce',
      'Rules.Actions.DeliverToMailbox',
      'Rules.Actions.DeliverToQBusiness',
      'Rules.Actions.InvokeLambda',
      'Rules.Actions.PublishToSns',
      'Rules.Actions.Relay',
      'Rules.Actions.Reply',
      'Rules.Actions.Reply.Engine.AgentCoreHarness',
      'Rules.Actions.Reply.Engine.AgentCoreRuntime',
      'Rules.Actions.Reply.Engine.Lambda',
      'Rules.Actions.Send',
      'Rules.Actions.WriteToS3',
      'Rules.Conditions.BooleanExpression',
      'Rules.Conditions.BooleanExpression.Evaluate.Analysis',
      'Rules.Conditions.BooleanExpression.Evaluate.IsInAddressList',
      'Rules.Conditions.DmarcExpression',
      'Rules.Conditions.IpExpression',
      'Rules.Conditions.NumberExpression',
      'Rules.Conditions.StringExpression',
      'Rules.Conditions.StringExpression.Evaluate.Analysis',
      'Rules.Conditions.VerdictExpression',
      'Rules.Conditions.VerdictExpression.Evaluate.Analysis',
      'Rules.Unless.BooleanExpression',
      'Rules.Unless.BooleanExpression.Evaluate.Analysis',
      'Rules.Unless.BooleanExpression.Evaluate.IsInAddressList',
      'Rules.Unless.DmarcExpression',
      'Rules.Unless.IpExpression',
      'Rules.Unless.NumberExpression',
      'Rules.Unless.StringExpression',
      'Rules.Unless.StringExpression.Evaluate.Analysis',
      'Rules.Unless.VerdictExpression',
      'Rules.Unless.VerdictExpression.Evaluate.Analysis',
    ]),
  ],
]);

/**
 * Paths of `NESTED_REQUIRED_IN_ORPHANS` (under a schema definition no property
 * reaches, keyed `<Definition>.<path>`) that are TEMPLATE paths
 * CloudFormation was MEASURED to enforce: the registry schema omits the
 * top-level property, CloudFormation accepts it under the definition's name
 * (issue [#7953](https://github.com/go-to-k/cdkd/issues/7953)).
 *
 * Route53 RecordSet's `GeoProximityLocation`: both members of `Coordinates`
 * were refused at early validation (`Required property [X] not found`) by a
 * CREATE change set (us-east-1, none executed), and the #7683 batch 9 A/B saw
 * cdkd send it: Route53 answered with an XML parse error (issue
 * [#7950](https://github.com/go-to-k/cdkd/issues/7950)).
 *
 * cfn-verdict: nested-required-paths (dated in scripts/cfn-verdicts.ts, #8006)
 */
export const CFN_ENFORCED_ORPHAN_PATHS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['AWS::Route53::RecordSet', new Set(['GeoProximityLocation.Coordinates'])],
]);

/** The rows of `table` for `resourceType` at the measured `paths`. */
function measuredRows(
  table: ReadonlyMap<string, ReadonlyMap<string, readonly string[]>>,
  measured: ReadonlyMap<string, ReadonlySet<string>>,
  resourceType: string
): Array<[string, readonly string[]]> {
  const rows = table.get(resourceType);
  const paths = measured.get(resourceType);
  if (!rows || !paths) return [];
  return [...rows].filter(([path]) => paths.has(path));
}

/**
 * The nested `required` lists the pre-flight checks for a type: the whole
 * `NESTED_REQUIRED` table for a {@link CFN_ENFORCED_TYPES} type, its measured
 * paths for a {@link CFN_ENFORCED_PATHS} type; then, for a path neither
 * holds, the members the registry-wide change-set measurement refused
 * (`CFN_REFUSED_NESTED_REQUIRED`, #8099); plus the type's measured combinator
 * and orphan paths ({@link CFN_ENFORCED_COMBINATOR_PATHS},
 * {@link CFN_ENFORCED_ORPHAN_PATHS}).
 */
export function enforcedNestedRequired(
  resourceType: string
): ReadonlyMap<string, readonly string[]> | undefined {
  if (enforcedCache.has(resourceType)) return enforcedCache.get(resourceType);
  const enforced = buildEnforcedNestedRequired(resourceType);
  enforcedCache.set(resourceType, enforced);
  return enforced;
}

/**
 * The registry-wide change-set measurement's refused members per nested path
 * of `resourceType` (#8099), decoded from its generated path trie, or
 * `undefined` when it refused none.
 */
export function refusedNestedRequired(
  resourceType: string
): ReadonlyMap<string, readonly string[]> | undefined {
  const raw = CFN_REFUSED_NESTED_REQUIRED.get(resourceType);
  return raw === undefined ? undefined : new Map(decodePathTrie<readonly string[]>(raw));
}

/** Per type, {@link enforcedNestedRequired}'s answer: the tables are static. */
const enforcedCache = new Map<string, ReadonlyMap<string, readonly string[]> | undefined>();

function buildEnforcedNestedRequired(
  resourceType: string
): ReadonlyMap<string, readonly string[]> | undefined {
  const table = NESTED_REQUIRED.get(resourceType);
  let enforced: ReadonlyMap<string, readonly string[]> | undefined;
  if (table && CFN_ENFORCED_TYPES.has(resourceType)) {
    enforced = table;
  } else if (table) {
    const paths = CFN_ENFORCED_PATHS.get(resourceType);
    if (paths) enforced = new Map([...table].filter(([path]) => paths.has(path)));
  }
  const refused = refusedNestedRequired(resourceType);
  if (refused) {
    const merged = new Map(enforced ?? []);
    for (const [path, members] of refused) if (!merged.has(path)) merged.set(path, members);
    enforced = merged;
  }
  const unreached = [
    ...measuredRows(NESTED_REQUIRED_IN_COMBINATORS, CFN_ENFORCED_COMBINATOR_PATHS, resourceType),
    ...measuredRows(NESTED_REQUIRED_IN_ORPHANS, CFN_ENFORCED_ORPHAN_PATHS, resourceType),
  ];
  if (unreached.length === 0) return enforced;
  return new Map([...(enforced ?? []), ...unreached]);
}

/** One present nested block missing one or more required members. */
export interface NestedRequiredViolation {
  readonly resourceType: string;
  /** Where the block sits, array elements indexed: `Policies[0]`. */
  readonly path: string;
  /** The required members the block does not declare, sorted. */
  readonly missing: readonly string[];
}

/**
 * True for a single-key object whose key is `Ref` or `Fn::*`. The same
 * predicate as `mutually-exclusive-properties.ts` keeps local, for the same
 * reason: the modules answer different questions about the shape.
 */
function isUnresolvedIntrinsic(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && (keys[0] === 'Ref' || keys[0]!.startsWith('Fn::'));
}

/** A plain object whose members can be checked: not an array, not an intrinsic. */
function isConcreteObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !isUnresolvedIntrinsic(value)
  );
}

/**
 * Find every present nested block of this resource that lacks a required
 * member. `table` defaults to {@link enforcedNestedRequired}; tests pass
 * their own to reach every shape.
 */
export function findNestedRequiredViolations(
  resourceType: string,
  templateProperties: Record<string, unknown> | undefined,
  table: ReadonlyMap<string, readonly string[]> | undefined = enforcedNestedRequired(resourceType)
): NestedRequiredViolation[] {
  if (!table || !isConcreteObject(templateProperties)) return [];
  const violations: NestedRequiredViolation[] = [];
  for (const [path, required] of table) {
    const segments = path.split('.');
    const check = (value: unknown, display: string): void => {
      if (Array.isArray(value)) {
        value.forEach((element, i) => check(element, `${display}[${i}]`));
        return;
      }
      if (!isConcreteObject(value)) return;
      const missing = required.filter((member) => !hasOwnKey(value, member));
      if (missing.length > 0) violations.push({ resourceType, path: display, missing });
    };
    const visit = (value: unknown, depth: number, display: string): void => {
      if (depth === segments.length) {
        check(value, display);
        return;
      }
      if (Array.isArray(value)) {
        value.forEach((element, i) => visit(element, depth, `${display}[${i}]`));
        return;
      }
      if (!isConcreteObject(value)) return;
      const segment = segments[depth]!;
      if (!hasOwnKey(value, segment)) return;
      visit(value[segment], depth + 1, display ? `${display}.${segment}` : segment);
    };
    visit(templateProperties, 0, '');
  }
  return violations;
}

/** Render one violation as a per-resource error line. */
export function buildNestedRequiredMessage(
  logicalId: string,
  violation: NestedRequiredViolation
): string {
  return (
    `  - ${logicalId} (${violation.resourceType}): ${violation.path} is missing ` +
    `required ${violation.missing.length === 1 ? 'member' : 'members'} ${violation.missing.join(', ')}`
  );
}

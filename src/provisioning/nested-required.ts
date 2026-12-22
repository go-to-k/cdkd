/**
 * A schema `required` list is not proof CFn enforces it; refuse only measured cases, pass any
 * doubt.
 * cfn-verdict: nested-required-types (dated in scripts/cfn-verdicts.ts, #8006)
 * cfn-verdict: nested-required-types (dated in scripts/cfn-verdicts.ts, #8006)
 */
import { hasOwnKey } from '../utils/own-keys.js';
import {
  CFN_REFUSED_NESTED_REQUIRED,
  NESTED_REQUIRED,
  NESTED_REQUIRED_IN_COMBINATORS,
  NESTED_REQUIRED_IN_ORPHANS,
} from './nested-required.generated.js';
import { decodePathTrie } from './path-trie.js';

/** cfn-verdict: nested-required-types (dated in scripts/cfn-verdicts.ts, #8006) */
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

/** cfn-verdict: nested-required-paths (dated in scripts/cfn-verdicts.ts, #8006) */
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

/** cfn-verdict: nested-required-paths (dated in scripts/cfn-verdicts.ts, #8006) */
export const CFN_ENFORCED_COMBINATOR_PATHS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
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

/** cfn-verdict: nested-required-paths (dated in scripts/cfn-verdicts.ts, #8006) */
export const CFN_ENFORCED_ORPHAN_PATHS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['AWS::Route53::RecordSet', new Set(['GeoProximityLocation.Coordinates'])],
]);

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

export function enforcedNestedRequired(
  resourceType: string
): ReadonlyMap<string, readonly string[]> | undefined {
  if (enforcedCache.has(resourceType)) return enforcedCache.get(resourceType);
  const enforced = buildEnforcedNestedRequired(resourceType);
  enforcedCache.set(resourceType, enforced);
  return enforced;
}

export function refusedNestedRequired(
  resourceType: string
): ReadonlyMap<string, readonly string[]> | undefined {
  const raw = CFN_REFUSED_NESTED_REQUIRED.get(resourceType);
  return raw === undefined ? undefined : new Map(decodePathTrie<readonly string[]>(raw));
}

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

export interface NestedRequiredViolation {
  readonly resourceType: string;
  readonly path: string;
  readonly missing: readonly string[];
}

function isUnresolvedIntrinsic(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && (keys[0] === 'Ref' || keys[0]!.startsWith('Fn::'));
}

function isConcreteObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !isUnresolvedIntrinsic(value)
  );
}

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

export function buildNestedRequiredMessage(
  logicalId: string,
  violation: NestedRequiredViolation
): string {
  return (
    `  - ${logicalId} (${violation.resourceType}): ${violation.path} is missing ` +
    `required ${violation.missing.length === 1 ? 'member' : 'members'} ${violation.missing.join(', ')}`
  );
}

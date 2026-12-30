import { mentionsMask } from './secret-redaction/recorded-secrecy.js';
import { holdsSecretDerivedEntry } from '../provisioning/iam-policy-targets.js';
import { isoTimestampAttribute } from '../provisioning/attribute-timestamp.js';
import { sdkPhysicalIdIsMinted } from './physical-id-classes.js';

/**
 * Add a type only if its SDK provider records this at create, equal to its resourceIdentity token,
 * and import() returns it in that format or not at all.
 */
export const SURVIVOR_IDENTITY_ATTRIBUTES: Readonly<Record<string, string>> = {
  'AWS::IAM::Role': 'RoleId',
  'AWS::IAM::ManagedPolicy': 'PolicyId',
  'AWS::DynamoDB::Table': 'TableId',
  'AWS::DynamoDB::GlobalTable': 'TableId',
  'AWS::RDS::DBInstance': 'DbiResourceId',
  'AWS::RDS::DBCluster': 'DBClusterResourceId',
  'AWS::DocDB::DBCluster': 'ClusterResourceId',
  'AWS::Neptune::DBCluster': 'ClusterResourceId',
  'AWS::IAM::User': 'UserId',
  'AWS::IAM::Group': 'GroupId',
  'AWS::IAM::InstanceProfile': 'InstanceProfileId',
  'AWS::Logs::LogGroup': 'LogGroupIdentity',
  'AWS::StepFunctions::StateMachine': 'CreationDate',
  'AWS::ECR::Repository': 'CreatedAt',
};

/**
 * The AWS field telling one copy of a name from the next. Survivor types record it as an
 * attribute; the rest return it only as `copyIdentity` and read it with `recreatedCopyIdentity`.
 */
export const RECREATED_COPY_IDENTITY_TYPES: Readonly<Record<string, string>> = {
  ...SURVIVOR_IDENTITY_ATTRIBUTES,
  'AWS::DocDB::DBInstance': 'DbiResourceId',
  'AWS::Neptune::DBInstance': 'DbiResourceId',
  'AWS::Kinesis::Stream': 'StreamCreationTimestamp',
  'AWS::KinesisFirehose::DeliveryStream': 'CreateTimestamp',
  'AWS::AutoScaling::AutoScalingGroup': 'CreatedTime',
  'AWS::CodeBuild::Project': 'created',
  'AWS::Events::Archive': 'CreationTime',
  'AWS::Glue::SecurityConfiguration': 'CreatedTimeStamp',
  'AWS::CodeCommit::Repository': 'repositoryId',
  'AWS::ECS::Service': 'createdAt',
  'AWS::Lambda::Url': 'CreationTime',
};

/**
 * What a delete compares before it acts by name. The types added here have no `resourceIdentity`
 * token equal to the attribute, so a rollback cannot compare a survivor with it. A value must stay
 * the same over every update, or the user's own resource can no longer be deleted.
 */
export const DELETE_IDENTITY_ATTRIBUTES: Readonly<Record<string, string>> = {
  ...SURVIVOR_IDENTITY_ATTRIBUTES,
  'AWS::S3Tables::Table': 'TableARN',
  'AWS::S3Vectors::VectorBucket': 'CreationTime',
  'AWS::RDS::DBProxy': 'DBProxyArn',
  'AWS::RDS::DBProxyEndpoint': 'DBProxyEndpointArn',
  'AWS::GameLift::GameServerGroup': 'AutoScalingGroupArn',
  'AWS::Pipes::Pipe': 'CreationTime',
  'AWS::Lambda::MicrovmImage': 'CreatedAt',
  'AWS::Lambda::WebFunctionEndpoint': 'CreatedAt',
  'AWS::Scheduler::Schedule': 'cdkd:CreationDate',
  'AWS::FraudDetector::Detector': 'CreatedTime',
  // Only Cloud Control handles these: a create records them from the read a delete compares with.
  'AWS::AccessAnalyzer::ArchiveRule': 'CreatedAt',
  'AWS::AmplifyGen3::App': 'CreatedAt',
  'AWS::AmplifyGen3::IntegrationConfiguration': 'CreatedAt',
  'AWS::AppStream::AppBlock': 'CreatedTime',
  'AWS::AppStream::AppBlockBuilder': 'CreatedTime',
  'AWS::AppStream::Application': 'CreatedTime',
  'AWS::AppStream::Entitlement': 'CreatedTime',
  'AWS::ApplicationSignals::ServiceLevelObjective': 'CreatedTime',
  'AWS::Athena::WorkGroup': 'CreationTime',
  'AWS::Backup::BackupAccessPoint': 'CreationTime',
  'AWS::Backup::RestoreTestingPlan': 'RestoreTestingPlanArn',
  'AWS::Backup::TieringConfiguration': 'CreationTime',
  'AWS::Batch::ConsumableResource': 'CreatedAt',
  'AWS::BedrockAgentCore::ApiKeyCredentialProvider': 'CreatedTime',
  'AWS::BedrockAgentCore::GatewayRateLimit': 'CreatedAt',
  'AWS::BedrockAgentCore::HarnessEndpoint': 'CreatedAt',
  'AWS::BedrockAgentCore::OAuth2CredentialProvider': 'CreatedTime',
  'AWS::BedrockAgentCore::PaymentCredentialProvider': 'CreatedTime',
  'AWS::BedrockAgentCore::WorkloadIdentity': 'CreatedTime',
  'AWS::CloudFront::KeyValueStore': 'Id',
  'AWS::CloudWatch::MetricStream': 'CreationDate',
  'AWS::CloudWatch::View': 'CreatedAt',
  'AWS::Config::ConfigurationAggregator': 'ConfigurationAggregatorArn',
  'AWS::Config::StoredQuery': 'QueryId',
  'AWS::CustomerProfiles::CalculatedAttributeDefinition': 'CreatedAt',
  'AWS::CustomerProfiles::Domain': 'CreatedAt',
  'AWS::CustomerProfiles::DomainObjectType': 'CreatedAt',
  'AWS::CustomerProfiles::EventStream': 'CreatedAt',
  'AWS::CustomerProfiles::EventTrigger': 'CreatedAt',
  'AWS::CustomerProfiles::Integration': 'CreatedAt',
  'AWS::CustomerProfiles::IntentDefinition': 'CreatedAt',
  'AWS::CustomerProfiles::ObjectType': 'CreatedAt',
  'AWS::CustomerProfiles::SegmentDefinition': 'CreatedAt',
  'AWS::DocDB::GlobalCluster': 'GlobalClusterResourceId',
  'AWS::EC2::KeyPair': 'KeyPairId',
  'AWS::ECR::RepositoryCreationTemplate': 'CreatedAt',
  'AWS::ECS::Daemon': 'CreatedAt',
  'AWS::ECS::ExpressGatewayService': 'CreatedAt',
  'AWS::EKS::AccessEntry': 'AccessEntryArn',
  'AWS::EKS::Addon': 'Arn',
  'AWS::EKS::Cluster': 'OpenIdConnectIssuerUrl',
  'AWS::EKS::FargateProfile': 'Arn',
  'AWS::EKS::IdentityProviderConfig': 'IdentityProviderConfigArn',
  'AWS::ElastiCache::ServerlessCache': 'CreateTime',
  'AWS::ElastiCache::ServerlessCacheSnapshot': 'CreateTime',
  'AWS::ElasticLoadBalancing::LoadBalancer': 'DNSName',
  'AWS::EntityResolution::IdMappingWorkflow': 'CreatedAt',
  'AWS::EntityResolution::IdNamespace': 'CreatedAt',
  'AWS::EntityResolution::MatchingWorkflow': 'CreatedAt',
  'AWS::EntityResolution::SchemaMapping': 'CreatedAt',
  'AWS::Events::ApiDestination': 'Arn',
  'AWS::Events::Connection': 'Arn',
  'AWS::Events::Endpoint': 'EndpointId',
  'AWS::FraudDetector::EntityType': 'CreatedTime',
  'AWS::FraudDetector::EventType': 'CreatedTime',
  'AWS::FraudDetector::Label': 'CreatedTime',
  'AWS::FraudDetector::List': 'CreatedTime',
  'AWS::FraudDetector::Outcome': 'CreatedTime',
  'AWS::FraudDetector::Variable': 'CreatedTime',
  'AWS::GameLift::MatchmakingRuleSet': 'CreationTime',
  'AWS::Glue::UsageProfile': 'CreatedOn',
  'AWS::InternetMonitor::Monitor': 'CreatedAt',
  'AWS::IoT::BillingGroup': 'Id',
  'AWS::IoT::Job': 'CreatedAt',
  'AWS::IoT::MitigationAction': 'MitigationActionId',
  'AWS::IoT::OTAUpdate': 'CreationDate',
  'AWS::IoT::Stream': 'CreatedAt',
  'AWS::IoT::Thing': 'Id',
  'AWS::IoT::ThingGroup': 'Id',
  'AWS::IoT::ThingType': 'Id',
  'AWS::IoTTwinMaker::ComponentType': 'CreationDateTime',
  'AWS::IoTTwinMaker::Entity': 'CreationDateTime',
  'AWS::IoTTwinMaker::Scene': 'CreationDateTime',
  'AWS::IoTTwinMaker::SyncJob': 'CreationDateTime',
  'AWS::IoTTwinMaker::Workspace': 'CreationDateTime',
  'AWS::KinesisAnalyticsV2::Snapshot': 'SnapshotCreationTimestamp',
  'AWS::KinesisVideo::SignalingChannel': 'Arn',
  'AWS::KinesisVideo::Stream': 'Arn',
  'AWS::Lambda::WebFunction': 'CreatedAt',
  'AWS::Lightsail::Bucket': 'BucketArn',
  'AWS::Lightsail::Certificate': 'CertificateArn',
  'AWS::Lightsail::Container': 'ContainerArn',
  'AWS::Lightsail::Database': 'DatabaseArn',
  'AWS::Lightsail::DatabaseSnapshot': 'CreatedAt',
  'AWS::Lightsail::Disk': 'DiskArn',
  'AWS::Lightsail::DiskSnapshot': 'CreatedAt',
  'AWS::Lightsail::Distribution': 'DistributionArn',
  'AWS::Lightsail::Domain': 'CreatedAt',
  'AWS::Lightsail::Instance': 'InstanceArn',
  'AWS::Lightsail::InstanceSnapshot': 'Arn',
  'AWS::Lightsail::KeyPair': 'CreatedAt',
  'AWS::Lightsail::LoadBalancer': 'LoadBalancerArn',
  'AWS::Lightsail::LoadBalancerTlsCertificate': 'LoadBalancerTlsCertificateArn',
  'AWS::Lightsail::StaticIp': 'StaticIpArn',
  'AWS::Location::APIKey': 'CreateTime',
  'AWS::Location::GeofenceCollection': 'CreateTime',
  'AWS::Location::Map': 'CreateTime',
  'AWS::Location::RouteCalculator': 'CreateTime',
  'AWS::Location::Tracker': 'CreateTime',
  'AWS::MediaPackage::Asset': 'CreatedAt',
  'AWS::MediaPackage::Channel': 'Arn',
  'AWS::MediaPackage::OriginEndpoint': 'Arn',
  'AWS::MediaPackage::PackagingGroup': 'DomainName',
  'AWS::MediaPackageV2::Channel': 'CreatedAt',
  'AWS::MediaPackageV2::ChannelGroup': 'CreatedAt',
  'AWS::MediaPackageV2::OriginEndpoint': 'CreatedAt',
  'AWS::MediaTailor::PlaybackConfiguration': 'PlaybackEndpointPrefix',
  'AWS::MediaTailor::Program': 'CreationTime',
  'AWS::NetworkFlowMonitor::Monitor': 'CreatedAt',
  'AWS::NetworkFlowMonitor::PerformanceMonitor': 'CreatedAt',
  'AWS::NetworkMonitor::Monitor': 'CreatedAt',
  'AWS::NovaAct::WorkflowDefinition': 'CreatedAt',
  'AWS::Omics::Configuration': 'Uuid',
  'AWS::OpenSearchServerless::Index': 'Uuid',
  'AWS::OpenSearchService::Application': 'Id',
  'AWS::Personalize::Filter': 'CreationDateTime',
  'AWS::RDS::ClusterSnapshot': 'SnapshotCreateTime',
  'AWS::RDS::DBShardGroup': 'DBShardGroupResourceId',
  'AWS::RDS::DBSnapshot': 'SnapshotCreateTime',
  'AWS::RUM::AppMonitor': 'Id',
  'AWS::Redshift::Cluster': 'ClusterNamespaceArn',
  'AWS::Redshift::EventSubscription': 'SubscriptionCreationTime',
  'AWS::Redshift::Snapshot': 'SnapshotCreateTime',
  'AWS::Rekognition::Project': 'Arn',
  'AWS::S3::AccessPoint': 'Alias',
  'AWS::S3::MultiRegionAccessPoint': 'Alias',
  'AWS::S3Vectors::Index': 'CreationTime',
  'AWS::SCN::DataIntegrationFlow': 'CreatedTime',
  'AWS::SCN::Dataset': 'CreatedTime',
  'AWS::SCN::Namespace': 'CreatedTime',
  'AWS::SES::Tenant': 'Arn',
  'AWS::SageMaker::AIWorkloadConfig': 'CreationTime',
  'AWS::SageMaker::Action': 'CreationTime',
  'AWS::SageMaker::Algorithm': 'CreationTime',
  'AWS::SageMaker::Artifact': 'CreationTime',
  'AWS::SageMaker::Context': 'CreationTime',
  'AWS::SageMaker::Experiment': 'CreationTime',
  'AWS::SageMaker::FeatureGroup': 'CreationTime',
  'AWS::SageMaker::Hub': 'CreationTime',
  'AWS::SageMaker::InferenceComponent': 'CreationTime',
  'AWS::SageMaker::InferenceExperiment': 'CreationTime',
  'AWS::SageMaker::InferenceRouter': 'CreationTime',
  'AWS::SageMaker::ModelCard': 'CreationTime',
  'AWS::SageMaker::ModelPackage': 'CreationTime',
  'AWS::SageMaker::ModelPackageGroup': 'CreationTime',
  'AWS::SageMaker::ProcessingJob': 'CreationTime',
  'AWS::SageMaker::TrialComponent': 'CreationTime',
  'AWS::Scheduler::ScheduleGroup': 'CreationDate',
  'AWS::Synthetics::Canary': 'Id',
  'AWS::Synthetics::Group': 'Id',
  'AWS::Transcribe::CallAnalyticsCategory': 'CreateTime',
  'AWS::Translate::ParallelData': 'CreatedAt',
  'AWS::Translate::Terminology': 'CreatedAt',
};

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/;

/**
 * Times compare as instants: Cloud Control and an SDK provider print one time with a different
 * fraction or offset, and a record can move between the two routes.
 */
export function isSameIdentityValue(recorded: string, live: string): boolean {
  if (recorded === live) return true;
  if (!ISO_INSTANT.test(recorded) || !ISO_INSTANT.test(live)) return false;
  // `.000Z` can be a whole-second time printed with a fraction.
  const wholeSecond = [recorded, live].some((text) => !/\.\d*[1-9]/.test(text));
  const apart = Math.abs(Date.parse(recorded) - Date.parse(live));
  return wholeSecond ? apart < 1000 : apart <= 1;
}

/**
 * Check the prefix: a Cloud Control security group without VpcId can record its reusable group
 * name as the id.
 */
export const PHYSICAL_ID_IS_IDENTITY_TYPES: Readonly<Record<string, string>> = {
  'AWS::EC2::VPC': 'vpc-',
  'AWS::EC2::Subnet': 'subnet-',
  'AWS::EC2::SecurityGroup': 'sg-',
  'AWS::EC2::RouteTable': 'rtb-',
  'AWS::EC2::InternetGateway': 'igw-',
  'AWS::EC2::NatGateway': 'nat-',
  'AWS::EC2::NetworkInterface': 'eni-',
  'AWS::EC2::Instance': 'i-',
  'AWS::ElasticLoadBalancingV2::LoadBalancer': 'arn:',
  'AWS::ElasticLoadBalancingV2::TargetGroup': 'arn:',
  'AWS::ElasticLoadBalancingV2::Listener': 'arn:',
  'AWS::ElasticLoadBalancingV2::ListenerRule': 'arn:',
};

export function physicalIdIsIdentity(
  resourceType: string,
  physicalId: string,
  provisionedBy: 'sdk' | 'cc-api' | undefined
): boolean {
  const prefix = Object.hasOwn(PHYSICAL_ID_IS_IDENTITY_TYPES, resourceType)
    ? PHYSICAL_ID_IS_IDENTITY_TYPES[resourceType]
    : undefined;
  if (prefix !== undefined) return physicalId.startsWith(prefix);
  return provisionedBy === 'sdk' && sdkPhysicalIdIsMinted(resourceType, physicalId);
}

/** Drop the fraction: create and describe responses may differ in precision. */
export function identityTimestamp(value: Date | undefined | null): string | undefined {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) return undefined;
  return isoTimestampAttribute(new Date(Math.floor(value.getTime() / 1000) * 1000));
}

export function isRecordedIdentityAttribute(resourceType: string, key: string): boolean {
  return (
    Object.hasOwn(DELETE_IDENTITY_ATTRIBUTES, resourceType) &&
    DELETE_IDENTITY_ATTRIBUTES[resourceType] === key
  );
}

export function keepRecordedIdentity(
  resourceType: string,
  previous: Readonly<Record<string, unknown>> | undefined,
  next: Record<string, unknown>,
  onDiffering?: (attribute: string) => void
): Record<string, unknown> {
  if (!Object.hasOwn(DELETE_IDENTITY_ATTRIBUTES, resourceType)) return next;
  const key = DELETE_IDENTITY_ATTRIBUTES[resourceType]!;
  const held = previous !== undefined && Object.hasOwn(previous, key) ? previous[key] : undefined;
  const recorded = identityText(held);
  if (!isUsableIdentityValue(recorded) || next[key] === held) return next;
  const found = identityText(next[key]) ?? next[key];
  if (
    Object.hasOwn(next, key) &&
    found !== undefined &&
    !(typeof found === 'string' && isSameIdentityValue(recorded, found))
  ) {
    onDiffering?.(key);
  }
  return { ...next, [key]: held };
}

export function attributesAfterUpdate(
  resourceType: string,
  previous: Record<string, unknown> | undefined,
  result: { attributes?: Record<string, unknown> | undefined; wasReplaced?: boolean | undefined },
  onDiffering?: (attribute: string) => void
): Record<string, unknown> | undefined {
  if (result.wasReplaced) return result.attributes;
  const next = result.attributes ?? previous;
  return next === undefined
    ? undefined
    : keepRecordedIdentity(resourceType, previous, next, onDiffering);
}

export function withoutDeadIdentity(
  resourceType: string,
  attributes: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  if (attributes === undefined || !Object.hasOwn(DELETE_IDENTITY_ATTRIBUTES, resourceType)) {
    return attributes;
  }
  const key = DELETE_IDENTITY_ATTRIBUTES[resourceType]!;
  if (!Object.hasOwn(attributes, key)) return attributes;
  const { [key]: _dead, ...rest } = attributes;
  return rest;
}

export function newCopyDeleteAttributes(
  resourceType: string,
  current: Record<string, unknown> | undefined,
  oldDeletedBeforeCreate: boolean | undefined,
  previous: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  if (oldDeletedBeforeCreate !== true || !Object.hasOwn(DELETE_IDENTITY_ATTRIBUTES, resourceType)) {
    return current;
  }
  const key = DELETE_IDENTITY_ATTRIBUTES[resourceType]!;
  return current?.[key] !== undefined && current[key] === previous?.[key]
    ? withoutDeadIdentity(resourceType, current)
    : current;
}

/** Cloud Control returns some creation times as a number. */
export function identityText(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return typeof value === 'string' ? value : undefined;
}

export function isUsableIdentityValue(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value !== '' &&
    !mentionsMask(value) &&
    !holdsSecretDerivedEntry(value)
  );
}

export function replaceDeadIdentity(
  resourceType: string,
  attributes: Record<string, unknown> | undefined,
  previous: Record<string, unknown> | undefined,
  madeIdentity: string | undefined
): Record<string, unknown> | undefined {
  const dropped = newCopyDeleteAttributes(resourceType, attributes, true, previous);
  if (dropped === attributes || madeIdentity === undefined || madeIdentity === '') return dropped;
  // The token a create journals equals the attribute only for these.
  if (!Object.hasOwn(SURVIVOR_IDENTITY_ATTRIBUTES, resourceType)) return dropped;
  return { ...dropped, [DELETE_IDENTITY_ATTRIBUTES[resourceType]!]: madeIdentity };
}

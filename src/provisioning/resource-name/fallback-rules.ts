import { coerceCfnBoolean } from '../config-shape.js';
import type { ResourceNameOptions } from './generate.js';

export interface GeneratedNameRule {
  nameProperty: string;
  options: ResourceNameOptions;
  prefix?: string;
  /** `options.maxLength` bounds the whole name, the `--<zone id>--x-s3` suffix included. */
  zoneSuffix?: true;
  refusedPrefix?: string | readonly string[];
  nestedIn?: string;
  /** A top-level property that names the resource when the nested one is absent. */
  topLevelName?: string;
  reservedLength?: (properties: Record<string, unknown>) => number;
  nameSuffix?: (properties: Record<string, unknown>) => string;
  separator?: '_';
  /**
   * A stack without an instance id keeps each route's legacy names; a stack with one always uses
   * the rule.
   */
  legacy?: {
    sdk?: 'logicalId';
    cloudControl?: 'none' | ResourceNameOptions;
  };
  /**
   * Keeps the type out of orphan adoption: it is not checked against `ADOPTION_REFUSED_TYPES`'
   * three tests.
   */
  notAdopted?: true;
}

function fifoSuffix(property: string): (properties: Record<string, unknown>) => string {
  return (properties) => (coerceCfnBoolean(properties[property]) === true ? '.fifo' : '');
}

export const FALLBACK_NAME_RULES: Record<string, GeneratedNameRule> = {
  'AWS::S3::Bucket': {
    nameProperty: 'BucketName',
    options: { maxLength: 63, lowercase: true, allowedPattern: /[^a-z0-9.-]/g },
  },
  'AWS::SQS::Queue': {
    nameProperty: 'QueueName',
    options: { maxLength: 80 },
    nameSuffix: fifoSuffix('FifoQueue'),
  },
  'AWS::SNS::Topic': {
    nameProperty: 'TopicName',
    options: { maxLength: 256 },
    nameSuffix: fifoSuffix('FifoTopic'),
  },
  'AWS::Lambda::Function': { nameProperty: 'FunctionName', options: { maxLength: 64 } },
  'AWS::Lambda::LayerVersion': { nameProperty: 'LayerName', options: { maxLength: 64 } },
  // CapacityProvider: a create without a name fails though the schema leaves it optional; the name
  // limit is 64, not the schema's 140 (ARN form).
  'AWS::Lambda::CapacityProvider': {
    nameProperty: 'CapacityProviderName',
    options: { maxLength: 64 },
  },
  'AWS::CloudWatch::MetricStream': {
    nameProperty: 'Name',
    options: { maxLength: 255 },
    notAdopted: true,
  },
  // These handlers fail without a name, which CloudFormation builds from the logical id.
  'AWS::IoT::CustomMetric': {
    nameProperty: 'MetricName',
    options: { maxLength: 128 },
    notAdopted: true,
  },
  'AWS::IoT::Dimension': {
    nameProperty: 'Name',
    options: { maxLength: 128 },
    notAdopted: true,
  },
  'AWS::IoT::MitigationAction': {
    nameProperty: 'ActionName',
    options: { maxLength: 128 },
    notAdopted: true,
  },
  'AWS::IoT::ScheduledAudit': {
    nameProperty: 'ScheduledAuditName',
    options: { maxLength: 128 },
    notAdopted: true,
  },
  'AWS::IoT::SecurityProfile': {
    nameProperty: 'SecurityProfileName',
    options: { maxLength: 128 },
    notAdopted: true,
  },
  'AWS::ECS::Daemon': {
    nameProperty: 'DaemonName',
    options: { maxLength: 255 },
    notAdopted: true,
  },

  'AWS::IAM::Role': { nameProperty: 'RoleName', options: { maxLength: 64 } },
  'AWS::IAM::Policy': { nameProperty: 'PolicyName', options: { maxLength: 64 } },
  'AWS::IAM::ManagedPolicy': {
    nameProperty: 'ManagedPolicyName',
    options: { maxLength: 128 },
  },
  'AWS::IAM::User': { nameProperty: 'UserName', options: { maxLength: 64 } },
  'AWS::IAM::Group': { nameProperty: 'GroupName', options: { maxLength: 128 } },
  'AWS::IAM::InstanceProfile': {
    nameProperty: 'InstanceProfileName',
    options: { maxLength: 128 },
  },
  'AWS::DynamoDB::Table': { nameProperty: 'TableName', options: { maxLength: 255 } },
  'AWS::ECR::Repository': {
    nameProperty: 'RepositoryName',
    options: { maxLength: 256, lowercase: true },
  },
  'AWS::ECS::Cluster': { nameProperty: 'ClusterName', options: { maxLength: 255 } },
  'AWS::ECS::Service': { nameProperty: 'ServiceName', options: { maxLength: 255 } },
  // `/cdkd/` + 506 = 512.
  'AWS::Logs::LogGroup': {
    nameProperty: 'LogGroupName',
    options: { maxLength: 506, allowedPattern: /[^a-zA-Z0-9-/_]/g },
    prefix: '/cdkd/',
    legacy: { cloudControl: { maxLength: 512 } },
  },
  'AWS::CloudWatch::Alarm': { nameProperty: 'AlarmName', options: { maxLength: 255 } },
  'AWS::Events::Rule': { nameProperty: 'Name', options: { maxLength: 64 } },
  'AWS::Lightsail::Alarm': { nameProperty: 'AlarmName', options: { maxLength: 255 } },
  'AWS::Kinesis::Stream': { nameProperty: 'Name', options: { maxLength: 128 } },
  'AWS::StepFunctions::StateMachine': {
    nameProperty: 'StateMachineName',
    options: { maxLength: 80 },
  },
  'AWS::SecretsManager::Secret': {
    nameProperty: 'Name',
    options: { maxLength: 512, allowedPattern: /[^a-zA-Z0-9-/_]/g },
  },
  // No leading `/`: CDK builds the ARN as `parameter/` + Ref. Changing these options breaks
  // `ssm-slashed-name-heal.ts` for existing names.
  'AWS::SSM::Parameter': {
    nameProperty: 'Name',
    options: { maxLength: 1023, allowedPattern: /[^a-zA-Z0-9-/_]/g },
  },
  'AWS::Cognito::UserPool': { nameProperty: 'UserPoolName', options: { maxLength: 128 } },
  'AWS::ElastiCache::SubnetGroup': {
    nameProperty: 'CacheSubnetGroupName',
    options: { maxLength: 255, lowercase: true },
  },
  'AWS::ElastiCache::CacheCluster': {
    nameProperty: 'ClusterName',
    options: { maxLength: 40, lowercase: true },
  },
  'AWS::RDS::DBSubnetGroup': {
    nameProperty: 'DBSubnetGroupName',
    options: { maxLength: 255, lowercase: true },
  },
  'AWS::RDS::DBCluster': {
    nameProperty: 'DBClusterIdentifier',
    options: { maxLength: 63, lowercase: true },
    reservedLength: (properties) =>
      properties['WithExpressConfiguration'] === true ||
      properties['WithExpressConfiguration'] === 'true'
        ? '-instance-1'.length
        : 0,
  },
  'AWS::RDS::DBInstance': {
    nameProperty: 'DBInstanceIdentifier',
    options: { maxLength: 63, lowercase: true },
  },
  'AWS::DocDB::DBSubnetGroup': {
    nameProperty: 'DBSubnetGroupName',
    options: { maxLength: 255, lowercase: true },
  },
  'AWS::DocDB::DBCluster': {
    nameProperty: 'DBClusterIdentifier',
    options: { maxLength: 63, lowercase: true },
  },
  'AWS::DocDB::DBInstance': {
    nameProperty: 'DBInstanceIdentifier',
    options: { maxLength: 63, lowercase: true },
  },
  'AWS::Neptune::DBSubnetGroup': {
    nameProperty: 'DBSubnetGroupName',
    options: { maxLength: 255, lowercase: true },
  },
  'AWS::Neptune::DBCluster': {
    nameProperty: 'DBClusterIdentifier',
    options: { maxLength: 63, lowercase: true },
  },
  'AWS::Neptune::DBInstance': {
    nameProperty: 'DBInstanceIdentifier',
    options: { maxLength: 63, lowercase: true },
  },
  'AWS::ElasticLoadBalancingV2::LoadBalancer': {
    nameProperty: 'Name',
    options: { maxLength: 32 },
  },
  'AWS::ElasticLoadBalancingV2::TargetGroup': {
    nameProperty: 'Name',
    options: { maxLength: 32 },
  },
  'AWS::WAFv2::WebACL': { nameProperty: 'Name', options: { maxLength: 128 } },
  'AWS::CodeBuild::Project': {
    nameProperty: 'Name',
    options: { maxLength: 150 },
    legacy: { sdk: 'logicalId' },
  },
  'AWS::S3Express::DirectoryBucket': {
    nameProperty: 'BucketName',
    options: { maxLength: 63, lowercase: true },
    zoneSuffix: true,
  },
  'AWS::CodeCommit::Repository': { nameProperty: 'RepositoryName', options: { maxLength: 100 } },
  'AWS::RDS::DBProxy': { nameProperty: 'DBProxyName', options: { maxLength: 64 } },
  'AWS::RDS::DBProxyEndpoint': {
    nameProperty: 'DBProxyEndpointName',
    options: { maxLength: 64 },
  },
  'AWS::S3Vectors::VectorBucket': {
    nameProperty: 'VectorBucketName',
    options: { maxLength: 63, lowercase: true },
    legacy: { cloudControl: 'none' },
    notAdopted: true,
  },
  'AWS::ServiceDiscovery::Service': {
    nameProperty: 'Name',
    options: { maxLength: 63 },
    legacy: { cloudControl: 'none' },
    notAdopted: true,
  },
  'AWS::Events::Archive': {
    nameProperty: 'ArchiveName',
    options: { maxLength: 48 },
    legacy: { cloudControl: 'none' },
    notAdopted: true,
  },
  'AWS::SSM::Document': {
    nameProperty: 'Name',
    options: { maxLength: 128 },
    refusedPrefix: ['aws-', 'amazon', 'amzn'],
    legacy: { cloudControl: 'none' },
    notAdopted: true,
  },
  // Cloud Control's handler picks a new random name on each invocation, so VPC Lattice refuses the
  // re-invoked create under the same client token.
  'AWS::VpcLattice::TargetGroup': {
    nameProperty: 'Name',
    options: { maxLength: 128, lowercase: true },
    refusedPrefix: 'tg-',
    notAdopted: true,
  },
  'AWS::VpcLattice::Service': {
    nameProperty: 'Name',
    options: { maxLength: 40, lowercase: true },
    refusedPrefix: 'svc-',
    notAdopted: true,
  },
  // Cloud Control's handler names for these types can start with a digit, which the services
  // refuse; cdkd's names start with a letter.
  'AWS::DAX::ParameterGroup': {
    nameProperty: 'ParameterGroupName',
    options: { maxLength: 255, lowercase: true },
    notAdopted: true,
  },
  'AWS::DAX::SubnetGroup': {
    nameProperty: 'SubnetGroupName',
    options: { maxLength: 255, lowercase: true },
    notAdopted: true,
  },
  'AWS::DAX::Cluster': {
    nameProperty: 'ClusterName',
    options: { maxLength: 20, lowercase: true },
    notAdopted: true,
  },
  'AWS::DocDB::DBClusterParameterGroup': {
    nameProperty: 'Name',
    options: { maxLength: 255, lowercase: true },
    notAdopted: true,
  },
  'AWS::DocDB::EventSubscription': {
    nameProperty: 'SubscriptionName',
    options: { maxLength: 255, lowercase: true },
    notAdopted: true,
  },
  'AWS::DMS::EventSubscription': {
    nameProperty: 'SubscriptionName',
    options: { maxLength: 255 },
    notAdopted: true,
  },
  'AWS::DMS::Endpoint': {
    nameProperty: 'EndpointIdentifier',
    options: { maxLength: 255, lowercase: true },
    notAdopted: true,
  },
  'AWS::DMS::Certificate': {
    nameProperty: 'CertificateIdentifier',
    options: { maxLength: 255, lowercase: true },
    notAdopted: true,
  },
  'AWS::DMS::ReplicationSubnetGroup': {
    nameProperty: 'ReplicationSubnetGroupIdentifier',
    options: { maxLength: 255, lowercase: true },
    notAdopted: true,
  },
  'AWS::DMS::ReplicationInstance': {
    nameProperty: 'ReplicationInstanceIdentifier',
    options: { maxLength: 63, lowercase: true },
    notAdopted: true,
  },
  'AWS::DMS::ReplicationTask': {
    nameProperty: 'ReplicationTaskIdentifier',
    options: { maxLength: 255, lowercase: true },
    notAdopted: true,
  },
  'AWS::ElastiCache::ReplicationGroup': {
    nameProperty: 'ReplicationGroupId',
    options: { maxLength: 40, lowercase: true },
    notAdopted: true,
  },
  'AWS::Redshift::Cluster': {
    nameProperty: 'ClusterIdentifier',
    options: { maxLength: 63, lowercase: true },
    notAdopted: true,
  },
  'AWS::OpenSearchService::Domain': {
    nameProperty: 'DomainName',
    options: { maxLength: 28, lowercase: true },
    notAdopted: true,
  },
  'AWS::Elasticsearch::Domain': {
    nameProperty: 'DomainName',
    options: { maxLength: 28, lowercase: true },
    notAdopted: true,
  },
  'AWS::RDS::DBShardGroup': {
    nameProperty: 'DBShardGroupIdentifier',
    options: { maxLength: 63, lowercase: true },
    notAdopted: true,
  },
  'AWS::NeptuneGraph::Graph': {
    nameProperty: 'GraphName',
    options: { maxLength: 63, lowercase: true },
    notAdopted: true,
  },
  // The service refuses a leading digit, though the schema has no pattern to say so.
  'AWS::AccessAnalyzer::Analyzer': {
    nameProperty: 'AnalyzerName',
    options: { maxLength: 255 },
    notAdopted: true,
  },
  'AWS::RDS::Integration': {
    nameProperty: 'IntegrationName',
    options: { maxLength: 63, lowercase: true },
    notAdopted: true,
  },
  'AWS::Redshift::Integration': {
    nameProperty: 'IntegrationName',
    options: { maxLength: 63, lowercase: true },
    notAdopted: true,
  },
  'AWS::DMS::DataMigration': {
    nameProperty: 'DataMigrationName',
    options: { maxLength: 255 },
    notAdopted: true,
  },
  'AWS::ODB::CloudAutonomousVmCluster': {
    nameProperty: 'DisplayName',
    options: { maxLength: 255 },
    notAdopted: true,
  },
  'AWS::ODB::CloudExadataInfrastructure': {
    nameProperty: 'DisplayName',
    options: { maxLength: 255 },
    notAdopted: true,
  },
  'AWS::ODB::CloudVmCluster': {
    nameProperty: 'DisplayName',
    options: { maxLength: 255 },
    notAdopted: true,
  },
  'AWS::ODB::OdbNetwork': {
    nameProperty: 'DisplayName',
    options: { maxLength: 255 },
    notAdopted: true,
  },
  'AWS::PCS::Cluster': {
    nameProperty: 'Name',
    options: { maxLength: 40 },
    notAdopted: true,
  },
  'AWS::PCS::ComputeNodeGroup': {
    nameProperty: 'Name',
    options: { maxLength: 25 },
    notAdopted: true,
  },
  'AWS::PCS::Queue': {
    nameProperty: 'Name',
    options: { maxLength: 25 },
    notAdopted: true,
  },
  'AWS::Timestream::InfluxDBInstance': {
    nameProperty: 'Name',
    options: { maxLength: 40, lowercase: true },
    notAdopted: true,
  },
  'AWS::Timestream::InfluxDBCluster': {
    nameProperty: 'Name',
    options: { maxLength: 40, lowercase: true },
    notAdopted: true,
  },
  'AWS::Backup::ReportPlan': {
    nameProperty: 'ReportPlanName',
    options: { maxLength: 256 },
    separator: '_',
    notAdopted: true,
  },
  'AWS::Backup::Framework': {
    nameProperty: 'FrameworkName',
    options: { maxLength: 256 },
    separator: '_',
    notAdopted: true,
  },
  'AWS::ObservabilityAdmin::TelemetryPipelines': {
    nameProperty: 'Name',
    options: { maxLength: 28, lowercase: true },
    notAdopted: true,
  },
  'AWS::OpenSearchServerless::SecurityConfig': {
    nameProperty: 'Name',
    options: { maxLength: 32, lowercase: true },
    notAdopted: true,
  },
  'AWS::Scheduler::Schedule': {
    nameProperty: 'Name',
    options: { maxLength: 64 },
    legacy: { cloudControl: 'none' },
  },
  'AWS::AutoScaling::AutoScalingGroup': {
    nameProperty: 'AutoScalingGroupName',
    options: { maxLength: 255 },
    legacy: { cloudControl: 'none' },
  },
  'AWS::DynamoDB::GlobalTable': {
    nameProperty: 'TableName',
    options: { maxLength: 255 },
    legacy: { cloudControl: 'none' },
  },
  'AWS::ECS::TaskDefinition': {
    nameProperty: 'Family',
    options: { maxLength: 255 },
    legacy: { cloudControl: 'none' },
    notAdopted: true,
  },
  'AWS::Lambda::NetworkConnector': {
    nameProperty: 'Name',
    options: { maxLength: 64 },
    legacy: { cloudControl: 'none' },
    notAdopted: true,
  },
  'AWS::Pipes::Pipe': {
    nameProperty: 'Name',
    options: { maxLength: 64 },
    legacy: { cloudControl: 'none' },
    notAdopted: true,
  },
  'AWS::EC2::SecurityGroup': {
    nameProperty: 'GroupName',
    options: { maxLength: 255 },
    refusedPrefix: 'sg-',
    legacy: { sdk: 'logicalId', cloudControl: 'none' },
    notAdopted: true,
  },
  'AWS::CloudTrail::Trail': {
    nameProperty: 'TrailName',
    options: { maxLength: 128 },
    legacy: { sdk: 'logicalId', cloudControl: 'none' },
    notAdopted: true,
  },
  'AWS::Glue::Job': {
    nameProperty: 'Name',
    options: { maxLength: 255 },
    legacy: { sdk: 'logicalId', cloudControl: 'none' },
    notAdopted: true,
  },
  'AWS::Glue::Crawler': {
    nameProperty: 'Name',
    options: { maxLength: 255 },
    legacy: { sdk: 'logicalId', cloudControl: 'none' },
    notAdopted: true,
  },
  'AWS::Budgets::Budget': {
    nameProperty: 'BudgetName',
    nestedIn: 'Budget',
    options: { maxLength: 100, allowedPattern: /[^a-zA-Z0-9\-_.]/g },
    notAdopted: true,
  },
  'AWS::Glue::Connection': {
    nameProperty: 'Name',
    nestedIn: 'ConnectionInput',
    options: { maxLength: 255 },
    legacy: { sdk: 'logicalId', cloudControl: 'none' },
    notAdopted: true,
  },
  // Glue stores database and table names in lower case.
  'AWS::Glue::Database': {
    nameProperty: 'Name',
    nestedIn: 'DatabaseInput',
    topLevelName: 'DatabaseName',
    options: { maxLength: 255, lowercase: true },
    legacy: { cloudControl: 'none' },
    notAdopted: true,
  },
  'AWS::Glue::Table': {
    nameProperty: 'Name',
    nestedIn: 'TableInput',
    topLevelName: 'Name',
    options: { maxLength: 255, lowercase: true },
    legacy: { cloudControl: 'none' },
    notAdopted: true,
  },
  'AWS::Glue::Trigger': {
    nameProperty: 'Name',
    options: { maxLength: 255 },
    legacy: { sdk: 'logicalId', cloudControl: 'none' },
    notAdopted: true,
  },
  'AWS::Glue::Workflow': {
    nameProperty: 'Name',
    options: { maxLength: 255 },
    legacy: { cloudControl: 'none' },
    notAdopted: true,
  },
  'AWS::ApiGateway::Stage': {
    nameProperty: 'StageName',
    options: { maxLength: 128 },
    legacy: { cloudControl: 'none' },
    notAdopted: true,
  },
  'AWS::KinesisFirehose::DeliveryStream': {
    nameProperty: 'DeliveryStreamName',
    options: { maxLength: 64 },
    legacy: { sdk: 'logicalId', cloudControl: 'none' },
    notAdopted: true,
  },
};

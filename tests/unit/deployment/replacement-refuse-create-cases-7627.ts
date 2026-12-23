import type { ResourceProvider } from '../../../src/types/resource.js';
import { KinesisStreamProvider } from '../../../src/provisioning/providers/kinesis-provider.js';
import { IAMRoleProvider } from '../../../src/provisioning/providers/iam-role-provider.js';
import { IAMPolicyProvider } from '../../../src/provisioning/providers/iam-policy-provider.js';
import { IAMManagedPolicyProvider } from '../../../src/provisioning/providers/iam-managed-policy-provider.js';
import { IAMAccessKeyProvider } from '../../../src/provisioning/providers/iam-access-key-provider.js';
import { IAMInstanceProfileProvider } from '../../../src/provisioning/providers/iam-instance-profile-provider.js';
import { IAMUserGroupProvider } from '../../../src/provisioning/providers/iam-user-group-provider.js';
import { SNSTopicProvider } from '../../../src/provisioning/providers/sns-topic-provider.js';
import { SNSSubscriptionProvider } from '../../../src/provisioning/providers/sns-subscription-provider.js';
import { SNSTopicPolicyProvider } from '../../../src/provisioning/providers/sns-topic-policy-provider.js';
import { SQSQueueProvider } from '../../../src/provisioning/providers/sqs-queue-provider.js';
import { LambdaFunctionProvider } from '../../../src/provisioning/providers/lambda-function-provider.js';
import { LambdaEventSourceMappingProvider } from '../../../src/provisioning/providers/lambda-eventsource-provider.js';
import { LambdaPermissionProvider } from '../../../src/provisioning/providers/lambda-permission-provider.js';
import { LambdaUrlProvider } from '../../../src/provisioning/providers/lambda-url-provider.js';
import { LambdaLayerVersionProvider } from '../../../src/provisioning/providers/lambda-layer-provider.js';
import { LambdaEventInvokeConfigProvider } from '../../../src/provisioning/providers/lambda-event-invoke-config-provider.js';
import { LambdaMicrovmImageProvider } from '../../../src/provisioning/providers/lambda-microvm-image-provider.js';
import { LambdaNetworkConnectorProvider } from '../../../src/provisioning/providers/lambda-network-connector-provider.js';
import { LambdaWebFunctionEndpointProvider } from '../../../src/provisioning/providers/lambda-web-function-endpoint-provider.js';
import { LambdaWebFunctionRevisionProvider } from '../../../src/provisioning/providers/lambda-web-function-revision-provider.js';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { EC2TransitGatewayMeteringPolicyProvider } from '../../../src/provisioning/providers/ec2-transit-gateway-metering-policy-provider.js';
import { EC2VPCEndpointProvider } from '../../../src/provisioning/providers/ec2-vpc-endpoint-provider.js';
import { EC2VPNGatewayRoutePropagationProvider } from '../../../src/provisioning/providers/ec2-vpn-gateway-route-propagation-provider.js';
import { ELBv2Provider } from '../../../src/provisioning/providers/elbv2-provider.js';
import { ELBv2ListenerCertificateProvider } from '../../../src/provisioning/providers/elbv2-listener-certificate-provider.js';
import { ASGProvider } from '../../../src/provisioning/providers/asg-provider.js';
import { ECSProvider } from '../../../src/provisioning/providers/ecs-provider.js';
import { ECRProvider } from '../../../src/provisioning/providers/ecr-provider.js';
import { EFSProvider } from '../../../src/provisioning/providers/efs-provider.js';
import { FSxFileSystemProvider } from '../../../src/provisioning/providers/fsx-filesystem-provider.js';
import { DLMLifecyclePolicyProvider } from '../../../src/provisioning/providers/dlm-lifecycle-policy-provider.js';
import { DocDBProvider } from '../../../src/provisioning/providers/docdb-provider.js';
import { DocDBSubnetGroupProvider } from '../../../src/provisioning/providers/docdb-subnet-group-provider.js';
import { DynamoDBGlobalTableProvider } from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';
import { DynamoDBTableProvider } from '../../../src/provisioning/providers/dynamodb-table-provider.js';
import { ElastiCacheProvider } from '../../../src/provisioning/providers/elasticache-provider.js';
import { FirehoseProvider } from '../../../src/provisioning/providers/firehose-provider.js';
import { GlueConnectionProvider } from '../../../src/provisioning/providers/glue-provider.js';
import { GlueCrawlerProvider } from '../../../src/provisioning/providers/glue-provider.js';
import { GlueJobProvider } from '../../../src/provisioning/providers/glue-provider.js';
import { GlueProvider } from '../../../src/provisioning/providers/glue-provider.js';
import { GlueSecurityConfigurationProvider } from '../../../src/provisioning/providers/glue-provider.js';
import { GlueTriggerProvider } from '../../../src/provisioning/providers/glue-provider.js';
import { GlueWorkflowProvider } from '../../../src/provisioning/providers/glue-provider.js';
import { KMSProvider } from '../../../src/provisioning/providers/kms-provider.js';
import { KinesisStreamConsumerProvider } from '../../../src/provisioning/providers/kinesis-streamconsumer-provider.js';
import { LogsDeliveryDestinationProvider } from '../../../src/provisioning/providers/logs-delivery-destination-provider.js';
import { LogsDeliveryProvider } from '../../../src/provisioning/providers/logs-delivery-provider.js';
import { LogsDeliverySourceProvider } from '../../../src/provisioning/providers/logs-delivery-source-provider.js';
import { LogsLogGroupProvider } from '../../../src/provisioning/providers/logs-loggroup-provider.js';
import { NeptuneProvider } from '../../../src/provisioning/providers/neptune-provider.js';
import { RDSDBProxyEndpointProvider } from '../../../src/provisioning/providers/rds-dbproxy-endpoint-provider.js';
import { RDSDBProxyProvider } from '../../../src/provisioning/providers/rds-dbproxy-provider.js';
import { RDSDBProxyTargetGroupProvider } from '../../../src/provisioning/providers/rds-dbproxy-targetgroup-provider.js';
import { RDSProvider } from '../../../src/provisioning/providers/rds-provider.js';
import { S3BucketPolicyProvider } from '../../../src/provisioning/providers/s3-bucket-policy-provider.js';
import { S3BucketProvider } from '../../../src/provisioning/providers/s3-bucket-provider.js';
import { S3DirectoryBucketProvider } from '../../../src/provisioning/providers/s3-directory-bucket-provider.js';
import { S3TablesProvider } from '../../../src/provisioning/providers/s3-tables-provider.js';
import { S3VectorsProvider } from '../../../src/provisioning/providers/s3-vectors-provider.js';
import { SSMParameterProvider } from '../../../src/provisioning/providers/ssm-parameter-provider.js';
import { SecretsManagerSecretProvider } from '../../../src/provisioning/providers/secretsmanager-secret-provider.js';
import { ACMCertificateProvider } from '../../../src/provisioning/providers/acm-certificate-provider.js';
import { AgentCoreEvaluatorProvider } from '../../../src/provisioning/providers/agentcore-evaluator-provider.js';
import { AgentCoreRuntimeProvider } from '../../../src/provisioning/providers/agentcore-runtime-provider.js';
import { ApiGatewayProvider } from '../../../src/provisioning/providers/apigateway-provider.js';
import { ApiGatewayV2Provider } from '../../../src/provisioning/providers/apigatewayv2-provider.js';
import { AppConfigEnvironmentProvider } from '../../../src/provisioning/providers/appconfig-environment-provider.js';
import { AppSyncProvider } from '../../../src/provisioning/providers/appsync-provider.js';
import { BudgetsBudgetProvider } from '../../../src/provisioning/providers/budgets-budget-provider.js';
import { CloudFrontDistributionProvider } from '../../../src/provisioning/providers/cloudfront-distribution-provider.js';
import { CloudFrontOACProvider } from '../../../src/provisioning/providers/cloudfront-oac-provider.js';
import { CloudFrontOAIProvider } from '../../../src/provisioning/providers/cloudfront-oai-provider.js';
import { CloudTrailProvider } from '../../../src/provisioning/providers/cloudtrail-provider.js';
import { CloudWatchAlarmProvider } from '../../../src/provisioning/providers/cloudwatch-alarm-provider.js';
import { CloudWatchAnomalyDetectorProvider } from '../../../src/provisioning/providers/cloudwatch-anomaly-detector-provider.js';
import { CodeBuildProvider } from '../../../src/provisioning/providers/codebuild-provider.js';
import { CodeCommitRepositoryProvider } from '../../../src/provisioning/providers/codecommit-repository-provider.js';
import { CognitoUserPoolProvider } from '../../../src/provisioning/providers/cognito-provider.js';
import { ConnectInstanceProvider } from '../../../src/provisioning/providers/connect-instance-provider.js';
import { EMRClusterProvider } from '../../../src/provisioning/providers/emr-cluster-provider.js';
import { EMRInstanceFleetConfigProvider } from '../../../src/provisioning/providers/emr-instance-fleet-config-provider.js';
import { EMRInstanceGroupConfigProvider } from '../../../src/provisioning/providers/emr-instance-group-config-provider.js';
import { EventBridgeArchiveProvider } from '../../../src/provisioning/providers/eventbridge-archive-provider.js';
import { EventBridgeBusProvider } from '../../../src/provisioning/providers/eventbridge-bus-provider.js';
import { EventBridgeRuleProvider } from '../../../src/provisioning/providers/eventbridge-rule-provider.js';
import { FraudDetectorDetectorProvider } from '../../../src/provisioning/providers/frauddetector-detector-provider.js';
import { GameLiftGameServerGroupProvider } from '../../../src/provisioning/providers/gamelift-game-server-group-provider.js';
import { LightsailAlarmProvider } from '../../../src/provisioning/providers/lightsail-alarm-provider.js';
import { PipesPipeProvider } from '../../../src/provisioning/providers/pipes-provider.js';
import { Route53Provider } from '../../../src/provisioning/providers/route53-provider.js';
import { ServiceDiscoveryProvider } from '../../../src/provisioning/providers/servicediscovery-provider.js';
import { StepFunctionsProvider } from '../../../src/provisioning/providers/stepfunctions-provider.js';
import { WAFv2WebACLProvider } from '../../../src/provisioning/providers/wafv2-provider.js';
import { SQSQueuePolicyProvider } from '../../../src/provisioning/providers/sqs-queue-policy-provider.js';
import { CustomResourceProvider } from '../../../src/provisioning/providers/custom-resource-provider.js';

/** A template the provider's `create()` refuses before its first AWS call. */
export interface RefuseCreateCase {
  resourceType: string;
  provider: () => ResourceProvider;
  /** Which refusal the template trips. */
  why: string;
  refused: Record<string, unknown>;
  says: RegExp;
  physicalId?: string;
  recordProps?: Record<string, unknown>;
  /**
   * The resolved-secret bag the arm binds for the replacement (default: an
   * empty Map). A refusal that reads it (a custom resource's
   * `refuseResolvedSecret`) needs it carried through every arm.
   */
  secrets?: Map<string, string>;
}

/** A property that resolved to a secret's plaintext, and the bag naming it. */
const CUSTOM_SECRET = 'p1aintext-secret-value';
const CUSTOM_SECRETS = new Map<string, string>([[CUSTOM_SECRET, '{{resolve:ssm:/app/pw}}']]);

/** A malformed `Tags` entry: a tag without a Key (go-to-k/cdkd#3994). */
const BAD_TAGS = [{ Value: 'v' }];
const TAGS_SAY = /is not a list of tags with a non-empty string Key/;

export const REFUSE_CREATE_CASES: RefuseCreateCase[] = [
  {
    resourceType: 'AWS::Kinesis::Stream',
    provider: () => new KinesisStreamProvider(),
    why: 'PROVISIONED without ShardCount',
    refused: { Name: 'mystream' },
    says: /declares a PROVISIONED stream without ShardCount/,
  },
  {
    resourceType: 'AWS::Kinesis::Stream',
    provider: () => new KinesisStreamProvider(),
    why: 'malformed Tags',
    refused: { Name: 'mystream', ShardCount: 1, Tags: BAD_TAGS },
    says: TAGS_SAY,
  },
  {
    resourceType: 'AWS::Kinesis::Stream',
    provider: () => new KinesisStreamProvider(),
    why: 'a StreamModeDetails that is no object',
    refused: { Name: 'mystream', ShardCount: 1, StreamModeDetails: 'ON_DEMAND' },
    says: /StreamModeDetails must be an object/,
  },
  {
    resourceType: 'AWS::IAM::Role',
    provider: () => new IAMRoleProvider(),
    why: 'no AssumeRolePolicyDocument',
    refused: { RoleName: 'r' },
    says: /AssumeRolePolicyDocument is required/,
  },
  {
    resourceType: 'AWS::IAM::Role',
    provider: () => new IAMRoleProvider(),
    why: 'malformed Tags',
    refused: { AssumeRolePolicyDocument: { Version: '2012-10-17' }, Tags: BAD_TAGS },
    says: TAGS_SAY,
  },
  {
    resourceType: 'AWS::IAM::Policy',
    provider: () => new IAMPolicyProvider(),
    why: 'a Roles that is no list',
    refused: { PolicyName: 'p', PolicyDocument: { Version: '2012-10-17' }, Roles: 'r' },
    says: /Roles of IAM policy Res is not a list of IAM names/,
  },
  {
    resourceType: 'AWS::IAM::ManagedPolicy',
    provider: () => new IAMManagedPolicyProvider(),
    why: 'no PolicyDocument',
    refused: { ManagedPolicyName: 'p' },
    says: /PolicyDocument is required for IAM managed policy/,
  },
  {
    resourceType: 'AWS::IAM::AccessKey',
    provider: () => new IAMAccessKeyProvider(),
    why: 'no UserName',
    refused: {},
    says: /AccessKey Res requires UserName/,
  },
  {
    resourceType: 'AWS::IAM::InstanceProfile',
    provider: () => new IAMInstanceProfileProvider(),
    why: 'a Roles that is no list',
    refused: { Roles: 'r' },
    says: /Roles of IAM instance profile Res is not a list of IAM role names/,
  },
  {
    resourceType: 'AWS::IAM::User',
    provider: () => new IAMUserGroupProvider(),
    why: 'a Groups that is no list',
    refused: { Groups: 'g' },
    says: /Groups of IAM user Res is not a list of IAM group names/,
  },
  {
    resourceType: 'AWS::IAM::UserToGroupAddition',
    provider: () => new IAMUserGroupProvider(),
    why: 'no GroupName',
    refused: { Users: ['u'] },
    says: /GroupName is required for Res/,
  },
  {
    resourceType: 'AWS::SNS::Topic',
    provider: () => new SNSTopicProvider(),
    why: 'malformed Tags',
    refused: { Tags: BAD_TAGS },
    says: TAGS_SAY,
  },
  {
    resourceType: 'AWS::SNS::Topic',
    provider: () => new SNSTopicProvider(),
    why: 'an unsupported DeliveryStatusLogging Protocol',
    refused: { DeliveryStatusLogging: [{ Protocol: 'kinesis' }] },
    says: /Failed to create SNS topic Res: .*kinesis/,
  },
  {
    resourceType: 'AWS::SNS::Topic',
    provider: () => new SNSTopicProvider(),
    why: 'an inline Subscription entry without an Endpoint',
    refused: { Subscription: [{ Protocol: 'sqs' }] },
    says: /inline Subscription entry requires string Protocol and Endpoint/,
  },
  {
    resourceType: 'AWS::SNS::Subscription',
    provider: () => new SNSSubscriptionProvider(),
    why: 'no TopicArn',
    refused: { Protocol: 'sqs', Endpoint: 'arn:aws:sqs:us-east-1:123456789012:q' },
    says: /TopicArn is required for SNS subscription/,
  },
  {
    resourceType: 'AWS::SNS::TopicPolicy',
    provider: () => new SNSTopicPolicyProvider(),
    why: 'no Topics',
    refused: { PolicyDocument: { Statement: [] } },
    says: /Topics is required for SNS topic policy/,
  },
  {
    resourceType: 'AWS::SQS::Queue',
    provider: () => new SQSQueueProvider(),
    why: 'malformed Tags',
    refused: { Tags: BAD_TAGS },
    says: TAGS_SAY,
  },
  {
    resourceType: 'AWS::SQS::QueuePolicy',
    provider: () => new SQSQueuePolicyProvider(),
    why: 'no Queues',
    refused: { PolicyDocument: { Statement: [] } },
    says: /Queues is required for SQS queue policy/,
  },
  {
    resourceType: 'AWS::Lambda::Function',
    provider: () => new LambdaFunctionProvider(),
    why: 'an empty template',
    refused: {},
    says: /Code is required for Lambda function/,
  },
  {
    resourceType: 'AWS::Lambda::EventSourceMapping',
    provider: () => new LambdaEventSourceMappingProvider(),
    why: 'an empty template',
    refused: {},
    says: /FunctionName is required for event source mapping/,
  },
  {
    resourceType: 'AWS::Lambda::Permission',
    provider: () => new LambdaPermissionProvider(),
    why: 'an empty template',
    refused: {},
    says: /FunctionName is required for Lambda permission/,
  },
  {
    resourceType: 'AWS::Lambda::Url',
    provider: () => new LambdaUrlProvider(),
    why: 'an empty template',
    refused: {},
    says: /TargetFunctionArn is required for Lambda URL/,
  },
  {
    resourceType: 'AWS::Lambda::LayerVersion',
    provider: () => new LambdaLayerVersionProvider(),
    why: 'an empty template',
    refused: {},
    says: /Content is required for Lambda layer version/,
  },
  {
    resourceType: 'AWS::Lambda::EventInvokeConfig',
    provider: () => new LambdaEventInvokeConfigProvider(),
    why: 'an empty template',
    refused: {},
    says: /FunctionName is required for Lambda EventInvokeConfig/,
  },
  {
    resourceType: 'AWS::Lambda::MicrovmImage',
    provider: () => new LambdaMicrovmImageProvider(),
    why: 'an empty template',
    refused: {},
    says: /required for MicroVM image/,
  },
  {
    resourceType: 'AWS::Lambda::NetworkConnector',
    provider: () => new LambdaNetworkConnectorProvider(),
    why: 'an empty template',
    refused: {},
    says: /Configuration\.VpcEgressConfiguration must be an object for Lambda network connector/,
  },
  {
    resourceType: 'AWS::Lambda::WebFunctionEndpoint',
    provider: () => new LambdaWebFunctionEndpointProvider(),
    why: 'an empty template',
    refused: {},
    says: /FunctionName must be a non-empty string for Lambda web function endpoint/,
  },
  {
    resourceType: 'AWS::Lambda::WebFunctionRevision',
    provider: () => new LambdaWebFunctionRevisionProvider(),
    why: 'an empty template',
    refused: {},
    says: /FunctionName must be a non-empty string for Lambda web function revision/,
  },
  {
    resourceType: 'AWS::EC2::EIP',
    provider: () => new EC2Provider(),
    why: 'a Domain that is no string',
    refused: { Domain: {} },
    says: /AWS::EC2::EIP Domain must be a non-empty string/,
  },
  {
    resourceType: 'AWS::EC2::Instance',
    provider: () => new EC2Provider(),
    why: 'no ImageId',
    refused: {},
    says: /ImageId is required for EC2 Instance/,
  },
  {
    resourceType: 'AWS::EC2::InternetGateway',
    provider: () => new EC2Provider(),
    why: 'malformed Tags',
    refused: { Tags: BAD_TAGS },
    says: TAGS_SAY,
  },
  {
    resourceType: 'AWS::EC2::NatGateway',
    provider: () => new EC2Provider(),
    why: 'no SubnetId',
    refused: {},
    says: /SubnetId is required for NatGateway/,
  },
  {
    resourceType: 'AWS::EC2::NetworkAcl',
    provider: () => new EC2Provider(),
    why: 'no VpcId',
    refused: {},
    says: /VpcId is required for NetworkAcl/,
  },
  {
    resourceType: 'AWS::EC2::NetworkAclEntry',
    provider: () => new EC2Provider(),
    why: 'no NetworkAclId',
    refused: {},
    says: /NetworkAclId, RuleNumber, Protocol, and RuleAction are required/,
  },
  {
    resourceType: 'AWS::EC2::Route',
    provider: () => new EC2Provider(),
    why: 'no RouteTableId',
    refused: {},
    says: /RouteTableId and one of DestinationCidrBlock/,
  },
  {
    resourceType: 'AWS::EC2::RouteTable',
    provider: () => new EC2Provider(),
    why: 'no VpcId',
    refused: {},
    says: /VpcId is required for RouteTable/,
  },
  {
    resourceType: 'AWS::EC2::SecurityGroup',
    provider: () => new EC2Provider(),
    why: 'no GroupDescription',
    refused: {},
    says: /GroupDescription is required for SecurityGroup/,
  },
  {
    resourceType: 'AWS::EC2::SecurityGroupIngress',
    provider: () => new EC2Provider(),
    why: 'no GroupId',
    refused: {},
    says: /GroupId is required for SecurityGroupIngress/,
  },
  {
    resourceType: 'AWS::EC2::Subnet',
    provider: () => new EC2Provider(),
    why: 'no VpcId',
    refused: {},
    says: /VpcId and CidrBlock are required for Subnet/,
  },
  {
    resourceType: 'AWS::EC2::SubnetNetworkAclAssociation',
    provider: () => new EC2Provider(),
    why: 'no NetworkAclId',
    refused: {},
    says: /NetworkAclId and SubnetId are required/,
  },
  {
    resourceType: 'AWS::EC2::SubnetRouteTableAssociation',
    provider: () => new EC2Provider(),
    why: 'no SubnetId',
    refused: {},
    says: /SubnetId and RouteTableId are required/,
  },
  {
    resourceType: 'AWS::EC2::VPC',
    provider: () => new EC2Provider(),
    why: 'no CidrBlock',
    refused: {},
    says: /CidrBlock or Ipv4IpamPoolId is required for VPC/,
  },
  {
    resourceType: 'AWS::EC2::VPCGatewayAttachment',
    provider: () => new EC2Provider(),
    why: 'no VpcId',
    refused: {},
    says: /VpcId and exactly one of InternetGatewayId \/ VpnGatewayId are required/,
  },
  {
    resourceType: 'AWS::EC2::TransitGatewayMeteringPolicy',
    provider: () => new EC2TransitGatewayMeteringPolicyProvider(),
    why: 'no TransitGatewayId',
    refused: {},
    says: /TransitGatewayId must be a transit gateway id for transit gateway metering policy/,
  },
  {
    resourceType: 'AWS::EC2::VPCEndpoint',
    provider: () => new EC2VPCEndpointProvider(),
    why: 'no VpcId',
    refused: {},
    says: /VpcId must be a VPC id for VPC endpoint/,
  },
  {
    resourceType: 'AWS::EC2::VPNGatewayRoutePropagation',
    provider: () => new EC2VPNGatewayRoutePropagationProvider(),
    why: 'no VpnGatewayId',
    refused: {},
    says: /VpnGatewayId is required for VPNGatewayRoutePropagation/,
  },
  {
    resourceType: 'AWS::ElasticLoadBalancingV2::LoadBalancer',
    provider: () => new ELBv2Provider(),
    why: 'malformed Tags',
    refused: { Tags: BAD_TAGS },
    says: TAGS_SAY,
  },
  {
    resourceType: 'AWS::ElasticLoadBalancingV2::Listener',
    provider: () => new ELBv2Provider(),
    why: 'malformed Tags',
    refused: { Tags: BAD_TAGS },
    says: TAGS_SAY,
  },
  {
    resourceType: 'AWS::ElasticLoadBalancingV2::TargetGroup',
    provider: () => new ELBv2Provider(),
    why: 'a Targets that is no list',
    refused: { Targets: 'x' },
    says: /Targets of TargetGroup Res is not a list of targets/,
  },
  {
    resourceType: 'AWS::ElasticLoadBalancingV2::ListenerCertificate',
    provider: () => new ELBv2ListenerCertificateProvider(),
    why: 'no ListenerArn',
    refused: { Certificates: [{ CertificateArn: 'arn:c' }] },
    says: /ListenerArn is required for ListenerCertificate/,
  },
  {
    resourceType: 'AWS::AutoScaling::AutoScalingGroup',
    provider: () => new ASGProvider(),
    why: 'a LoadBalancerNames that is no list',
    refused: { LoadBalancerNames: 'x' },
    says: /LoadBalancerNames of AutoScalingGroup Res is not a list of load balancer names/,
  },
  {
    resourceType: 'AWS::ECS::Cluster',
    provider: () => new ECSProvider(),
    why: 'malformed Tags',
    refused: { Tags: BAD_TAGS },
    says: TAGS_SAY,
  },
  {
    resourceType: 'AWS::ECS::Service',
    provider: () => new ECSProvider(),
    why: 'malformed Tags',
    refused: { Tags: BAD_TAGS },
    says: TAGS_SAY,
  },
  {
    resourceType: 'AWS::ECS::TaskDefinition',
    provider: () => new ECSProvider(),
    why: 'a TrustedExecutionConfiguration that is no object',
    refused: { TrustedExecutionConfiguration: 'x' },
    says: /TrustedExecutionConfiguration must be an object/,
  },
  {
    resourceType: 'AWS::ECR::Repository',
    provider: () => new ECRProvider(),
    why: 'malformed Tags',
    refused: { Tags: BAD_TAGS },
    says: TAGS_SAY,
  },
  {
    resourceType: 'AWS::EFS::AccessPoint',
    provider: () => new EFSProvider(),
    why: 'no FileSystemId',
    refused: {},
    says: /FileSystemId is required for EFS AccessPoint/,
  },
  {
    resourceType: 'AWS::EFS::MountTarget',
    provider: () => new EFSProvider(),
    why: 'no SubnetId',
    refused: { FileSystemId: 'fs-1' },
    says: /SubnetId is required for EFS MountTarget/,
  },
  {
    resourceType: 'AWS::FSx::FileSystem',
    provider: () => new FSxFileSystemProvider(),
    why: 'no FileSystemType',
    refused: {},
    says: /FileSystemType '\(unset\)' is not supported by cdkd/,
  },
  {
    resourceType: 'AWS::DLM::LifecyclePolicy',
    provider: () => new DLMLifecyclePolicyProvider(),
    why: 'malformed Tags',
    refused: { Tags: BAD_TAGS },
    says: TAGS_SAY,
  },
  {
    resourceType: 'AWS::DynamoDB::Table',
    provider: () => new DynamoDBTableProvider(),
    why: 'no KeySchema',
    refused: {},
    says: /KeySchema is required for DynamoDB table/,
  },
  {
    resourceType: 'AWS::DynamoDB::GlobalTable',
    provider: () => new DynamoDBGlobalTableProvider(),
    why: 'no KeySchema',
    refused: {},
    says: /KeySchema is required for DynamoDB GlobalTable/,
  },
  {
    resourceType: 'AWS::Kinesis::StreamConsumer',
    provider: () => new KinesisStreamConsumerProvider(),
    why: 'no ConsumerName',
    refused: { StreamARN: 'arn:aws:kinesis:us-east-1:123456789012:stream/s' },
    says: /requires ConsumerName/,
  },
  {
    resourceType: 'AWS::KinesisFirehose::DeliveryStream',
    provider: () => new FirehoseProvider(),
    why: 'malformed Tags',
    refused: { Tags: BAD_TAGS },
    says: /is not a list of tags with a Key/,
  },
  {
    resourceType: 'AWS::Logs::LogGroup',
    provider: () => new LogsLogGroupProvider(),
    why: 'malformed Tags',
    refused: { Tags: BAD_TAGS },
    says: TAGS_SAY,
  },
  {
    resourceType: 'AWS::Logs::LogGroup',
    provider: () => new LogsLogGroupProvider(),
    why: 'a zero RetentionInDays',
    refused: { RetentionInDays: 0 },
    says: /Failed to create log group Res: .*RetentionInDays must be a positive/,
  },
  {
    resourceType: 'AWS::Logs::Delivery',
    provider: () => new LogsDeliveryProvider(),
    why: 'no DeliverySourceName',
    refused: { DeliveryDestinationArn: 'arn:x' },
    says: /DeliverySourceName must be a non-empty string/,
  },
  {
    resourceType: 'AWS::Logs::DeliverySource',
    provider: () => new LogsDeliverySourceProvider(),
    why: 'no Name',
    refused: {},
    says: /Name must be a non-empty string for CloudWatch Logs delivery source/,
  },
  {
    resourceType: 'AWS::Logs::DeliveryDestination',
    provider: () => new LogsDeliveryDestinationProvider(),
    why: 'no Name',
    refused: {},
    says: /Name must be a non-empty string for CloudWatch Logs delivery destination/,
  },
  {
    resourceType: 'AWS::KMS::Key',
    provider: () => new KMSProvider(),
    why: 'malformed Tags',
    refused: { Tags: BAD_TAGS },
    says: TAGS_SAY,
  },
  {
    resourceType: 'AWS::KMS::Alias',
    provider: () => new KMSProvider(),
    why: 'no AliasName',
    refused: { TargetKeyId: 'k' },
    says: /AliasName is required for KMS Alias/,
  },
  {
    resourceType: 'AWS::SSM::Parameter',
    provider: () => new SSMParameterProvider(),
    why: 'no Value',
    refused: { Type: 'String' },
    says: /Value is required for SSM parameter/,
  },
  {
    resourceType: 'AWS::SecretsManager::Secret',
    provider: () => new SecretsManagerSecretProvider(),
    why: 'malformed Tags',
    refused: { Tags: BAD_TAGS },
    says: TAGS_SAY,
  },
  {
    resourceType: 'AWS::RDS::DBCluster',
    provider: () => new RDSProvider(),
    why: 'an EnableHttpEndpoint that is no boolean',
    refused: { EnableHttpEndpoint: 'maybe' },
    says: /EnableHttpEndpoint must be true or false/,
  },
  {
    resourceType: 'AWS::RDS::DBInstance',
    provider: () => new RDSProvider(),
    why: 'a ProcessorFeatures that is no list',
    refused: { ProcessorFeatures: 'x' },
    says: /ProcessorFeatures must be a list of \{ Name, Value \} objects/,
  },
  {
    resourceType: 'AWS::RDS::DBSubnetGroup',
    provider: () => new RDSProvider(),
    why: 'malformed Tags',
    refused: { Tags: BAD_TAGS },
    says: TAGS_SAY,
  },
  {
    resourceType: 'AWS::RDS::DBProxy',
    provider: () => new RDSDBProxyProvider(),
    why: 'no EngineFamily',
    refused: { RoleArn: 'arn:r', VpcSubnetIds: ['s'] },
    says: /EngineFamily is required for AWS::RDS::DBProxy/,
  },
  {
    resourceType: 'AWS::RDS::DBProxyEndpoint',
    provider: () => new RDSDBProxyEndpointProvider(),
    why: 'no DBProxyName',
    refused: { VpcSubnetIds: ['s'] },
    says: /DBProxyName is required for AWS::RDS::DBProxyEndpoint/,
  },
  {
    resourceType: 'AWS::RDS::DBProxyTargetGroup',
    provider: () => new RDSDBProxyTargetGroupProvider(),
    why: 'no DBProxyName',
    refused: { TargetGroupName: 'default' },
    says: /DBProxyName is required for AWS::RDS::DBProxyTargetGroup/,
  },
  {
    resourceType: 'AWS::DocDB::DBCluster',
    provider: () => new DocDBProvider(),
    why: 'a ManageMasterUserPassword that is no boolean',
    refused: { ManageMasterUserPassword: 'maybe' },
    says: /ManageMasterUserPassword must be a boolean/,
  },
  {
    resourceType: 'AWS::DocDB::DBInstance',
    provider: () => new DocDBProvider(),
    why: 'an EnablePerformanceInsights that is no boolean',
    refused: { EnablePerformanceInsights: 'maybe' },
    says: /EnablePerformanceInsights must be a boolean/,
  },
  {
    resourceType: 'AWS::DocDB::DBSubnetGroup',
    provider: () => new DocDBSubnetGroupProvider(),
    why: 'malformed Tags',
    refused: { Tags: BAD_TAGS },
    says: TAGS_SAY,
  },
  {
    resourceType: 'AWS::Neptune::DBCluster',
    provider: () => new NeptuneProvider(),
    why: 'an EnableCloudwatchLogsExports that is no list',
    refused: { EnableCloudwatchLogsExports: 'audit' },
    says: /EnableCloudwatchLogsExports must be a list of strings/,
  },
  {
    resourceType: 'AWS::Neptune::DBInstance',
    provider: () => new NeptuneProvider(),
    why: 'a PubliclyAccessible that is no boolean',
    refused: { PubliclyAccessible: { a: 1 } },
    says: /PubliclyAccessible must be a boolean/,
  },
  {
    resourceType: 'AWS::Neptune::DBSubnetGroup',
    provider: () => new NeptuneProvider(),
    why: 'malformed Tags',
    refused: { Tags: BAD_TAGS },
    says: TAGS_SAY,
  },
  {
    resourceType: 'AWS::ElastiCache::CacheCluster',
    provider: () => new ElastiCacheProvider(),
    why: 'malformed Tags',
    refused: { Tags: BAD_TAGS },
    says: TAGS_SAY,
  },
  {
    resourceType: 'AWS::ElastiCache::SubnetGroup',
    provider: () => new ElastiCacheProvider(),
    why: 'malformed Tags',
    refused: { Tags: BAD_TAGS },
    says: TAGS_SAY,
  },
  {
    resourceType: 'AWS::S3::Bucket',
    provider: () => new S3BucketProvider(),
    why: 'a MetadataConfiguration that is no object',
    refused: { MetadataConfiguration: 'x' },
    says: /MetadataConfiguration must be an object/,
  },
  // go-to-k/cdkd#7643: the sub-configurations `create()` applies after
  // `CreateBucket` are refused in its pre-flight too.
  {
    resourceType: 'AWS::S3::Bucket',
    provider: () => new S3BucketProvider(),
    why: 'a VersioningConfiguration Status that is no string',
    refused: { VersioningConfiguration: { Status: 5 } },
    says: /VersioningConfiguration\.Status must be a non-empty string/,
  },
  {
    resourceType: 'AWS::S3::Bucket',
    provider: () => new S3BucketProvider(),
    why: 'a lifecycle rule Filter that is no object',
    refused: { LifecycleConfiguration: { Rules: [{ Status: 'Enabled', Filter: 'logs/' }] } },
    says: /LifecycleConfiguration\.Rules\[\]\.Filter must be an object/,
  },
  {
    resourceType: 'AWS::S3::Bucket',
    provider: () => new S3BucketProvider(),
    why: 'an inventory Enabled that is no boolean',
    refused: {
      InventoryConfigurations: [
        {
          Id: 'v',
          Enabled: 'maybe',
          IncludedObjectVersions: 'All',
          ScheduleFrequency: 'Daily',
          Destination: { BucketArn: 'arn:aws:s3:::dest', Format: 'CSV' },
        },
      ],
    },
    says: /InventoryConfigurations\[\]\.Enabled must be a boolean/,
  },
  {
    resourceType: 'AWS::S3::Bucket',
    provider: () => new S3BucketProvider(),
    why: 'an OwnershipControls Rules that is no array',
    refused: { OwnershipControls: { Rules: 'BucketOwnerEnforced' } },
    says: /OwnershipControls\.Rules must be an array/,
  },
  {
    resourceType: 'AWS::S3::BucketPolicy',
    provider: () => new S3BucketPolicyProvider(),
    why: 'no Bucket',
    refused: { PolicyDocument: { Statement: [] } },
    says: /Bucket is required for S3 bucket policy/,
  },
  {
    resourceType: 'AWS::S3Express::DirectoryBucket',
    provider: () => new S3DirectoryBucketProvider(),
    why: 'a DataRedundancy that is no string',
    refused: { DataRedundancy: { x: 1 } },
    says: /DataRedundancy must be a non-empty string/,
  },
  {
    resourceType: 'AWS::S3Tables::Namespace',
    provider: () => new S3TablesProvider(),
    why: 'no TableBucketARN',
    refused: { Namespace: 'ns' },
    says: /TableBucketARN is required for S3 Tables Namespace/,
  },
  {
    resourceType: 'AWS::S3Tables::Table',
    provider: () => new S3TablesProvider(),
    why: 'no OpenTableFormat',
    refused: { TableBucketARN: 'arn:aws:s3tables:us-east-1:123456789012:bucket/b', Namespace: 'ns', TableName: 't' },
    says: /OpenTableFormat is required/,
  },
  {
    resourceType: 'AWS::S3Tables::TableBucket',
    provider: () => new S3TablesProvider(),
    why: 'no TableBucketName',
    refused: {},
    says: /TableBucketName is required for S3 Table Bucket/,
  },
  {
    resourceType: 'AWS::S3Vectors::VectorBucket',
    provider: () => new S3VectorsProvider(),
    why: 'malformed Tags',
    refused: { Tags: BAD_TAGS },
    says: TAGS_SAY,
  },
  {
    resourceType: 'AWS::Glue::Connection',
    provider: () => new GlueConnectionProvider(),
    why: 'no ConnectionInput',
    refused: {},
    says: /ConnectionInput is required for Glue Connection/,
  },
  {
    resourceType: 'AWS::Glue::Crawler',
    provider: () => new GlueCrawlerProvider(),
    why: 'no Role',
    refused: { Targets: {} },
    says: /Role is required for Glue Crawler/,
  },
  {
    resourceType: 'AWS::Glue::Database',
    provider: () => new GlueProvider(),
    why: 'no DatabaseInput',
    refused: {},
    says: /DatabaseInput is required for Glue Database/,
  },
  {
    resourceType: 'AWS::Glue::Job',
    provider: () => new GlueJobProvider(),
    why: 'no Role',
    refused: { Command: {} },
    says: /Role is required for Glue Job/,
  },
  {
    resourceType: 'AWS::Glue::SecurityConfiguration',
    provider: () => new GlueSecurityConfigurationProvider(),
    why: 'no Name',
    refused: {},
    says: /Name is required for Glue SecurityConfiguration/,
  },
  {
    resourceType: 'AWS::Glue::Table',
    provider: () => new GlueProvider(),
    why: 'no DatabaseName',
    refused: { TableInput: { Name: 't' } },
    says: /DatabaseName is required for Glue Table/,
  },
  {
    resourceType: 'AWS::Glue::Trigger',
    provider: () => new GlueTriggerProvider(),
    why: 'no Type',
    refused: { Actions: [] },
    says: /Type is required for Glue Trigger/,
  },
  {
    resourceType: 'AWS::Glue::Workflow',
    provider: () => new GlueWorkflowProvider(),
    why: 'malformed Tags',
    refused: { Tags: BAD_TAGS },
    says: /is not a map of tag keys to scalar values or a list of tags/,
  },
  {
    resourceType: 'AWS::SecretsManager::Secret',
    provider: () => new SecretsManagerSecretProvider(),
    why: 'a GenerateSecretString with a key and no template (validated, never minted)',
    refused: { GenerateSecretString: { GenerateStringKey: 'password' } },
    says: /GenerateStringKey and .* must be declared together/,
  },
  {
    resourceType: 'AWS::ApiGateway::Authorizer',
    provider: () => new ApiGatewayProvider(),
    why: 'no Type',
    refused: { RestApiId: 'a', Name: 'n' },
    says: /RestApiId, Name, and Type are required/,
  },
  {
    resourceType: 'AWS::ApiGateway::Deployment',
    provider: () => new ApiGatewayProvider(),
    why: 'no RestApiId',
    refused: {},
    says: /RestApiId is required for API Gateway Deployment/,
  },
  {
    resourceType: 'AWS::ApiGateway::Method',
    provider: () => new ApiGatewayProvider(),
    why: 'no HttpMethod',
    refused: { RestApiId: 'a', ResourceId: 'r' },
    says: /RestApiId, ResourceId, and HttpMethod are required/,
  },
  {
    resourceType: 'AWS::ApiGateway::Resource',
    provider: () => new ApiGatewayProvider(),
    why: 'no PathPart',
    refused: { RestApiId: 'a', ParentId: 'p' },
    says: /RestApiId, ParentId, and PathPart are required/,
  },
  {
    resourceType: 'AWS::ApiGateway::RestApi',
    provider: () => new ApiGatewayProvider(),
    why: 'no Name',
    refused: {},
    says: /Name is required for API Gateway RestApi/,
  },
  {
    resourceType: 'AWS::ApiGateway::Stage',
    provider: () => new ApiGatewayProvider(),
    why: 'no DeploymentId',
    refused: { RestApiId: 'a' },
    says: /RestApiId and DeploymentId are required/,
  },
  {
    resourceType: 'AWS::ApiGatewayV2::Api',
    provider: () => new ApiGatewayV2Provider(),
    why: 'no Name',
    refused: { ProtocolType: 'HTTP' },
    says: /Name and ProtocolType are required/,
  },
  {
    resourceType: 'AWS::ApiGatewayV2::Authorizer',
    provider: () => new ApiGatewayV2Provider(),
    why: 'no ApiId',
    refused: { AuthorizerType: 'JWT' },
    says: /ApiId and AuthorizerType are required/,
  },
  {
    resourceType: 'AWS::ApiGatewayV2::Integration',
    provider: () => new ApiGatewayV2Provider(),
    why: 'no ApiId',
    refused: { IntegrationType: 'HTTP_PROXY' },
    says: /ApiId and IntegrationType are required/,
  },
  {
    resourceType: 'AWS::ApiGatewayV2::Route',
    provider: () => new ApiGatewayV2Provider(),
    why: 'no ApiId',
    refused: { RouteKey: 'GET /' },
    says: /ApiId and RouteKey are required/,
  },
  {
    resourceType: 'AWS::ApiGatewayV2::Stage',
    provider: () => new ApiGatewayV2Provider(),
    why: 'no ApiId',
    refused: { StageName: 's' },
    says: /ApiId and StageName are required/,
  },
  {
    resourceType: 'AWS::AppSync::ApiKey',
    provider: () => new AppSyncProvider(),
    why: 'no ApiId',
    refused: {},
    says: /ApiId is required for ApiKey/,
  },
  {
    resourceType: 'AWS::AppSync::DataSource',
    provider: () => new AppSyncProvider(),
    why: 'no Type',
    refused: { ApiId: 'a', Name: 'n' },
    says: /ApiId, Name, and Type are required for DataSource/,
  },
  {
    resourceType: 'AWS::AppSync::GraphQLApi',
    provider: () => new AppSyncProvider(),
    why: 'no Name',
    refused: { AuthenticationType: 'API_KEY' },
    says: /Name is required for GraphQLApi/,
  },
  {
    resourceType: 'AWS::AppSync::GraphQLSchema',
    provider: () => new AppSyncProvider(),
    why: 'no ApiId',
    refused: { Definition: 'type Query { a: String }' },
    says: /ApiId is required for GraphQLSchema/,
  },
  {
    resourceType: 'AWS::AppSync::Resolver',
    provider: () => new AppSyncProvider(),
    why: 'no FieldName',
    refused: { ApiId: 'a', TypeName: 'Query' },
    says: /ApiId, TypeName, and FieldName are required/,
  },
  {
    resourceType: 'AWS::Events::Archive',
    provider: () => new EventBridgeArchiveProvider(),
    why: 'no SourceArn',
    refused: {},
    says: /SourceArn is required for EventBridge archive/,
  },
  {
    resourceType: 'AWS::Events::EventBus',
    provider: () => new EventBridgeBusProvider(),
    why: 'no Name',
    refused: {},
    says: /Name is required for EventBus/,
  },
  {
    resourceType: 'AWS::Events::Rule',
    provider: () => new EventBridgeRuleProvider(),
    why: 'malformed Tags',
    refused: { Tags: BAD_TAGS },
    says: TAGS_SAY,
  },
  {
    resourceType: 'AWS::Pipes::Pipe',
    provider: () => new PipesPipeProvider(),
    why: 'a Tags that is no map',
    refused: { RoleArn: 'arn:aws:iam::123456789012:role/r', Source: 's', Target: 't', Tags: 'x' },
    says: /is not a map of tag keys to scalar values/,
  },
  {
    resourceType: 'AWS::StepFunctions::StateMachine',
    provider: () => new StepFunctionsProvider(),
    why: 'no RoleArn',
    refused: { DefinitionString: '{}' },
    says: /RoleArn is required for Step Functions state machine/,
  },
  {
    resourceType: 'AWS::CloudFront::Distribution',
    provider: () => new CloudFrontDistributionProvider(),
    why: 'malformed Tags',
    refused: { Tags: BAD_TAGS },
    says: TAGS_SAY,
  },
  {
    resourceType: 'AWS::CloudFront::OriginAccessControl',
    provider: () => new CloudFrontOACProvider(),
    why: 'an empty config',
    refused: { OriginAccessControlConfig: {} },
    says: /OriginAccessControlConfig is missing required field/,
  },
  {
    resourceType: 'AWS::CloudFront::CloudFrontOriginAccessIdentity',
    provider: () => new CloudFrontOAIProvider(),
    why: 'a config that is no object',
    refused: { CloudFrontOriginAccessIdentityConfig: 'x' },
    says: /CloudFrontOriginAccessIdentityConfig must be an object/,
  },
  {
    resourceType: 'AWS::Route53::HostedZone',
    provider: () => new Route53Provider(),
    why: 'no Name',
    refused: {},
    says: /Name is required for hosted zone/,
  },
  {
    resourceType: 'AWS::Route53::RecordSet',
    provider: () => new Route53Provider(),
    why: 'no zone',
    refused: { Name: 'a.example.com.', Type: 'A', TTL: '60', ResourceRecords: ['192.0.2.1'] },
    says: /Either HostedZoneId or HostedZoneName is required for record set/,
  },
  {
    resourceType: 'AWS::Route53::RecordSetGroup',
    provider: () => new Route53Provider(),
    why: 'a RecordSets that is no list',
    refused: { HostedZoneId: 'Z1', RecordSets: 'x' },
    says: /RecordSets is not a list/,
  },
  {
    resourceType: 'AWS::ServiceDiscovery::HttpNamespace',
    provider: () => new ServiceDiscoveryProvider(),
    why: 'no Name',
    refused: {},
    says: /Name is required for HttpNamespace/,
  },
  {
    resourceType: 'AWS::ServiceDiscovery::PrivateDnsNamespace',
    provider: () => new ServiceDiscoveryProvider(),
    why: 'no Vpc',
    refused: { Name: 'x.local' },
    says: /Vpc is required for PrivateDnsNamespace/,
  },
  {
    resourceType: 'AWS::ServiceDiscovery::PublicDnsNamespace',
    provider: () => new ServiceDiscoveryProvider(),
    why: 'no Name',
    refused: {},
    says: /Name is required for PublicDnsNamespace/,
  },
  {
    resourceType: 'AWS::ServiceDiscovery::Service',
    provider: () => new ServiceDiscoveryProvider(),
    why: 'malformed Tags',
    refused: { Tags: BAD_TAGS },
    says: TAGS_SAY,
  },
  {
    resourceType: 'AWS::CertificateManager::Certificate',
    provider: () => new ACMCertificateProvider(),
    why: 'no DomainName',
    refused: {},
    says: /DomainName is required for ACM certificate/,
  },
  {
    resourceType: 'AWS::Cognito::UserPool',
    provider: () => new CognitoUserPoolProvider(),
    why: 'a MfaConfiguration that is no string',
    refused: { MfaConfiguration: {} },
    says: /MfaConfiguration must be a non-empty string/,
  },
  {
    resourceType: 'AWS::CloudTrail::Trail',
    provider: () => new CloudTrailProvider(),
    why: 'no S3BucketName',
    refused: {},
    says: /S3BucketName is required for CloudTrail Trail/,
  },
  {
    resourceType: 'AWS::CloudWatch::Alarm',
    provider: () => new CloudWatchAlarmProvider(),
    why: 'malformed Tags',
    refused: { Tags: BAD_TAGS },
    says: TAGS_SAY,
  },
  {
    resourceType: 'AWS::CloudWatch::AnomalyDetector',
    provider: () => new CloudWatchAnomalyDetectorProvider(),
    why: 'no metric descriptor',
    refused: {},
    says: /needs a metric descriptor/,
  },
  {
    resourceType: 'AWS::WAFv2::WebACL',
    provider: () => new WAFv2WebACLProvider(),
    why: 'a Scope that is no string',
    refused: { Scope: {} },
    says: /Scope must be a non-empty string/,
  },
  {
    resourceType: 'AWS::EMR::Cluster',
    provider: () => new EMRClusterProvider(),
    why: 'malformed Tags',
    refused: { Tags: BAD_TAGS },
    says: TAGS_SAY,
  },
  {
    resourceType: 'AWS::EMR::InstanceFleetConfig',
    provider: () => new EMRInstanceFleetConfigProvider(),
    why: 'no ClusterId',
    refused: {},
    says: /is missing ClusterId/,
  },
  {
    resourceType: 'AWS::EMR::InstanceGroupConfig',
    provider: () => new EMRInstanceGroupConfigProvider(),
    why: 'no JobFlowId',
    refused: {},
    says: /is missing JobFlowId/,
  },
  {
    resourceType: 'AWS::FraudDetector::Detector',
    provider: () => new FraudDetectorDetectorProvider(),
    why: 'no DetectorId',
    refused: {},
    says: /DetectorId/,
  },
  {
    resourceType: 'AWS::GameLift::GameServerGroup',
    provider: () => new GameLiftGameServerGroupProvider(),
    why: 'no GameServerGroupName',
    refused: {},
    says: /GameServerGroupName is required/,
  },
  {
    resourceType: 'AWS::Lightsail::Alarm',
    provider: () => new LightsailAlarmProvider(),
    why: 'a NotificationEnabled that is no boolean',
    refused: { NotificationEnabled: 'maybe' },
    says: /NotificationEnabled must be true or false/,
  },
  {
    resourceType: 'AWS::Budgets::Budget',
    provider: () => new BudgetsBudgetProvider(),
    why: 'no Budget',
    refused: {},
    says: /The Budget property is required for/,
  },
  {
    resourceType: 'AWS::Connect::Instance',
    provider: () => new ConnectInstanceProvider(),
    why: 'no IdentityManagementType',
    refused: {},
    says: /IdentityManagementType is required for Connect instance/,
  },
  {
    resourceType: 'AWS::AppConfig::Environment',
    provider: () => new AppConfigEnvironmentProvider(),
    why: 'no ApplicationId',
    refused: {},
    says: /ApplicationId and Name are required/,
  },
  {
    resourceType: 'AWS::CodeBuild::Project',
    provider: () => new CodeBuildProvider(),
    why: 'a Triggers that is no object',
    refused: { Triggers: 'x' },
    says: /Triggers must be an object/,
  },
  {
    resourceType: 'AWS::CodeCommit::Repository',
    provider: () => new CodeCommitRepositoryProvider(),
    why: 'malformed Tags',
    refused: { RepositoryName: 'r', Tags: BAD_TAGS },
    says: /is not a list of tags with a string Key/,
  },
  {
    resourceType: 'AWS::BedrockAgentCore::Evaluator',
    provider: () => new AgentCoreEvaluatorProvider(),
    why: 'no EvaluatorName',
    refused: {},
    says: /EvaluatorName is required for/,
  },
  {
    resourceType: 'AWS::BedrockAgentCore::Runtime',
    provider: () => new AgentCoreRuntimeProvider(),
    why: 'no AgentRuntimeName',
    refused: {},
    says: /AgentRuntimeName is required for/,
  },
  {
    resourceType: 'Custom::Probe',
    provider: () => new CustomResourceProvider(),
    why: 'a property resolved to a secret',
    refused: {
      ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:Probe-Handler',
      Password: CUSTOM_SECRET,
    },
    says: /Custom resource Res: Password resolved to the value of a secret/,
    secrets: CUSTOM_SECRETS,
  },
];

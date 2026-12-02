/**
 * The MEASURED tables of the undeclared-property pre-flight
 * (`undeclared-properties.ts`, go-to-k/cdkd#7573), kept free of imports so a
 * fixture's `verify.sh` can load them with plain Node type stripping.
 */

/**
 * Types on which CloudFormation was MEASURED to refuse an undeclared top-level
 * property (us-east-1, 2026-12-02, issue #7573): a CREATE change set (never
 * executed) of a template declaring the type with one key no schema carries
 * FAILED with `Unsupported property [<key>]`, for 115 of the 152 types with a
 * schema fixture. Three more refused at EXECUTION: an UPDATE adding the key to
 * a deployed resource failed in the handler (`Model validation failed (#:
 * extraneous key [<key>] is not permitted)`; for WaitConditionHandle "does not
 * support any properties") and the stack rolled back — ECR Repository, ECS
 * Cluster, CloudFormation WaitConditionHandle. cdkd refuses earlier with the
 * same net outcome: nothing changes.
 *
 * Measured NOT enforced, so never checked: `AWS::Logs::LogGroup` and
 * `AWS::EC2::SecurityGroup` accepted the change set AND the update (an event
 * names the extraneous key; the stack reaches UPDATE_COMPLETE). Not measured
 * past the change set (it was created), so not checked: ApiGateway Method,
 * Budgets Budget, CloudFormation Stack + WaitCondition, CloudWatch
 * AnomalyDetector, DocDB DBCluster, EC2 SecurityGroupIngress, ECS Service +
 * TaskDefinition, EFS AccessPoint + FileSystem, ELBv2 Listener +
 * ListenerCertificate, EMR Cluster + InstanceFleetConfig +
 * InstanceGroupConfig, FSx FileSystem, GameLift GameServerGroup, IAM AccessKey
 * + UserToGroupAddition, KinesisFirehose DeliveryStream, KMS Alias + Key,
 * Lambda EventSourceMapping, RDS DBProxy + DBProxyTargetGroup, Route53
 * HostedZone + RecordSetGroup, StepFunctions StateMachine, WAFv2 WebACL. The
 * two BedrockAgentCore types without a CloudFormation type in us-east-1
 * (Browser, CodeInterpreter) were not measurable.
 */
export const CFN_ENFORCED_UNDECLARED_TYPES: ReadonlySet<string> = new Set([
  'AWS::ApiGateway::Account',
  'AWS::ApiGateway::Authorizer',
  'AWS::ApiGateway::Deployment',
  'AWS::ApiGateway::Resource',
  'AWS::ApiGateway::RestApi',
  'AWS::ApiGateway::Stage',
  'AWS::ApiGatewayV2::Api',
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
  'AWS::CloudFormation::WaitConditionHandle',
  'AWS::CloudFront::CloudFrontOriginAccessIdentity',
  'AWS::CloudFront::Distribution',
  'AWS::CloudFront::OriginAccessControl',
  'AWS::CloudTrail::Trail',
  'AWS::CloudWatch::Alarm',
  'AWS::CodeBuild::Project',
  'AWS::CodeCommit::Repository',
  'AWS::Cognito::UserPool',
  'AWS::Connect::Instance',
  'AWS::DLM::LifecyclePolicy',
  'AWS::DocDB::DBInstance',
  'AWS::DocDB::DBSubnetGroup',
  'AWS::DynamoDB::GlobalTable',
  'AWS::DynamoDB::Table',
  'AWS::EC2::EIP',
  'AWS::EC2::Instance',
  'AWS::EC2::InternetGateway',
  'AWS::EC2::NatGateway',
  'AWS::EC2::NetworkAcl',
  'AWS::EC2::NetworkAclEntry',
  'AWS::EC2::Route',
  'AWS::EC2::RouteTable',
  'AWS::EC2::Subnet',
  'AWS::EC2::SubnetNetworkAclAssociation',
  'AWS::EC2::SubnetRouteTableAssociation',
  'AWS::EC2::VPC',
  'AWS::EC2::VPCEndpoint',
  'AWS::EC2::VPCGatewayAttachment',
  'AWS::EC2::VPNGatewayRoutePropagation',
  'AWS::ECR::Repository',
  'AWS::ECS::Cluster',
  'AWS::EFS::MountTarget',
  'AWS::ElastiCache::CacheCluster',
  'AWS::ElastiCache::SubnetGroup',
  'AWS::ElasticLoadBalancingV2::LoadBalancer',
  'AWS::ElasticLoadBalancingV2::TargetGroup',
  'AWS::Events::Archive',
  'AWS::Events::EventBus',
  'AWS::Events::Rule',
  'AWS::Glue::Connection',
  'AWS::Glue::Crawler',
  'AWS::Glue::Database',
  'AWS::Glue::Job',
  'AWS::Glue::SecurityConfiguration',
  'AWS::Glue::Table',
  'AWS::Glue::Trigger',
  'AWS::Glue::Workflow',
  'AWS::IAM::Group',
  'AWS::IAM::InstanceProfile',
  'AWS::IAM::ManagedPolicy',
  'AWS::IAM::Policy',
  'AWS::IAM::Role',
  'AWS::IAM::User',
  'AWS::Kinesis::Stream',
  'AWS::Kinesis::StreamConsumer',
  'AWS::Lambda::EventInvokeConfig',
  'AWS::Lambda::Function',
  'AWS::Lambda::LayerVersion',
  'AWS::Lambda::MicrovmImage',
  'AWS::Lambda::NetworkConnector',
  'AWS::Lambda::Permission',
  'AWS::Lambda::Url',
  'AWS::Lambda::WebFunctionEndpoint',
  'AWS::Lambda::WebFunctionRevision',
  'AWS::Lightsail::Alarm',
  'AWS::Logs::Delivery',
  'AWS::Logs::DeliveryDestination',
  'AWS::Logs::DeliverySource',
  'AWS::Neptune::DBCluster',
  'AWS::Neptune::DBInstance',
  'AWS::Neptune::DBSubnetGroup',
  'AWS::Pipes::Pipe',
  'AWS::RDS::DBCluster',
  'AWS::RDS::DBInstance',
  'AWS::RDS::DBProxyEndpoint',
  'AWS::RDS::DBSubnetGroup',
  'AWS::Route53::RecordSet',
  'AWS::S3::Bucket',
  'AWS::S3::BucketPolicy',
  'AWS::S3Express::DirectoryBucket',
  'AWS::S3Tables::Namespace',
  'AWS::S3Tables::Table',
  'AWS::S3Tables::TableBucket',
  'AWS::S3Vectors::VectorBucket',
  'AWS::SNS::Subscription',
  'AWS::SNS::Topic',
  'AWS::SNS::TopicPolicy',
  'AWS::SQS::Queue',
  'AWS::SQS::QueuePolicy',
  'AWS::SSM::Parameter',
  'AWS::Scheduler::Schedule',
  'AWS::SecretsManager::Secret',
  'AWS::ServiceDiscovery::HttpNamespace',
  'AWS::ServiceDiscovery::PrivateDnsNamespace',
  'AWS::ServiceDiscovery::PublicDnsNamespace',
  'AWS::ServiceDiscovery::Service',
]);

/**
 * Keys CloudFormation ACCEPTED at change-set creation on an enforced type
 * although neither the snapshot nor the live registry schema lists them
 * (us-east-1, 2026-12-02, #7573): the same change set refused a sibling bogus
 * key. The `route53` fixture deploys `GeoProximityLocation` through an
 * override, and the Route 53 provider writes it.
 */
export const CFN_ACCEPTED_UNDECLARED: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['AWS::ApiGatewayV2::Stage', new Set(['AccessPolicyId'])],
  ['AWS::Route53::RecordSet', new Set(['GeoProximityLocation'])],
]);

/**
 * Types on which CloudFormation was MEASURED to IGNORE an undeclared top-level
 * property (us-east-1, 2026-12-02, #7573 / #7587): a CREATE change set with a
 * bogus key reached CREATE_COMPLETE and an UPDATE adding it UPDATE_COMPLETE,
 * the key unapplied (an event names it `extraneous`). Cloud Control refuses
 * the same key, so `cfn-ignored-properties.ts` keeps such a key off the Cloud
 * Control route once the live registry schema confirms the type lacks it.
 */
export const CFN_IGNORED_UNDECLARED_TYPES: ReadonlySet<string> = new Set([
  'AWS::EC2::SecurityGroup',
  'AWS::Logs::LogGroup',
]);

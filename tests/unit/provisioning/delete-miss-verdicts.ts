/**
 * Why a typed not-found from each type's own delete call may drop its record (go-to-k/cdkd#9955).
 * confirmed: a read follows it, through the function `via` names.
 * measured: its create runs on after the call returns, and on real AWS (2027-01, us-west-2) a
 * delete sent while it was creating, and again while it was deleting, was accepted or refused with
 * another error for as long as a read still returned it; `answer` says which.
 * complete: the resource is there to read and delete when the create call returns. Work AWS goes on
 * with, such as a DNS change, a replica or a confirmation, does not hide it from its own delete.
 * readsFirst: the delete reads the resource first, and is sent only once that read found it.
 * noMiss: the delete sends no call of its own, or takes no not-found as done.
 */
export type MissVerdict =
  | { readonly kind: 'confirmed'; readonly via: string }
  | { readonly kind: 'measured'; readonly answer: string }
  | { readonly kind: 'complete' | 'readsFirst' }
  | { readonly kind: 'noMiss'; readonly why: string };

const all = <V extends MissVerdict>(verdict: V, ...types: string[]): Record<string, V> =>
  Object.fromEntries(types.map((type) => [type, verdict]));
const measured = (answer: string, ...types: string[]): Record<string, MissVerdict> =>
  all({ kind: 'measured', answer }, ...types);
const confirmed = (via: string, ...types: string[]): Record<string, MissVerdict> =>
  all({ kind: 'confirmed', via }, ...types);

export const MISS_VERDICTS: Record<string, MissVerdict> = {
  // FSx for ONTAP answers FileSystemNotFound while CREATING (#9951).
  ...confirmed('confirmDeleteMiss', 'AWS::FSx::FileSystem'),
  // The engines and configurations measured answered truthfully; not every one can be measured.
  ...confirmed(
    'joinUnlessDatabaseGone',
    'AWS::RDS::DBCluster',
    'AWS::RDS::DBInstance',
    'AWS::DocDB::DBCluster',
    'AWS::DocDB::DBInstance',
    'AWS::Neptune::DBCluster',
    'AWS::Neptune::DBInstance',
    'AWS::ElastiCache::CacheCluster'
  ),
  // DeleteInstance answers not-found for about 20 s after the create; it is sent again.
  ...confirmed('deleteInstanceConfirmed', 'AWS::Connect::Instance'),
  ...confirmed('deleteThenWaitGone', 'AWS::GameLift::GameServerGroup'),
  // A VPN gateway's detach; an internet gateway's attach is done when its call returns.
  ...confirmed('waitForVpnGatewayAttachment', 'AWS::EC2::VPCGatewayAttachment'),

  ...measured(
    'accepted at once',
    'AWS::ApiGateway::Stage',
    'AWS::AutoScaling::AutoScalingGroup',
    'AWS::CertificateManager::Certificate',
    'AWS::EC2::Instance',
    'AWS::EC2::NatGateway',
    'AWS::EC2::Subnet',
    'AWS::EC2::TransitGatewayMeteringPolicy',
    'AWS::EC2::VPC',
    'AWS::EC2::VPCEndpoint',
    'AWS::ECS::Cluster',
    'AWS::ECS::Service',
    'AWS::EFS::AccessPoint',
    'AWS::EFS::FileSystem',
    'AWS::EFS::MountTarget',
    'AWS::ElasticLoadBalancingV2::LoadBalancer',
    'AWS::Events::Archive',
    'AWS::Glue::Connection',
    'AWS::Glue::Trigger',
    'AWS::BedrockAgentCore::Evaluator',
    'AWS::Lambda::Function',
    'AWS::Lambda::WebFunctionEndpoint',
    'AWS::Lambda::WebFunctionRevision',
    'AWS::S3Tables::Table',
    'AWS::S3Tables::TableBucket',
    'AWS::Route53::HostedZone',
    'AWS::SSM::Document',
    'AWS::StepFunctions::StateMachine'
  ),
  ...measured('DistributionNotDisabled until disabled and deployed', 'AWS::CloudFront::Distribution'),
  ...measured('ResourceInUseException', 'AWS::KinesisFirehose::DeliveryStream', 'AWS::Lambda::EventSourceMapping'),
  ...measured('ConflictException', 'AWS::BedrockAgentCore::Runtime', 'AWS::Pipes::Pipe'),
  ...measured('ResourceConflictException', 'AWS::Lambda::NetworkConnector'),
  ...measured('ValidationException naming the state', 'AWS::Lambda::MicrovmImage'),
  // No read helps here: GetNamespace answers not-found too until the create operation is done, and
  // the create waits for that operation before it has an id to record.
  ...measured(
    'NamespaceNotFound, as the read does, until the create operation is done',
    'AWS::ServiceDiscovery::HttpNamespace',
    'AWS::ServiceDiscovery::PrivateDnsNamespace',
    'AWS::ServiceDiscovery::PublicDnsNamespace'
  ),

  ...measured('ResourceInUseException', 'AWS::DynamoDB::Table'),
  ...measured('ValidationException while a replica is being added', 'AWS::DynamoDB::GlobalTable'),
  ...measured(
    'accepted at once',
    'AWS::Kinesis::Stream',
    'AWS::Kinesis::StreamConsumer',
    'AWS::RDS::DBProxy',
    'AWS::RDS::DBProxyEndpoint',
    'AWS::RDS::DBProxyTargetGroup'
  ),

  ...all({ kind: 'readsFirst' }, 'AWS::EMR::Cluster'),

  ...all(
    { kind: 'noMiss', why: 'AWS has no delete for it' },
    'AWS::ApiGateway::Account',
    'AWS::AppSync::GraphQLSchema',
    'AWS::BedrockAgentCore::Browser',
    'AWS::BedrockAgentCore::CodeInterpreter',
    'AWS::CloudFormation::WaitCondition'
  ),
  ...all(
    { kind: 'noMiss', why: 'scaled to 0 on a best effort; its cluster releases it' },
    'AWS::EMR::InstanceFleetConfig',
    'AWS::EMR::InstanceGroupConfig'
  ),
  'AWS::CloudFormation::Stack': { kind: 'noMiss', why: 'destroys its own resources one by one' },
  'AWS::CloudFormation::WaitConditionHandle': { kind: 'noMiss', why: 'an object in the state bucket' },
  'AWS::EC2::VPNGatewayRoutePropagation': { kind: 'noMiss', why: 'only its route table can be not found, and the propagation goes with that' },
  'AWS::LakeFormation::DataLakeSettings': { kind: 'noMiss', why: 'account settings, always there' },

  ...all(
    { kind: 'complete' },
    'AWS::ApiGateway::Authorizer',
    'AWS::ApiGateway::Deployment',
    'AWS::ApiGateway::Method',
    'AWS::ApiGateway::Resource',
    'AWS::ApiGateway::RestApi',
    'AWS::ApiGatewayV2::Api',
    'AWS::ApiGatewayV2::Authorizer',
    'AWS::ApiGatewayV2::Integration',
    'AWS::ApiGatewayV2::Route',
    'AWS::ApiGatewayV2::Stage',
    'AWS::AppConfig::Environment',
    'AWS::AppSync::ApiKey',
    'AWS::AppSync::DataSource',
    'AWS::AppSync::GraphQLApi',
    'AWS::AppSync::Resolver',
    'AWS::Budgets::Budget',
    'AWS::CloudFront::CloudFrontOriginAccessIdentity',
    'AWS::CloudFront::OriginAccessControl',
    'AWS::CloudTrail::Trail',
    'AWS::CloudWatch::Alarm',
    'AWS::CloudWatch::AnomalyDetector',
    'AWS::CodeBuild::Project',
    'AWS::CodeCommit::Repository',
    'AWS::Cognito::UserPool',
    'AWS::DLM::LifecyclePolicy',
    'AWS::DocDB::DBSubnetGroup',
    'AWS::EC2::EIP',
    'AWS::EC2::InternetGateway',
    'AWS::EC2::NetworkAcl',
    'AWS::EC2::NetworkAclEntry',
    'AWS::EC2::Route',
    'AWS::EC2::RouteTable',
    'AWS::EC2::SecurityGroup',
    'AWS::EC2::SecurityGroupIngress',
    'AWS::EC2::SubnetNetworkAclAssociation',
    'AWS::EC2::SubnetRouteTableAssociation',
    'AWS::ECR::Repository',
    'AWS::ECS::TaskDefinition',
    'AWS::ElastiCache::SubnetGroup',
    'AWS::ElasticLoadBalancingV2::Listener',
    'AWS::ElasticLoadBalancingV2::ListenerCertificate',
    'AWS::ElasticLoadBalancingV2::TargetGroup',
    'AWS::Events::EventBus',
    'AWS::Events::Rule',
    'AWS::FraudDetector::Detector',
    'AWS::Glue::Crawler',
    'AWS::Glue::Database',
    'AWS::Glue::Job',
    'AWS::Glue::SecurityConfiguration',
    'AWS::Glue::Table',
    'AWS::Glue::Workflow',
    'AWS::IAM::AccessKey',
    'AWS::IAM::Group',
    'AWS::IAM::InstanceProfile',
    'AWS::IAM::ManagedPolicy',
    'AWS::IAM::Policy',
    'AWS::IAM::Role',
    'AWS::IAM::User',
    'AWS::IAM::UserToGroupAddition',
    'AWS::KMS::Alias',
    'AWS::KMS::Key',
    'AWS::Lambda::EventInvokeConfig',
    'AWS::Lambda::LayerVersion',
    'AWS::Lambda::Permission',
    'AWS::Lambda::Url',
    'AWS::Lightsail::Alarm',
    'AWS::Logs::Delivery',
    'AWS::Logs::DeliveryDestination',
    'AWS::Logs::DeliverySource',
    'AWS::Logs::LogGroup',
    'AWS::Neptune::DBSubnetGroup',
    'AWS::RDS::DBSubnetGroup',
    'AWS::Route53::RecordSet',
    'AWS::Route53::RecordSetGroup',
    'AWS::S3::Bucket',
    'AWS::S3::BucketPolicy',
    'AWS::S3Express::DirectoryBucket',
    'AWS::S3Tables::Namespace',
    'AWS::S3Vectors::VectorBucket',
    'AWS::SNS::Subscription',
    'AWS::SNS::Topic',
    'AWS::SNS::TopicPolicy',
    'AWS::SQS::Queue',
    'AWS::SQS::QueuePolicy',
    'AWS::SSM::Parameter',
    'AWS::Scheduler::Schedule',
    'AWS::SecretsManager::Secret',
    'AWS::ServiceDiscovery::Service',
    'AWS::WAFv2::WebACL'
  ),
};

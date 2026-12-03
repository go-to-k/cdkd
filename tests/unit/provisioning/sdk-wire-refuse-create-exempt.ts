/**
 * go-to-k/cdkd#7627: the create probes of `sdk-wire-harness.ts` whose
 * `refuseCreate` may disagree with `create()` (`refuseCreateMismatch`), as
 * `<resource type> <bag name> <probe label>` -> why. Exact: a key the probe no
 * longer reports fails, so a fixed entry must leave the list.
 */
export const REFUSE_CREATE_EXEMPT: Readonly<Record<string, string>> = {
  'AWS::Scheduler::Schedule every declared property create:Target':
    'a TypeError reading Target.EcsParameters, not a refusal: Target is required by the CloudFormation schema, so no template that validates omits it',
  'AWS::Scheduler::Schedule every declared property replay:create:Target':
    'the same TypeError on the state-replay pass: a record that validated carried Target',
};

/**
 * Types whose `create()` refuses a template before its first AWS call while
 * the provider does not implement `refuseCreate` yet (go-to-k/cdkd#7627 wires
 * them in batches) -> the batch. A wired type must leave the list, and a
 * listed type must still refuse something before its first call.
 */
export const REFUSE_CREATE_UNWIRED: Readonly<Record<string, string>> = {
  'AWS::ApiGateway::Authorizer': 'batch 4',
  'AWS::ApiGateway::Deployment': 'batch 4',
  'AWS::ApiGateway::Method': 'batch 4',
  'AWS::ApiGateway::Resource': 'batch 4',
  'AWS::ApiGateway::RestApi': 'batch 4',
  'AWS::ApiGateway::Stage': 'batch 4',
  'AWS::ApiGatewayV2::Api': 'batch 4',
  'AWS::ApiGatewayV2::Authorizer': 'batch 4',
  'AWS::ApiGatewayV2::Integration': 'batch 4',
  'AWS::ApiGatewayV2::Route': 'batch 4',
  'AWS::ApiGatewayV2::Stage': 'batch 4',
  'AWS::AppConfig::Environment': 'batch 4',
  'AWS::AppSync::ApiKey': 'batch 4',
  'AWS::AppSync::DataSource': 'batch 4',
  'AWS::AppSync::GraphQLApi': 'batch 4',
  'AWS::AppSync::GraphQLSchema': 'batch 4',
  'AWS::AppSync::Resolver': 'batch 4',
  'AWS::AutoScaling::AutoScalingGroup': 'batch 2',
  'AWS::BedrockAgentCore::Evaluator': 'batch 4',
  'AWS::BedrockAgentCore::Runtime': 'batch 4',
  'AWS::Budgets::Budget': 'batch 4',
  'AWS::CertificateManager::Certificate': 'batch 4',
  'AWS::CloudFormation::Stack': 'batch 4',
  'AWS::CloudFront::CloudFrontOriginAccessIdentity': 'batch 4',
  'AWS::CloudFront::Distribution': 'batch 4',
  'AWS::CloudFront::OriginAccessControl': 'batch 4',
  'AWS::CloudTrail::Trail': 'batch 4',
  'AWS::CloudWatch::Alarm': 'batch 4',
  'AWS::CloudWatch::AnomalyDetector': 'batch 4',
  'AWS::CodeBuild::Project': 'batch 4',
  'AWS::CodeCommit::Repository': 'batch 4',
  'AWS::Cognito::UserPool': 'batch 4',
  'AWS::Connect::Instance': 'batch 4',
  'AWS::DLM::LifecyclePolicy': 'batch 2',
  'AWS::DocDB::DBCluster': 'batch 3',
  'AWS::DocDB::DBInstance': 'batch 3',
  'AWS::DocDB::DBSubnetGroup': 'batch 3',
  'AWS::DynamoDB::GlobalTable': 'batch 3',
  'AWS::DynamoDB::Table': 'batch 3',
  'AWS::EC2::EIP': 'batch 2',
  'AWS::EC2::Instance': 'batch 2',
  'AWS::EC2::InternetGateway': 'batch 2',
  'AWS::EC2::NatGateway': 'batch 2',
  'AWS::EC2::NetworkAcl': 'batch 2',
  'AWS::EC2::NetworkAclEntry': 'batch 2',
  'AWS::EC2::Route': 'batch 2',
  'AWS::EC2::RouteTable': 'batch 2',
  'AWS::EC2::SecurityGroup': 'batch 2',
  'AWS::EC2::SecurityGroupIngress': 'batch 2',
  'AWS::EC2::Subnet': 'batch 2',
  'AWS::EC2::SubnetNetworkAclAssociation': 'batch 2',
  'AWS::EC2::SubnetRouteTableAssociation': 'batch 2',
  'AWS::EC2::VPC': 'batch 2',
  'AWS::EC2::VPCEndpoint': 'batch 2',
  'AWS::EC2::VPCGatewayAttachment': 'batch 2',
  'AWS::EC2::VPNGatewayRoutePropagation': 'batch 2',
  'AWS::ECR::Repository': 'batch 2',
  'AWS::ECS::Cluster': 'batch 2',
  'AWS::ECS::Service': 'batch 2',
  'AWS::ECS::TaskDefinition': 'batch 2',
  'AWS::EFS::AccessPoint': 'batch 2',
  'AWS::EFS::MountTarget': 'batch 2',
  'AWS::EMR::Cluster': 'batch 4',
  'AWS::EMR::InstanceFleetConfig': 'batch 4',
  'AWS::EMR::InstanceGroupConfig': 'batch 4',
  'AWS::ElastiCache::CacheCluster': 'batch 3',
  'AWS::ElastiCache::SubnetGroup': 'batch 3',
  'AWS::ElasticLoadBalancingV2::Listener': 'batch 2',
  'AWS::ElasticLoadBalancingV2::ListenerCertificate': 'batch 2',
  'AWS::ElasticLoadBalancingV2::LoadBalancer': 'batch 2',
  'AWS::ElasticLoadBalancingV2::TargetGroup': 'batch 2',
  'AWS::Events::Archive': 'batch 4',
  'AWS::Events::EventBus': 'batch 4',
  'AWS::Events::Rule': 'batch 4',
  'AWS::FSx::FileSystem': 'batch 2',
  'AWS::GameLift::GameServerGroup': 'batch 4',
  'AWS::Glue::Connection': 'batch 3',
  'AWS::Glue::Crawler': 'batch 3',
  'AWS::Glue::Database': 'batch 3',
  'AWS::Glue::Job': 'batch 3',
  'AWS::Glue::SecurityConfiguration': 'batch 3',
  'AWS::Glue::Table': 'batch 3',
  'AWS::Glue::Trigger': 'batch 3',
  'AWS::Glue::Workflow': 'batch 3',
  'AWS::KMS::Alias': 'batch 3',
  'AWS::KMS::Key': 'batch 3',
  'AWS::Kinesis::StreamConsumer': 'batch 3',
  'AWS::KinesisFirehose::DeliveryStream': 'batch 3',
  'AWS::Lightsail::Alarm': 'batch 4',
  'AWS::Logs::Delivery': 'batch 3',
  'AWS::Logs::DeliveryDestination': 'batch 3',
  'AWS::Logs::DeliverySource': 'batch 3',
  'AWS::Logs::LogGroup': 'batch 3',
  'AWS::Neptune::DBCluster': 'batch 3',
  'AWS::Neptune::DBInstance': 'batch 3',
  'AWS::Neptune::DBSubnetGroup': 'batch 3',
  'AWS::Pipes::Pipe': 'batch 4',
  'AWS::RDS::DBCluster': 'batch 3',
  'AWS::RDS::DBInstance': 'batch 3',
  'AWS::RDS::DBProxy': 'batch 3',
  'AWS::RDS::DBProxyEndpoint': 'batch 3',
  'AWS::RDS::DBProxyTargetGroup': 'batch 3',
  'AWS::RDS::DBSubnetGroup': 'batch 3',
  'AWS::Route53::HostedZone': 'batch 4',
  'AWS::Route53::RecordSet': 'batch 4',
  'AWS::Route53::RecordSetGroup': 'batch 4',
  'AWS::S3::Bucket': 'batch 3',
  'AWS::S3::BucketPolicy': 'batch 3',
  'AWS::S3Express::DirectoryBucket': 'batch 3',
  'AWS::S3Tables::Namespace': 'batch 3',
  'AWS::S3Tables::Table': 'batch 3',
  'AWS::S3Tables::TableBucket': 'batch 3',
  'AWS::S3Vectors::VectorBucket': 'batch 3',
  'AWS::SSM::Parameter': 'batch 3',
  'AWS::SecretsManager::Secret': 'batch 3',
  'AWS::ServiceDiscovery::HttpNamespace': 'batch 4',
  'AWS::ServiceDiscovery::PrivateDnsNamespace': 'batch 4',
  'AWS::ServiceDiscovery::PublicDnsNamespace': 'batch 4',
  'AWS::ServiceDiscovery::Service': 'batch 4',
  'AWS::StepFunctions::StateMachine': 'batch 4',
  'AWS::WAFv2::WebACL': 'batch 4',
};

export const REFUSE_CREATE_EXEMPT_FILE = 'tests/unit/provisioning/sdk-wire-refuse-create-exempt.ts';

/** The exemptions of one bag, by probe label. */
export function refuseCreateExemptFor(
  resourceType: string,
  bagName: string
): Record<string, string> {
  const prefix = `${resourceType} ${bagName} `;
  return Object.fromEntries(
    Object.entries(REFUSE_CREATE_EXEMPT)
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, why]) => [key.slice(prefix.length), why])
  );
}

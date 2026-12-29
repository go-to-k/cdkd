/**
 * Their providers' `delete()` asks the surviving records itself, and may write a survivor's
 * settings back, so the delete must reach it.
 */
export const PROVIDER_SETTLED_SHARED_TYPES: ReadonlySet<string> = new Set([
  'AWS::ApiGateway::Account',
  'AWS::AppSync::GraphQLSchema',
  'AWS::BedrockAgentCore::Browser',
  'AWS::BedrockAgentCore::CodeInterpreter',
  'AWS::CloudWatch::AnomalyDetector',
  'AWS::EC2::SecurityGroupIngress',
  'AWS::EC2::SubnetNetworkAclAssociation',
  'AWS::EC2::VPCGatewayAttachment',
  'AWS::EC2::VPNGatewayRoutePropagation',
  'AWS::ECS::Service',
  'AWS::ElasticLoadBalancingV2::Listener',
  'AWS::ElasticLoadBalancingV2::ListenerCertificate',
  'AWS::IAM::Policy',
  'AWS::IAM::UserToGroupAddition',
  'AWS::LakeFormation::DataLakeSettings',
  'AWS::Lambda::EventInvokeConfig',
  'AWS::SNS::Subscription',
  'AWS::SNS::TopicPolicy',
  'AWS::SQS::QueuePolicy',
]);

/** A create AWS answers with the existing identical object, whose delete the engine checks. */
export const SAME_ID_ON_CREATE_TYPES: ReadonlySet<string> = new Set([
  'AWS::EC2::NetworkAclEntry',
  'AWS::EC2::Route',
  'AWS::EC2::SubnetRouteTableAssociation',
  'AWS::Glue::Job',
  'AWS::Glue::Trigger',
  'AWS::Logs::Delivery',
]);

/** Records with an equal id can name two resources: the id omits `SetIdentifier`. */
export const ID_NOT_WHOLE_TYPES: ReadonlySet<string> = new Set([
  'AWS::Route53::RecordSet',
  'AWS::Route53::RecordSetGroup',
]);

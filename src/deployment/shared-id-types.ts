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

/**
 * A parent's one slot on Cloud Control, whose delete asks the surviving records there. In step with
 * `PARENT_SLOT_TYPES`, which holds SDK clients.
 */
const PARENT_SLOT_TYPE_NAMES = [
  'AWS::EC2::VPCDHCPOptionsAssociation',
  'AWS::WAFv2::WebACLAssociation',
];

/**
 * Records with an equal id can name two resources: the id omits `SetIdentifier`. Their provider asks
 * who declares the record.
 */
export const ID_NOT_WHOLE_TYPES: ReadonlySet<string> = new Set([
  'AWS::Route53::RecordSet',
  'AWS::Route53::RecordSetGroup',
]);

/**
 * SDK types whose own `update()` removes the old object and makes another. Not a subscription: it
 * re-creates the same one with other attributes, which SNS refuses while the old one is left.
 */
export const REPLACED_IN_UPDATE_TYPES: ReadonlySet<string> = new Set([
  'AWS::EC2::Route',
  'AWS::EC2::SecurityGroupIngress',
  'AWS::Route53::RecordSet',
  'AWS::Route53::RecordSetGroup',
]);

/** Types whose object another stack of the nested tree can name as well. */
export const TREE_SHARED_TYPES: ReadonlySet<string> = new Set([
  ...PROVIDER_SETTLED_SHARED_TYPES,
  ...SAME_ID_ON_CREATE_TYPES,
  ...PARENT_SLOT_TYPE_NAMES,
  ...ID_NOT_WHOLE_TYPES,
]);

/**
 * Types whose create takes over an object another stack made. A create of any other type refuses
 * it. Not `AWS::LakeFormation::DataLakeSettings`: its delete hands
 * what it wrote to another record, which another stack's state cannot take.
 */
export const ADOPTED_ACROSS_STACKS_TYPES: ReadonlySet<string> = new Set([
  'AWS::ApiGateway::GatewayResponse',
  'AWS::CloudWatch::AnomalyDetector',
  'AWS::EC2::NetworkAclEntry',
  'AWS::EC2::SecurityGroupEgress',
  'AWS::EC2::SubnetRouteTableAssociation',
  'AWS::EC2::VPNGatewayRoutePropagation',
  'AWS::ElasticLoadBalancingV2::ListenerCertificate',
  'AWS::IAM::UserToGroupAddition',
  'AWS::Lambda::EventInvokeConfig',
  'AWS::SNS::Subscription',
  'AWS::SNS::TopicPolicy',
  'AWS::SQS::QueuePolicy',
  ...PARENT_SLOT_TYPE_NAMES,
]);

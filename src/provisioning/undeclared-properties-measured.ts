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
 * names the extraneous key; the stack reaches UPDATE_COMPLETE). The two
 * BedrockAgentCore types without a CloudFormation type in us-east-1 (Browser,
 * CodeInterpreter) were not measurable.
 *
 * The 30 types whose bogus key passed the change set were measured at
 * EXECUTION (us-east-1, 2026-12-10, #7949 / #7958): a CREATE (`--on-failure
 * DELETE`) of a template valid except for one bogus top-level key, whose
 * references do not exist so nothing could be created. Without the key, the
 * same template failed on the missing reference.
 *
 * - 26 refused the key, so they are listed below:
 *   - handler `Model validation failed (#: extraneous key [<key>] ...)`: ECS
 *     Service + TaskDefinition, Lambda EventSourceMapping, StepFunctions
 *     StateMachine, KinesisFirehose DeliveryStream, KMS Key + Alias, EFS
 *     FileSystem + AccessPoint, RDS DBProxy + DBProxyTargetGroup, GameLift
 *     GameServerGroup;
 *   - CREATE_FAILED `Properties validation failed ... extraneous key`:
 *     ApiGateway Method, Budgets Budget, EMR Cluster + InstanceFleetConfig +
 *     InstanceGroupConfig;
 *   - CREATE_FAILED `Encountered unsupported propert(y|ies) ...`: ELBv2
 *     ListenerCertificate, DocDB DBCluster, FSx FileSystem, CloudWatch
 *     AnomalyDetector, CloudFormation Stack + WaitCondition, IAM AccessKey +
 *     UserToGroupAddition, Route53 RecordSetGroup.
 * - 4 did NOT refuse it, so they are never checked: EC2 SecurityGroupIngress,
 *   ELBv2 Listener, Route53 HostedZone and WAFv2 WebACL logged `Properties
 *   validation failed ... extraneous key` as a CREATE_IN_PROGRESS warning, and
 *   the handler went on to the service call that failed on the missing
 *   reference, as without the key. With real references they deploy: see
 *   {@link CFN_IGNORED_UNDECLARED_TYPES}.
 *
 * Every registry type, these included, was measured again by #8099 (one
 * CREATE change set per type, never executed): the types it refused are the
 * generated `CFN_REFUSED_UNDECLARED_TYPES` (`top-level-required.generated.ts`),
 * which the pre-flight reads beside this list.
 *
 * cfn-verdict: undeclared-top-level-types (dated in scripts/cfn-verdicts.ts, #8006)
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
  // Measured at execution, #7949 / #7958 (see above).
  'AWS::ApiGateway::Method',
  'AWS::Budgets::Budget',
  'AWS::CloudFormation::Stack',
  'AWS::CloudFormation::WaitCondition',
  'AWS::CloudWatch::AnomalyDetector',
  'AWS::DocDB::DBCluster',
  'AWS::ECS::Service',
  'AWS::ECS::TaskDefinition',
  'AWS::EFS::AccessPoint',
  'AWS::EFS::FileSystem',
  'AWS::ElasticLoadBalancingV2::ListenerCertificate',
  'AWS::EMR::Cluster',
  'AWS::EMR::InstanceFleetConfig',
  'AWS::EMR::InstanceGroupConfig',
  'AWS::FSx::FileSystem',
  'AWS::GameLift::GameServerGroup',
  'AWS::IAM::AccessKey',
  'AWS::IAM::UserToGroupAddition',
  'AWS::KinesisFirehose::DeliveryStream',
  'AWS::KMS::Alias',
  'AWS::KMS::Key',
  'AWS::Lambda::EventSourceMapping',
  'AWS::RDS::DBProxy',
  'AWS::RDS::DBProxyTargetGroup',
  'AWS::Route53::RecordSetGroup',
  'AWS::StepFunctions::StateMachine',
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
 *
 * The same measurement with real resources (us-east-1, 2026-12-10, #7958;
 * one stack created WITH the key, one created without and updated to add it)
 * reached CREATE_COMPLETE and UPDATE_COMPLETE, the key named only in a
 * `Properties validation failed ... extraneous key` IN_PROGRESS event, on EC2
 * SecurityGroupIngress (on a security group in the default VPC), ELBv2
 * Listener (an HTTP fixed-response listener on an internet-facing ALB),
 * Route53 HostedZone (public) and WAFv2 WebACL (REGIONAL, no rules).
 */
export const CFN_IGNORED_UNDECLARED_TYPES: ReadonlySet<string> = new Set([
  'AWS::EC2::SecurityGroup',
  'AWS::EC2::SecurityGroupIngress',
  'AWS::ElasticLoadBalancingV2::Listener',
  'AWS::Logs::LogGroup',
  'AWS::Route53::HostedZone',
  'AWS::WAFv2::WebACL',
]);

/**
 * Types on which CloudFormation was MEASURED to refuse an undeclared member of
 * a CLOSED nested object (us-east-1, 2026-12-10, issue #7944; read by
 * `nested-undeclared-properties.ts`). One template per type put a bogus member
 * in the first closed object of its schema:
 *
 * - 91 types: a CREATE change set (never executed) FAILED early validation
 *   with `Unsupported property [<key>]` at the nested path
 *   (`/Resources/R/Properties/<Prop>` or `/<Prop>/0`).
 * - ECR Repository (all 5 closed paths) and ECS Cluster (all 7): the change
 *   set was created, the CREATE failed before any API call with `Model
 *   validation failed (#: extraneous key [<key>] is not permitted)`.
 * - Route53 RecordSetGroup (`RecordSets[].AZAffinity` and
 *   `RecordSets[].GeoLocation.<bogus>`): the CREATE failed with `Encountered
 *   unsupported property <key>` before the hosted zone was looked up.
 *
 * - 21 types whose undeclared TOP-level key passed change-set validation
 *   (us-east-1, 2026-12-10, issue #7949): a CREATE (`--on-failure DELETE`)
 *   of an otherwise valid template whose references do not exist, so nothing
 *   could be created, failed on the bogus member alone, at change-set early
 *   validation or at execution, at every path tried (1-4 per type, nested
 *   ones included):
 *   - handler `Model validation failed (#: extraneous key [<key>] ...)`: ECS
 *     Service + TaskDefinition, Lambda EventSourceMapping, StepFunctions
 *     StateMachine, KinesisFirehose DeliveryStream, KMS Key, EFS FileSystem +
 *     AccessPoint, RDS DBProxy + DBProxyTargetGroup, GameLift GameServerGroup;
 *   - CREATE_FAILED `Properties validation failed ... extraneous key` or
 *     change-set early validation `Unsupported property`: ApiGateway Method,
 *     Budgets Budget, EMR Cluster + InstanceFleetConfig + InstanceGroupConfig;
 *   - `Encountered unsupported propert(y|ies)` / `Unexpected value(s) found`:
 *     ELBv2 ListenerCertificate, DocDB DBCluster, FSx FileSystem, CloudWatch
 *     AnomalyDetector, CloudFormation Stack.
 *
 * Bounds: for the 91 early-validation types only the FIRST closed object was
 * measured, and for the #7949 types 1-4 paths each; the gate extends that
 * per-type verdict to every nested path of the type. That is inferred: it
 * holds for checks run against the registry schema as a whole (early
 * validation, handler model validation), and is weakest for the
 * `Encountered unsupported` / `Unexpected value(s)` group, whose check
 * CloudFormation runs itself (FSx: 2 of 19 paths, AnomalyDetector: 2 of 11).
 * A hit is refused only once the live `DescribeType` schema confirms it, so a
 * wrong inference refuses only a member such a check accepts although the
 * registry schema lacks it. Every closed path was measured on ECR Repository, ECS
 * Cluster, `AWS::Route53::RecordSet` (`AliasTarget`, `AZAffinity`,
 * `CidrRoutingConfig`, `GeoLocation`: early validation, #7949) and
 * `AWS::ApiGatewayV2::Stage` (`AccessLogSettings`, `DefaultRouteSettings`:
 * early validation, #7949), the last two being types whose top level
 * CloudFormation validates off the registry schema
 * ({@link CFN_ACCEPTED_UNDECLARED}).
 *
 * Measured NOT enforced ({@link CFN_IGNORED_NESTED_UNDECLARED_TYPES}), so
 * never checked. A type with no closed nested object is never checked. Every
 * other registry type's closed objects were measured by #8099 (an undeclared
 * member at every closed path, CREATE change sets never executed): the paths
 * it refused are the generated `CFN_REFUSED_CLOSED_OBJECT_MEMBERS`
 * (`closed-object-members.generated.ts`), read beside this list.
 *
 * cfn-verdict: undeclared-nested-types (dated in scripts/cfn-verdicts.ts, #8006)
 */
export const CFN_ENFORCED_NESTED_UNDECLARED_TYPES: ReadonlySet<string> = new Set([
  'AWS::ApiGateway::Authorizer',
  'AWS::ApiGateway::Deployment',
  'AWS::ApiGateway::RestApi',
  'AWS::ApiGateway::Stage',
  'AWS::ApiGatewayV2::Api',
  'AWS::ApiGatewayV2::Authorizer',
  'AWS::ApiGatewayV2::Integration',
  'AWS::ApiGatewayV2::Stage',
  'AWS::AppConfig::Environment',
  'AWS::AppSync::DataSource',
  'AWS::AppSync::GraphQLApi',
  'AWS::AppSync::Resolver',
  'AWS::AutoScaling::AutoScalingGroup',
  'AWS::BedrockAgentCore::Evaluator',
  'AWS::BedrockAgentCore::Runtime',
  'AWS::CertificateManager::Certificate',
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
  'AWS::EC2::RouteTable',
  'AWS::EC2::Subnet',
  'AWS::EC2::VPC',
  'AWS::EC2::VPCEndpoint',
  'AWS::ECR::Repository',
  'AWS::ECS::Cluster',
  'AWS::ElastiCache::CacheCluster',
  'AWS::ElastiCache::SubnetGroup',
  'AWS::ElasticLoadBalancingV2::LoadBalancer',
  'AWS::ElasticLoadBalancingV2::TargetGroup',
  'AWS::Events::EventBus',
  'AWS::Events::Rule',
  'AWS::Glue::Connection',
  'AWS::Glue::Crawler',
  'AWS::Glue::Database',
  'AWS::Glue::Job',
  'AWS::Glue::SecurityConfiguration',
  'AWS::Glue::Table',
  'AWS::Glue::Trigger',
  'AWS::IAM::Group',
  'AWS::IAM::Role',
  'AWS::IAM::User',
  'AWS::Kinesis::Stream',
  'AWS::Kinesis::StreamConsumer',
  'AWS::Lambda::EventInvokeConfig',
  'AWS::Lambda::Function',
  'AWS::Lambda::LayerVersion',
  'AWS::Lambda::MicrovmImage',
  'AWS::Lambda::NetworkConnector',
  'AWS::Lambda::Url',
  'AWS::Lambda::WebFunctionEndpoint',
  'AWS::Lambda::WebFunctionRevision',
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
  'AWS::Route53::RecordSetGroup',
  'AWS::S3::Bucket',
  'AWS::S3Express::DirectoryBucket',
  'AWS::S3Tables::Table',
  'AWS::S3Tables::TableBucket',
  'AWS::S3Vectors::VectorBucket',
  'AWS::Scheduler::Schedule',
  'AWS::SecretsManager::Secret',
  'AWS::ServiceDiscovery::HttpNamespace',
  'AWS::ServiceDiscovery::PrivateDnsNamespace',
  'AWS::ServiceDiscovery::PublicDnsNamespace',
  'AWS::ServiceDiscovery::Service',
  'AWS::SNS::Topic',
  'AWS::SQS::Queue',
  // Measured at execution, #7949 (see above).
  'AWS::ApiGateway::Method',
  'AWS::Budgets::Budget',
  'AWS::CloudFormation::Stack',
  'AWS::CloudWatch::AnomalyDetector',
  'AWS::DocDB::DBCluster',
  'AWS::ECS::Service',
  'AWS::ECS::TaskDefinition',
  'AWS::EFS::AccessPoint',
  'AWS::EFS::FileSystem',
  'AWS::ElasticLoadBalancingV2::ListenerCertificate',
  'AWS::EMR::Cluster',
  'AWS::EMR::InstanceFleetConfig',
  'AWS::EMR::InstanceGroupConfig',
  'AWS::FSx::FileSystem',
  'AWS::GameLift::GameServerGroup',
  'AWS::KinesisFirehose::DeliveryStream',
  'AWS::KMS::Key',
  'AWS::Lambda::EventSourceMapping',
  'AWS::RDS::DBProxy',
  'AWS::RDS::DBProxyTargetGroup',
  'AWS::StepFunctions::StateMachine',
]);

/**
 * Types on which CloudFormation was MEASURED to IGNORE an undeclared member of
 * a closed nested object, so {@link CFN_ENFORCED_NESTED_UNDECLARED_TYPES}
 * must never list them: the stack went on past a `Properties validation
 * failed ... extraneous key` event (a warning, not a failure) and the resource
 * handler ran without refusing the member.
 *
 * - `AWS::Logs::LogGroup` (`Tags[0]`) and `AWS::EC2::SecurityGroup`
 *   (`SecurityGroupIngress[0]`): CREATE_COMPLETE (2026-12-10, #7944), as their
 *   top-level keys do ({@link CFN_IGNORED_UNDECLARED_TYPES}).
 * - `AWS::ElasticLoadBalancingV2::Listener` (`DefaultActions[0]`,
 *   `DefaultActions[0].FixedResponseConfig`, `Tags[0]`),
 *   `AWS::Route53::HostedZone` (`HostedZoneConfig`, `VPCs[0]`,
 *   `HostedZoneTags[0]`) and `AWS::WAFv2::WebACL` (`VisibilityConfig`,
 *   `Tags[0]`): the CREATE failed only in the service call on a reference
 *   that does not exist (load balancer, VPC, IP set), after the warning
 *   (2026-12-10, #7949).
 */
export const CFN_IGNORED_NESTED_UNDECLARED_TYPES: ReadonlySet<string> = new Set([
  'AWS::EC2::SecurityGroup',
  'AWS::ElasticLoadBalancingV2::Listener',
  'AWS::Logs::LogGroup',
  'AWS::Route53::HostedZone',
  'AWS::WAFv2::WebACL',
]);

/**
 * The hand classification behind `scripts/gen-held-key-creates.ts`
 * (go-to-k/cdkd#7372): for every type with an SDK provider, what its create
 * does when ANOTHER record of the same stack already holds the key it writes.
 * The everyday case is a construct renamed or moved: its new logical id is
 * created, with the same properties, before the old one is deleted.
 *
 *   - `refuses`          — the create fails (AWS answers already-exists /
 *                          conflict / duplicate, or cdkd checks and refuses).
 *   - `adopts-same-id`   — the create succeeds and records the SAME physical
 *                          id as the holder (an idempotent create, an upsert
 *                          keyed on the id): two records name one object.
 *   - `upserts-other-id` — the create overwrites or adds to an object the
 *                          holder also wrote, under a DIFFERENT physical id
 *                          (a policy slot, a group membership).
 *   - `unique`           — every create makes a new AWS object (an AWS-minted
 *                          id, or a key the logical id is part of).
 *
 * An `adopts-same-id` or `upserts-other-id` row needs a `guard`, else the
 * delete of either record (the deploy's cleanup of the old id, a rollback's
 * delete of the new CREATE) removes what the surviving record describes:
 *
 *   - `holder-check` — the provider's delete asks the stack's surviving
 *                      records first (`src/provisioning/surviving-holders.ts`).
 *   - `name-refusal` — the type is in `NAME_ADOPTING_SDK_CREATE_TYPES`
 *                      (`src/deployment/replacement-name-holder/deploy-name.ts`):
 *                      a create with an explicit name any resource holds is
 *                      refused before it is sent (#4180), and a generated
 *                      name carries the logical id.
 *   - `recorded`     — another mechanism, named by `ref` and pinned by a
 *                      `marker` line its `file` must contain.
 *
 * Sources: the provider's create and delete, the SDK model's declared
 * errors, and the probes of #7372 (marked "measured").
 */

export type HeldKeyVerdict = 'refuses' | 'adopts-same-id' | 'upserts-other-id' | 'unique';

export type HeldKeyGuard =
  | { readonly kind: 'holder-check'; readonly file: string }
  | { readonly kind: 'name-refusal' }
  | {
      readonly kind: 'recorded';
      readonly ref: string;
      readonly file: string;
      readonly marker: string;
      readonly why: string;
    };

export interface HeldKeyRow {
  readonly verdict: HeldKeyVerdict;
  /** What the create does on a held key, and why. */
  readonly create: string;
  readonly guard?: HeldKeyGuard;
}

const P = 'src/provisioning/providers';

const unique = (create: string): HeldKeyRow => ({ verdict: 'unique', create });
const refuses = (create: string, guard?: HeldKeyGuard): HeldKeyRow => ({
  verdict: 'refuses',
  create,
  ...(guard !== undefined && { guard }),
});
const named = (create: string): HeldKeyRow => ({
  verdict: 'adopts-same-id',
  create,
  guard: { kind: 'name-refusal' },
});
const holder = (verdict: HeldKeyVerdict, create: string, file: string): HeldKeyRow => ({
  verdict,
  create,
  guard: { kind: 'holder-check', file: `${P}/${file}` },
});
const recorded = (
  verdict: HeldKeyVerdict,
  create: string,
  ref: string,
  file: string,
  marker: string,
  why: string
): HeldKeyRow => ({ verdict, create, guard: { kind: 'recorded', ref, file: `${P}/${file}`, marker, why } });

const MINTED = 'an AWS-minted id per create';
const NAME_TAKEN = 'a taken name is refused (already-exists)';
const CHILD_TAKEN = 'a key its parent already holds is refused (conflict)';
const NO_OP_DELETE = 'its delete sends nothing, so no record removes the shared object';

export const HELD_KEY_CREATES: Readonly<Record<string, HeldKeyRow>> = {
  'AWS::ApiGateway::Account': recorded(
    'adopts-same-id',
    'UpdateAccount overwrites the one account setting; fixed id ApiGatewayAccount',
    '#7322',
    'apigateway/account.ts',
    'sends nothing (go-to-k/cdkd#7322)',
    NO_OP_DELETE
  ),
  'AWS::ApiGateway::Authorizer': unique(MINTED),
  'AWS::ApiGateway::Deployment': unique(MINTED),
  'AWS::ApiGateway::Method': refuses('PutMethod answers ConflictException for a method the resource has'),
  'AWS::ApiGateway::Resource': refuses('CreateResource answers ConflictException for a path part the parent has'),
  'AWS::ApiGateway::RestApi': unique(MINTED),
  'AWS::ApiGateway::Stage': refuses(`CreateStage: ${CHILD_TAKEN}`),
  'AWS::ApiGatewayV2::Api': unique(MINTED),
  'AWS::ApiGatewayV2::Authorizer': unique(MINTED),
  'AWS::ApiGatewayV2::Integration': unique(MINTED),
  'AWS::ApiGatewayV2::Route': refuses(`CreateRoute: ${CHILD_TAKEN} (route key)`),
  'AWS::ApiGatewayV2::Stage': refuses(`CreateStage: ${CHILD_TAKEN}`),
  'AWS::AppConfig::Environment': unique(MINTED),
  'AWS::AppSync::ApiKey': unique(MINTED),
  'AWS::AppSync::DataSource': refuses(`CreateDataSource: ${CHILD_TAKEN} (name)`),
  'AWS::AppSync::GraphQLApi': unique(MINTED),
  'AWS::AppSync::GraphQLSchema': recorded(
    'adopts-same-id',
    'StartSchemaCreation replaces the one schema of the API; the id is the API id',
    'schema deleted with its API',
    'appsync/errors-delete.ts',
    'is deleted with its API, skipping',
    NO_OP_DELETE
  ),
  'AWS::AppSync::Resolver': refuses(`CreateResolver: ${CHILD_TAKEN} (type and field)`),
  'AWS::AutoScaling::AutoScalingGroup': refuses(`CreateAutoScalingGroup: ${NAME_TAKEN}`),
  'AWS::BedrockAgentCore::Browser': recorded(
    'adopts-same-id',
    'reads the AWS-managed default browser; nothing is created',
    'AWS-managed default',
    'agentcore-browser-provider.ts',
    'No-op delete for AWS-managed default browser',
    NO_OP_DELETE
  ),
  'AWS::BedrockAgentCore::CodeInterpreter': recorded(
    'adopts-same-id',
    'reads the AWS-managed default code interpreter; nothing is created',
    'AWS-managed default',
    'agentcore-code-interpreter-provider.ts',
    'No-op delete for AWS-managed default code interpreter',
    NO_OP_DELETE
  ),
  'AWS::BedrockAgentCore::Evaluator': refuses(`CreateEvaluator: ${NAME_TAKEN} (ConflictException, SDK model)`),
  'AWS::BedrockAgentCore::Runtime': refuses(
    'CreateAgentRuntime: a taken name is refused (ConflictException); a template-declared ClientToken reused inside the service idempotency window is answered with the runtime it made, as CloudFormation sends it too'
  ),
  'AWS::Budgets::Budget': refuses(`CreateBudget: ${NAME_TAKEN} (DuplicateRecordException)`),
  'AWS::CertificateManager::Certificate': unique(`${MINTED} (the idempotency token is per create)`),
  'AWS::CloudFormation::Stack': unique('a cdkd child stack keyed on the parent and the logical id'),
  'AWS::CloudFormation::WaitCondition': unique('a cdkd id with a random part per create'),
  'AWS::CloudFormation::WaitConditionHandle': unique('a signal URL with a random key per create'),
  'AWS::CloudFront::CloudFrontOriginAccessIdentity': unique(`${MINTED} (a fresh CallerReference)`),
  'AWS::CloudFront::Distribution': unique(`${MINTED} (a fresh CallerReference); a taken alias is refused`),
  'AWS::CloudFront::OriginAccessControl': refuses(`CreateOriginAccessControl: ${NAME_TAKEN}`),
  'AWS::CloudTrail::Trail': refuses(`CreateTrail: ${NAME_TAKEN}`),
  'AWS::CloudWatch::Alarm': named('PutMetricAlarm overwrites the alarm of that name'),
  'AWS::CloudWatch::AnomalyDetector': holder(
    'adopts-same-id',
    'PutAnomalyDetector upserts the model of a metric descriptor, which the id encodes (measured)',
    'cloudwatch-anomaly-detector-provider.ts'
  ),
  'AWS::CodeBuild::Project': refuses(`CreateProject: ${NAME_TAKEN}`),
  'AWS::CodeCommit::Repository': refuses(`CreateRepository: ${NAME_TAKEN}`),
  'AWS::Cognito::UserPool': unique(MINTED),
  'AWS::Connect::Instance': unique(`${MINTED}; a taken InstanceAlias is refused`),
  'AWS::DLM::LifecyclePolicy': unique(`${MINTED}; a second default policy of a resource type is refused`),
  'AWS::DocDB::DBCluster': refuses(`CreateDBCluster: ${NAME_TAKEN}`),
  'AWS::DocDB::DBInstance': refuses(`CreateDBInstance: ${NAME_TAKEN}`),
  'AWS::DocDB::DBSubnetGroup': refuses(`CreateDBSubnetGroup: ${NAME_TAKEN}`),
  'AWS::DynamoDB::GlobalTable': refuses(`CreateTable: ${NAME_TAKEN} (ResourceInUseException)`),
  'AWS::DynamoDB::Table': refuses(`CreateTable: ${NAME_TAKEN} (ResourceInUseException)`),
  'AWS::EC2::EIP': unique(MINTED),
  'AWS::EC2::Instance': unique(MINTED),
  'AWS::EC2::InternetGateway': unique(MINTED),
  'AWS::EC2::NatGateway': unique(MINTED),
  'AWS::EC2::NetworkAcl': unique(MINTED),
  'AWS::EC2::NetworkAclEntry': refuses('CreateNetworkAclEntry refuses a rule number the ACL has'),
  'AWS::EC2::Route': refuses('CreateRoute answers RouteAlreadyExists'),
  'AWS::EC2::RouteTable': unique(MINTED),
  'AWS::EC2::SecurityGroup': refuses(`CreateSecurityGroup: ${NAME_TAKEN} (InvalidGroup.Duplicate); a generated name carries the logical id`),
  'AWS::EC2::SecurityGroupIngress': recorded(
    'adopts-same-id',
    'an identical rule is shared: the create meets InvalidPermission.Duplicate and adopts the rule a stack record holds',
    '#4492',
    'ec2/sg-ingress-update.ts',
    'go-to-k/cdkd#4492: another record of this stack that outlives this',
    'its delete leaves a rule a surviving record of the stack holds'
  ),
  'AWS::EC2::Subnet': refuses('CreateSubnet refuses an overlapping CIDR (InvalidSubnet.Conflict)'),
  'AWS::EC2::SubnetNetworkAclAssociation': holder(
    'upserts-other-id',
    'ReplaceNetworkAclAssociation moves the subnet whatever association it is on, and mints a new association id',
    'ec2/network-acl.ts'
  ),
  'AWS::EC2::SubnetRouteTableAssociation': refuses('AssociateRouteTable answers Resource.AlreadyAssociated'),
  'AWS::EC2::VPC': unique(MINTED),
  'AWS::EC2::VPCEndpoint': unique(MINTED),
  'AWS::EC2::VPCGatewayAttachment': holder(
    'adopts-same-id',
    'AttachVpnGateway succeeds on a gateway attached to the same VPC (measured); AttachInternetGateway answers Resource.AlreadyAssociated (measured)',
    'ec2/gateway-attachment.ts'
  ),
  'AWS::EC2::VPNGatewayRoutePropagation': holder(
    'upserts-other-id',
    'EnableVgwRoutePropagation succeeds on a table already propagating the gateway (measured)',
    'ec2-vpn-gateway-route-propagation-provider.ts'
  ),
  'AWS::ECR::Repository': refuses(`CreateRepository: ${NAME_TAKEN}`),
  'AWS::ECS::Cluster': named('CreateCluster hands back the cluster of that name'),
  'AWS::ECS::Service': holder(
    'adopts-same-id',
    'CreateService with identical parameters hands back the ACTIVE service of that name',
    'ecs/service-delete.ts'
  ),
  'AWS::ECS::TaskDefinition': unique('RegisterTaskDefinition mints a new revision'),
  'AWS::EFS::AccessPoint': unique(`${MINTED} (the client token carries the logical id)`),
  'AWS::EFS::FileSystem': unique(`${MINTED} (the creation token carries the logical id)`),
  'AWS::EFS::MountTarget': refuses('CreateMountTarget answers MountTargetConflict for an AZ the file system has one in'),
  'AWS::ElastiCache::CacheCluster': refuses(`CreateCacheCluster: ${NAME_TAKEN}`),
  'AWS::ElastiCache::SubnetGroup': refuses(`CreateCacheSubnetGroup: ${NAME_TAKEN}`),
  'AWS::ElasticLoadBalancingV2::Listener': holder(
    'adopts-same-id',
    'CreateListener with identical settings hands back the listener on the port; other settings answer DuplicateListener',
    'elbv2/listener.ts'
  ),
  'AWS::ElasticLoadBalancingV2::ListenerCertificate': holder(
    'upserts-other-id',
    'AddListenerCertificates succeeds on a certificate the listener holds',
    'elbv2-listener-certificate-provider.ts'
  ),
  'AWS::ElasticLoadBalancingV2::LoadBalancer': named('CreateLoadBalancer with identical settings hands back the load balancer of that name'),
  'AWS::ElasticLoadBalancingV2::TargetGroup': named('CreateTargetGroup with identical settings hands back the target group of that name'),
  'AWS::EMR::Cluster': unique(MINTED),
  'AWS::EMR::InstanceFleetConfig': refuses('AddInstanceFleet refuses a second fleet of a type'),
  'AWS::EMR::InstanceGroupConfig': refuses('AddInstanceGroups refuses a second MASTER / CORE group; a TASK group is new each time'),
  'AWS::Events::Archive': refuses(`CreateArchive: ${NAME_TAKEN}`),
  'AWS::Events::EventBus': refuses(`CreateEventBus: ${NAME_TAKEN}`),
  'AWS::Events::Rule': named('PutRule overwrites the rule of that name'),
  'AWS::FSx::FileSystem': unique(`${MINTED} (the client token carries the logical id)`),
  'AWS::GameLift::GameServerGroup': refuses(
    `CreateGameServerGroup: ${NAME_TAKEN} (ConflictException)`
  ),
  'AWS::Glue::Connection': refuses(`CreateConnection: ${NAME_TAKEN}`),
  'AWS::Glue::Crawler': refuses(`CreateCrawler: ${NAME_TAKEN}`),
  'AWS::Glue::Database': refuses(`CreateDatabase: ${NAME_TAKEN}`),
  'AWS::Glue::Job': refuses(`CreateJob: ${NAME_TAKEN}`),
  'AWS::Glue::SecurityConfiguration': refuses(`CreateSecurityConfiguration: ${NAME_TAKEN}`),
  'AWS::Glue::Table': refuses(`CreateTable: ${NAME_TAKEN}`),
  'AWS::Glue::Trigger': refuses(`CreateTrigger: ${NAME_TAKEN}`),
  'AWS::Glue::Workflow': refuses(`CreateWorkflow: ${NAME_TAKEN}`),
  'AWS::IAM::AccessKey': unique(MINTED),
  'AWS::IAM::Group': refuses(`CreateGroup: ${NAME_TAKEN} (EntityAlreadyExists)`),
  'AWS::IAM::InstanceProfile': refuses(`CreateInstanceProfile: ${NAME_TAKEN} (EntityAlreadyExists)`),
  'AWS::IAM::ManagedPolicy': refuses(`CreatePolicy: ${NAME_TAKEN} (EntityAlreadyExists)`),
  'AWS::IAM::Policy': recorded(
    'adopts-same-id',
    'Put*Policy overwrites an inline policy of an explicit name on a shared principal',
    '#4156',
    'iam-policy/delete.ts',
    'context?.inlinePolicyClaimed?.(kind, name, policyName) === true',
    'its delete keeps a policy name another resource of the deploy has written'
  ),
  'AWS::IAM::Role': refuses(`CreateRole: ${NAME_TAKEN} (EntityAlreadyExists)`),
  'AWS::IAM::User': refuses(`CreateUser: ${NAME_TAKEN} (EntityAlreadyExists)`),
  'AWS::IAM::UserToGroupAddition': holder(
    'upserts-other-id',
    'AddUserToGroup succeeds for a member of the group (measured); the id is the logical id',
    'iam-user-group/user-to-group-addition.ts'
  ),
  'AWS::Kinesis::Stream': refuses(`CreateStream: ${NAME_TAKEN} (ResourceInUseException)`),
  'AWS::Kinesis::StreamConsumer': refuses(`RegisterStreamConsumer: ${NAME_TAKEN} (ResourceInUseException)`),
  'AWS::KinesisFirehose::DeliveryStream': refuses(`CreateDeliveryStream: ${NAME_TAKEN} (ResourceInUseException)`),
  'AWS::KMS::Alias': refuses(`CreateAlias: ${NAME_TAKEN}`),
  'AWS::KMS::Key': unique(MINTED),
  'AWS::Lambda::EventInvokeConfig': holder(
    'adopts-same-id',
    'PutFunctionEventInvokeConfig upserts the configuration of a function + qualifier, which the id names',
    'lambda-event-invoke-config-provider.ts'
  ),
  'AWS::Lambda::EventSourceMapping': refuses(`${MINTED}; a second mapping of one source and function is refused (ResourceConflictException)`),
  'AWS::Lambda::Function': refuses(`CreateFunction: ${NAME_TAKEN} (ResourceConflictException)`),
  'AWS::Lambda::LayerVersion': unique('PublishLayerVersion mints a new version'),
  'AWS::Lambda::MicrovmImage': refuses(`CreateMicrovmImage: ${NAME_TAKEN} (ConflictException, SDK model)`),
  'AWS::Lambda::NetworkConnector': refuses(`CreateNetworkConnector: ${NAME_TAKEN} (conflict)`),
  'AWS::Lambda::Permission': unique('the statement id carries the logical id'),
  'AWS::Lambda::Url': refuses('CreateFunctionUrlConfig refuses a function that has one (ResourceConflictException)'),
  'AWS::Lambda::WebFunctionEndpoint': refuses(`CreateWebFunctionEndpoint: ${CHILD_TAKEN} (ConflictException, SDK model)`),
  'AWS::Lambda::WebFunctionRevision': unique('CreateWebFunctionRevision mints a new revision'),
  'AWS::Lightsail::Alarm': named('PutAlarm overwrites the alarm of that name'),
  'AWS::Logs::Delivery': refuses('CreateDelivery refuses a source and destination pair that has one (ConflictException)'),
  'AWS::Logs::DeliveryDestination': refuses(
    'PutDeliveryDestination would upsert, so cdkd reads the name first and refuses a taken one',
    {
      kind: 'recorded',
      ref: 'refuseExisting',
      file: `${P}/logs-delivery-destination-provider.ts`,
      marker: 'await this.refuseExisting(name, resourceType, logicalId);',
      why: 'its create refuses a name any resource holds',
    }
  ),
  'AWS::Logs::DeliverySource': refuses(
    'PutDeliverySource would upsert, so cdkd reads the name first and refuses a taken one',
    {
      kind: 'recorded',
      ref: 'refuseExisting',
      file: `${P}/logs-delivery-source-provider.ts`,
      marker: 'await this.refuseExisting(name, resourceType, logicalId);',
      why: 'its create refuses a name any resource holds',
    }
  ),
  'AWS::Logs::LogGroup': named('CreateLogGroup refuses a taken name itself (#6655); kept in the set for the create-time question'),
  'AWS::Neptune::DBCluster': refuses(`CreateDBCluster: ${NAME_TAKEN}`),
  'AWS::Neptune::DBInstance': refuses(`CreateDBInstance: ${NAME_TAKEN}`),
  'AWS::Neptune::DBSubnetGroup': refuses(`CreateDBSubnetGroup: ${NAME_TAKEN}`),
  'AWS::Pipes::Pipe': refuses(`CreatePipe: ${NAME_TAKEN} (ConflictException)`),
  'AWS::RDS::DBCluster': refuses(`CreateDBCluster: ${NAME_TAKEN}`),
  'AWS::RDS::DBInstance': refuses(`CreateDBInstance: ${NAME_TAKEN}`),
  'AWS::RDS::DBProxy': refuses(`CreateDBProxy: ${NAME_TAKEN}`),
  'AWS::RDS::DBProxyEndpoint': refuses(`CreateDBProxyEndpoint: ${NAME_TAKEN}`),
  'AWS::RDS::DBProxyTargetGroup': refuses(
    'RegisterDBProxyTargets refuses a target the proxy has (DBProxyTargetAlreadyRegisteredFault, SDK model); a group declaring no target registers and deregisters nothing'
  ),
  'AWS::RDS::DBSubnetGroup': refuses(`CreateDBSubnetGroup: ${NAME_TAKEN}`),
  'AWS::Route53::HostedZone': unique(`${MINTED} (the CallerReference carries the logical id)`),
  'AWS::Route53::RecordSet': refuses('ChangeResourceRecordSets CREATE refuses a record that exists'),
  'AWS::Route53::RecordSetGroup': refuses('ChangeResourceRecordSets CREATE refuses a record that exists'),
  'AWS::S3::Bucket': named('CreateBucket answers BucketAlreadyOwnedByYou for a bucket of this account'),
  'AWS::S3::BucketPolicy': refuses('another record holding the bucket policy is refused before PutBucketPolicy', {
    kind: 'recorded',
    ref: '#6109',
    file: `${P}/s3-bucket-policy-provider.ts`,
    marker: 'await this.decideOnExistingPolicy(',
    why: 'its create refuses a bucket whose policy another record holds',
  }),
  'AWS::S3Express::DirectoryBucket': refuses(`CreateBucket: ${NAME_TAKEN}`),
  'AWS::S3Tables::Namespace': refuses(`CreateNamespace: ${CHILD_TAKEN}`),
  'AWS::S3Tables::Table': refuses(`CreateTable: ${CHILD_TAKEN}`),
  'AWS::S3Tables::TableBucket': refuses(`CreateTableBucket: ${NAME_TAKEN}`),
  'AWS::S3Vectors::VectorBucket': refuses(`CreateVectorBucket: ${NAME_TAKEN}`),
  'AWS::Scheduler::Schedule': refuses(`CreateSchedule: ${NAME_TAKEN} (ConflictException)`),
  'AWS::SecretsManager::Secret': refuses(`CreateSecret: ${NAME_TAKEN} (ResourceExistsException)`),
  'AWS::ServiceDiscovery::HttpNamespace': refuses(`CreateHttpNamespace: ${NAME_TAKEN}`),
  'AWS::ServiceDiscovery::PrivateDnsNamespace': refuses(`CreatePrivateDnsNamespace: ${NAME_TAKEN}`),
  'AWS::ServiceDiscovery::PublicDnsNamespace': refuses(`CreatePublicDnsNamespace: ${NAME_TAKEN}`),
  'AWS::ServiceDiscovery::Service': refuses(`CreateService: ${NAME_TAKEN} in the namespace`),
  'AWS::SNS::Subscription': holder(
    'adopts-same-id',
    'Subscribe hands back the subscription of a topic + endpoint (#7371)',
    'sns-subscription-provider.ts'
  ),
  'AWS::SNS::Topic': named('CreateTopic hands back the topic of that name'),
  'AWS::SNS::TopicPolicy': holder(
    'upserts-other-id',
    'SetTopicAttributes overwrites the one policy of each topic (#7371)',
    'sns-topic-policy-provider.ts'
  ),
  'AWS::SQS::Queue': named('CreateQueue hands back the queue of that name'),
  'AWS::SQS::QueuePolicy': holder(
    'upserts-other-id',
    'SetQueueAttributes overwrites the one policy of each queue (#7371)',
    'sqs-queue-policy-provider.ts'
  ),
  'AWS::SSM::Document': refuses('CreateDocument answers DocumentAlreadyExists on a taken name'),
  'AWS::SSM::Parameter': refuses('PutParameter with Overwrite false answers ParameterAlreadyExists'),
  'AWS::StepFunctions::StateMachine': named('CreateStateMachine hands back an identical state machine of that name'),
  'AWS::WAFv2::WebACL': refuses(`CreateWebACL: ${NAME_TAKEN} (WAFDuplicateItemException)`),
};

/**
 * Types routed through Cloud Control that #7372 named or measured. They are
 * outside the table's population (no SDK provider), and listed for the
 * record: `CloudControlProvider.delete` leaves a record whose identifier
 * another surviving Cloud Control record of the type carries, which covers
 * every `adopts-same-id` create there.
 */
export const CLOUD_CONTROL_MEASURED: ReadonlyArray<readonly [string, HeldKeyVerdict, string]> = [
  ['AWS::EC2::VPCDHCPOptionsAssociation', 'adopts-same-id', 'the create answers SUCCESS with the held identifier, and a delete puts the VPC back on the default options (measured); a replacement under a new identifier is CLOUD_CONTROL_SLOTS (#8076)'],
  ['AWS::EC2::EIPAssociation', 'refuses', 'the create answers AlreadyExists for an address already associated (measured)'],
  ['AWS::ECS::ClusterCapacityProviderAssociations', 'refuses', 'the create answers AlreadyExists for a cluster that has associations (measured)'],
  ['AWS::Logs::ResourcePolicy', 'refuses', 'the create answers AlreadyExists for a taken PolicyName (measured)'],
];

/**
 * go-to-k/cdkd#8076: what a Cloud Control create of a parent-slot shaped type
 * does on a parent another record of the stack already holds a value in. The
 * population is every registry type with no SDK provider whose primary
 * identifier is COMPOSITE (`tests/fixtures/cfn-primary-identifiers.json`)
 * and whose name ends in `Association(s)` or `Attachment`: only a composite
 * identifier can name the value as well as the parent, so only there can a
 * replacement put a SECOND record, under a different identifier, on one
 * slot. A single-key identifier is #7372's same-id case (the delete's holder
 * check), and a minted one is never shared.
 *
 *   - `overwrites-slot` — the create replaces the parent's one value under a
 *                         new identifier; the type needs an entry in
 *                         `PARENT_SLOT_TYPES`
 *                         (`src/provisioning/cloud-control/parent-slot.ts`),
 *                         which checks the slot before the delete and in the
 *                         rollback's survivor probe.
 *   - `refuses`         — a create on an occupied parent is refused.
 *   - `member`          — the parent holds many; each record names its own.
 *   - `same-id`         — the identifier is the slot key alone, so two
 *                         records on one slot carry one identifier.
 *   - `minted-id`       — the identifier carries an AWS-minted id.
 *
 * Each row names its evidence: measured, documented (the service API
 * reference), or inferred (the identifier and the call's documented shape).
 * BOUND: the name filter decides the population; a slot type named otherwise
 * is not caught.
 */
export type ParentSlotVerdict = 'overwrites-slot' | 'refuses' | 'member' | 'same-id' | 'minted-id';

export const PARENT_SLOT_NAME = /(?:Association|Associations|Attachment)$/;

export const CLOUD_CONTROL_SLOTS: Readonly<Record<string, readonly [ParentSlotVerdict, string]>> = {
  'AWS::AppStream::ApplicationEntitlementAssociation': ['member', 'Id is the full tuple; each record names its own member (inferred)'],
  'AWS::AppStream::ApplicationFleetAssociation': ['member', 'Id is the full tuple (fleet, application); many per fleet (inferred)'],
  'AWS::AppStream::StackFleetAssociation': ['member', 'Id is the full tuple (fleet, stack); many stacks per fleet (inferred)'],
  'AWS::AppStream::StackUserAssociation': ['member', 'Id is the full tuple (stack, user, auth type) (inferred)'],
  'AWS::CleanRooms::ConfiguredTableAssociation': ['member', 'Id plus membership; many table associations per membership (inferred)'],
  'AWS::CleanRooms::IdNamespaceAssociation': ['member', 'Id plus membership; many per membership (inferred)'],
  'AWS::Cognito::UserPoolClientSessionConfigurationAttachment': ['same-id', 'Id is pool id plus client id (the slot key); settings update in place (inferred)'],
  'AWS::Cognito::UserPoolRiskConfigurationAttachment': ['same-id', 'Id is pool id plus client id (slot key); config updates in place (inferred)'],
  'AWS::Cognito::UserPoolUICustomizationAttachment': ['same-id', 'Id is pool id plus client id (slot key); CSS updates in place (inferred)'],
  'AWS::Cognito::UserPoolUserToGroupAttachment': ['member', 'Id is (pool, group, user); a pool holds many memberships (inferred)'],
  'AWS::Connect::DataLakeAssociation': ['member', 'Id is (instance, dataset, target account); many per instance (inferred)'],
  'AWS::Connect::IntegrationAssociation': ['member', 'Id is (instance, type, integration ARN); many per instance (inferred)'],
  'AWS::Deadline::QueueFleetAssociation': ['member', 'Id is (farm, fleet, queue); many per queue (inferred)'],
  'AWS::Deadline::QueueLimitAssociation': ['member', 'Id is (farm, limit, queue); many per queue (inferred)'],
  'AWS::DevOpsAgent::Association': ['minted-id', 'AssociationId minted within an agent space; many per space (inferred)'],
  'AWS::EC2::ClientVpnTargetNetworkAssociation': ['minted-id', 'AssociationId minted; a second association for the same AZ/subnet refuses (DuplicateSubnet/limit) (inferred)'],
  'AWS::EC2::EnclaveCertificateIamRoleAssociation': ['member', 'Id is (certificate ARN, role ARN); a cert holds many role associations (inferred)'],
  'AWS::EC2::RouteServerAssociation': ['member', 'Id is (route server, VPC); the VPC key is part of the id (inferred)'],
  'AWS::EC2::SecurityGroupVpcAssociation': ['member', 'Id is (group, VPC); a group associates with many VPCs (inferred)'],
  'AWS::EC2::TransitGatewayMulticastDomainAssociation': ['member', 'Id is (domain, attachment, subnet); many subnets per domain (inferred)'],
  'AWS::EC2::TransitGatewayPolicyTableAssociation': ['refuses', 'Analogue of the RT association: attachment holds one policy table; id includes both (not read from API doc) (inferred)'],
  'AWS::EC2::TransitGatewayRouteTableAssociation': ['refuses', 'API doc: "You can associate only one route table with an attachment"; id is (RT, attachment) so second create is refused, error code not documented (documented)'],
  'AWS::EC2::VPCDHCPOptionsAssociation': ['overwrites-slot', 'AssociateDhcpOptions replaces the one options set of the VPC; the delete of the old identifier puts the VPC on default (measured, #8076)'],
  'AWS::EC2::VolumeAttachment': ['refuses', 'Id is (volume, instance); non-multi-attach volume in use is refused (VolumeInUse); instance holds many volumes (inferred)'],
  'AWS::ECS::GatewayClusterAssociations': ['member', 'Id is (gateway, cluster) (inferred)'],
  'AWS::GuardDuty::CustomDetectionRuleAssociation': ['minted-id', 'AssociationId minted within a rule (inferred)'],
  'AWS::IoT::PolicyPrincipalAttachment': ['member', 'Id is (policy, principal); many principals per policy (inferred)'],
  'AWS::IoT::ThingPrincipalAttachment': ['member', 'Id is (thing, principal); many principals per thing (inferred)'],
  'AWS::LakeFormation::TagAssociation': ['member', 'Id is (resource, tags); a resource holds many LF-tags (inferred)'],
  'AWS::NetworkManager::ContextStoreAssociation': ['member', 'Id is (context store, resource ARN) (inferred)'],
  'AWS::NetworkManager::CoreNetworkPrefixListAssociation': ['member', 'Id is (core network, prefix list ARN) (inferred)'],
  'AWS::NetworkManager::CustomerGatewayAssociation': ['same-id', 'Id is (global network, customer gateway ARN); DeviceId (the slot value) is not in the id (inferred)'],
  'AWS::NetworkManager::LinkAssociation': ['member', 'Id is (global network, device, link) (inferred)'],
  'AWS::Notifications::ChannelAssociation': ['member', 'Id is (channel ARN, configuration ARN); many per configuration (inferred)'],
  'AWS::Notifications::ManagedNotificationAccountContactAssociation': ['member', 'Id is (configuration ARN, contact identifier) (inferred)'],
  'AWS::Notifications::ManagedNotificationAdditionalChannelAssociation': ['member', 'Id is (channel ARN, configuration ARN) (inferred)'],
  'AWS::Notifications::OrganizationalUnitAssociation': ['member', 'Id is (configuration ARN, OU id) (inferred)'],
  'AWS::RAM::PermissionAssociation': ['member', 'Id is (share ARN, permission ARN); a share holds one permission per resource type but the permission is in the id (inferred)'],
  'AWS::RAM::PrincipalAssociation': ['member', 'Id is (share ARN, principal) (inferred)'],
  'AWS::RAM::ResourceAssociation': ['member', 'Id is (share ARN, resource ARN) (inferred)'],
  'AWS::RAM::SourceAssociation': ['member', 'Id is (share ARN, source id) (inferred)'],
  'AWS::ServiceCatalog::PortfolioPrincipalAssociation': ['member', 'Id is (portfolio, principal ARN) (inferred)'],
  'AWS::ServiceCatalog::PortfolioProductAssociation': ['member', 'Id is (portfolio, product) (inferred)'],
  'AWS::ServiceCatalog::ServiceActionAssociation': ['member', 'Id is (product, artifact, service action) (inferred)'],
  'AWS::ServiceCatalog::TagOptionAssociation': ['member', 'Id is (tag option, resource) (inferred)'],
  'AWS::ServiceCatalogAppRegistry::AttributeGroupAssociation': ['member', 'Id is (application ARN, attribute group ARN) (inferred)'],
  'AWS::ServiceCatalogAppRegistry::ResourceAssociation': ['member', 'Id is (application ARN, resource ARN, type) (inferred)'],
  'AWS::WAFv2::WebACLAssociation': ['overwrites-slot', 'AssociateWebACL replaces the one web ACL of the resource; a read of the old identifier still answers, its delete answers NotFound (measured, #8076)'],
  'AWS::Wisdom::AssistantAssociation': ['minted-id', 'Id minted within an assistant (inferred)'],
  'AWS::WorkspacesInstances::VolumeAssociation': ['member', 'Id is (instance, volume, device) (inferred)'],
};

/**
 * go-to-k/cdkd#7433: what CloudFormation does when the key an `adopts-same-id`
 * / `upserts-other-id` row's create writes is held by an object OUTSIDE the
 * stack (another stack, another state backend, one made by hand). The guards
 * above protect a holder that is another record of the stack; this decides
 * whether cdkd must also refuse a holder outside it, before the create:
 *
 *   - `cfn-adopts`        — CloudFormation lands on it too, and its delete
 *                           removes it: parity, no guard.
 *   - `cfn-refuses`       — CloudFormation refuses ("... already exists"), so
 *                           must cdkd: the row's `name-refusal` guard, or a
 *                           create-side `guard` (`file` + `marker`).
 *   - `aws-refuses`       — the service's own create refuses it (measured).
 *   - `no-outside-holder` — nothing outside the stack can hold the key.
 *
 * Every verdict names its evidence: a live A/B posted on #7433 or #7432
 * ("measured"), or why the key cannot be held outside. A `guard` marker is a
 * CALL in the guard's code, never a comment, so deleting the refusal fails.
 */
export type ForeignHolderVerdict = 'cfn-adopts' | 'cfn-refuses' | 'aws-refuses' | 'no-outside-holder';

export interface ForeignHolderRow {
  readonly verdict: ForeignHolderVerdict;
  readonly evidence: string;
  /** The create-side refusal of a `cfn-refuses` row without a `name-refusal` guard. */
  readonly guard?: { readonly file: string; readonly marker: string };
}

const MEASURED_7433 = 'measured, A/B comments on #7433';
const cfnAdopts = (evidence: string): ForeignHolderRow => ({ verdict: 'cfn-adopts', evidence });
const nameRefused: ForeignHolderRow = {
  verdict: 'cfn-refuses',
  evidence: 'an explicit name any resource holds is refused (#4180); a generated name carries the stack instance id (#5064)',
};
const refusedAt = (evidence: string, file: string, marker: string): ForeignHolderRow => ({
  verdict: 'cfn-refuses',
  evidence,
  guard: { file: `${P}/${file}`, marker },
});

export const FOREIGN_HOLDER: Readonly<Record<string, ForeignHolderRow>> = {
  'AWS::ApiGateway::Account': cfnAdopts('a region singleton every stack writes; CloudFormation updates it in place too (#7322)'),
  'AWS::AppSync::GraphQLSchema': cfnAdopts(`StartSchemaCreation replaces the API's schema under both (${MEASURED_7433})`),
  'AWS::BedrockAgentCore::Browser': {
    verdict: 'no-outside-holder',
    evidence: 'reads the AWS-managed default; nothing is created or deleted',
  },
  'AWS::BedrockAgentCore::CodeInterpreter': {
    verdict: 'no-outside-holder',
    evidence: 'reads the AWS-managed default; nothing is created or deleted',
  },
  'AWS::CloudWatch::Alarm': nameRefused,
  'AWS::CloudWatch::AnomalyDetector': cfnAdopts('PutAnomalyDetector upserts under both, and both deletes remove it (measured on #7432)'),
  'AWS::EC2::SecurityGroupIngress': refusedAt(
    'a duplicate rule is InvalidPermission.Duplicate; cdkd takes one back only on its own evidence (#4355, #4492)',
    'ec2/sg-ingress-create.ts',
    'this.resolveDuplicateIngress('
  ),
  'AWS::EC2::SubnetNetworkAclAssociation': refusedAt(
    `a subnet on a non-default network ACL refuses with AlreadyExists (${MEASURED_7433})`,
    'ec2/network-acl.ts',
    'throw foreignHolderRefusal('
  ),
  'AWS::EC2::VPCGatewayAttachment': {
    verdict: 'aws-refuses',
    evidence: `AttachInternetGateway refuses a gateway already attached (${MEASURED_7433})`,
  },
  'AWS::EC2::VPNGatewayRoutePropagation': cfnAdopts(`EnableVgwRoutePropagation succeeds on a propagation already enabled under both (${MEASURED_7433})`),
  'AWS::ECS::Cluster': nameRefused,
  'AWS::ECS::Service': {
    verdict: 'aws-refuses',
    evidence: 'CreateService refuses a service name the cluster holds, even with identical settings (AWS refusal measured live, comment on #7433)',
  },
  'AWS::ElasticLoadBalancingV2::Listener': refusedAt(
    `an identical listener on the port refuses with AlreadyExists (${MEASURED_7433})`,
    'elbv2/listener.ts',
    'throw foreignHolderRefusal('
  ),
  'AWS::ElasticLoadBalancingV2::ListenerCertificate': cfnAdopts(`AddListenerCertificates succeeds on a certificate already added, and both deletes remove it (${MEASURED_7433})`),
  'AWS::ElasticLoadBalancingV2::LoadBalancer': nameRefused,
  'AWS::ElasticLoadBalancingV2::TargetGroup': nameRefused,
  'AWS::Events::Rule': nameRefused,
  'AWS::IAM::Policy': refusedAt(
    'a principal holding the inline policy name refuses ("The policy X already exists on the role Y", measured on #7432)',
    'iam-policy/existing-holder.ts',
    'new ForeignInlinePolicyError('
  ),
  'AWS::IAM::UserToGroupAddition': cfnAdopts(`AddUserToGroup succeeds on a member, and both deletes remove it (${MEASURED_7433})`),
  'AWS::Lambda::EventInvokeConfig': cfnAdopts('PutFunctionEventInvokeConfig upserts under both, and both deletes remove it (measured on #7432)'),
  'AWS::Lightsail::Alarm': nameRefused,
  'AWS::Logs::LogGroup': nameRefused,
  'AWS::S3::Bucket': nameRefused,
  'AWS::SNS::Subscription': cfnAdopts(`Subscribe hands back the existing subscription under both, and both deletes unsubscribe it (${MEASURED_7433})`),
  'AWS::SNS::Topic': nameRefused,
  'AWS::SNS::TopicPolicy': cfnAdopts(`SetTopicAttributes overwrites the policy under both (${MEASURED_7433})`),
  'AWS::SQS::Queue': nameRefused,
  'AWS::SQS::QueuePolicy': cfnAdopts(`SetQueueAttributes overwrites the policy under both (${MEASURED_7433})`),
  'AWS::StepFunctions::StateMachine': nameRefused,
};

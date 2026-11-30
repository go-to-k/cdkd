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
  'AWS::EC2::SubnetNetworkAclAssociation': recorded(
    'upserts-other-id',
    'ReplaceNetworkAclAssociation moves the subnet and mints a new association id',
    'retired association id',
    'ec2/network-acl.ts',
    'AssociationId: physicalId,',
    'the replace retires the association id the old record holds, so its delete addresses nothing (not found)'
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
  ['AWS::EC2::VPCDHCPOptionsAssociation', 'adopts-same-id', 'the create answers SUCCESS with the held identifier, and a delete puts the VPC back on the default options (measured)'],
  ['AWS::EC2::EIPAssociation', 'refuses', 'the create answers AlreadyExists for an address already associated (measured)'],
  ['AWS::ECS::ClusterCapacityProviderAssociations', 'refuses', 'the create answers AlreadyExists for a cluster that has associations (measured)'],
  ['AWS::Logs::ResourcePolicy', 'refuses', 'the create answers AlreadyExists for a taken PolicyName (measured)'],
];

/**
 * `adopts-same-id` / `upserts-other-id` rows need a guard, else deleting either record removes
 * what the survivor describes.
 */

export type HeldKeyVerdict = 'refuses' | 'adopts-same-id' | 'upserts-other-id' | 'unique';

export type HeldKeyGuard =
  | { readonly kind: 'holder-check'; readonly file: string }
  | { readonly kind: 'name-refusal' }
  /** `leavingSharedIds` around every engine delete: the id names the whole object. */
  | { readonly kind: 'engine' }
  | {
      readonly kind: 'recorded';
      readonly ref: string;
      readonly file: string;
      readonly marker: string;
      readonly why: string;
    };

export interface HeldKeyRow {
  readonly verdict: HeldKeyVerdict;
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
const sameId = (create: string): HeldKeyRow => ({
  verdict: 'adopts-same-id',
  create,
  guard: { kind: 'engine' },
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
    'held-key guard: sends nothing',
    NO_OP_DELETE
  ),
  'AWS::ApiGateway::Authorizer': unique(MINTED),
  'AWS::ApiGateway::Deployment': unique(MINTED),
  'AWS::ApiGateway::Method': refuses('PutMethod answers ConflictException for a method the resource has (measured, #9709)'),
  'AWS::ApiGateway::Resource': refuses('CreateResource answers ConflictException for a path part the parent has (measured, #9709)'),
  'AWS::ApiGateway::RestApi': unique(MINTED),
  'AWS::ApiGateway::Stage': refuses(`CreateStage: ${CHILD_TAKEN} (measured, #9709)`),
  'AWS::ApiGatewayV2::Api': unique(MINTED),
  'AWS::ApiGatewayV2::Authorizer': unique(MINTED),
  'AWS::ApiGatewayV2::Integration': unique(MINTED),
  'AWS::ApiGatewayV2::Route': refuses(`CreateRoute: ${CHILD_TAKEN} (route key) (measured, #9709)`),
  'AWS::ApiGatewayV2::Stage': refuses(`CreateStage: ${CHILD_TAKEN} (measured, #9709)`),
  'AWS::AppConfig::Environment': refuses('CreateEnvironment: a name the application holds is refused (already-exists) (BadRequestException) (measured, #9992)'),
  'AWS::AppSync::ApiKey': unique(MINTED),
  'AWS::AppSync::DataSource': refuses(`CreateDataSource: ${CHILD_TAKEN} (name) (measured, #9709)`),
  'AWS::AppSync::GraphQLApi': unique(MINTED),
  'AWS::AppSync::GraphQLSchema': recorded(
    'adopts-same-id',
    'StartSchemaCreation replaces the one schema of the API; the id is the API id',
    'schema deleted with its API',
    'appsync/errors-delete.ts',
    'is deleted with its API, skipping',
    NO_OP_DELETE
  ),
  'AWS::AppSync::Resolver': refuses(`CreateResolver: ${CHILD_TAKEN} (type and field) (measured, #9709)`),
  'AWS::AutoScaling::AutoScalingGroup': refuses(`CreateAutoScalingGroup: ${NAME_TAKEN} (measured, #9709)`),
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
  'AWS::BedrockAgentCore::Evaluator': refuses(`CreateEvaluator: ${NAME_TAKEN} (ConflictException) (measured, #9709)`),
  'AWS::BedrockAgentCore::Runtime': refuses(
    'CreateAgentRuntime: a taken name is refused (ConflictException); a template-declared ClientToken reused inside the service idempotency window is answered with the runtime it made, as CloudFormation sends it too (measured, #9709)'
  ),
  'AWS::Budgets::Budget': refuses(`CreateBudget: ${NAME_TAKEN} (DuplicateRecordException) (measured, #9709)`),
  'AWS::CertificateManager::Certificate': unique(`${MINTED} (the idempotency token is per create)`),
  'AWS::CloudFormation::Stack': unique('a cdkd child stack keyed on the parent and the logical id'),
  'AWS::CloudFormation::WaitCondition': unique('a cdkd id with a random part per create'),
  'AWS::CloudFormation::WaitConditionHandle': unique('a signal URL with a random key per create'),
  'AWS::CloudFront::CloudFrontOriginAccessIdentity': unique(`${MINTED} (a fresh CallerReference)`),
  'AWS::CloudFront::Distribution': unique(`${MINTED} (a fresh CallerReference); a taken alias is refused`),
  'AWS::CloudFront::OriginAccessControl': refuses(`CreateOriginAccessControl: ${NAME_TAKEN} (measured, #9709)`),
  'AWS::CloudTrail::Trail': refuses(`CreateTrail: ${NAME_TAKEN} (measured, #9709)`),
  'AWS::CloudWatch::Alarm': named('PutMetricAlarm overwrites the alarm of that name'),
  'AWS::CloudWatch::AnomalyDetector': holder(
    'adopts-same-id',
    'PutAnomalyDetector upserts the model of a metric descriptor, which the id encodes (measured)',
    'cloudwatch-anomaly-detector-provider.ts'
  ),
  'AWS::CodeBuild::Project': refuses(`CreateProject: ${NAME_TAKEN} (measured, #9709)`),
  'AWS::CodeCommit::Repository': refuses(`CreateRepository: ${NAME_TAKEN} (measured, #9709)`),
  'AWS::Cognito::UserPool': unique(MINTED),
  'AWS::Connect::Instance': unique(`${MINTED}; a taken InstanceAlias is refused`),
  'AWS::DLM::LifecyclePolicy': unique(`${MINTED}; a second default policy of a resource type is refused`),
  'AWS::DocDB::DBCluster': refuses(`CreateDBCluster: ${NAME_TAKEN} (measured, #9709)`),
  'AWS::DocDB::DBInstance': refuses(`CreateDBInstance: ${NAME_TAKEN} (measured, #9709)`),
  'AWS::DocDB::DBSubnetGroup': refuses(`CreateDBSubnetGroup: ${NAME_TAKEN} (measured, #9709)`),
  'AWS::DynamoDB::GlobalTable': refuses(`CreateTable: ${NAME_TAKEN} (ResourceInUseException) (measured, #9709)`),
  'AWS::DynamoDB::Table': refuses(`CreateTable: ${NAME_TAKEN} (ResourceInUseException) (measured, #9709)`),
  'AWS::EC2::EIP': unique(MINTED),
  'AWS::EC2::Instance': unique(MINTED),
  'AWS::EC2::InternetGateway': unique(MINTED),
  'AWS::EC2::NatGateway': unique(MINTED),
  'AWS::EC2::NetworkAcl': unique(MINTED),
  'AWS::EC2::NetworkAclEntry': sameId('CreateNetworkAclEntry succeeds on an identical entry; it refuses a rule number holding another one (measured)'),
  'AWS::EC2::Route': sameId('CreateRoute succeeds on an identical route; RouteAlreadyExists only for another target (measured)'),
  'AWS::EC2::RouteTable': unique(MINTED),
  'AWS::EC2::SecurityGroup': refuses(`CreateSecurityGroup: ${NAME_TAKEN} (InvalidGroup.Duplicate); a generated name carries the logical id (measured, #9709)`),
  'AWS::EC2::SecurityGroupIngress': recorded(
    'adopts-same-id',
    'an identical rule is shared: the create meets InvalidPermission.Duplicate and adopts the rule a stack record holds',
    '#4492',
    'ec2/sg-ingress-update.ts',
    'const holder = this.survivingIngressHolder(',
    'its delete leaves a rule a surviving record of the stack holds'
  ),
  'AWS::EC2::Subnet': refuses('CreateSubnet refuses an overlapping CIDR (InvalidSubnet.Conflict) (measured, #9709)'),
  'AWS::EC2::SubnetNetworkAclAssociation': holder(
    'upserts-other-id',
    'ReplaceNetworkAclAssociation moves the subnet whatever association it is on, and mints a new association id',
    'ec2/network-acl.ts'
  ),
  'AWS::EC2::SubnetRouteTableAssociation': sameId('AssociateRouteTable hands back the association of the same subnet and table; Resource.AlreadyAssociated only for another table (measured)'),
  'AWS::EC2::TransitGatewayMeteringPolicy': refuses(
    'CreateTransitGatewayMeteringPolicy: a transit gateway that has a policy is refused (MeteringPolicyLimitExceeded) (measured, #9709)'
  ),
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
  'AWS::ECR::Repository': refuses(`CreateRepository: ${NAME_TAKEN} (measured, #9709)`),
  'AWS::ECS::Cluster': named('CreateCluster hands back the cluster of that name'),
  'AWS::ECS::Service': holder(
    'adopts-same-id',
    'CreateService with identical parameters hands back the ACTIVE service of that name',
    'ecs/service-delete.ts'
  ),
  'AWS::ECS::TaskDefinition': unique('RegisterTaskDefinition mints a new revision'),
  'AWS::EFS::AccessPoint': unique(`${MINTED} (the client token carries the logical id)`),
  'AWS::EFS::FileSystem': unique(`${MINTED} (the creation token carries the logical id)`),
  'AWS::EFS::MountTarget': refuses('CreateMountTarget answers MountTargetConflict for an AZ the file system has one in (measured, #9709)'),
  'AWS::ElastiCache::CacheCluster': refuses(`CreateCacheCluster: ${NAME_TAKEN} (measured, #9709)`),
  'AWS::ElastiCache::SubnetGroup': refuses(`CreateCacheSubnetGroup: ${NAME_TAKEN} (measured, #9709)`),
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
  'AWS::EMR::InstanceFleetConfig': refuses('AddInstanceFleet refuses a second fleet of a type (measured, #9709)'),
  'AWS::EMR::InstanceGroupConfig': unique(`${MINTED}: a second identical TASK group is added (measured); a second MASTER / CORE group is refused`),
  'AWS::Events::Archive': refuses(`CreateArchive: ${NAME_TAKEN} (measured, #9709)`),
  'AWS::Events::EventBus': refuses(`CreateEventBus: ${NAME_TAKEN} (measured, #9709)`),
  'AWS::Events::Rule': named('PutRule overwrites the rule of that name'),
  'AWS::FSx::FileSystem': unique(`${MINTED} (the client token carries the logical id)`),
  'AWS::FraudDetector::Detector': refuses(
    'PutDetector upserts, so create() reads the detector first and refuses a DetectorId that is taken, as CloudFormation does (measured, #9003)'
  ),
  'AWS::GameLift::GameServerGroup': refuses(
    `CreateGameServerGroup: ${NAME_TAKEN} (ConflictException) (measured, #9709)`
  ),
  'AWS::Glue::Connection': refuses(`CreateConnection: ${NAME_TAKEN} (measured, #9709)`),
  'AWS::Glue::Crawler': refuses(`CreateCrawler: ${NAME_TAKEN} (measured, #9709)`),
  'AWS::Glue::Database': refuses(`CreateDatabase: ${NAME_TAKEN} (measured, #9709)`),
  'AWS::Glue::Job': sameId('CreateJob succeeds on an identical job of that name; AlreadyExistsException only for a differing one (measured)'),
  'AWS::Glue::SecurityConfiguration': refuses(`CreateSecurityConfiguration: ${NAME_TAKEN} (measured, #9709)`),
  'AWS::Glue::Table': refuses(`CreateTable: ${NAME_TAKEN} (measured, #9709)`),
  'AWS::Glue::Trigger': sameId('CreateTrigger succeeds on an identical trigger of that name; AlreadyExistsException only for a differing one (measured)'),
  'AWS::Glue::Workflow': refuses(`CreateWorkflow: ${NAME_TAKEN} (measured, #9709)`),
  'AWS::IAM::AccessKey': unique(MINTED),
  'AWS::IAM::Group': refuses(`CreateGroup: ${NAME_TAKEN} (EntityAlreadyExists) (measured, #9709)`),
  'AWS::IAM::InstanceProfile': refuses(`CreateInstanceProfile: ${NAME_TAKEN} (EntityAlreadyExists) (measured, #9709)`),
  'AWS::IAM::ManagedPolicy': refuses(`CreatePolicy: ${NAME_TAKEN} (EntityAlreadyExists) (measured, #9709)`),
  'AWS::IAM::Policy': recorded(
    'adopts-same-id',
    'Put*Policy overwrites an inline policy of an explicit name on a shared principal',
    '#4156',
    'iam-policy/delete.ts',
    'context?.inlinePolicyClaimed?.(kind, name, policyName) === true',
    'its delete keeps a policy name another resource of the deploy has written'
  ),
  'AWS::IAM::Role': refuses(`CreateRole: ${NAME_TAKEN} (EntityAlreadyExists) (measured, #9709)`),
  'AWS::IAM::User': refuses(`CreateUser: ${NAME_TAKEN} (EntityAlreadyExists) (measured, #9709)`),
  'AWS::IAM::UserToGroupAddition': holder(
    'upserts-other-id',
    'AddUserToGroup succeeds for a member of the group (measured); the id is the logical id',
    'iam-user-group/user-to-group-addition.ts'
  ),
  'AWS::Kinesis::Stream': refuses(`CreateStream: ${NAME_TAKEN} (ResourceInUseException) (measured, #9709)`),
  'AWS::Kinesis::StreamConsumer': refuses(`RegisterStreamConsumer: ${NAME_TAKEN} (ResourceInUseException) (measured, #9709)`),
  'AWS::KinesisFirehose::DeliveryStream': refuses(`CreateDeliveryStream: ${NAME_TAKEN} (ResourceInUseException) (measured, #9709)`),
  'AWS::KMS::Alias': refuses(`CreateAlias: ${NAME_TAKEN} (measured, #9709)`),
  'AWS::KMS::Key': unique(MINTED),
  'AWS::Lambda::EventInvokeConfig': holder(
    'adopts-same-id',
    'PutFunctionEventInvokeConfig upserts the configuration of a function + qualifier, which the id names',
    'lambda-event-invoke-config-provider.ts'
  ),
  'AWS::Lambda::EventSourceMapping': refuses(`${MINTED}; a second mapping of one source and function is refused (ResourceConflictException) (measured, #9709)`),
  'AWS::Lambda::Function': refuses(`CreateFunction: ${NAME_TAKEN} (ResourceConflictException) (measured, #9709)`),
  'AWS::Lambda::LayerVersion': unique('PublishLayerVersion mints a new version'),
  'AWS::Lambda::MicrovmImage': refuses(`CreateMicrovmImage: ${NAME_TAKEN} (ConflictException) (measured, #9709)`),
  'AWS::Lambda::NetworkConnector': refuses(`CreateNetworkConnector: ${NAME_TAKEN} (conflict) (measured, #9709)`),
  'AWS::Lambda::Permission': unique('the statement id carries the logical id'),
  'AWS::Lambda::Url': refuses('CreateFunctionUrlConfig refuses a function that has one (ResourceConflictException) (measured, #9709)'),
  'AWS::Lambda::WebFunctionEndpoint': refuses(`CreateWebFunctionEndpoint: ${CHILD_TAKEN} (ConflictException) (measured, #9709)`),
  'AWS::Lambda::WebFunctionRevision': unique('CreateWebFunctionRevision mints a new revision'),
  'AWS::Lightsail::Alarm': named('PutAlarm overwrites the alarm of that name'),
  'AWS::Logs::Delivery': sameId('CreateDelivery hands back the delivery of the same source and destination (measured)'),
  'AWS::Logs::DeliveryDestination': refuses(
    'PutDeliveryDestination would upsert, so cdkd reads the name first and refuses a taken one (measured, #9709)',
    {
      kind: 'recorded',
      ref: 'refuseExisting',
      file: `${P}/logs-delivery-destination-provider.ts`,
      marker: 'await this.refuseExisting(name, resourceType, logicalId);',
      why: 'its create refuses a name any resource holds',
    }
  ),
  'AWS::Logs::DeliverySource': refuses(
    'PutDeliverySource would upsert, so cdkd reads the name first and refuses a taken one (measured, #9709)',
    {
      kind: 'recorded',
      ref: 'refuseExisting',
      file: `${P}/logs-delivery-source-provider.ts`,
      marker: 'await this.refuseExisting(name, resourceType, logicalId);',
      why: 'its create refuses a name any resource holds',
    }
  ),
  'AWS::Logs::LogGroup': named('CreateLogGroup refuses a taken name itself (#6655); kept in the set for the create-time question'),
  'AWS::Neptune::DBCluster': refuses(`CreateDBCluster: ${NAME_TAKEN} (measured, #9709)`),
  'AWS::Neptune::DBInstance': refuses(`CreateDBInstance: ${NAME_TAKEN} (measured, #9709)`),
  'AWS::Neptune::DBSubnetGroup': refuses(`CreateDBSubnetGroup: ${NAME_TAKEN} (measured, #9709)`),
  'AWS::Pipes::Pipe': refuses(`CreatePipe: ${NAME_TAKEN} (ConflictException) (measured, #9709)`),
  'AWS::RDS::DBCluster': refuses(`CreateDBCluster: ${NAME_TAKEN} (measured, #9709)`),
  'AWS::RDS::DBInstance': refuses(`CreateDBInstance: ${NAME_TAKEN} (measured, #9709)`),
  'AWS::RDS::DBProxy': refuses(`CreateDBProxy: ${NAME_TAKEN} (measured, #9709)`),
  'AWS::RDS::DBProxyEndpoint': refuses(`CreateDBProxyEndpoint: ${NAME_TAKEN} (measured, #9709)`),
  'AWS::RDS::DBProxyTargetGroup': refuses(
    'RegisterDBProxyTargets refuses a target the proxy has (DBProxyTargetAlreadyRegisteredFault, SDK model); a group declaring no target registers and deregisters nothing (not measurable: it takes a database running behind a proxy, whose default group is the only one)'
  ),
  'AWS::RDS::DBSubnetGroup': refuses(`CreateDBSubnetGroup: ${NAME_TAKEN} (measured, #9709)`),
  'AWS::Route53::HostedZone': unique(`${MINTED} (the CallerReference carries the logical id)`),
  'AWS::Route53::RecordSet': refuses('ChangeResourceRecordSets CREATE refuses a record that exists (measured, #9709)'),
  'AWS::Route53::RecordSetGroup': refuses('ChangeResourceRecordSets CREATE refuses a record that exists (measured, #9709)'),
  'AWS::S3::Bucket': named('CreateBucket answers BucketAlreadyOwnedByYou for a bucket of this account'),
  'AWS::S3::BucketPolicy': refuses('another record holding the bucket policy is refused before PutBucketPolicy (measured, #9709)', {
    kind: 'recorded',
    ref: '#6109',
    file: `${P}/s3-bucket-policy-provider.ts`,
    marker: 'await this.decideOnExistingPolicy(',
    why: 'its create refuses a bucket whose policy another record holds',
  }),
  'AWS::S3Express::DirectoryBucket': refuses(`CreateBucket: ${NAME_TAKEN} (measured, #9709)`),
  'AWS::S3Tables::Namespace': refuses(`CreateNamespace: ${CHILD_TAKEN} (measured, #9709)`),
  'AWS::S3Tables::Table': refuses(`CreateTable: ${CHILD_TAKEN} (measured, #9709)`),
  'AWS::S3Tables::TableBucket': refuses(`CreateTableBucket: ${NAME_TAKEN} (measured, #9709)`),
  'AWS::S3Vectors::VectorBucket': refuses(`CreateVectorBucket: ${NAME_TAKEN} (measured, #9709)`),
  'AWS::Scheduler::Schedule': refuses(`CreateSchedule: ${NAME_TAKEN} (ConflictException) (measured, #9709)`),
  'AWS::SecretsManager::Secret': refuses(`CreateSecret: ${NAME_TAKEN} (ResourceExistsException) (measured, #9709)`),
  'AWS::ServiceDiscovery::HttpNamespace': refuses(`CreateHttpNamespace: ${NAME_TAKEN} (measured, #9709)`),
  'AWS::ServiceDiscovery::PrivateDnsNamespace': refuses(`CreatePrivateDnsNamespace: ${NAME_TAKEN} (measured, #9709)`),
  'AWS::ServiceDiscovery::PublicDnsNamespace': unique(`${MINTED}; a second namespace of one name succeeds (measured)`),
  'AWS::ServiceDiscovery::Service': refuses(`CreateService: ${NAME_TAKEN} in the namespace (measured, #9709)`),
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
  'AWS::LakeFormation::DataLakeSettings': holder(
    'upserts-other-id',
    'PutDataLakeSettings merges into the one settings object of the Region (#8998)',
    'lakeformation-data-lake-settings/ownership.ts'
  ),
  'AWS::SQS::QueuePolicy': holder(
    'upserts-other-id',
    'SetQueueAttributes overwrites the one policy of each queue (#7371)',
    'sqs-queue-policy-provider.ts'
  ),
  'AWS::SSM::Document': refuses('CreateDocument answers DocumentAlreadyExists on a taken name (measured, #9709)'),
  'AWS::SSM::Parameter': refuses('PutParameter with Overwrite false answers ParameterAlreadyExists (measured, #9709)'),
  'AWS::StepFunctions::StateMachine': named('CreateStateMachine hands back an identical state machine of that name'),
  'AWS::WAFv2::WebACL': refuses(`CreateWebACL: ${NAME_TAKEN} (WAFDuplicateItemException) (measured, #9709)`),
};

export const CLOUD_CONTROL_MEASURED: ReadonlyArray<readonly [string, HeldKeyVerdict, string]> = [
  ['AWS::EC2::VPCDHCPOptionsAssociation', 'adopts-same-id', 'the create answers SUCCESS with the held identifier, and a delete puts the VPC back on the default options (measured); a replacement under a new identifier is CLOUD_CONTROL_SLOTS (#8076)'],
  ['AWS::EC2::EIPAssociation', 'refuses', 'the create answers AlreadyExists for an address already associated (measured)'],
  ['AWS::ECS::ClusterCapacityProviderAssociations', 'refuses', 'the create answers AlreadyExists for a cluster that has associations (measured)'],
  ['AWS::Logs::ResourcePolicy', 'refuses', 'the create answers AlreadyExists for a taken PolicyName (measured)'],
];

export {
  CLOUD_CONTROL_SLOTS,
  CREATE_ACTION_ROLES,
  CREATE_FAMILY_VERBS,
  CREATE_WRITE_SLOTS,
  type CreateWriteRow,
  SERVICE_NAMESPACES,
  type ParentSlotVerdict,
} from './parent-slot-classification.ts';

/**
 * A `guard` marker must be a call in the guard's code, never a comment, so that deleting the
 * refusal fails.
 */
export type ForeignHolderVerdict = 'cfn-adopts' | 'cfn-refuses' | 'aws-refuses' | 'no-outside-holder';

export interface ForeignHolderRow {
  readonly verdict: ForeignHolderVerdict;
  readonly evidence: string;
  readonly guard?: { readonly file: string; readonly marker: string };
}

const MEASURED_7433 = 'measured, A/B comments on #7433';
const LEFT_TO_OTHER = 'the delete of a stack whose object another stack took over leaves it (measured, #9983)';
const REFUSED_MANAGED = 'CloudFormation refuses one another of its stacks manages; cdkd takes it over and the other delete leaves it (measured, #9983)';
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
  'AWS::EC2::NetworkAclEntry': cfnAdopts(`an identical entry is taken over under both: an index shift updates (measured, #9709); ${LEFT_TO_OTHER}`),
  'AWS::EC2::Route': refusedAt(
    'an identical route outside the stack refuses with AlreadyExists (measured, #9709)',
    'ec2/route.ts',
    'refuseExistingOutsideStack('
  ),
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
  'AWS::EC2::SubnetRouteTableAssociation': cfnAdopts(`an identical association is taken over under both: a renamed construct keeps its id (measured, #9709); ${REFUSED_MANAGED}`),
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
  'AWS::Glue::Job': refusedAt(
    'a job of that name outside the stack refuses with AlreadyExists (measured, #9709)',
    'glue/absence.ts',
    'refuseExistingOutsideStack('
  ),
  'AWS::Glue::Trigger': refusedAt(
    'a trigger of that name outside the stack refuses with AlreadyExists (measured, #9709)',
    'glue/absence.ts',
    'refuseExistingOutsideStack('
  ),
  'AWS::IAM::Policy': refusedAt(
    'a principal holding the inline policy name refuses ("The policy X already exists on the role Y", measured on #7432)',
    'iam-policy/existing-holder.ts',
    'new ForeignInlinePolicyError('
  ),
  'AWS::IAM::UserToGroupAddition': cfnAdopts(`AddUserToGroup succeeds on a member, and both deletes remove it (${MEASURED_7433}); CloudFormation's former owner still removes the user after a move, cdkd's leaves it (measured, #9983)`),
  'AWS::Lambda::EventInvokeConfig': cfnAdopts(`PutFunctionEventInvokeConfig upserts under both, and both deletes remove it (measured on #7432); ${REFUSED_MANAGED}`),
  'AWS::Lightsail::Alarm': nameRefused,
  'AWS::Logs::Delivery': refusedAt(
    'a delivery of that source and destination outside the stack refuses with AlreadyExists (measured, #9709)',
    'logs-delivery-provider.ts',
    'refuseExistingOutsideStack('
  ),
  'AWS::Logs::LogGroup': nameRefused,
  'AWS::S3::Bucket': nameRefused,
  'AWS::SNS::Subscription': cfnAdopts(`Subscribe hands back the existing subscription under both, and both deletes unsubscribe it (${MEASURED_7433}); ${LEFT_TO_OTHER}`),
  'AWS::SNS::Topic': nameRefused,
  'AWS::SNS::TopicPolicy': cfnAdopts(`SetTopicAttributes overwrites the policy under both (${MEASURED_7433}); ${LEFT_TO_OTHER}`),
  'AWS::SQS::Queue': nameRefused,
  'AWS::LakeFormation::DataLakeSettings': cfnAdopts('two stacks that name one administrator both create, and either delete removes it (measured, #8998)'),
  'AWS::SQS::QueuePolicy': cfnAdopts(`SetQueueAttributes overwrites the policy under both (${MEASURED_7433}); ${LEFT_TO_OTHER}`),
  'AWS::StepFunctions::StateMachine': nameRefused,
};

/**
 * A key ending `.*` covers every dotted attribute under it; the bare container needs its own
 * entry.
 */

export type InPlaceAttrVerdict =
  | { readonly kind: 'never'; readonly reason: string }
  | { readonly kind: 'moved-by'; readonly properties: readonly string[]; readonly reason: string }
  | { readonly kind: 'any-update'; readonly reason: string }
  | { readonly kind: 'prefix'; readonly prefix: string; readonly reason: string };

const never = (reason: string): InPlaceAttrVerdict => ({ kind: 'never', reason });
const movedBy = (properties: readonly string[], reason: string): InPlaceAttrVerdict => ({
  kind: 'moved-by',
  properties,
  reason,
});
const anyUpdate = (reason: string): InPlaceAttrVerdict => ({ kind: 'any-update', reason });

const MICROVM_BUILD_KEYS = [
  'BaseImageArn',
  'BaseImageVersion',
  'BuildRoleArn',
  'Description',
  'CodeArtifact',
  'Logging',
  'EgressNetworkConnectors',
  'CpuConfigurations',
  'Resources',
  'AdditionalOsCapabilities',
  'Hooks',
  'EnvironmentVariables',
  'KmsKeyIdentifier',
] as const;

const PIPE_UPDATE_KEYS = [
  'Description',
  'DesiredState',
  'Enrichment',
  'EnrichmentParameters',
  'KmsKeyIdentifier',
  'LogConfiguration',
  'RoleArn',
  'SourceParameters',
  'Target',
  'TargetParameters',
] as const;

const ID = never('an id AWS mints at create, fixed for the resource life');
const ARN = never('the ARN is built from create-only inputs');
const OWN_REF = never('the physical id, which an in-place update keeps');
const CREATED = never('the creation time');
const FIXED_ENDPOINT = never('derived from the create-only identifier');
/**
 * The stable status after an update can differ from the recorded one (IPAM pool State, measured),
 * so it counts as moved.
 */
const OPERATIONAL_STATUS = anyUpdate(
  'an operational status; the stable value after an update can differ from the recorded one'
);
/**
 * Stays `never`: recorded only while `available`, as CloudFormation serves it; a moved verdict
 * would refuse re-resolved readers.
 */
const RDS_SETTLED_STATUS = never(
  'recorded only from a settled read of an `available` instance, as CloudFormation serves its stabilized instance'
);

const DLM_CROSS_REGION_COPY = movedBy(
  ['PolicyDetails', 'CrossRegionCopyConfiguration'],
  'the cross-Region copy settings either spelling declares'
);
const IDENTITY_STORE = movedBy(
  ['IdentityCenterInstanceArn', 'ContextProvider'],
  'the identity store of the IAM Identity Center instance'
);

const renamed = (stack: string, change: string, value: string): InPlaceAttrVerdict =>
  never(`measured (${stack}): ${change} in place left it ${value}`);

export const RENAME_MEASURED: Readonly<Record<string, Readonly<Record<string, InPlaceAttrVerdict>>>> = {
  'AWS::Chime::ChannelFlow': {
    ChannelFlowId: renamed('cdkd-probe-7007-s4b', 'Name', '1109d9cb...'),
  },
  'AWS::Chime::VoiceConnector': {
    VoiceConnectorId: renamed('cdkd-probe-7007-s4b', 'Name', 'dv56tpxjyzqla7zpqp6swq'),
  },
  'AWS::Deadline::Budget': {
    BudgetId: renamed('cdkd-probe-7007-s3c', 'DisplayName', 'budget-4a2b9e7f...'),
  },
  'AWS::DataSync::Task': {
    TaskArn: renamed('cdkd-probe-7007-s4b', 'Name', 'task/task-0be708b518a40c674'),
  },
  'AWS::Deadline::Queue': {
    Arn: renamed('cdkd-probe-7007-s2c', 'DisplayName', '.../queue/queue-f632d873...'),
    QueueId: renamed('cdkd-probe-7007-s2c', 'DisplayName', 'queue-f632d873...'),
  },
  'AWS::MediaLive::EventBridgeRuleTemplate': {
    Id: renamed('cdkd-probe-7007-135937r2-ml', 'Name', '8289460'),
  },
  'AWS::EC2::PrefixList': {
    Arn: renamed('cdkd-probe-7007-s1', 'PrefixListName', 'prefix-list/pl-0d520b78fc4478f52'),
  },
  'AWS::Glue::UserDefinedFunction': {
    Arn: renamed('cdkd-probe-7007-s2c', 'ClassName / OwnerName', '.../<db>/<create-only name>'),
  },
  'AWS::IAM::ServerCertificate': {
    // The handler completes a Path update without applying it (it has no UpdateServerCertificate
    // permission), so the ARN stays.
    Arn: renamed(
      'cdkd-probe-7007-s1',
      'Path',
      'server-certificate/cdkd-probe-7007-a/cdkd-probe-7007-cert'
    ),
  },
  'AWS::IVSChat::LoggingConfiguration': {
    Id: renamed('cdkd-probe-7007-s3c', 'Name', 'r2zbNTcYVRdc'),
  },
  'AWS::IVSChat::Room': { Id: renamed('cdkd-probe-7007-s1', 'Name', '8NJl1byAY7iO') },
  'AWS::KinesisVideo::Stream': {
    Arn: renamed('cdkd-probe-7007-s1', 'DeviceName', 'stream/<create-only name>/1795710281819'),
  },
  'AWS::Lex::Bot': { Arn: renamed('cdkd-probe-7007-s3c', 'Name', 'bot/8ACWASRH4S') },
  'AWS::Lex::BotAlias': {
    Arn: renamed('cdkd-probe-7007-s3c', 'BotAliasName', 'bot-alias/8ACWASRH4S/7ETHCRHKIG'),
  },
  'AWS::WellArchitected::Workload': {
    WorkloadId: renamed('cdkd-probe-7007-s3c', 'WorkloadName', 'd407459bb0b58e882b630018989ed8fb'),
  },
  'AWS::XRay::SamplingRule': {
    RuleARN: renamed('cdkd-probe-7007-s1', 'SamplingRule.RuleName', 'sampling-rule/<old name>'),
  },
};

type Classification = Readonly<Record<string, Readonly<Record<string, InPlaceAttrVerdict>>>>;

export function mergeDisjoint(a: Classification, b: Classification): Classification {
  const both = Object.keys(b).filter((type) => Object.hasOwn(a, type));
  if (both.length > 0) throw new Error(`classified twice: ${both.join(', ')}`);
  return { ...a, ...b };
}

const REASONED: Classification = {
  'AWS::Batch::JobDefinition': {
    JobDefinitionArn: anyUpdate(
      'measured (hunt r230121477): a Cloud Control update registered `:4` over `:3`, and CloudFormation moved a twin `:1` -> `:3`'
    ),
  },
  'AWS::Lightsail::Distribution': {
    DistributionArn: never('`Distribution/<uuid>`; CertificateName attaches a certificate'),
  },
  'AWS::Lightsail::Instance': {
    InstanceArn: never('`Instance/<uuid>`; KeyPairName names a key pair'),
  },
  'AWS::Lightsail::LoadBalancer': {
    LoadBalancerArn: never('`LoadBalancer/<uuid>`; TlsPolicyName names a TLS policy'),
  },
  'AWS::Amplify::Branch': {
    Arn: never('`apps/<app>/branches/<create-only BranchName>`; PullRequestEnvironmentName is a backend'),
  },
  'AWS::Chatbot::MicrosoftTeamsChannelConfiguration': {
    Arn: never('built from the create-only ConfigurationName; TeamsChannelName labels the channel'),
  },
  'AWS::MediaConnect::FlowOutput': {
    OutputArn: never('`output:<id>:<create-only Name>`; NdiProgramName is an NDI setting'),
  },
  'AWS::MediaConnect::FlowSource': {
    SourceArn: never('`source:<id>:<create-only Name>`; VpcInterfaceName names an interface'),
  },
  'AWS::ApiGateway::DomainNameV2': {
    DomainNameArn: never('`/domainnames/<create-only DomainName>+<id>`; CertificateArn and Policy are fields'),
  },
  'AWS::ApiGateway::BasePathMappingV2': {
    BasePathMappingArn: never('under the create-only domain and BasePath; RestApiId and Stage are its target'),
  },
  'AWS::EKS::Capability': {
    Arn: never('`capability/<cluster>/<create-only name>/<uuid>`; RoleArn is a field'),
  },
  'AWS::Wisdom::Content': {
    ContentArn: never('`content/<knowledge base id>/<content id>`; UploadId replaces the body, not the content'),
  },
  'AWS::RoboMaker::RobotApplication': {
    Arn: never('`robot-application/<create-only name>/<creation time>`; CurrentRevisionId selects a revision'),
  },
  'AWS::RoboMaker::SimulationApplication': {
    Arn: never('`simulation-application/<create-only name>/<creation time>`; CurrentRevisionId selects a revision'),
  },
  'AWS::MemoryDB::Cluster': {
    ARN: never('`cluster/<create-only ClusterName>`; the in-place names are a parameter group, ACL and snapshot'),
  },
  'AWS::ElastiCache::ServerlessCache': {
    ARN: never('`serverlesscache:<create-only name>`; FinalSnapshotName names the final snapshot'),
  },
  'AWS::MediaTailor::PlaybackConfiguration': {
    PlaybackConfigurationArn: never('built from the create-only Name; TranscodeProfileName names a profile'),
  },
  'AWS::Route53RecoveryReadiness::ReadinessCheck': {
    ReadinessCheckArn: never('built from the create-only ReadinessCheckName; ResourceSetName names a set'),
  },
  'AWS::SageMaker::Space': {
    SpaceArn: never('`space/<create-only domain>/<create-only SpaceName>`; SpaceDisplayName is a label'),
    Url: never('built from the create-only domain and space name'),
  },
  'AWS::StorageGateway::NFSFileShare': {
    FileShareId: never('the share id; UpdateNFSFileShare takes FileShareARN and FileShareName'),
  },
  'AWS::StorageGateway::SMBFileShare': {
    FileShareId: never('the share id; UpdateSMBFileShare takes FileShareARN and FileShareName'),
  },
  'AWS::FMS::ApplicationsList': {
    ListId: never('PutAppsList updates the list its ListId names; the name is a field'),
  },
  'AWS::FMS::ProtocolsList': {
    ListId: never('PutProtocolsList updates the list its ListId names; the name is a field'),
  },
  'AWS::MediaLive::CloudWatchAlarmTemplate': {
    Id: never('the minted id; UpdateCloudWatchAlarmTemplate names the template by it'),
  },
  'AWS::Amplify::Webhook': { WebhookUrl: never('built from the webhook id and its creation token') },
  'AWS::AppSync::Api': { Dns: never('the api id hosts, fixed for the api life') },
  'AWS::AppSync::DomainName': {
    AppSyncDomainName: never('the CloudFront host for the create-only DomainName'),
  },
  'AWS::APS::Workspace': {
    PrometheusEndpoint: never('`aps-workspaces.<region>.../workspaces/<id>/`'),
  },
  'AWS::CloudFront::StreamingDistribution': {
    DomainName: never('the `d....cloudfront.net` host assigned at create'),
  },
  'AWS::Events::Endpoint': {
    EndpointUrl: never('`<endpoint id>.endpoint.events.amazonaws.com`'),
  },
  'AWS::HealthLake::FHIRDatastore': { DatastoreEndpoint: never('built from the datastore id') },
  'AWS::OpenSearchServerless::Collection': {
    CollectionEndpoint: never('`<collection id>.<region>.aoss.amazonaws.com`'),
    DashboardEndpoint: never('built from the collection id'),
    FipsEndpoints: never('built from the collection id'),
  },
  'AWS::RDS::DBShardGroup': {
    Endpoint: never('built from the create-only identifier; PubliclyAccessible is create-only'),
  },
  'AWS::MediaPackageV2::Channel': {
    IngestEndpoints: never('assigned per channel at create; InputType is create-only'),
  },
  'AWS::PCS::Cluster': { Endpoints: never('the cluster networking is create-only') },
  'AWS::IoTFleetHub::Application': {
    ApplicationUrl: never('built from the application id; UpdateApplication takes name and description only'),
  },
  // The live schemas update ServerHostname in place, though the spec calls it create-only, so the
  // URI moves with it as well as with the subdirectory.
  'AWS::DataSync::LocationFSxWindows': {
    LocationUri: movedBy(['Subdirectory'], '`fsxw://<file system>/<subdirectory>/`'),
  },
  'AWS::DataSync::LocationNFS': {
    LocationUri: movedBy(['Subdirectory', 'ServerHostname'], '`nfs://<host>/<subdirectory>/`'),
  },
  'AWS::DataSync::LocationSMB': {
    LocationUri: movedBy(['Subdirectory', 'ServerHostname'], '`smb://<host>/<subdirectory>/`'),
  },
  'AWS::DataSync::LocationHDFS': {
    LocationUri: movedBy(['Subdirectory', 'NameNodes'], '`hdfs://<name node>:<port>/<subdirectory>/`'),
  },
  'AWS::DataSync::LocationObjectStorage': {
    LocationUri: movedBy(
      ['Subdirectory', 'ServerHostname'],
      '`object-storage://<host>/<bucket>/<subdirectory>/`'
    ),
  },
  'AWS::DataSync::LocationS3': {
    LocationUri: movedBy(['Subdirectory'], '`s3://<bucket>/<subdirectory>/`'),
  },
  'AWS::DataSync::LocationEFS': {
    LocationUri: movedBy(['Subdirectory'], '`efs://<region>.<file system>/<subdirectory>/`'),
    LocationArn: never('`location/loc-<id>`; AccessPointArn and the role are fields UpdateLocationEfs takes'),
  },
  'AWS::DataSync::LocationFSxLustre': {
    LocationUri: movedBy(['Subdirectory'], '`fsxl://<region>.<file system>/<subdirectory>/`'),
  },
  'AWS::DataSync::LocationFSxOpenZFS': {
    LocationUri: movedBy(['Subdirectory'], '`fsxz://<region>.<file system>/<subdirectory>/`'),
  },
  // Unmeasured: the ONTAP URI scheme may name the protocol, so a Protocol change is treated as a
  // move.
  'AWS::DataSync::LocationFSxONTAP': {
    LocationUri: movedBy(['Subdirectory', 'Protocol'], 'the storage VM, protocol and subdirectory'),
    FsxFilesystemArn: never('the file system of the create-only StorageVirtualMachineArn'),
  },
  'AWS::Connect::ViewVersion': {
    ViewVersionArn: never('the primary identifier, kept by an update; only VersionDescription is in place'),
    Version: never('the version number the primary-identifier ARN ends with'),
  },
  'AWS::EntityResolution::SchemaMapping': {
    HasWorkflows: never('set by a matching workflow that uses the mapping; an update of the mapping creates none'),
  },
  'AWS::Location::Map': {
    DataSource: never('the data provider of the create-only Configuration style'),
  },
  'AWS::Timestream::ScheduledQuery': {
    SQName: never('echoes the create-only ScheduledQueryName'),
    SQQueryString: never('echoes the create-only QueryString'),
    SQScheduleConfiguration: never('echoes the create-only ScheduleConfiguration'),
    SQNotificationConfiguration: never('echoes the create-only NotificationConfiguration'),
    SQErrorReportConfiguration: never('echoes the create-only ErrorReportConfiguration'),
    SQKmsKeyId: never('echoes the create-only KmsKeyId'),
    SQTargetConfiguration: never('echoes the create-only TargetConfiguration'),
    SQScheduledQueryExecutionRoleArn: never('echoes the create-only ScheduledQueryExecutionRoleArn'),
  },
  'AWS::DataSync::LocationAzureBlob': {
    LocationUri: movedBy(['Subdirectory'], 'the container URL and subdirectory'),
  },
  'AWS::Deadline::Monitor': { Url: movedBy(['Subdomain'], 'the monitor subdomain host') },
  'AWS::BackupExternal::Appliance': {
    ApplianceOperationMode: OPERATIONAL_STATUS,
    PatchedAt: never('stamped by a service software patch; an update of the appliance applies none'),
    SoftwareVersion: never('the appliance software level, moved by a service patch'),
  },
  'AWS::BackupExternal::ResourceProvider': {
    AgentVersionCurrent: never('the installed backup agent level, moved by an agent upgrade'),
    AgentVersionLatest: never('the newest backup agent AWS offers, a service catalog'),
    LastSyncStartedAt: anyUpdate('a discovery sync time; an update may start a sync'),
    LastSyncCompletedAt: anyUpdate('a discovery sync time; an update may start a sync'),
  },
  'AWS::BackupExternal::ResourceTarget': {
    ExternalIdentifier: never('the id in the external system the provider discovered it from'),
    ExternalName: never('the name in the external system; only that system renames it'),
    ProviderArn: never('the provider that discovered the create-only target'),
    ProviderType: never('the type of the provider that discovered the target'),
    TargetType: never('the kind of the discovered target'),
    LastSyncedAt: anyUpdate('a provider sync time; an update may re-sync the target'),
  },
  'AWS::CloudFormation::TypePolicy': {
    OrganizationId: never("the organization of the type's owner; only PolicyDocument is in place"),
  },
  'AWS::ObservabilityAdmin::Connector': {
    Provider: never('the cloud of the create-only ConnectorConfiguration'),
  },
  'AWS::MGN::ReplicationConfigurationTemplate': { ReplicationConfigurationTemplateID: ID },
  'AWS::RAM::Permission': {
    IsResourceTypeDefault: never('only an AWS managed permission is a default'),
    PermissionType: never('a created permission is always customer managed'),
  },
  'AWS::RDS::Integration': {
    Statistics: anyUpdate('replication statistics; an in-place filter change re-scopes them'),
    'Statistics.*': anyUpdate('replication statistics; an in-place filter change re-scopes them'),
  },
  'AWS::RolesAnywhere::CRL': { AliasArn: movedBy(['AliasName'], 'the alias ARN of AliasName') },
  'AWS::RolesAnywhere::Profile': {
    AliasArn: movedBy(['AliasName'], 'the alias ARN of AliasName'),
  },
  'AWS::RolesAnywhere::TrustAnchor': {
    AliasArn: movedBy(['AliasName'], 'the alias ARN of AliasName'),
  },
};

const HAND_CLASSIFICATION: Classification = {
  'AWS::ApiGateway::Account': { Id: OWN_REF },
  'AWS::ApiGateway::Authorizer': { AuthorizerId: ID },
  'AWS::ApiGateway::Deployment': {
    DeploymentId: never('a new deployment is a new logical id; an in-place edit keeps the id'),
  },
  'AWS::ApiGateway::Resource': { ResourceId: ID },
  'AWS::ApiGateway::RestApi': { RestApiId: ID, RootResourceId: ID },
  'AWS::ApiGatewayV2::Api': {
    ApiId: ID,
    ApiEndpoint: never('derived from the api id and region'),
    ExecuteApiArn: never('derived from the api id'),
  },
  'AWS::ApiGatewayV2::Authorizer': { AuthorizerId: ID },
  'AWS::ApiGatewayV2::Integration': { IntegrationId: ID },
  'AWS::ApiGatewayV2::Route': { RouteId: ID },
  'AWS::AppConfig::Environment': { EnvironmentId: ID },
  'AWS::AppSync::ApiKey': {
    ApiKeyId: ID,
    ApiKey: never('the key value; an Expires / Description update keeps it'),
    Arn: never('derived from the api id and key id'),
  },
  'AWS::AppSync::DataSource': { DataSourceArn: never('derived from the api id and create-only name') },
  'AWS::AppSync::GraphQLApi': {
    ApiId: ID,
    Arn: never('derived from the api id'),
    GraphQLEndpointArn: never('derived from the api id'),
    GraphQLUrl: never('the api id host, fixed for the api life'),
    GraphQLDns: never('the api id host, fixed for the api life'),
    RealtimeUrl: never('the api id host, fixed for the api life'),
    RealtimeDns: never('the api id host, fixed for the api life'),
  },
  'AWS::AppSync::GraphQLSchema': { Id: never('derived from the create-only api id') },
  'AWS::AppSync::Resolver': {
    ResolverArn: never('derived from the create-only api id, type name and field name'),
  },
  'AWS::AutoScaling::AutoScalingGroup': { AutoScalingGroupARN: ARN },
  'AWS::BedrockAgentCore::Browser': {
    BrowserArn: ID,
    BrowserId: ID,
    Name: never('the browser name is fixed at create'),
    Status: OPERATIONAL_STATUS,
  },
  'AWS::BedrockAgentCore::CodeInterpreter': {
    CodeInterpreterArn: ID,
    CodeInterpreterId: ID,
    Status: OPERATIONAL_STATUS,
  },
  'AWS::BedrockAgentCore::Evaluator': {
    EvaluatorArn: ID,
    EvaluatorId: ID,
    CreatedAt: CREATED,
    Status: OPERATIONAL_STATUS,
    EvaluatorType: movedBy(
      ['EvaluatorConfig'],
      'Custom / CustomCode / CustomDerived follows the kind of EvaluatorConfig'
    ),
    Provider: movedBy(['EvaluatorConfig'], 'follows the evaluator configuration'),
    UpdatedAt: movedBy(
      ['Description', 'EvaluatorConfig', 'Level', 'KmsKeyArn'],
      'stamped by UpdateEvaluator, which a Tags-only edit does not call'
    ),
  },
  'AWS::BedrockAgentCore::Runtime': {
    AgentRuntimeArn: ID,
    AgentRuntimeId: ID,
    AgentRuntimeVersion: anyUpdate(
      'every UpdateAgentRuntime mints a version, and the update sends one for every change (#6962)'
    ),
    CreatedAt: CREATED,
    LastUpdatedAt: anyUpdate('every UpdateAgentRuntime stamps it'),
    Status: OPERATIONAL_STATUS,
    FailureReason: OPERATIONAL_STATUS,
    WorkloadIdentityDetails: never('the workload identity is created with the runtime'),
  },
  'AWS::Budgets::Budget': { Id: OWN_REF },
  'AWS::CertificateManager::Certificate': { CertificateArn: ID },
  'AWS::CloudFormation::Stack': {
    StackId: ID,
    RootId: never('the root stack id, fixed'),
    ParentId: never('the parent stack id, fixed'),
    CreationTime: CREATED,
    StackStatus: never('cdkd deploys the child itself and refuses a GetAtt of it'),
    ChangeSetId: never('cdkd deploys the child itself and refuses a GetAtt of it'),
    LastUpdateTime: never('cdkd deploys the child itself and refuses a GetAtt of it'),
    Outputs: {
      kind: 'prefix',
      prefix: 'Outputs.',
      reason: 'a child-only change moves its outputs (#3631)',
    },
  },
  'AWS::CloudFormation::WaitCondition': {
    Id: OWN_REF,
    Data: movedBy(['Handle', 'Count', 'Timeout'], 'a changed wait re-waits and records the new signals'),
  },
  'AWS::CloudFormation::WaitConditionHandle': { Id: OWN_REF },
  'AWS::CloudFront::CloudFrontOriginAccessIdentity': {
    Id: ID,
    S3CanonicalUserId: never('the canonical user of the identity, fixed for its life'),
  },
  'AWS::CloudFront::Distribution': { Id: ID, DomainName: never('the distribution id host') },
  'AWS::CloudFront::OriginAccessControl': { Id: ID },
  'AWS::CloudTrail::Trail': {
    Arn: ARN,
    SnsTopicArn: movedBy(['SnsTopicName'], 'the ARN of the topic SnsTopicName names'),
  },
  'AWS::CloudWatch::Alarm': { Arn: ARN },
  'AWS::CloudWatch::AnomalyDetector': { AnomalyDetectorId: ID, Id: ID },
  'AWS::CodeBuild::Project': { Arn: ARN },
  'AWS::CodeCommit::Repository': {
    RepositoryId: ID,
    Arn: movedBy(['RepositoryName'], 'UpdateRepositoryName renames in place; the ARN ends in the name'),
    Name: movedBy(['RepositoryName'], 'UpdateRepositoryName renames in place'),
    CloneUrlHttp: movedBy(['RepositoryName'], 'the clone URL ends in the repository name'),
    CloneUrlSsh: movedBy(['RepositoryName'], 'the clone URL ends in the repository name'),
  },
  'AWS::Cognito::UserPool': {
    UserPoolId: ID,
    Arn: never('derived from the pool id'),
    ProviderName: never('derived from the pool id'),
    ProviderURL: never('derived from the pool id'),
  },
  'AWS::Connect::Instance': {
    Id: ID,
    Arn: never('derived from the instance id'),
    CreatedTime: CREATED,
    InstanceStatus: OPERATIONAL_STATUS,
    ServiceRole: never('the service-linked role Connect creates with the instance'),
  },
  'AWS::DLM::LifecyclePolicy': {
    PolicyId: ID,
    Arn: never('derived from the policy id'),
    'PolicyDetails.CrossRegionCopyConfiguration': DLM_CROSS_REGION_COPY,
    'PolicyDetails.CrossRegionCopyConfiguration.CopyInterval': DLM_CROSS_REGION_COPY,
    'PolicyDetails.CrossRegionCopyConfiguration.CopyInterval.Interval': DLM_CROSS_REGION_COPY,
    'PolicyDetails.CrossRegionCopyConfiguration.CopyInterval.IntervalUnit': DLM_CROSS_REGION_COPY,
    'PolicyDetails.CrossRegionCopyConfiguration.Destinations': DLM_CROSS_REGION_COPY,
  },
  'AWS::DocDB::DBCluster': {
    Id: OWN_REF,
    ClusterResourceId: ID,
    Endpoint: FIXED_ENDPOINT,
    ReadEndpoint: FIXED_ENDPOINT,
    ServerlessV2PlatformVersion: movedBy(
      ['EngineVersion'],
      'unmeasured, taken conservatively: an engine upgrade may move the serverless platform'
    ),
    PortAsString: movedBy(['Port'], 'ModifyDBCluster moves the cluster to the new port'),
  },
  'AWS::DocDB::DBInstance': {
    Endpoint: FIXED_ENDPOINT,
    Port: never("the cluster's port; an update of the cluster moves it (SIBLING_MOVED_ATTRS)"),
  },
  'AWS::DynamoDB::GlobalTable': {
    Arn: ARN,
    TableId: ID,
    StreamArn: movedBy(['StreamSpecification'], 'a stream change mints a new stream (#6999)'),
  },
  'AWS::DynamoDB::Table': {
    Arn: ARN,
    StreamArn: movedBy(['StreamSpecification'], 'a stream change mints a new stream (#6999)'),
  },
  'AWS::EC2::EIP': {
    AllocationId: ID,
    PublicIp: never('the address is allocated at create; its inputs are create-only'),
  },
  'AWS::EC2::Instance': {
    InstanceId: ID,
    VpcId: never('the subnet is create-only'),
    PrivateIp: never('the primary private address is create-only and survives a stop/start'),
    State: OPERATIONAL_STATUS,
    PublicIp: anyUpdate('a stop/start update gives an instance without an EIP a new address (#5446)'),
    PublicDnsName: anyUpdate('follows the public address (#5446)'),
    PrivateDnsName: anyUpdate('a PrivateDnsNameOptions change renames it (#5630)'),
  },
  'AWS::CodeStarConnections::SyncConfiguration': {
    OwnerId: movedBy(['RepositoryLinkId'], 'the owner of the repository the link points at'),
    RepositoryName: movedBy(['RepositoryLinkId'], 'the name of the repository the link points at'),
    ProviderType: movedBy(['RepositoryLinkId'], 'the provider of the repository the link points at'),
  },
  'AWS::ControlTower::LandingZone': {
    LatestAvailableVersion: never('the newest landing zone version AWS offers, a service catalog'),
  },
  'AWS::ODB::CloudExadataInfrastructure': {
    DbServerVersion: never('the database server software level, moved by Oracle maintenance'),
    StorageServerVersion: never('the storage server software level, moved by Oracle maintenance'),
  },
  'AWS::Redshift::Snapshot': {
    ClusterVersion: never('the source cluster version, captured when the snapshot was taken'),
    EngineFullVersion: never('the source engine version, captured when the snapshot was taken'),
  },
  'AWS::EC2::LaunchTemplate': {
    LatestVersionNumber: anyUpdate('a LaunchTemplateData edit mints the next version'),
    DefaultVersionNumber: anyUpdate('the new version becomes the default when the update sets it'),
  },
  'AWS::EC2::GatewayRouteTableAssociation': {
    AssociationId: movedBy(['RouteTableId'], 'ReplaceRouteTableAssociation mints a new association id'),
  },
  'AWS::EC2::InternetGateway': { InternetGatewayId: ID },
  'AWS::EC2::NatGateway': {
    NatGatewayId: ID,
    EniId: never('the primary interface is created with the gateway'),
    RouteTableId: never('a regional gateway route table is created with it'),
    AutoProvisionZones: never(
      'the zone mode never switches in place: adding AvailabilityZoneAddresses to an automatic gateway replaces it'
    ),
    AutoScalingIps: never(
      'the zone mode never switches in place: adding AvailabilityZoneAddresses to an automatic gateway replaces it'
    ),
  },
  'AWS::EC2::NetworkAcl': { Id: ID },
  'AWS::EC2::NetworkAclEntry': { Id: OWN_REF },
  'AWS::EC2::Route': { CidrBlock: never('the create-only DestinationCidrBlock') },
  'AWS::EC2::RouteTable': { RouteTableId: ID },
  'AWS::EC2::SecurityGroup': { GroupId: ID, Id: ID },
  'AWS::EC2::SecurityGroupIngress': { Id: ID },
  'AWS::EC2::Subnet': {
    SubnetId: ID,
    NetworkAclAssociationId: never(
      'a SubnetNetworkAclAssociation moves it, never the subnet update'
    ),
    BlockPublicAccessStates: never('a VPC block-public-access resource moves it'),
    Ipv6CidrBlocks: movedBy(['Ipv6CidrBlock'], 'an associated or disassociated IPv6 block'),
  },
  'AWS::EC2::SubnetNetworkAclAssociation': {
    AssociationId: never('its subnet and network ACL are create-only'),
  },
  'AWS::EC2::SubnetRouteTableAssociation': {
    Id: never('its subnet and route table are create-only'),
  },
  'AWS::EC2::VPC': {
    VpcId: ID,
    DefaultNetworkAcl: never('created with the VPC'),
    DefaultSecurityGroup: never('created with the VPC'),
    CidrBlockAssociations: never('a VPCCidrBlock resource moves it; CidrBlock is create-only'),
    Ipv6CidrBlocks: never('a VPCCidrBlock resource moves it'),
    'VpcEncryptionControl.*': never('VpcEncryptionControl is create-only'),
  },
  'AWS::EC2::TransitGatewayMeteringPolicy': {
    TransitGatewayMeteringPolicyId: ID,
    State: never('recorded only from an `available` read, as CloudFormation serves it'),
    UpdateEffectiveAt: movedBy(
      ['MiddleboxAttachmentIds'],
      'EC2 sets when the latest change takes effect (#8878)'
    ),
  },
  'AWS::EC2::VPCEndpoint': {
    Id: ID,
    CreationTimestamp: CREATED,
    NetworkInterfaceIds: movedBy(['SubnetIds'], 'a subnet gains or loses its interface (#6939)'),
    DnsEntries: movedBy(
      ['SubnetIds', 'PrivateDnsEnabled', 'DnsOptions', 'IpAddressType'],
      'subnets, private DNS and DNS options add or drop DNS names (#6939)'
    ),
  },
  'AWS::EC2::VPCGatewayAttachment': {
    AttachmentType: movedBy(
      ['InternetGatewayId', 'VpnGatewayId'],
      'internet or VPN gateway, whichever is attached'
    ),
  },
  'AWS::EC2::VPNGatewayRoutePropagation': { Id: OWN_REF },
  'AWS::ECR::Repository': { Arn: ARN, RepositoryUri: never('derived from the create-only name') },
  'AWS::ECS::Cluster': { Arn: ARN },
  'AWS::ECS::Service': { ServiceArn: ARN, Name: never('the create-only ServiceName') },
  'AWS::ECS::TaskDefinition': {
    TaskDefinitionArn: never('every definition change registers a new revision (a replacement)'),
  },
  'AWS::EFS::AccessPoint': { AccessPointId: ID, Arn: never('derived from the access point id') },
  'AWS::EFS::FileSystem': { FileSystemId: ID, Arn: never('derived from the file system id') },
  'AWS::EFS::MountTarget': { Id: ID },
  'AWS::EMR::Cluster': { Id: ID, MasterPublicDNS: never('the master node is created with the cluster') },
  'AWS::EMR::InstanceFleetConfig': { InstanceFleetId: ID },
  'AWS::EMR::InstanceGroupConfig': { InstanceGroupId: ID },
  'AWS::ElastiCache::CacheCluster': {
    ConfigurationEndpoint: FIXED_ENDPOINT,
    'ConfigurationEndpoint.*': FIXED_ENDPOINT,
    RedisEndpoint: FIXED_ENDPOINT,
    'RedisEndpoint.*': FIXED_ENDPOINT,
  },
  'AWS::ElasticLoadBalancingV2::Listener': { ListenerArn: ID },
  'AWS::ElasticLoadBalancingV2::ListenerCertificate': { Id: OWN_REF },
  'AWS::ElasticLoadBalancingV2::LoadBalancer': {
    LoadBalancerArn: ID,
    LoadBalancerFullName: never('derived from the ARN'),
    LoadBalancerName: never('the create-only Name'),
    DNSName: FIXED_ENDPOINT,
    CanonicalHostedZoneID: never('the regional zone of the load balancer type'),
  },
  'AWS::ElasticLoadBalancingV2::TargetGroup': {
    TargetGroupArn: ID,
    TargetGroupFullName: never('derived from the ARN'),
    TargetGroupName: never('the create-only Name'),
    LoadBalancerArns: never('a listener or listener rule moves it, never the target group update'),
  },
  'AWS::Events::Archive': { Arn: ARN },
  'AWS::Events::EventBus': { Arn: ARN },
  'AWS::Events::Rule': {
    Arn: never('built from the create-only Name and EventBusName'),
    RuleName: never('the create-only Name'),
  },
  'AWS::FSx::FileSystem': {
    Id: ID,
    OntapInterclusterIpAddresses: movedBy(
      ['OntapConfiguration'],
      'adding HA pairs may add intercluster addresses for the new file servers'
    ),
    ResourceARN: never('derived from the file system id'),
    RootVolumeId: never('created with the file system'),
    DNSName: FIXED_ENDPOINT,
    LustreMountName: never('assigned at create'),
  },
  'AWS::FraudDetector::Detector': {
    Arn: ARN,
    CreatedTime: CREATED,
    DetectorVersionId: movedBy(
      ['AssociatedModels', 'Description', 'DetectorVersionStatus', 'RuleExecutionMode', 'Rules'],
      'a detector version is not edited: a change of what it holds makes a new one (measured, #9003)'
    ),
    LastUpdatedTime: movedBy(
      ['AssociatedModels', 'Description', 'DetectorVersionStatus', 'RuleExecutionMode', 'Rules', 'Tags'],
      'the time of the last write to the detector (measured, #9003)'
    ),
    'EventType.Arn': never('update() refuses another event type'),
    'EventType.CreatedTime': CREATED,
    'EventType.LastUpdatedTime': movedBy(['EventType'], 'the time of the last PutEventType'),
  },
  'AWS::GameLift::GameServerGroup': {
    GameServerGroupArn: never('built from the name, which update() refuses to change'),
    AutoScalingGroupArn: never(
      'the Auto Scaling group GameLift builds at create; UpdateGameServerGroup keeps it (integ gamelift-game-server-group)'
    ),
  },
  'AWS::Glue::Connection': {
    Name: never('a ConnectionInput.Name change replaces the connection (create-only path)'),
  },
  'AWS::IAM::AccessKey': {
    Id: ID,
    SecretAccessKey: never('a Serial change replaces the key; a Status change keeps it'),
  },
  'AWS::IAM::Group': { Arn: movedBy(['Path'], 'UpdateGroup moves the group to the new path') },
  'AWS::IAM::InstanceProfile': { Arn: ARN },
  'AWS::IAM::ManagedPolicy': {
    PolicyArn: ARN,
    PolicyId: ID,
    CreateDate: CREATED,
    IsAttachable: never('every customer managed policy is attachable'),
    DefaultVersionId: movedBy(['PolicyDocument'], 'a document change creates the next default version'),
    UpdateDate: movedBy(['PolicyDocument'], 'stamped by the new policy version'),
    AttachmentCount: movedBy(
      ['Roles', 'Users', 'Groups'],
      'the number of principals attached; a same-length swap keeps it'
    ),
    PermissionsBoundaryUsageCount: never('other principals using it as a boundary move it'),
  },
  'AWS::IAM::OIDCProvider': { IdentityStoreArn: IDENTITY_STORE },
  'AWS::IAM::Policy': { Id: OWN_REF },
  'AWS::IAM::Role': { Arn: ARN, RoleId: ID },
  'AWS::IAM::SAMLProvider': { IdentityStoreArn: IDENTITY_STORE, SamlProviderUUID: ID },
  'AWS::IAM::User': { Arn: movedBy(['Path'], 'UpdateUser moves the user to the new path') },
  'AWS::IAM::UserToGroupAddition': { Id: OWN_REF },
  'AWS::KMS::Key': { KeyId: ID, Arn: never('derived from the key id') },
  'AWS::Kinesis::Stream': {
    Arn: ARN,
    WarmThroughputObject: movedBy(
      ['WarmThroughputMiBps', 'StreamModeDetails'],
      'the warm throughput an on-demand stream holds'
    ),
  },
  'AWS::Kinesis::StreamConsumer': {
    ConsumerARN: ARN,
    ConsumerCreationTimestamp: CREATED,
    ConsumerStatus: OPERATIONAL_STATUS,
  },
  'AWS::KinesisFirehose::DeliveryStream': { Arn: ARN },
  'AWS::Lambda::EventSourceMapping': { Id: ID, EventSourceMappingArn: never('derived from the id') },
  'AWS::Lambda::Function': {
    Arn: ARN,
    SnapStartResponse: movedBy(['SnapStart'], 'the SnapStart setting'),
    'SnapStartResponse.*': movedBy(['SnapStart'], 'the SnapStart setting'),
  },
  'AWS::Lambda::LayerVersion': { LayerVersionArn: never('a layer version is immutable') },
  'AWS::Lambda::MicrovmImage': {
    ImageArn: ARN,
    CreatedAt: CREATED,
    State: OPERATIONAL_STATUS,
    LatestActiveImageVersion: movedBy(MICROVM_BUILD_KEYS, 'a build-key change builds a new version'),
    LatestFailedImageVersion: movedBy(MICROVM_BUILD_KEYS, 'a failed build records its version'),
    UpdatedAt: movedBy(MICROVM_BUILD_KEYS, 'stamped by UpdateMicrovmImage; a Tags-only edit skips it'),
  },
  'AWS::Lambda::NetworkConnector': {
    Arn: ARN,
    State: OPERATIONAL_STATUS,
    LatestVersion: movedBy(
      ['Configuration', 'OperatorRole'],
      'a configuration update creates a new immutable version'
    ),
    LatestVersionArn: movedBy(['Configuration', 'OperatorRole'], 'the ARN of the latest version'),
  },
  'AWS::Lambda::Permission': { Id: OWN_REF },
  'AWS::Lambda::Url': {
    FunctionArn: never('the create-only TargetFunctionArn and Qualifier'),
    FunctionUrl: never('the URL id is fixed for the URL config life'),
  },
  'AWS::Lambda::WebFunctionEndpoint': {
    EndpointArn: ARN,
    FunctionArn: never('the create-only FunctionName'),
    DomainName: never('assigned at create'),
    RegionalEndpoints: never('one per create-only Region'),
    CreatedAt: CREATED,
    State: OPERATIONAL_STATUS,
    StateReason: OPERATIONAL_STATUS,
    UpdateStatus: OPERATIONAL_STATUS,
    UpdateStatusReason: OPERATIONAL_STATUS,
    UpdatedAt: movedBy(
      ['Description', 'AuthType', 'RevisionWeights', 'ScalingConfig', 'ThrottleConfig'],
      'stamped by UpdateWebFunctionEndpoint (every in-place property but the create-only ones)'
    ),
  },
  'AWS::Lambda::WebFunctionRevision': {
    FunctionArn: never('every property is create-only'),
    RevisionId: never('every property is create-only'),
    RevisionArn: never('every property is create-only'),
    State: OPERATIONAL_STATUS,
    StateReason: OPERATIONAL_STATUS,
    CreatedAt: CREATED,
  },
  'AWS::Lightsail::Alarm': {
    AlarmArn: ARN,
    State: never('the alarm state the metric drives, never an update'),
  },
  'AWS::Logs::Delivery': {
    DeliveryId: ID,
    Arn: never('derived from the delivery id'),
    DeliveryDestinationType: never('follows the create-only DeliveryDestinationArn'),
  },
  'AWS::Logs::DeliveryDestination': { Arn: ARN },
  'AWS::Logs::DeliverySource': {
    Arn: ARN,
    ResourceArns: movedBy(['ResourceArn'], 'the source resource'),
    Service: movedBy(['ResourceArn'], 'the service of the source resource'),
    Status: OPERATIONAL_STATUS,
    StatusReason: OPERATIONAL_STATUS,
  },
  'AWS::Logs::LogGroup': { Arn: ARN, LogGroupArn: ARN },
  'AWS::Neptune::DBCluster': {
    ClusterResourceId: ID,
    Endpoint: FIXED_ENDPOINT,
    ReadEndpoint: FIXED_ENDPOINT,
    Port: movedBy(['DBPort'], 'ModifyDBCluster moves the cluster to the new port'),
  },
  'AWS::Neptune::DBInstance': {
    Endpoint: FIXED_ENDPOINT,
    Port: never("the cluster's port; an update of the cluster moves it (SIBLING_MOVED_ATTRS)"),
  },
  'AWS::Pipes::Pipe': {
    Arn: ARN,
    CreationTime: CREATED,
    CurrentState: movedBy(['DesiredState'], 'RUNNING or STOPPED, as DesiredState asks'),
    StateReason: OPERATIONAL_STATUS,
    LastModifiedTime: movedBy(PIPE_UPDATE_KEYS, 'stamped by UpdatePipe; a Tags-only edit skips it'),
  },
  'AWS::RDS::DBCluster': {
    DBClusterArn: ARN,
    DBClusterResourceId: ID,
    Endpoint: movedBy(['Port'], 'the endpoint object carries the port'),
    'Endpoint.Address': FIXED_ENDPOINT,
    'Endpoint.Port': movedBy(['Port'], 'ModifyDBCluster moves the cluster to the new port'),
    ReadEndpoint: FIXED_ENDPOINT,
    'ReadEndpoint.Address': FIXED_ENDPOINT,
    'MasterUserSecret.SecretArn': movedBy(
      ['ManageMasterUserPassword'],
      'turning the managed password off and on mints a new secret (#6913)'
    ),
    StorageThroughput: movedBy(
      ['StorageType', 'Iops', 'AllocatedStorage'],
      'a storage change moves a Multi-AZ cluster throughput (#6913)'
    ),
    StorageEncryptionType: never('follows the create-only StorageEncrypted and KmsKeyId'),
  },
  'AWS::RDS::DBInstance': {
    DBInstanceArn: ARN,
    DbiResourceId: ID,
    InstanceCreateTime: CREATED,
    Endpoint: movedBy(['Port'], 'the endpoint object carries the port, modified in place'),
    'Endpoint.Port': movedBy(['Port'], 'ModifyDBInstance moves the instance to the new port'),
    'Endpoint.Address': FIXED_ENDPOINT,
    'Endpoint.HostedZoneId': never('the regional zone of the endpoint'),
    ListenerEndpoint: movedBy(['Port'], 'the listener endpoint carries the port'),
    'ListenerEndpoint.Port': movedBy(['Port'], 'follows the instance port'),
    'ListenerEndpoint.Address': FIXED_ENDPOINT,
    'ListenerEndpoint.HostedZoneId': never('the regional zone of the endpoint'),
    'MasterUserSecret.SecretArn': movedBy(
      ['ManageMasterUserPassword'],
      'turning the managed password off and on mints a new secret (#6913)'
    ),
    CertificateDetails: movedBy(['CACertificateIdentifier'], 'the server certificate of the CA'),
    'CertificateDetails.*': movedBy(['CACertificateIdentifier'], 'the server certificate of the CA'),
    SecondaryAvailabilityZone: movedBy(['MultiAZ'], 'a Multi-AZ instance gains a standby zone'),
    AutomaticRestartTime: never('set only while the instance is stopped, which no property does'),
    DBInstanceStatus: RDS_SETTLED_STATUS,
    IsStorageConfigUpgradeAvailable: never('an AWS recommendation, no property sets it'),
    LatestRestorableTime: never('advances with time, never by an update'),
    PercentProgress: RDS_SETTLED_STATUS,
    ReadReplicaDBClusterIdentifiers: never('replicas created elsewhere move it'),
    ReadReplicaDBInstanceIdentifiers: never('replicas created elsewhere move it'),
    ResumeFullAutomationModeTime: never('RDS Custom automation mode, which no property sets'),
    StatusInfos: OPERATIONAL_STATUS,
    StorageOperationStatus: RDS_SETTLED_STATUS,
    StorageOperationPercentProgress: RDS_SETTLED_STATUS,
  },
  'AWS::RDS::DBProxy': {
    DBProxyArn: ARN,
    Endpoint: FIXED_ENDPOINT,
    VpcId: never('follows the create-only VpcSubnetIds'),
  },
  'AWS::RDS::DBProxyEndpoint': {
    DBProxyEndpointArn: ARN,
    Endpoint: FIXED_ENDPOINT,
    IsDefault: never('only the proxy-created default endpoint is default'),
    VpcId: never('follows the create-only VpcSubnetIds'),
  },
  'AWS::RDS::DBProxyTargetGroup': { TargetGroupArn: ARN },
  'AWS::RDS::DBSubnetGroup': { DBSubnetGroupArn: ARN },
  'AWS::Route53::HostedZone': {
    Id: ID,
    NameServers: never('the delegation set is assigned at create'),
    'HostedZoneFeatures.ChangeHistory': movedBy(
      ['HostedZoneFeatures'],
      'unmeasured, taken conservatively: the change-history status UpdateHostedZoneFeatures may move'
    ),
  },
  'AWS::Route53::RecordSetGroup': { Id: OWN_REF },
  'AWS::S3::Bucket': {
    Arn: ARN,
    DomainName: FIXED_ENDPOINT,
    DualStackDomainName: FIXED_ENDPOINT,
    RegionalDomainName: FIXED_ENDPOINT,
    WebsiteURL: never('derived from the bucket name and region'),
    'MetadataTableConfiguration.*': movedBy(
      ['MetadataTableConfiguration'],
      'the metadata table the configuration creates'
    ),
    'MetadataConfiguration.*': movedBy(
      ['MetadataConfiguration'],
      'destination and journal: only when the configuration is added or removed; ' +
        'inventory / annotation: also when its ConfigurationState flips (move tests)'
    ),
  },
  'AWS::S3Express::DirectoryBucket': {
    Arn: ARN,
    AvailabilityZoneName: never('follows the create-only Location'),
  },
  'AWS::S3Tables::Table': {
    TableARN: never('carries the table id, which a rename keeps'),
    WarehouseLocation: never('assigned at create'),
    VersionToken: never(
      'moved only by a metadata commit; a rename, namespace move, maintenance or tag edit keeps it (measured)'
    ),
  },
  'AWS::S3Tables::TableBucket': { TableBucketARN: ARN },
  'AWS::S3Vectors::VectorBucket': { VectorBucketArn: ARN, CreationTime: CREATED },
  'AWS::SNS::Subscription': { Arn: ID },
  'AWS::SNS::Topic': { TopicArn: ARN },
  'AWS::SNS::TopicPolicy': { Id: OWN_REF },
  'AWS::SQS::Queue': { Arn: ARN, QueueUrl: never('derived from the create-only QueueName') },
  'AWS::LakeFormation::DataLakeSettings': { CatalogId: never('the account id'), UniqueId: ID },
  'AWS::SQS::QueuePolicy': { Id: OWN_REF },
  'AWS::SSM::Parameter': { Arn: ARN },
  'AWS::Scheduler::Schedule': {
    Arn: never('built from the create-only Name and the group, whose change the update refuses'),
  },
  'AWS::SecretsManager::Secret': { Id: ID },
  'AWS::ServiceDiscovery::HttpNamespace': { Id: ID, Arn: never('derived from the namespace id') },
  'AWS::ServiceDiscovery::PrivateDnsNamespace': {
    Id: ID,
    Arn: never('derived from the namespace id'),
    HostedZoneId: never('created with the namespace'),
  },
  'AWS::ServiceDiscovery::PublicDnsNamespace': {
    Id: ID,
    Arn: never('derived from the namespace id'),
    HostedZoneId: never('created with the namespace'),
  },
  'AWS::ServiceDiscovery::Service': { Id: ID, Arn: never('derived from the service id') },
  'AWS::StepFunctions::StateMachine': {
    Arn: ARN,
    Name: never('the create-only StateMachineName'),
    StateMachineRevisionId: movedBy(
      [
        'Definition',
        'DefinitionString',
        'DefinitionS3Location',
        'DefinitionSubstitutions',
        'RoleArn',
        'LoggingConfiguration',
        'TracingConfiguration',
        'EncryptionConfiguration',
      ],
      'a changed definition, role, tracing, logging or encryption mints a revision; an identical ' +
        'update or a tag edit does not (measured); substitutions and the S3 location render into the definition'
    ),
  },
  'AWS::WAFv2::WebACL': {
    Id: ID,
    Arn: never('built from the create-only Name and Scope and the id'),
    LabelNamespace: never('built from the create-only Name'),
    Capacity: movedBy(['Rules'], 'the capacity units the rules use'),
  },
};

/** Commonly read from a create-only property: a wrong `may move` plans replacements there. */
const FIXED_AT_CREATE: Classification = {
  'AWS::EKS::Cluster': {
    Arn: never('`cluster/<create-only Name>`; Version is the Kubernetes version'),
    ClusterSecurityGroupId: never('the group EKS creates with the cluster'),
    OpenIdConnectIssuerUrl: never('the issuer of the cluster, assigned at create'),
    Endpoint: never('assigned at create; an access change keeps the name'),
    'KubernetesNetworkConfig.ServiceIpv6Cidr': never(
      'assigned at create with the create-only IpFamily'
    ),
  },
  'AWS::EKS::Nodegroup': {
    Arn: never(
      '`nodegroup/<create-only cluster>/<create-only name>/<uuid>`; Version and ReleaseVersion are fields'
    ),
  },
  'AWS::EC2::NetworkInterface': {
    VpcId: never('the VPC of the create-only SubnetId'),
    PrimaryPrivateIpAddress: never('the primary address is create-only'),
  },
  'AWS::EC2::IPAM': {
    DefaultResourceDiscoveryId: never('created with the IPAM'),
    DefaultResourceDiscoveryAssociationId: never('created with the IPAM'),
    PrivateDefaultScopeId: never('created with the IPAM'),
    PublicDefaultScopeId: never('created with the IPAM'),
  },
  'AWS::EC2::IPAMPool': {
    IpamArn: never('the IPAM of the create-only IpamScopeId'),
    IpamScopeType: never('the type of the create-only IpamScopeId'),
  },
  'AWS::EC2::VerifiedAccessEndpoint': {
    DeviceValidationDomain: never('assigned at create for the create-only ApplicationDomain'),
  },
  'AWS::OpenSearchService::Domain': {
    Arn: never('`domain/<create-only DomainName>`; EngineVersion is a field'),
    Id: never('`<account>/<create-only DomainName>`'),
  },
  'AWS::Elasticsearch::Domain': {
    Arn: never('`domain/<create-only DomainName>`; ElasticsearchVersion is a field'),
  },
  'AWS::AmazonMQ::Broker': {
    Arn: never('`broker:<create-only BrokerName>:<broker id>`; EngineVersion is a field'),
  },
  'AWS::Redshift::Cluster': {
    ClusterNamespaceArn: never('`namespace:<uuid>`, minted with the cluster'),
  },
  'AWS::Redshift::ClusterSubnetGroup': {
    ClusterSubnetGroupName: never('the physical id, which an in-place update keeps'),
  },
  'AWS::RedshiftServerless::Namespace': {
    'Namespace.NamespaceArn': never('`namespace/<uuid>`, minted at create'),
    'Namespace.NamespaceId': never('minted at create'),
    'Namespace.NamespaceName': never('the create-only NamespaceName'),
  },
  'AWS::RedshiftServerless::Workgroup': {
    'Workgroup.WorkgroupArn': never('`workgroup/<uuid>`, minted at create'),
    'Workgroup.WorkgroupId': never('minted at create'),
    'Workgroup.WorkgroupName': never('the create-only WorkgroupName'),
  },
  'AWS::Lambda::Version': {
    Version: never('the number of a published version, which is immutable'),
  },
  'AWS::S3::AccessPoint': {
    Alias: never('assigned at create to the create-only Name'),
    NetworkOrigin: never('follows the create-only VpcConfiguration'),
  },
  'AWS::Events::Connection': {
    ArnForPolicy: never('`connection/<create-only Name>`'),
  },
  'AWS::StepFunctions::StateMachineAlias': {
    Arn: never(
      '`stateMachine:<name>:<create-only alias Name>`; RoutingConfiguration names versions'
    ),
  },
  'AWS::FSx::Volume': {
    ResourceARN: never('`volume/<file system id>/<volume id>`, both minted at create'),
  },
  'AWS::FSx::Snapshot': {
    ResourceARN: never('`snapshot/<volume id>/<snapshot id>`, both minted at create'),
  },
  'AWS::FSx::StorageVirtualMachine': {
    ResourceARN: never(
      '`storage-virtual-machine/<file system id>/<svm id>`, both minted at create'
    ),
  },
  'AWS::AppSync::FunctionConfiguration': {
    FunctionId: never('minted at create'),
    FunctionArn: never('`apis/<create-only ApiId>/functions/<function id>`'),
  },
  'AWS::AppRunner::Service': {
    ServiceArn: never('`service/<create-only ServiceName>/<service id>`'),
    ServiceId: never('minted at create'),
  },
  'AWS::CodeBuild::Fleet': {
    Arn: never('`fleet/<create-only Name>:<uuid>`'),
  },
  'AWS::CodePipeline::Pipeline': {
    Arn: never('`<create-only Name>`'),
  },
  'AWS::MWAA::Environment': {
    Arn: never('`environment/<create-only Name>`'),
  },
  'AWS::CodeArtifact::Domain': {
    Name: never('the create-only DomainName'),
    Owner: never('the account the domain is created in'),
  },
  'AWS::CodeArtifact::Repository': {
    Name: never('the create-only RepositoryName'),
  },
  'AWS::DataZone::Domain': {
    RootDomainUnitId: never('created with the domain'),
  },
  'AWS::Organizations::Organization': {
    RootId: never('created with the organization'),
  },
  'AWS::Organizations::OrganizationalUnit': {
    Arn: never('`ou/<organization id>/<ou id>`; a rename keeps both'),
  },
  'AWS::Organizations::Account': {
    Arn: never('`account/<organization id>/<account id>`; a rename or a move keeps both'),
  },
  'AWS::SageMaker::MlflowTrackingServer': {
    TrackingServerArn: never('`mlflow-tracking-server/<create-only TrackingServerName>`'),
  },
  'AWS::CloudFront::Function': {
    'FunctionMetadata.FunctionARN': never('`function/<create-only Name>`'),
  },
  'AWS::Glue::Schema': {
    InitialSchemaVersionId: never('the version created with the schema'),
  },
  'AWS::Bedrock::Agent': {
    AgentArn: never('`agent/<agent id>`, which a rename keeps'),
  },
  'AWS::Bedrock::AgentAlias': {
    AgentAliasArn: never('`agent-alias/<create-only AgentId>/<alias id>`'),
  },
  'AWS::WAFv2::IPSet': {
    Arn: never('built from the create-only Name and Scope and the id'),
  },
  'AWS::Backup::BackupPlan': {
    BackupPlanArn: never('`backup-plan:<plan id>`, which a rename keeps'),
  },
  'AWS::RDS::DBClusterEndpoint': {
    Endpoint: never('built from the create-only endpoint and cluster identifiers'),
  },
  'AWS::ElasticLoadBalancing::LoadBalancer': {
    DNSName: never('assigned at create to the create-only LoadBalancerName'),
    CanonicalHostedZoneName: never('the DNS name'),
    CanonicalHostedZoneNameID: never('the hosted zone of the Region'),
  },
};

const MEASURED_MOVES: Classification = {
  'AWS::ServiceCatalog::CloudFormationProduct': {
    ProvisioningArtifactIds: movedBy(
      ['ProvisioningArtifactParameters', 'ReplaceProvisioningArtifacts', 'SourceConnection'],
      'an artifact whose name or template changes gets a new id, and every artifact does on any update while ReplaceProvisioningArtifacts is true (measured, #9627)'
    ),
    ProvisioningArtifactNames: movedBy(
      ['ProvisioningArtifactParameters', 'SourceConnection'],
      'the names of the artifacts, read back in an order any update can change while ReplaceProvisioningArtifacts is true'
    ),
    ProductName: movedBy(['Name'], 'the product name'),
  },
};

export const SDK_IN_PLACE_ATTR_CLASSIFICATION: Classification = [
  HAND_CLASSIFICATION,
  RENAME_MEASURED,
  REASONED,
  FIXED_AT_CREATE,
  MEASURED_MOVES,
].reduce(mergeDisjoint);

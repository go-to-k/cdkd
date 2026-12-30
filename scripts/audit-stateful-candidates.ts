import { mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DescribeTypeCommand } from '@aws-sdk/client-cloudformation';
import pLimit from 'p-limit';
// Node type stripping resolves imports literally: use `.ts` specifiers, not `.js`.
import { getAwsClients } from '../src/utils/aws-clients.ts';
import { NO_UPDATE_HANDLER_TYPES } from '../src/provisioning/handler-timeouts.generated.ts';
import { STATEFUL_TYPES } from '../src/provisioning/stateful-types.ts';
import { isRetryableDescribeTypeError } from './audit-provider-coverage.ts';
import { escapeCell } from './markdown-table.ts';

const SCHEMA_VERSION = 1;

const DEFAULT_CONCURRENCY = 3;
const DEFAULT_RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 16000, 16000, 16000] as const;
const SERIAL_RETRY_DELAYS_MS = [2000, 8000] as const;
const SERIAL_RETRY_CAP = 25;

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(__filename), '..');
const COVERAGE_JSON = resolve(REPO_ROOT, 'docs/_generated/provider-coverage.json');
const SCHEMA_CACHE_DIR = resolve(REPO_ROOT, '.cache/cfn-tier2-schemas');
const OUTPUT_JSON = resolve(REPO_ROOT, 'docs/_generated/stateful-candidates.json');
const OUTPUT_MARKDOWN = resolve(REPO_ROOT, 'docs/_generated/stateful-candidates.md');

export interface StatefulSignal {
  readonly key: string;
  readonly rationale: string;
  readonly scope: 'property-name' | 'type-name';
  readonly pattern: RegExp;
}

/** Patterns match whole property names: substrings over-fire (`BackupPlanId` is only a pointer). */
export const STATEFUL_SIGNALS: readonly StatefulSignal[] = [
  {
    key: 'snapshot-or-backup',
    scope: 'property-name',
    rationale:
      'The type declares a snapshot / backup / restore-from property. AWS adds ' +
      'those to a type whose contents survive independently of the resource, ' +
      'which is a statement that the resource has contents.',
    pattern:
      /^(SnapshotArns?|SnapshotName|SnapshotIdentifier|SnapshotWindow|SnapshotRetentionLimit|SourceSnapshotName|FinalSnapshotName|BackupRetentionPeriod|BackupWindow|BackupPolicy|BackupId|AutomaticBackupRetentionDays|DailyAutomaticBackupStartTime|PointInTimeRecoverySpecification|RestoreFrom|RestoreToTime|SourceBackupId)$/,
  },
  {
    key: 'retention-window',
    scope: 'property-name',
    rationale:
      'The type declares its own retention period. A retention window is a ' +
      'promise about how long WRITTEN DATA is kept, so the resource holds ' +
      'writes rather than pointing at them.',
    pattern:
      /^(RetentionPeriod|RetentionInDays|RetentionDays|RetentionProperties|MagneticStoreRetentionPeriodInDays|MemoryStoreRetentionPeriodInHours|DataRetentionInHours|MessageRetentionPeriod)$/,
  },
  {
    key: 'storage-capacity',
    scope: 'property-name',
    rationale:
      'The type declares provisioned storage. A resource you size in gibibytes ' +
      'or provisioned IOPS has a disk, and DELETE + CREATE hands back an empty one.',
    pattern:
      /^(AllocatedStorage|StorageCapacity|StorageType|StorageEncrypted|StorageConfiguration|VolumeSize|DataStorageSizeLimitGB|NumberOfNodes|NodeType|ShardConfiguration|NumShards)$/,
  },
  {
    key: 'deletion-protection',
    scope: 'property-name',
    rationale:
      'The type has a deletion-protection switch. AWS ships one where an ' +
      'accidental delete is expensive to undo, which is the same judgement ' +
      'this guard makes.',
    pattern:
      /^(DeletionProtection|DeletionProtectionEnabled|EnableDeletionProtection|DeletionPolicy|DeletionProtectionCheck)$/,
  },
  {
    key: 'encryption-at-rest',
    scope: 'property-name',
    rationale:
      'The type declares encryption AT REST specifically (not a generic ' +
      '`KmsKeyId`, which every type that encrypts anything in transit or in a ' +
      'log also carries). Data at rest is data the resource stores.',
    pattern:
      /^(EncryptionAtRest|EncryptionAtRestOptions|AtRestEncryptionEnabled|DataEncryption|EncryptionInfo|EncryptionConfiguration)$/,
  },
  {
    key: 'data-store-noun',
    scope: 'type-name',
    rationale:
      'The type name ends in a noun AWS uses for a thing that HOLDS things — ' +
      'the only mechanical signal left for a type whose contents are entirely ' +
      'out-of-band and therefore absent from its schema (a vault, a repository, ' +
      'a collection). Deliberately the noisiest signal: its false positives are ' +
      'dispositioned in `NOT_GUARDED`, not tuned out of the pattern.',
    // Generic nouns (Group, Environment, Pool, Queue, Instance etc.) are deliberately excluded:
    // they over-fire.
    pattern:
      /(Cluster|Database|Table|Vault|Bucket|FileSystem|Volume|Warehouse|Collection|Repository|DataStore|Datastore|Lake|Ledger|Journal|Archive|Index|KeyValueStore|Domain)$/,
  },
];

export interface StatefulCandidate {
  readonly typeName: string;
  readonly createOnlyProperties: readonly string[];
  readonly signals: readonly string[];
  readonly guarded: boolean;
}

export interface StatefulCandidateReport {
  readonly schemaVersion: number;
  readonly generatedAt: string;
  readonly summary: {
    readonly tier2Count: number;
    readonly schemasRead: number;
    readonly withCreateOnly: number;
    readonly schemasWithNoProperties: number;
    readonly candidateCount: number;
    readonly guardedCount: number;
    readonly unguardedCount: number;
    readonly signalCounts: Readonly<Record<string, number>>;
  };
  readonly candidates: readonly StatefulCandidate[];
  readonly unreadable: readonly string[];
}

export interface RegistrySchema {
  readonly typeName?: string;
  readonly createOnlyProperties?: readonly string[];
  readonly properties?: Readonly<Record<string, unknown>>;
}

export function topLevelPropertyNames(schema: RegistrySchema): string[] {
  return Object.keys(schema.properties ?? {});
}

export function lastTypeSegment(typeName: string): string {
  const parts = typeName.split('::');
  return parts[parts.length - 1] ?? typeName;
}

export function signalsFor(typeName: string, schema: RegistrySchema): string[] {
  const names = topLevelPropertyNames(schema);
  const segment = lastTypeSegment(typeName);
  return STATEFUL_SIGNALS.filter((signal) =>
    signal.scope === 'type-name'
      ? signal.pattern.test(segment)
      : names.some((name) => signal.pattern.test(name))
  )
    .map((signal) => signal.key)
    .sort();
}

export function classifyCandidate(
  typeName: string,
  schema: RegistrySchema,
  guardList: ReadonlySet<string> = STATEFUL_TYPES
): StatefulCandidate | undefined {
  const createOnlyProperties = [...(schema.createOnlyProperties ?? [])].sort();
  if (createOnlyProperties.length === 0) {
    return undefined;
  }
  const signals = signalsFor(typeName, schema);
  if (signals.length === 0) {
    return undefined;
  }
  return {
    typeName,
    createOnlyProperties,
    signals,
    guarded: guardList.has(typeName),
  };
}

export const VERDICTS_FILE = resolve(REPO_ROOT, 'scripts/stateful-replacement-verdicts.tsv');

export interface VerdictRow {
  readonly typeName: string;
  readonly verdict: 'FREE' | 'GUARD';
  readonly reason: string;
}

export function parseVerdicts(text: string): VerdictRow[] {
  return text
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '' && !line.startsWith('#'))
    .map((line) => {
      const [typeName, verdict, reason, extra] = line.split('\t');
      if (!typeName || (verdict !== 'FREE' && verdict !== 'GUARD') || !reason || extra !== undefined) {
        throw new Error(`not a TYPE<TAB>FREE|GUARD<TAB>reason row: ${line}`);
      }
      return { typeName, verdict, reason };
    });
}

const VERDICTS: readonly VerdictRow[] = parseVerdicts(readFileSync(VERDICTS_FILE, 'utf8'));

/** Types whose delete can lose what the template does not hold, or for which that is unsettled. */
export const KEPT_GUARDED: ReadonlyMap<string, string> = new Map(
  VERDICTS.filter((row) => row.verdict === 'GUARD').map((row) => [row.typeName, row.reason])
);

export const NOT_GUARDED: ReadonlyMap<string, string> = new Map([
  // Leave a type unguarded only if delete loses nothing (content in template, pointer, or empty);
  // if unprovable, guard it. New verdicts go in VERDICTS_FILE.
  [
    'AWS::EC2::DHCPOptions',
    '(a) DomainName, DNS, NetBIOS, NTP and lease settings define the options. The association and VPC are separate.',
  ],
  [
    'AWS::EC2::VPCDHCPOptionsAssociation',
    '(b) DhcpOptionsId and VpcId identify an existing options set and VPC. Both outlive the association.',
  ],
  [
    'AWS::IAM::GroupPolicy',
    '(a) PolicyDocument describes the inline policy on GroupName. Group membership is independent.',
  ],
  [
    'AWS::IoT::ThingType',
    '(a) ThingTypeProperties and DeprecateThingType describe the type. Things are separate resources.',
  ],
  [
    'AWS::Route53::RecordSetGroup',
    '(a) RecordSets declares the complete batch of records for a separate hosted zone.',
  ],
  [
    'AWS::Route53Resolver::ResolverRule',
    '(a) DomainName, RuleType, TargetIps and ResolverEndpointId define DNS routing. No query data is stored.',
  ],
  [
    'AWS::WAFv2::RuleGroup',
    '(a) Rules, Capacity, VisibilityConfig and CustomResponseBodies declare the whole group. Counts and samples live in CloudWatch.',
  ],
  [
    'AWS::ApiGateway::Authorizer',
    '(a) AuthorizerUri, provider ARNs and identity settings define the authorizer. Only cached results expire.',
  ],
  [
    'AWS::ApiGateway::BasePathMapping',
    '(b) BasePath and DomainName route to a separate RestApiId and Stage.',
  ],
  [
    'AWS::ApiGateway::DomainName',
    '(b) The custom domain references ACM certificate ARNs. Both certificates and API resources are independent.',
  ],
  [
    'AWS::ApiGateway::GatewayResponse',
    '(a) ResponseType, StatusCode, ResponseTemplates and ResponseParameters describe the error response.',
  ],
  [
    'AWS::ApiGateway::Method',
    '(a) HttpMethod, integration, authorization and responses define one method. The integration target survives.',
  ],
  [
    'AWS::ApiGateway::Model',
    '(a) Schema and ContentType fully describe the model on RestApiId.',
  ],
  [
    'AWS::ApiGateway::RequestValidator',
    '(a) ValidateRequestBody and ValidateRequestParameters declare the validation rules.',
  ],
  [
    'AWS::ApiGateway::Resource',
    '(a) ParentId and PathPart define the path. Methods are separate resources.',
  ],
  [
    'AWS::ApiGateway::UsagePlanKey',
    '(b) Associates KeyId with UsagePlanId. Neither the API key nor the plan belongs to the association.',
  ],
  [
    'AWS::ApiGateway::VpcLink',
    '(b) TargetArns point to independent load balancers. The link holds no requests.',
  ],
  [
    'AWS::ApiGatewayV2::Api',
    '(a) Body or BodyS3Location supplies the API definition. Quick-create uses Target and RouteKey, otherwise routes and integrations are separate resources.',
  ],
  [
    'AWS::ApiGatewayV2::ApiMapping',
    '(b) ApiId and Stage select an independent API behind a custom DomainName.',
  ],
  [
    'AWS::ApiGatewayV2::Authorizer',
    '(a) AuthorizerUri, JwtConfiguration and identity settings define the authorizer. Cached decisions are derived.',
  ],
  [
    'AWS::ApiGatewayV2::DomainName',
    '(b) DomainNameConfigurations reference independent certificates. The API mappings are separate resources.',
  ],
  [
    'AWS::ApiGatewayV2::Integration',
    '(a) IntegrationUri, templates and parameter mappings configure calls to an independent backend.',
  ],
  [
    'AWS::ApiGatewayV2::Route',
    '(a) RouteKey, Target and authorization settings define the route. The integration survives.',
  ],
  [
    'AWS::ApiGatewayV2::RouteResponse',
    '(a) RouteResponseKey, models and parameters declare the response for RouteId.',
  ],
  [
    'AWS::ApiGatewayV2::VpcLink',
    '(a) SecurityGroupIds and SubnetIds define network access to separate targets.',
  ],
  [
    'AWS::AppConfig::Deployment',
    '(b) ConfigurationVersion selects a separate configuration. DeploymentNumber and State track rollout.',
  ],
  [
    'AWS::AppConfig::DeploymentStrategy',
    '(a) GrowthFactor, GrowthType and deployment and bake times describe the rollout strategy.',
  ],
  [
    'AWS::AppConfig::ExtensionAssociation',
    '(b) Links a version of ExtensionIdentifier to ResourceIdentifier with declared parameters.',
  ],
  [
    'AWS::AppConfig::HostedConfigurationVersion',
    '(a) Content and ContentType supply the complete payload of this one hosted version.',
  ],
  [
    'AWS::AppMesh::GatewayRoute',
    '(a) Spec supplies the gateway route on the named virtual gateway.',
  ],
  [
    'AWS::AppMesh::Mesh',
    '(a) Spec configures the mesh. Its virtual nodes, services and routes are separate resources.',
  ],
  [
    'AWS::AppMesh::Route',
    '(a) Spec supplies route matching and forwarding on VirtualRouterName.',
  ],
  [
    'AWS::AppMesh::VirtualGateway',
    '(a) Spec declares the gateway listeners and backends. Routes are separate resources.',
  ],
  [
    'AWS::AppMesh::VirtualNode',
    '(a) Spec defines the virtual node and service discovery settings. The workload runs elsewhere.',
  ],
  [
    'AWS::AppMesh::VirtualRouter',
    '(a) Spec declares listeners. Routes on the virtual router are separate resources.',
  ],
  [
    'AWS::AppMesh::VirtualService',
    '(a) Spec identifies the service provider. The workloads it routes to are independent.',
  ],
  [
    'AWS::AppSync::ChannelNamespace',
    '(a) HandlerConfigs, code or CodeS3Location and auth modes define the namespace. Published events are transient.',
  ],
  [
    'AWS::AppSync::DataSource',
    '(b) The data source config points at an independent backend such as a DynamoDB table or Lambda function.',
  ],
  [
    'AWS::AppSync::DomainName',
    '(b) DomainName selects a certificate by CertificateArn. The certificate and API survive.',
  ],
  [
    'AWS::AppSync::DomainNameApiAssociation',
    '(b) Associates DomainName and ApiId without owning either.',
  ],
  [
    'AWS::AppSync::FunctionConfiguration',
    '(a) Code, mapping templates or their S3 locations and DataSourceName define the function.',
  ],
  [
    'AWS::AppSync::SourceApiAssociation',
    '(b) Links SourceApiIdentifier to MergedApiIdentifier. Merge status and timestamps are derived.',
  ],
  [
    'AWS::AutoScaling::LaunchConfiguration',
    '(a) ImageId, UserData and block device mappings describe launches. Existing instances are separate.',
  ],
  [
    'AWS::AutoScaling::LifecycleHook',
    '(a) LifecycleTransition, notification target and timeout define the hook. Pending transitions are in flight.',
  ],
  [
    'AWS::AutoScaling::ScalingPolicy',
    '(a) Target tracking, scaling steps and adjustment settings configure the separate AutoScalingGroupName.',
  ],
  [
    'AWS::AutoScaling::ScheduledAction',
    '(a) Recurrence, time bounds and desired capacity define an action on a separate Auto Scaling group.',
  ],
  [
    'AWS::Backup::BackupSelection',
    '(b) BackupSelection identifies resources for BackupPlanId. Recovery points belong to vaults.',
  ],
  [
    'AWS::Batch::JobDefinition',
    '(a) ContainerProperties, EcsProperties, EksProperties or NodeProperties and parameters define a job revision. Job input and output live elsewhere.',
  ],
  [
    'AWS::Batch::SchedulingPolicy',
    '(a) FairsharePolicy and QuotaSharePolicy define scheduling rules for separate queues.',
  ],
  [
    'AWS::BedrockAgentCore::Policy',
    '(a) Definition, EnforcementMode and ValidationMode declare a policy in PolicyEngineId.',
  ],
  [
    'AWS::BedrockAgentCore::RuntimeEndpoint',
    '(b) AgentRuntimeId and AgentRuntimeVersion select the runtime. LiveVersion and TargetVersion describe routing.',
  ],
  [
    'AWS::Chatbot::SlackChannelConfiguration',
    '(b) SlackWorkspaceId, SlackChannelId and SnsTopicArns link independent channels and topics.',
  ],
  [
    'AWS::CloudFront::Function',
    '(a) FunctionCode and FunctionConfig supply the edge function. AutoPublish controls publication.',
  ],
  [
    'AWS::CloudFront::MonitoringSubscription',
    '(a) MonitoringSubscription declares monitoring on DistributionId. It holds no metric samples.',
  ],
  [
    'AWS::CloudFront::RealtimeLogConfig',
    '(b) Fields and SamplingRate select records sent to separate EndPoints.',
  ],
  [
    'AWS::CloudTrail::Trail',
    '(b) Trail selectors send events to S3BucketName and optionally CloudWatchLogsLogGroupArn. Both destinations outlive the trail.',
  ],
  [
    'AWS::CloudWatch::AlarmMuteRule',
    '(a) MuteTargets, Rule and dates describe muting. The alarms remain independent.',
  ],
  [
    'AWS::CloudWatch::Dashboard',
    '(a) DashboardBody describes the whole dashboard. Metrics are separate.',
  ],
  [
    'AWS::CodeBuild::Fleet',
    '(c) ComputeConfiguration and BaseCapacity specify build capacity. Workers are transient.',
  ],
  [
    'AWS::CodeBuild::Project',
    '(b) Source, Artifacts, LogsConfig and FileSystemLocations use independent storage. DeleteProject explicitly preserves builds.',
  ],
  [
    'AWS::CodeDeploy::DeploymentConfig',
    '(a) MinimumHealthyHosts, TrafficRoutingConfig and ZonalConfig describe deployment settings.',
  ],
  [
    'AWS::CodePipeline::CustomActionType',
    '(a) Provider, Version, configuration properties and artifact details declare an action type.',
  ],
  [
    'AWS::CodePipeline::Webhook',
    '(a) AuthenticationConfiguration, filters and pipeline target define a webhook. Deliveries are transient.',
  ],
  [
    'AWS::CodeStarNotifications::NotificationRule',
    '(b) EventTypeIds route notifications from Resource to separate Targets.',
  ],
  [
    'AWS::Cognito::IdentityPoolRoleAttachment',
    '(b) RoleMappings select independent IAM roles for IdentityPoolId.',
  ],
  [
    'AWS::Cognito::UserPoolResourceServer',
    '(a) Identifier and Scopes declare the resource server. The user pool owns the users.',
  ],
  [
    'AWS::DLM::LifecyclePolicy',
    '(a) PolicyDetails, schedules, retention and PolicyClass declare the policy. The snapshots and AMIs it creates outlive its deletion.',
  ],
  [
    'AWS::DocDB::DBClusterParameterGroup',
    '(a) Family and Parameters configure separate DocumentDB clusters.',
  ],
  [
    'AWS::DocDB::DBSubnetGroup',
    '(b) SubnetIds name independent subnets. The subnet group holds no database content.',
  ],
  [
    'AWS::EC2::ClientVpnAuthorizationRule',
    '(a) TargetNetworkCidr and group access settings declare one authorization rule.',
  ],
  [
    'AWS::EC2::ClientVpnEndpoint',
    '(c) AuthenticationOptions, routes and network settings govern connections. Session logs go to the ConnectionLogOptions destination.',
  ],
  [
    'AWS::EC2::ClientVpnRoute',
    '(a) DestinationCidrBlock and TargetVpcSubnetId declare a route on ClientVpnEndpointId.',
  ],
  [
    'AWS::EC2::ClientVpnTargetNetworkAssociation',
    '(b) Associates a subnet or availability zone with ClientVpnEndpointId. The endpoint survives.',
  ],
  [
    'AWS::EC2::CustomerGateway',
    '(a) IpAddress, BGP ASN and certificate reference describe the remote VPN device.',
  ],
  [
    'AWS::EC2::EgressOnlyInternetGateway',
    '(c) An outbound gateway for VpcId. It holds only connections in flight.',
  ],
  [
    'AWS::EC2::FlowLog',
    '(b) LogDestination or LogGroupName identifies a separate destination for the captured traffic.',
  ],
  [
    'AWS::EC2::NatGateway',
    '(c) Address allocations and network settings configure translation. Active connections are transient.',
  ],
  [
    'AWS::EC2::NetworkAcl',
    '(a) VpcId selects the network. Rules and subnet associations are separate resources.',
  ],
  [
    'AWS::EC2::NetworkAclEntry',
    '(a) RuleNumber, protocol, CIDR, port range and action declare one ACL rule.',
  ],
  [
    'AWS::EC2::PlacementGroup',
    '(a) Strategy, partition count and spread settings define placement. Instances are independent.',
  ],
  [
    'AWS::EC2::SecurityGroup',
    '(a) SecurityGroupIngress and SecurityGroupEgress declare the rules inline or as sibling resources. Interfaces are independent.',
  ],
  [
    'AWS::EC2::SecurityGroupEgress',
    '(a) Protocol, ports and destination define a single outbound rule on GroupId.',
  ],
  [
    'AWS::EC2::VPC',
    '(a) CIDR, DNS and tenancy settings configure a network. Subnets, route tables and workloads are separate resources.',
  ],
  [
    'AWS::EC2::VPCCidrBlock',
    '(a) CIDR or IPAM selection declares an address range on VpcId.',
  ],
  [
    'AWS::EC2::VPCEndpoint',
    '(b) Network and policy settings connect VpcId to an independent service or resource. DNS entries and interfaces are derived.',
  ],
  [
    'AWS::EC2::VPCEndpointServicePermissions',
    '(a) AllowedPrincipals and transit gateway permissions define access to a separate ServiceId.',
  ],
  [
    'AWS::EC2::VPNConnectionRoute',
    '(a) DestinationCidrBlock declares a route over VpnConnectionId.',
  ],
  [
    'AWS::EC2::VPNGateway',
    '(c) Type and AmazonSideAsn define a VPN gateway. Connections and routes are separate resources.',
  ],
  [
    'AWS::ECS::CapacityProvider',
    '(c) AutoScalingGroupProvider or ManagedInstancesProvider supplies task capacity. Running tasks are separate.',
  ],
  [
    'AWS::ECS::ClusterCapacityProviderAssociations',
    '(b) CapacityProviders and the default strategy link separate providers to Cluster.',
  ],
  [
    'AWS::EFS::MountTarget',
    '(b) FileSystemId selects the independent file system. The mount target supplies network access to its files.',
  ],
  [
    'AWS::EKS::AccessEntry',
    '(a) AccessPolicies, KubernetesGroups and PrincipalArn describe cluster access. Neither principal nor cluster is owned.',
  ],
  [
    'AWS::EKS::FargateProfile',
    '(a) Selectors, Subnets and PodExecutionRoleArn configure pod placement on a separate cluster.',
  ],
  [
    'AWS::EKS::PodIdentityAssociation',
    '(b) Maps a cluster, Namespace and ServiceAccount to RoleArn. Both identities remain independent.',
  ],
  [
    'AWS::ElasticLoadBalancing::LoadBalancer',
    '(c) Listeners and health checks route connections to separate Instances. AccessLoggingPolicy selects external storage.',
  ],
  [
    'AWS::ElasticLoadBalancingV2::ListenerCertificate',
    '(b) Attaches Certificates to ListenerArn. The listener and certificates are separate resources.',
  ],
  [
    'AWS::ElasticLoadBalancingV2::TrustStore',
    '(b) CaCertificatesBundleS3Bucket and key reference an independent object. Certificate count is derived.',
  ],
  [
    'AWS::ElasticLoadBalancingV2::TrustStoreRevocation',
    '(b) RevocationContents references external revocation lists for TrustStoreArn.',
  ],
  [
    'AWS::Events::ApiDestination',
    '(a) InvocationEndpoint, HttpMethod, ConnectionArn and rate limit define the destination. Calls are transient.',
  ],
  [
    'AWS::Events::EventBus',
    '(c) Events are in flight. DeadLetterConfig, log destinations and archives point to separate resources.',
  ],
  [
    'AWS::Events::EventBusPolicy',
    '(a) Statement or Action, Condition and Principal define one grant on EventBusName.',
  ],
  [
    'AWS::GlobalAccelerator::EndpointGroup',
    '(b) EndpointConfigurations identify separate endpoints. Health checks and traffic settings only route requests.',
  ],
  [
    'AWS::GlobalAccelerator::Listener',
    '(a) PortRanges, Protocol and ClientAffinity declare a listener on AcceleratorArn.',
  ],
  [
    'AWS::Glue::DataCatalogEncryptionSettings',
    '(a) DataCatalogEncryptionSettings defines encryption for CatalogId. The catalog and its metadata are separate.',
  ],
  [
    'AWS::Glue::DataQualityRuleset',
    '(a) Ruleset describes checks against TargetTable. The table and data are independent.',
  ],
  [
    'AWS::Glue::Trigger',
    '(a) Schedule, Predicate and Actions define a trigger. Jobs are separate.',
  ],
  [
    'AWS::IAM::Group',
    '(a) Policies and ManagedPolicyArns configure the group. Sibling resources declare membership and foreign members block deletion (#6808).',
  ],
  [
    'AWS::IAM::WorkloadIdentityTemplate',
    '(a) PathPattern, AttestationPolicy or TemplateDefinition define how identities render. The provider holds the identity root.',
  ],
  [
    'AWS::IAM::OIDCProvider',
    '(a) Url, ClientIdList and ThumbprintList register an independent identity provider.',
  ],
  [
    'AWS::Kinesis::ResourcePolicy',
    '(a) ResourcePolicy declares access on ResourceArn. The stream and records are independent.',
  ],
  [
    'AWS::Kinesis::StreamConsumer',
    '(b) ConsumerName registers a reader on StreamARN. The stream holds the records.',
  ],
  [
    'AWS::Lambda::Alias',
    '(b) FunctionName and FunctionVersion select a separate version. RoutingConfig only divides traffic.',
  ],
  [
    'AWS::Lambda::LayerVersionPermission',
    '(a) Action, Principal and OrganizationId declare one permission on LayerVersionArn.',
  ],
  [
    'AWS::Lambda::ResourcePolicy',
    '(a) PolicyDocument defines access on a separate ResourceArn.',
  ],
  [
    'AWS::Lambda::Url',
    '(b) TargetFunctionArn and Qualifier identify the independent function behind the URL.',
  ],
  [
    'AWS::Lambda::WebFunctionEndpoint',
    '(b) FunctionName and RevisionWeights select independent function revisions. Scaling and throttling affect traffic.',
  ],
  [
    'AWS::Logs::DeliveryDestination',
    '(b) DestinationResourceArn identifies external log storage. The destination sets format and access policy.',
  ],
  [
    'AWS::Logs::Destination',
    '(b) TargetArn identifies a separate log target. RoleArn and DestinationPolicy govern access.',
  ],
  [
    'AWS::Logs::MetricFilter',
    '(a) FilterPattern and MetricTransformations configure extraction from an independent LogGroupName.',
  ],
  [
    'AWS::Logs::ResourcePolicy',
    '(a) PolicyDocument declares the complete access policy. Log groups are independent.',
  ],
  [
    'AWS::Logs::SubscriptionFilter',
    '(b) FilterPattern selects records from LogGroupName for DestinationArn. Both endpoints are separate.',
  ],
  [
    'AWS::Logs::Transformer',
    '(a) TransformerConfig defines transformations for a separate LogGroupIdentifier.',
  ],
  [
    'AWS::RDS::DBClusterParameterGroup',
    '(a) Family and Parameters describe settings. Database content belongs to separate clusters.',
  ],
  [
    'AWS::RDS::DBParameterGroup',
    '(a) Family and Parameters describe settings for independent DB instances.',
  ],
  [
    'AWS::RDS::DBProxy',
    '(b) Auth and network settings configure database connections. Target groups refer to databases that outlive the proxy.',
  ],
  [
    'AWS::RDS::DBProxyEndpoint',
    '(b) DBProxyName and TargetRole direct connections to an independent proxy. Databases are separate.',
  ],
  [
    'AWS::RDS::DBProxyTargetGroup',
    '(b) DBClusterIdentifiers and DBInstanceIdentifiers name independent databases behind DBProxyName.',
  ],
  [
    'AWS::RDS::DBSubnetGroup',
    '(b) SubnetIds group existing subnets. Database content remains on separate databases.',
  ],
  [
    'AWS::RDS::OptionGroup',
    '(a) OptionConfigurations declare engine options. The group stores no database content.',
  ],
  [
    'AWS::Route53::DNSSEC',
    '(a) HostedZoneId selects where to enable signing. Zone records and signing keys are separate resources.',
  ],
  [
    'AWS::Route53::HealthCheck',
    '(c) HealthCheckConfig specifies the probe. Health is derived from observations of independent endpoints.',
  ],
  [
    'AWS::Route53::KeySigningKey',
    '(b) KeyManagementServiceArn references an independent KMS key for signing HostedZoneId.',
  ],
  [
    'AWS::Route53::RecordSet',
    '(a) ResourceRecords or AliasTarget, TTL and routing settings declare one record set on a separate zone.',
  ],
  [
    'AWS::S3::BucketPolicy',
    '(a) PolicyDocument defines access for Bucket. Its objects remain in the independent bucket.',
  ],
  [
    'AWS::SES::ConfigurationSetEventDestination',
    '(b) EventDestination identifies an independent target for events from ConfigurationSetName.',
  ],
  [
    'AWS::SES::ReceiptFilter',
    '(a) Filter declares the IP range and receipt policy.',
  ],
  [
    'AWS::SES::ReceiptRule',
    '(a) Rule and After declare the actions and position in RuleSetName. Mail destinations are independent.',
  ],
  [
    'AWS::SES::ReceiptRuleSet',
    '(a) RuleSetName declares the set. Receipt rules are separate resources, and the set holds no mail.',
  ],
  [
    'AWS::SecretsManager::ResourcePolicy',
    '(a) ResourcePolicy and BlockPublicPolicy declare access to a separate SecretId.',
  ],
  [
    'AWS::SecretsManager::RotationSchedule',
    '(b) RotationRules and rotation function references configure rotation. Secret versions belong to SecretId.',
  ],
  [
    'AWS::ServiceCatalog::LaunchNotificationConstraint',
    '(a) NotificationArns declare notification targets for PortfolioId and ProductId.',
  ],
  [
    'AWS::ServiceCatalog::LaunchRoleConstraint',
    '(a) RoleArn or LocalRoleName designates a separate role for the portfolio product.',
  ],
  [
    'AWS::ServiceCatalog::LaunchTemplateConstraint',
    '(a) The Rules property declares template constraints on the named portfolio product.',
  ],
  [
    'AWS::ServiceCatalog::PortfolioPrincipalAssociation',
    '(b) Associates PrincipalARN with PortfolioId without owning either.',
  ],
  [
    'AWS::ServiceCatalog::PortfolioProductAssociation',
    '(b) Associates ProductId with PortfolioId. Both resources are independent.',
  ],
  [
    'AWS::ServiceCatalog::PortfolioShare',
    '(b) Shares PortfolioId with AccountId. The portfolio and its products remain independent.',
  ],
  [
    'AWS::ServiceCatalog::ResourceUpdateConstraint',
    '(a) TagUpdateOnProvisionedProduct sets the update constraint for the portfolio product.',
  ],
  [
    'AWS::ServiceCatalog::ServiceActionAssociation',
    '(b) Associates ServiceActionId with ProvisioningArtifactId. AWS drops it with the artifact.',
  ],
  [
    'AWS::ServiceCatalog::StackSetConstraint',
    '(a) AccountList, RegionList, roles and StackInstanceControl declare the stack set constraint.',
  ],
  [
    'AWS::ServiceCatalog::TagOption',
    '(a) Key, Value and Active describe the tag option. Associations are separate resources.',
  ],
  [
    'AWS::ServiceCatalog::TagOptionAssociation',
    '(b) Links TagOptionId to ResourceId without owning the option or the target.',
  ],
  [
    'AWS::ServiceDiscovery::HttpNamespace',
    '(a) Name declares the HTTP namespace. Services and registrations are separate resources.',
  ],
  [
    'AWS::ServiceDiscovery::Instance',
    '(a) InstanceId and InstanceAttributes declare the registration under ServiceId. The workload is independent.',
  ],
  [
    'AWS::Synthetics::Group',
    '(b) ResourceArns group independent canaries. Their runs and artifacts are separate.',
  ],
  [
    'AWS::XRay::ResourcePolicy',
    '(a) PolicyDocument declares access. The traces are held outside the policy.',
  ],
  [
    'AWS::ApiGateway::Stage',
    '(a) DeploymentId and stage variables configure the API. The optional response cache is derived from requests.',
  ],
  [
    'AWS::ApiGatewayV2::Stage',
    '(a) Stage variables, deployment and route settings configure the API. Logs go to the separate access-log destination.',
  ],
  [
    'AWS::AppSync::Resolver',
    '(a) Field mapping, templates, pipeline and code are declared or sourced from S3. Responses are cached, data lives at the data source.',
  ],
  [
    'AWS::ApplicationAutoScaling::ScalableTarget',
    '(b) The scalable dimension, capacity limits and scheduled actions reference a separate ResourceId that outlives registration.',
  ],
  [
    'AWS::ApplicationAutoScaling::ScalingPolicy',
    '(a) The scaling criteria and target are declared. The scalable resource and its data survive the policy.',
  ],
  [
    'AWS::BedrockAgentCore::Evaluator',
    '(a) EvaluatorConfig and the evaluation level define the evaluator. The rest is identity, status, timestamps or metadata.',
  ],
  [
    'AWS::CloudWatch::Alarm',
    '(c) Alarm state is derived from metrics and the declared evaluation criteria. Deleting the alarm does not delete the metrics.',
  ],
  [
    'AWS::CloudWatch::CompositeAlarm',
    '(c) AlarmRule derives state from other alarms. They outlive the composite alarm.',
  ],
  [
    'AWS::DataSync::LocationS3',
    '(b) S3BucketArn and Subdirectory point at data in a separate bucket that outlives the location.',
  ],
  [
    'AWS::EC2::EIPAssociation',
    '(b) Links an address allocation to an interface or instance without owning either.',
  ],
  [
    'AWS::EC2::Route',
    '(a) A destination and a target in a separate route table, both supplied by the template.',
  ],
  [
    'AWS::EC2::SecurityGroupIngress',
    '(a) The source, protocol and port range define a single rule on a separate group.',
  ],
  [
    'AWS::EC2::Subnet',
    '(c) An address range and network settings. Interfaces using the subnet must be removed separately.',
  ],
  [
    'AWS::EC2::SubnetNetworkAclAssociation',
    '(b) Selects a network ACL for a subnet. Both outlive the association.',
  ],
  [
    'AWS::EC2::SubnetRouteTableAssociation',
    '(b) Selects a route table for a subnet. Its routes live on the table.',
  ],
  [
    'AWS::EC2::VPCGatewayAttachment',
    '(b) Attaches a gateway to a VPC. It stores neither routes nor gateway data.',
  ],
  [
    'AWS::ECS::TaskDefinition',
    '(a) A revision declares containers, resource limits, roles and volume references. It owns neither running tasks nor their volumes.',
  ],
  [
    'AWS::EFS::AccessPoint',
    '(b) FileSystemId and RootDirectory name a directory on an independent file system. Its files survive.',
  ],
  [
    'AWS::ElasticLoadBalancingV2::Listener',
    '(a) Protocol, port, certificates and actions configure a load balancer. The listener owns no target data.',
  ],
  [
    'AWS::ElasticLoadBalancingV2::ListenerRule',
    '(a) Priority, conditions, transforms and actions describe a routing rule on a separate listener.',
  ],
  [
    'AWS::ElasticLoadBalancingV2::LoadBalancer',
    '(c) Routes connections to independent targets. Connections are transient and access logs are stored elsewhere.',
  ],
  [
    'AWS::ElasticLoadBalancingV2::TargetGroup',
    '(b) Health checks and routing settings refer to targets that outlive registration.',
  ],
  [
    'AWS::Events::Rule',
    '(a) Event patterns, schedules and target bindings define routing. A rule does not own an event archive.',
  ],
  [
    'AWS::IAM::AccessKey',
    '(c) A credential for a separate user; UserName, Serial and Status are declared. The ' +
      'secret is minted at create, and a replacement (a Serial change) is the ' +
      'documented rotation that hands every reader the new secret, as under CloudFormation (#8832).',
  ],
  [
    'AWS::IAM::InstanceProfile',
    '(b) A named container for separately provisioned roles. Removing the association leaves the roles intact.',
  ],
  [
    'AWS::IAM::ManagedPolicy',
    '(a) PolicyDocument and attachment references restore the declared policy. The principals exist independently.',
  ],
  [
    'AWS::IAM::RolePolicy',
    '(a) The inline PolicyDocument and its role and policy names are declared in full.',
  ],
  [
    'AWS::IAM::UserPolicy',
    '(a) The inline PolicyDocument and its user and policy names are declared in full.',
  ],
  [
    'AWS::Lambda::CapacityProvider',
    '(a) Scaling, permissions, network and instance requirements configure compute capacity. Workers are ephemeral.',
  ],
  [
    'AWS::Lambda::EventInvokeConfig',
    '(a) Retry limits, event age and destinations are settings on a function or qualifier. They hold no events.',
  ],
  [
    'AWS::Lambda::LayerVersion',
    '(b) Content points at the published artifact in S3. Replacing the layer version leaves that artifact alone.',
  ],
  [
    'AWS::Lambda::Permission',
    '(a) One function policy statement specified by action, principal and source restrictions.',
  ],
  [
    'AWS::Lambda::WebFunctionRevision',
    '(a) BuildConfig and ServiceConfig describe the revision of a separate function. The rest is status, identity and metadata.',
  ],
  [
    'AWS::Logs::Delivery',
    '(b) Routes selected fields from a delivery source to a separate destination that retains the logs.',
  ],
  [
    'AWS::Logs::DeliverySource',
    '(b) Names the source resource and log type. Stored logs belong to the destination.',
  ],
  [
    'AWS::Pipes::Pipe',
    '(b) Source, enrichment and target parameters configure a conduit. Source storage and destination data outlive the pipe.',
  ],
  [
    'AWS::Scheduler::Schedule',
    '(a) ScheduleExpression, window, dates and target define invocations. No invocation output is stored in the schedule.',
  ],
  [
    'AWS::SNS::Subscription',
    '(b) Links a topic and endpoint. Neither the topic archive nor the endpoint queue is part of the subscription.',
  ],
  [
    'AWS::AppSync::ApiCache',
    '(c) A response CACHE in front of a GraphQL API: everything it holds is derived ' +
      'from the resolvers and is rebuilt on the next request. A recreate starts it cold ' +
      'and loses nothing the API cannot serve again.',
  ],
  [
    'AWS::ECS::Gateway',
    '(a) DECLARED CONTENT: every property is configuration in the template (subnets, ' +
      'port, protocol, scheme, name) or read-only status; its one signal is a ' +
      'deletion-protection flag. Nothing a recreate loses is stored.',
  ],
  [
    'AWS::SageMaker::CodeRepository',
    '(b) A POINTER: it registers a Git repository URL (and a Secrets Manager secret ' +
      'for its credentials) with SageMaker. The repository and the secret outlive it; ' +
      'deleting the registration deletes no code.',
  ],
  [
    'AWS::Amplify::Domain',
    '(a) A domain ASSOCIATION, not a zone: the resource is a domain name plus the ' +
      '`SubDomainSettings` map, both written in the template. The DNS records live in ' +
      'whatever hosted zone the user points at, which the delete does not touch.',
  ],
  [
    'AWS::AppRunner::Service',
    '(c) A stateless container service. Its `SourceConfiguration` points at an image ' +
      'repository or a code repository that outlives the service, and the running ' +
      'instances hold nothing a recreate would not rebuild.',
  ],
  [
    'AWS::Cognito::UserPoolDomain',
    '(a) A domain NAME for the pool\'s hosted UI — `Domain` plus an optional ' +
      '`CustomDomainConfig` certificate ARN, both in the template. The users are in ' +
      '`AWS::Cognito::UserPool`, which is already on the guard list.',
  ],
  [
    'AWS::Connect::InstanceStorageConfig',
    '(b) A POINTER: it associates a Connect instance with an S3 bucket, a Kinesis ' +
      'stream, a Firehose or a Kinesis Video stream, every one of which is its own ' +
      'resource and outlives this association. Deleting the config stops the delivery; ' +
      'it deletes nothing already delivered.',
  ],
  [
    'AWS::DocDB::GlobalCluster',
    '(b) A GROUPING over regional `AWS::DocDB::DBCluster` resources, which hold the ' +
      'data and are themselves guarded. Deleting the global cluster detaches the ' +
      'members; it does not delete them.',
  ],
  [
    'AWS::EC2::LocalGatewayRouteTable',
    '(a) The table itself carries only `Mode` and tags — its routes and VIF-group / ' +
      'VPC associations are separate template resources, so a recreate restores them.',
  ],
  [
    'AWS::EC2::TransitGatewayMulticastDomain',
    '(a) The domain carries only `Options` and tags; its group members, sources and ' +
      'subnet associations are separate template resources.',
  ],
  [
    'AWS::EC2::TransitGatewayMeteringPolicy',
    '(a) The policy carries only its gateway, `MiddleboxAttachmentIds` and tags. Its delete takes its ' +
      'entries too. An entry this stack declares is its own template resource, so a recreate restores it. ' +
      'One added outside the stack is lost, but it is configuration, not data, like a route added by hand.',
  ],
  [
    'AWS::EC2::TransitGatewayMeteringPolicyEntry',
    '(a) PolicyRuleNumber, MeteredAccount and the match criteria declare one metering rule.',
  ],
  [
    'AWS::FraudDetector::Detector',
    '(a) Rules, detector versions, outcomes and the inline event type with its variables, labels and ' +
      'entity types are all declared in the template, so a recreate restores them.',
  ],
  [
    'AWS::EC2::TransitGatewayPolicyTable',
    '(a) The table carries only tags — the policy entries are ' +
      '`AWS::EC2::TransitGatewayPolicyTableEntry` resources in the template.',
  ],
  [
    'AWS::EC2::TransitGatewayRouteTable',
    '(a) The table carries only tags — the routes, associations and propagations are ' +
      'each their own template resource, so a recreate restores every one of them.',
  ],
  [
    'AWS::ECR::RepositoryCreationTemplate',
    '(c) A TEMPLATE applied to repositories created later under a `Prefix`. It stores ' +
      'no images; the repositories it templated keep existing after it is deleted, ' +
      'unchanged.',
  ],
  [
    'AWS::EMRContainers::VirtualCluster',
    '(b) A REGISTRATION of an existing EKS namespace with EMR: `ContainerProvider` ' +
      'names the EKS cluster, which outlives it. Deleting the virtual cluster ' +
      'deregisters; the namespace and everything in it stay.',
  ],
  [
    'AWS::Lightsail::Domain',
    '(a) A DNS zone whose records are the template\'s own `DomainEntries` list, so a ' +
      'recreate restores every record. (Contrast `AWS::Lightsail::Bucket` and ' +
      '`AWS::Lightsail::Database`, both guarded.)',
  ],
  [
    'AWS::Location::PlaceIndex',
    '(c) A configured POINTER at a geocoding data provider (`DataSource`); the place ' +
      'data belongs to the provider, not to this resource. Nothing the user wrote is ' +
      'stored in it. (Contrast `AWS::Location::GeofenceCollection`, whose geofences ' +
      'are written through the API and ARE guarded.)',
  ],
  [
    'AWS::MediaLive::Cluster',
    '(c) A POOL of on-premises nodes: `NetworkSettings`, an instance role and a ' +
      'read-only `ChannelIds` list. It has no storage, and the channels it lists are ' +
      'separate resources.',
  ],
  [
    'AWS::MWAAServerless::Workflow',
    '(a) The workflow IS its definition — `Code` inline or `DefinitionS3Location` — ' +
      'both written in the template, so a recreate restores it. Run history is ' +
      'operational output, not user-supplied content.',
  ],
  [
    'AWS::Neptune::GlobalCluster',
    '(b) A GROUPING over regional `AWS::Neptune::DBCluster` resources, which hold the ' +
      'graph and are themselves guarded.',
  ],
  [
    'AWS::Omics::Workflow',
    '(a) The workflow IS its definition, supplied by `DefinitionUri` / ' +
      '`DefinitionRepository` / `Main` — all in the template. Its `StorageCapacity` is ' +
      'the RUN-time scratch size, not a store that survives a run.',
  ],
  [
    'AWS::Omics::WorkflowVersion',
    '(a) Same as `AWS::Omics::Workflow`: a version is a definition supplied from the ' +
      'template or an S3 URI, and the run scratch space it sizes does not outlive a run.',
  ],
  [
    'AWS::ResilienceHubV2::TestTemplate',
    '(a) Name, TestBoundary, EvaluationCriteria and Actions define the template, all in ' +
      'the template; its read-only Version counts edits of that content. Tests and runs ' +
      'created from it are not stored on it.',
  ],
  [
    'AWS::PCS::Cluster',
    '(c) A Slurm scheduler plus networking. Job data lives on the file systems the ' +
      'compute node groups mount (FSx, EFS — their own resources); what a delete loses ' +
      'is queued job state, which is in-flight rather than stored.',
  ],
  [
    'AWS::RDS::GlobalCluster',
    '(b) A GROUPING over regional `AWS::RDS::DBCluster` resources, which hold the data ' +
      'and are themselves guarded. `SourceDBClusterIdentifier` names an existing ' +
      'cluster that outlives this resource.',
  ],
  [
    'AWS::RedshiftServerless::Workgroup',
    '(b) COMPUTE: base / max capacity, networking and config parameters. The databases ' +
      'live in `AWS::RedshiftServerless::Namespace`, which is guarded — a workgroup can ' +
      'be dropped and recreated against the same namespace with no data loss.',
  ],
  [
    'AWS::Route53::CidrCollection',
    '(a) The collection\'s `Locations` — every CIDR block in it — are written in the ' +
      'template, so a recreate restores the collection exactly.',
  ],
  [
    'AWS::Route53RecoveryControl::Cluster',
    '(c) A set of control-plane endpoints. The routing controls, control panels and ' +
      'safety rules that carry the actual state are separate template resources.',
  ],
  [
    'AWS::S3Files::FileSystem',
    '(b) A VIEW over an existing S3 bucket: `Bucket` plus `Prefix`. The files are ' +
      "objects in that bucket, which is its own resource and outlives the file system. " +
      'Deleting the file system removes the view, not the objects.',
  ],
  [
    'AWS::SecurityAgent::TargetDomain',
    '(c) A domain-ownership VERIFICATION record — the domain name plus its verification ' +
      'method and status. It stores nothing of the user\'s beyond what the template ' +
      'already declares.',
  ],
  [
    'AWS::StepFunctions::Activity',
    '(c) A poll endpoint: a name and an encryption configuration. Task tokens held ' +
      'against it are in-flight work, not stored content, and the state machines that ' +
      'schedule them are separate resources.',
  ],
  [
    'AWS::DAX::Cluster',
    '(c) A write-through CACHE in front of DynamoDB: every item it serves is written ' +
      'to the DynamoDB tables, which are separate resources. A recreate starts it cold ' +
      'and loses nothing the tables cannot serve again.',
  ],
  [
    'AWS::Lambda::EventSourceMapping',
    '(b) EventSourceArn names a stream, queue or topic that holds the records and outlives ' +
      'the mapping, as for `AWS::Pipes::Pipe`. The checkpoint is derived: the new mapping ' +
      'starts where its StartingPosition says, as under CloudFormation.',
  ],
  [
    'AWS::AutoScaling::WarmPool',
    '(c) Pre-initialized instances of an Auto Scaling group, launched from its launch ' +
      'template. As for `AWS::EC2::Instance`, their root volumes are temporary by design.',
  ],
  [
    'AWS::Batch::ComputeEnvironment',
    '(c) Managed capacity whose instances, as for `AWS::EC2::Instance`, keep nothing ' +
      'beyond temporary root volumes. Job queues and job definitions are separate resources.',
  ],
  [
    'AWS::EKS::Nodegroup',
    '(c) Worker instances launched from an AMI or launch template. As for ' +
      '`AWS::EC2::Instance`, node disks are temporary; persistent volumes are separate resources.',
  ],
  [
    'AWS::Batch::JobQueue',
    '(c) Holds submitted jobs, and DeleteJobQueue terminates the running ones: in-flight ' +
      'work and a transient backlog, the case decided for `AWS::SQS::Queue`. Job definitions ' +
      'and compute environments are separate.',
  ],
  [
    'AWS::KinesisFirehose::DeliveryStream',
    '(c) Buffers records, and retries a failed delivery for up to a day, before they reach ' +
      'a destination that outlives it. A stream or database source keeps its own records; ' +
      'with DirectPut the stream is their only holder, and a replacement drops them, as ' +
      "CloudFormation's does. Maintainer decision (#8531): #2548's `AWS::SQS::Queue` " +
      'backlog write-off covers this backlog too.',
  ],
  [
    'AWS::CodePipeline::Pipeline',
    '(a) Stages and actions are declared; artifacts live in the separate ArtifactStore ' +
      'bucket. Execution and approval history is operational output, as for ' +
      '`AWS::StepFunctions::StateMachine`.',
  ],
  [
    'AWS::Glue::Workflow',
    '(a) Description, DefaultRunProperties and MaxConcurrentRuns are declared; triggers ' +
      'and jobs are separate. Run history is operational output, as for ' +
      '`AWS::StepFunctions::StateMachine`.',
  ],
  [
    'AWS::Config::ConfigRule',
    '(a) The rule is declared, and the new rule evaluates the same resources again. Past ' +
      'compliance evaluations are operational output, as for `AWS::StepFunctions::StateMachine`.',
  ],
  [
    'AWS::CodeDeploy::DeploymentGroup',
    '(b) Targets, alarms, triggers and rollback settings are declared; every revision lives ' +
      'in S3 or GitHub and outlives the group, and the next deployment sets the last ' +
      'successful one again. Deployment history is operational output, as for ' +
      '`AWS::StepFunctions::StateMachine`.',
  ],
  [
    'AWS::ECS::Service',
    '(c) Tasks run from a separate task definition. Volumes from VolumeConfigurations are ' +
      'deleted when each task stops, so every rolling deploy already discards them, as for ' +
      '`AWS::EC2::Instance`; `AWS::ECS::Cluster` records that a task keeps data only on ' +
      'storage of its own.',
  ],
  [
    'AWS::Synthetics::Canary',
    '(b) Code and schedule are declared; run artifacts live in the separate ' +
      'ArtifactS3Location bucket. Run history is operational output, as for ' +
      '`AWS::StepFunctions::StateMachine`.',
  ],
  [
    'AWS::AppConfig::Environment',
    '(a) DECLARED CONTENT: a name, description, monitors and tags under an application. ' +
      'Its one signal is `DeletionProtectionCheck`; the configuration it serves is held or ' +
      'pointed at by `AWS::AppConfig::ConfigurationProfile`, which is guarded.',
  ],
  [
    'AWS::AutoScaling::AutoScalingGroup',
    '(c) A fleet of interchangeable instances launched from a launch template. Its signal ' +
      'is `DeletionProtection`; persistent data belongs on volumes or stores of their own.',
  ],
  [
    'AWS::EC2::Instance',
    '(c) Maintainer decision (#2548, `docs/cli-deploy-safety.md`): the root volume is ' +
      'temporary by design, and persistent data belongs on an `AWS::EC2::Volume`, which is guarded.',
  ],
  [
    'AWS::EC2::RouteTable',
    '(a) The table carries only `VpcId` and tags — its routes and subnet associations are ' +
      'separate template resources, so a recreate restores them.',
  ],
  [
    'AWS::ECS::Cluster',
    '(c) A grouping of capacity and settings. Services and tasks are separate resources, ' +
      'and a task keeps data only on storage of its own.',
  ],
  [
    'AWS::Glue::DevEndpoint',
    '(c) An interactive development endpoint: compute sized by `NumberOfNodes`, with scripts ' +
      'and libraries read from S3 paths that outlive it.',
  ],
  [
    'AWS::Glue::SecurityConfiguration',
    '(a) The resource IS its `EncryptionConfiguration`, written in the template. It ' +
      'encrypts data stored elsewhere and stores none itself.',
  ],
  [
    'AWS::IAM::Role',
    '(a) A trust policy, inline and managed policies and settings, all in the template.',
  ],
  [
    'AWS::KMS::Alias',
    '(b) A POINTER at a key (`TargetKeyId`). Deleting an alias leaves the key material, ' +
      'and `AWS::KMS::Key` is guarded.',
  ],
  [
    'AWS::Lambda::Function',
    '(a) Code and configuration come from the template and its assets, so a recreate ' +
      'restores the function.',
  ],
  [
    'AWS::S3Tables::Namespace',
    '(b) A name inside a table bucket. AWS refuses to delete a namespace that still holds ' +
      'a table (#2539), so a replacement cannot take a table with it; the tables and the ' +
      'bucket are guarded.',
  ],
  [
    'AWS::Omics::ReferenceStore',
    '(b) HealthOmics refuses to delete a reference store that still holds a reference ' +
      '(each must be deleted first), so a replacement cannot take one with it: the delete ' +
      'fails instead, as with `AWS::S3Tables::Namespace`.',
  ],
  [
    'AWS::Omics::SequenceStore',
    '(b) HealthOmics refuses to delete a sequence store that still holds a read set ' +
      '(each must be deleted first), so a replacement cannot take one with it: the delete ' +
      'fails instead, as with `AWS::S3Tables::Namespace`.',
  ],
  [
    'AWS::SQS::Queue',
    '(c) Maintainer decision (#2548): a backlog is transient, and requiring the flag on ' +
      'every queue rename costs a dev/test workflow more than it protects.',
  ],
  [
    'AWS::StepFunctions::StateMachine',
    '(a) The state machine IS its definition, written in the template or an S3 location. ' +
      'Its signal is `EncryptionConfiguration`; execution history is operational output.',
  ],
  [
    'AWS::DMS::ReplicationInstance',
    '(c) Replication COMPUTE: its storage holds task logs and changes in flight between ' +
      'endpoints. The source and target databases hold the data, and the replication ' +
      'tasks are separate resources.',
  ],
  [
    'AWS::SSO::TrustedTokenIssuer',
    '(a) DECLARED CONTENT: an Identity Center trust in an external OIDC issuer — its ' +
      'name, type and `OidcJwtConfiguration` (issuer URL, claim and attribute paths, JWKS ' +
      'option) are all written in the template. Users and tokens stay with the issuer and ' +
      'the instance; a recreate loses only the minted ARN, so an application grant set up outside ' +
      'the template keeps pointing at the old one.',
  ],
  [
    'AWS::StepFunctions::StateMachineVersion',
    '(a) A numbered snapshot of a revision. Replacing it on a new revision is how a definition is published; executions belong to the state machine.',
  ],
  [
    'AWS::StepFunctions::StateMachineAlias',
    '(b) RoutingConfiguration divides traffic between separate versions.',
  ],
  [
    'AWS::EC2::NetworkInterfaceAttachment',
    '(b) Connects NetworkInterfaceId to InstanceId. Detaching keeps the interface.',
  ],
  [
    'AWS::EC2::GatewayRouteTableAssociation',
    '(b) Links RouteTableId to GatewayId. Both outlive the association.',
  ],
  [
    'AWS::EC2::SecurityGroupVpcAssociation',
    '(b) Links GroupId to VpcId. The group keeps its rules.',
  ],
  [
    'AWS::EC2::TransitGatewayRoute',
    '(a) DestinationCidrBlock, Blackhole and the attachment id declare one route.',
  ],
  [
    'AWS::EC2::TransitGatewayAttachment',
    '(b) Connects VpcId and SubnetIds to TransitGatewayId with declared Options. Routes another account made to the old attachment id are lost, as in CloudFormation.',
  ],
  [
    'AWS::EC2::TransitGatewayVpcAttachment',
    '(b) Connects VpcId and SubnetIds to TransitGatewayId with declared Options. Routes another account made to the old attachment id are lost, as in CloudFormation.',
  ],
  [
    'AWS::EC2::TransitGatewayRouteTableAssociation',
    '(b) Links an attachment to a transit gateway route table. Both outlive it.',
  ],
  [
    'AWS::EC2::TransitGatewayRouteTablePropagation',
    '(b) Links an attachment to a transit gateway route table. Propagated routes are derived from it.',
  ],
  [
    'AWS::WAFv2::WebACLAssociation',
    '(b) Links WebACLArn to ResourceArn. Counts and samples live with the web ACL.',
  ],
  [
    'AWS::WAFRegional::WebACLAssociation',
    '(b) Links WebACLId to ResourceArn. Both outlive the association.',
  ],
  [
    'AWS::Connect::AnalyticsDashboard',
    '(a) A view: Widgets, Filters and DataSegments declare it, and the metrics it shows stay with the Connect instance.',
  ],
  [
    'AWS::Connect::AnalyticsWidget',
    '(a) A view: MetricConfiguration and Presentation declare it, and the metrics it shows stay with the Connect instance.',
  ],
  [
    'AWS::Connect::ContactFlowAlias',
    '(b) ContactFlowId and ContactFlowVersion select a separate flow version.',
  ],
  [
    'AWS::Bedrock::FlowAlias',
    '(b) RoutingConfiguration selects separate flow versions.',
  ],
  [
    'AWS::Route53Resolver::FirewallRuleGroupAssociation',
    '(b) Links FirewallRuleGroupId to VpcId with a declared Priority.',
  ],
  [
    'AWS::Route53Resolver::ResolverQueryLoggingConfigAssociation',
    '(b) Links a logging configuration to a VPC. The logs live in the destination.',
  ],
  [
    'AWS::Route53Resolver::ResolverRuleAssociation',
    '(b) Links ResolverRuleId to VPCId. Both outlive the association.',
  ],
  [
    'AWS::Route53Profiles::ProfileAssociation',
    '(b) Links ProfileId to the VPC in ResourceId. Both outlive the association.',
  ],
  [
    'AWS::Route53Profiles::ProfileResourceAssociation',
    '(b) Links ResourceArn to ProfileId. Both outlive the association.',
  ],
  [
    'AWS::ApiGateway::Deployment',
    '(a) A copy of the API the template declares on RestApiId. Stages and logs are separate.',
  ],
  [
    'AWS::ApiGatewayV2::Deployment',
    '(a) A copy of the API the template declares on ApiId. Stages and logs are separate.',
  ],
  [
    'AWS::IoT::PolicyPrincipalAttachment',
    '(b) Links PolicyName to Principal. Both outlive the attachment.',
  ],
  [
    'AWS::IoT::ThingPrincipalAttachment',
    '(b) Links ThingName to Principal. Both outlive the attachment.',
  ],
  [
    'AWS::IoT::Policy',
    '(a) PolicyDocument declares the whole policy. Only a new PolicyName replaces it; principals attached outside the template must be attached again, as in CloudFormation.',
  ],
  [
    'AWS::SSO::Assignment',
    '(b) Links PermissionSetArn and PrincipalId to TargetId. All three outlive the assignment.',
  ],
  [
    'AWS::IdentityStore::GroupMembership',
    '(b) Links MemberId to GroupId. The user and the group are independent.',
  ],
  [
    'AWS::VpcLattice::ServiceNetworkServiceAssociation',
    '(b) Links ServiceIdentifier to ServiceNetworkIdentifier. Both outlive the association.',
  ],
  [
    'AWS::VpcLattice::ServiceNetworkVpcAssociation',
    '(b) Links VpcIdentifier to ServiceNetworkIdentifier with declared security groups.',
  ],
  [
    'AWS::VpcLattice::ServiceNetworkResourceAssociation',
    '(b) Links ResourceConfigurationId to ServiceNetworkId. Both outlive the association.',
  ],
  [
    'AWS::VpcLattice::AuthPolicy',
    '(a) Policy declares access on a separate ResourceIdentifier.',
  ],
  [
    'AWS::VpcLattice::ResourcePolicy',
    '(a) Policy declares access on a separate ResourceArn.',
  ],
  [
    'AWS::Cognito::UserPoolUserToGroupAttachment',
    '(b) Links Username to GroupName. The user and the group are independent.',
  ],
  [
    'AWS::SQS::QueueInlinePolicy',
    '(a) PolicyDocument declares access on a separate Queue. The messages stay in it.',
  ],
  [
    'AWS::SNS::TopicInlinePolicy',
    '(a) PolicyDocument declares access on a separate TopicArn.',
  ],
  [
    'AWS::S3Express::BucketPolicy',
    '(a) PolicyDocument declares access on a separate Bucket. The objects stay in it.',
  ],
  [
    'AWS::S3Tables::TableBucketPolicy',
    '(a) ResourcePolicy declares access on a separate TableBucketARN.',
  ],
  [
    'AWS::S3Tables::TablePolicy',
    '(a) ResourcePolicy declares access on a separate TableARN.',
  ],
  [
    'AWS::S3ObjectLambda::AccessPointPolicy',
    '(a) PolicyDocument declares access on a separate ObjectLambdaAccessPoint.',
  ],
  [
    'AWS::S3::MultiRegionAccessPointPolicy',
    '(a) Policy declares access on the separate access point MrapName.',
  ],
  [
    'AWS::S3::AccessPoint',
    '(b) Bucket names a separate bucket. Name, Policy and network settings define the entry point; the objects stay in the bucket.',
  ],
  [
    'AWS::S3Express::AccessPoint',
    '(b) Bucket names a separate directory bucket. Name, Policy and Scope define the entry point; the objects stay in the bucket.',
  ],
  [
    'AWS::S3Outposts::AccessPoint',
    '(b) Bucket names a separate Outposts bucket. Name, Policy and VpcConfiguration define the entry point.',
  ],
  [
    'AWS::S3::MultiRegionAccessPoint',
    '(b) Regions names separate buckets. Replication between them is configured on the buckets.',
  ],
  [
    'AWS::S3::AccessGrant',
    '(a) Grantee, Permission and the location configuration declare the grant on a separate location.',
  ],
  [
    'AWS::S3::AccessGrantsLocation',
    '(a) LocationScope and IamRoleArn declare the location. The data under the scope stays in S3.',
  ],
  [
    'AWS::S3Files::FileSystemPolicy',
    '(a) Policy declares access on a separate FileSystemId.',
  ],
  [
    'AWS::S3Outposts::BucketPolicy',
    '(a) PolicyDocument declares access on a separate Bucket. The objects stay in it.',
  ],
  [
    'AWS::S3Vectors::VectorBucketPolicy',
    '(a) Policy declares access on a separate vector bucket. The vectors stay in it.',
  ],
  [
    'AWS::MSK::ClusterPolicy',
    '(a) Policy declares access on a separate ClusterArn. The topics stay in it.',
  ],
  [
    'AWS::SSM::ResourcePolicy',
    '(a) Policy declares access on a separate ResourceArn.',
  ],
  [
    'AWS::AmazonMQ::ConfigurationAssociation',
    '(b) Selects a revision of a separate configuration for Broker.',
  ],
  [
    'AWS::AppStream::ApplicationFleetAssociation',
    '(b) Links ApplicationArn to FleetName. Both outlive the association.',
  ],
  [
    'AWS::AppStream::ApplicationEntitlementAssociation',
    '(b) Links ApplicationIdentifier to an entitlement of StackName.',
  ],
  [
    'AWS::ServiceCatalogAppRegistry::AttributeGroupAssociation',
    '(b) Links AttributeGroup to Application. Both outlive the association.',
  ],
  [
    'AWS::ServiceCatalogAppRegistry::ResourceAssociation',
    '(b) Links Resource to Application. Both outlive the association.',
  ],
  [
    'AWS::ACMPCA::Permission',
    '(a) Actions and Principal declare one permission on CertificateAuthorityArn.',
  ],
  [
    'AWS::ElastiCache::ParameterGroup',
    '(a) CacheParameterGroupFamily and Properties are the whole group. A new family comes with a major engine version.',
  ],
  [
    'AWS::ElastiCache::SubnetGroup',
    '(b) SubnetIds names separate subnets. The group stores nothing.',
  ],
  [
    'AWS::ElastiCache::User',
    '(a) AccessString, Passwords and AuthenticationMode define the login.',
  ],
  [
    'AWS::ElastiCache::UserGroup',
    '(b) UserIds names separate users. The group stores nothing.',
  ],
  [
    'AWS::MemoryDB::ACL',
    '(b) UserNames names separate users. The list stores nothing.',
  ],
  [
    'AWS::MemoryDB::ParameterGroup',
    '(a) Family and Parameters are the whole group.',
  ],
  [
    'AWS::MemoryDB::SubnetGroup',
    '(b) SubnetIds names separate subnets. The group stores nothing.',
  ],
  [
    'AWS::MemoryDB::User',
    '(a) AccessString and AuthenticationMode define the login.',
  ],
  [
    'AWS::DAX::ParameterGroup',
    '(a) ParameterNameValues is the whole group.',
  ],
  [
    'AWS::DAX::SubnetGroup',
    '(b) SubnetIds names separate subnets. The group stores nothing.',
  ],
  [
    'AWS::Neptune::DBClusterParameterGroup',
    '(a) Family and Parameters are the whole group.',
  ],
  [
    'AWS::Neptune::DBParameterGroup',
    '(a) Family and Parameters are the whole group.',
  ],
  [
    'AWS::Neptune::DBSubnetGroup',
    '(b) SubnetIds names separate subnets. The group stores nothing.',
  ],
  [
    'AWS::Neptune::EventSubscription',
    '(b) SnsTopicArn and SourceIds connect a separate topic to separate databases.',
  ],
  [
    'AWS::DocDB::EventSubscription',
    '(b) SnsTopicArn and SourceIds connect a separate topic to separate databases.',
  ],
  [
    'AWS::RDS::EventSubscription',
    '(b) SnsTopicArn and SourceIds connect a separate topic to separate databases.',
  ],
  [
    'AWS::Redshift::ClusterParameterGroup',
    '(a) ParameterGroupFamily and Parameters are the whole group.',
  ],
  [
    'AWS::Redshift::EventSubscription',
    '(b) SnsTopicArn and SourceIds connect a separate topic to separate clusters.',
  ],
  [
    'AWS::Redshift::ScheduledAction',
    '(a) Schedule and TargetAction define an action on a separate cluster.',
  ],
  [
    'AWS::DMS::EventSubscription',
    '(b) SnsTopicArn and SourceIds connect a separate topic to separate sources.',
  ],
  [
    'AWS::DMS::ReplicationSubnetGroup',
    '(b) SubnetIds names separate subnets. The group stores nothing.',
  ],
  [
    'AWS::MSK::BatchScramSecret',
    '(b) SecretArnList attaches separate secrets to ClusterArn.',
  ],
  [
    'AWS::Cognito::UserPoolClient',
    '(a) Token, OAuth and authentication-flow settings define the client. Users stay in the pool; a replacement mints a new client id and secret, and signed-in users sign in again.',
  ],
  [
    'AWS::Cognito::UserPoolRiskConfigurationAttachment',
    '(a) The risk configurations are all in the template. Users stay in the pool.',
  ],
  [
    'AWS::Cognito::LogDeliveryConfiguration',
    '(b) LogConfigurations sends the pool\'s logs to separate destinations.',
  ],
  [
    'AWS::Cognito::IdentityPoolPrincipalTag',
    '(a) PrincipalTags maps token claims to tags on a separate identity pool.',
  ],
  [
    'AWS::Bedrock::GuardrailVersion',
    '(a) A numbered snapshot of GuardrailIdentifier. Replacing it is how a new version is published; the guardrail survives.',
  ],
  [
    'AWS::Bedrock::PromptVersion',
    '(a) A numbered snapshot of PromptArn. Replacing it is how a new version is published; the prompt survives.',
  ],
  [
    'AWS::Bedrock::ApplicationInferenceProfile',
    '(b) ModelSource points to a model or a system profile. Usage is in CloudWatch and billing.',
  ],
  [
    'AWS::Lex::ResourcePolicy',
    '(a) Policy is attached to a separate bot or alias.',
  ],
  [
    'AWS::EC2::LaunchTemplate',
    '(a) LaunchTemplateData defines what is launched. Running instances survive; versions made outside the stack go, in CloudFormation too.',
  ],
  [
    'AWS::EC2::VPCPeeringConnection',
    '(b) Connects VpcId to PeerVpcId. Both outlive the connection.',
  ],
  [
    'AWS::EC2::VPCEndpointConnectionNotification',
    '(b) Sends ConnectionEvents of a separate endpoint to ConnectionNotificationArn.',
  ],
  [
    'AWS::EC2::InstanceConnectEndpoint',
    '(b) An entry point in SubnetId to separate instances.',
  ],
  [
    'AWS::EC2::NetworkInsightsPath',
    '(a) Source, Destination and Protocol define the path to analyze.',
  ],
  [
    'AWS::EC2::SubnetCidrReservation',
    '(a) Cidr and ReservationType define the reservation on a separate subnet.',
  ],
  [
    'AWS::Events::Connection',
    '(a) AuthorizationType and AuthParameters supply the whole credential.',
  ],
  [
    'AWS::Events::Endpoint',
    '(b) EventBuses and RoutingConfig route to separate buses.',
  ],
  [
    'AWS::SES::Template',
    '(a) Template holds the complete subject, HTML and text content.',
  ],
  [
    'AWS::SES::CustomVerificationEmailTemplate',
    '(a) TemplateSubject and TemplateContent hold the complete content.',
  ],
  [
    'AWS::SSM::Document',
    '(a) Content holds the document. Versions and sharing set outside the stack go, in CloudFormation too.',
  ],
  [
    'AWS::SSM::MaintenanceWindowTarget',
    '(b) Targets registers separate instances with WindowId.',
  ],
  [
    'AWS::SSM::MaintenanceWindowTask',
    '(a) TaskArn and TaskInvocationParameters define the task of a separate window.',
  ],
  [
    'AWS::SSM::PatchBaseline',
    '(a) ApprovalRules and the patch lists are the whole baseline. Patch groups are names registered with it.',
  ],
  [
    'AWS::SSM::ResourceDataSync',
    '(b) Copies inventory to a separate bucket, named by S3Destination.',
  ],
  [
    'AWS::IoT::Authorizer',
    '(b) AuthorizerFunctionArn points to a separate function.',
  ],
  [
    'AWS::IoT::CustomMetric',
    '(a) MetricType defines the metric. Devices report its values elsewhere.',
  ],
  [
    'AWS::IoT::Dimension',
    '(a) Type and StringValues define the dimension.',
  ],
  [
    'AWS::IoT::FleetMetric',
    '(a) QueryString and AggregationField define the metric. Its values are in CloudWatch.',
  ],
  [
    'AWS::IoT::JobTemplate',
    '(a) Document or DocumentSource defines the job. Jobs already created survive.',
  ],
  [
    'AWS::IoT::MitigationAction',
    '(a) ActionParams defines the action an audit finding can start.',
  ],
  [
    'AWS::IoT::RoleAlias',
    '(b) RoleArn points to a separate role devices assume.',
  ],
  [
    'AWS::IoT::ScheduledAudit',
    '(a) Frequency and TargetCheckNames define the schedule.',
  ],
  [
    'AWS::IoT::TopicRule',
    '(a) TopicRulePayload defines the query and its actions on separate targets.',
  ],
  [
    'AWS::Glue::Classifier',
    '(a) The classifier settings are all in the template.',
  ],
  [
    'AWS::Glue::UsageProfile',
    '(a) Configuration holds the job and session limits.',
  ],
  [
    'AWS::Logs::AccountPolicy',
    '(a) PolicyDocument is the whole policy. Log groups survive.',
  ],
  [
    'AWS::CloudWatch::MetricStream',
    '(b) Sends metrics to a separate stream, named by FirehoseArn.',
  ],
  [
    'AWS::Route53::QueryLoggingConfig',
    '(b) CloudWatchLogsLogGroupArn connects a hosted zone to a separate log group.',
  ],
  [
    'AWS::Route53Resolver::ResolverQueryLoggingConfig',
    '(b) DestinationArn names a separate log destination.',
  ],
  [
    'AWS::Route53Resolver::ResolverConfig',
    '(a) AutodefinedReverseFlag is the setting of a separate VPC.',
  ],
  [
    'AWS::Route53Resolver::ResolverDNSSECConfig',
    '(b) ResourceId turns validation on for a separate VPC.',
  ],
  [
    'AWS::Route53Resolver::FirewallConfig',
    '(a) FirewallFailOpen is the setting of a separate VPC.',
  ],
  [
    'AWS::ApiGateway::BasePathMappingV2',
    '(b) BasePath and DomainNameArn route to a separate RestApiId and Stage.',
  ],
  [
    'AWS::ApiGateway::DomainNameV2',
    '(b) CertificateArn references a separate certificate. The mappings are separate resources.',
  ],
  [
    'AWS::ApiGateway::DomainNameAccessAssociation',
    '(b) Connects AccessAssociationSource to a separate DomainNameArn.',
  ],
  [
    'AWS::ApiGateway::DocumentationPart',
    '(a) Properties holds the complete text for Location.',
  ],
  [
    'AWS::ApiGatewayV2::IntegrationResponse',
    '(a) The response templates and parameters are all in the template.',
  ],
  [
    'AWS::ApiGatewayV2::Model',
    '(a) Schema and ContentType fully describe the model on ApiId.',
  ],
  [
    'AWS::ApiGatewayV2::RoutingRule',
    '(a) Conditions, Actions and Priority define the rule on a separate domain name.',
  ],
  [
    'AWS::WAFv2::RegexPatternSet',
    '(a) RegularExpressionList is the whole set.',
  ],
  [
    'AWS::WAFv2::LoggingConfiguration',
    '(b) LogDestinationConfigs connects a separate web ACL to separate destinations.',
  ],
  [
    'AWS::NetworkFirewall::FirewallPolicy',
    '(b) FirewallPolicy references separate rule groups.',
  ],
  [
    'AWS::NetworkFirewall::RuleGroup',
    '(a) RuleGroup and Capacity are the whole group.',
  ],
  [
    'AWS::NetworkFirewall::LoggingConfiguration',
    '(b) LoggingConfiguration sends a separate firewall\'s logs to separate destinations.',
  ],
  [
    'AWS::AppRunner::AutoScalingConfiguration',
    '(a) MaxConcurrency, MinSize and MaxSize are the whole configuration.',
  ],
  [
    'AWS::AppRunner::ObservabilityConfiguration',
    '(a) TraceConfiguration is the whole configuration.',
  ],
  [
    'AWS::AppRunner::VpcConnector',
    '(b) Subnets and SecurityGroups name separate resources.',
  ],
  [
    'AWS::AppRunner::VpcIngressConnection',
    '(b) Connects a separate service, ServiceArn, to a separate endpoint.',
  ],
  [
    'AWS::Athena::NamedQuery',
    '(a) QueryString is the whole query. Results are in a separate bucket.',
  ],
  [
    'AWS::Athena::PreparedStatement',
    '(a) QueryStatement is the whole statement.',
  ],
  [
    'AWS::EMR::SecurityConfiguration',
    '(a) SecurityConfiguration is the whole configuration. Clusters are separate resources.',
  ],
  [
    'AWS::ImageBuilder::Component',
    '(a) Data or Uri supplies the whole component version.',
  ],
  [
    'AWS::ImageBuilder::ContainerRecipe',
    '(a) Components and the Dockerfile template are the whole recipe version.',
  ],
  [
    'AWS::ImageBuilder::ImageRecipe',
    '(a) Components and ParentImage are the whole recipe version.',
  ],
  [
    'AWS::ImageBuilder::DistributionConfiguration',
    '(a) Distributions is the whole configuration.',
  ],
  [
    'AWS::ImageBuilder::InfrastructureConfiguration',
    '(a) InstanceTypes and network settings are the whole configuration.',
  ],
  [
    'AWS::ImageBuilder::Workflow',
    '(a) Data or Uri supplies the whole workflow version.',
  ],
  [
    'AWS::KinesisAnalyticsV2::ApplicationCloudWatchLoggingOption',
    '(b) Connects ApplicationName to a separate log stream.',
  ],
  [
    'AWS::LakeFormation::DataCellsFilter',
    '(a) RowFilter and the column lists define the filter on a separate table.',
  ],
  [
    'AWS::SageMaker::EndpointConfig',
    '(a) ProductionVariants points to separate models. A change to it is always a new configuration.',
  ],
  [
    'AWS::SageMaker::Model',
    '(b) The containers point to artifacts in a separate bucket and images in a separate repository.',
  ],
  [
    'AWS::SageMaker::NotebookInstanceLifecycleConfig',
    '(a) OnCreate and OnStart hold the scripts.',
  ],
  [
    'AWS::SageMaker::StudioLifecycleConfig',
    '(a) StudioLifecycleConfigContent holds the script.',
  ],
  [
    'AWS::SageMaker::AppImageConfig',
    '(a) The kernel and file system settings are all in the template.',
  ],
  [
    'AWS::VpcLattice::AccessLogSubscription',
    '(b) DestinationArn connects a separate service to a separate destination.',
  ],
  [
    'AWS::VpcLattice::Rule',
    '(a) Match, Action and Priority define the rule of a separate listener.',
  ],
  [
    'AWS::VerifiedPermissions::Policy',
    '(a) Definition is the whole policy in a separate store.',
  ],
  [
    'AWS::OpenSearchServerless::AccessPolicy',
    '(a) Policy is the whole policy. Collections survive.',
  ],
  [
    'AWS::OpenSearchServerless::LifecyclePolicy',
    '(a) Policy is the whole policy. Collections survive.',
  ],
  [
    'AWS::OpenSearchServerless::SecurityPolicy',
    '(a) Policy is the whole policy. Collections survive.',
  ],
  [
    'AWS::XRay::SamplingRule',
    '(a) SamplingRule holds the whole rule. Traces survive.',
  ],
  [
    'AWS::FIS::ExperimentTemplate',
    '(a) Actions, Targets and StopConditions define the experiment.',
  ],
  [
    'AWS::ElasticBeanstalk::ApplicationVersion',
    '(b) SourceBundle points to code in a separate bucket.',
  ],
  [
    'AWS::ECS::PrimaryTaskSet',
    '(b) Selects TaskSetId as the primary of a separate service.',
  ],
  ...VERDICTS.filter((row) => row.verdict === 'FREE').map((row): [string, string] => [
    row.typeName,
    row.reason,
  ]),
]);

export const FLOORS = {
  tier2: 1000,
  schemasRead: 1000,
  withCreateOnly: 700,
  candidates: 30,
  /**
   * A ceiling, not a floor: an empty `{}` cache file parses as read and would pass as a cleared
   * type.
   */
  maxSchemasWithNoProperties: 0,
} as const;

export const SIGNAL_BOUNDS = {
  minCandidatesPerSignal: 1,
  maxShareOfCreateOnlyTypes: 0.15,
} as const;

export const SELF_PROBE_CASES: ReadonlyArray<{
  readonly label: string;
  readonly typeName: string;
  readonly schema: RegistrySchema;
  readonly expected: readonly string[] | null;
}> = [
  {
    label: 'createOnly + a snapshot property is a candidate',
    typeName: 'AWS::Probe::Widget',
    schema: {
      createOnlyProperties: ['/properties/Name'],
      properties: { Name: {}, SnapshotRetentionLimit: {} },
    },
    expected: ['snapshot-or-backup'],
  },
  {
    label: 'createOnly + a retention property is a candidate',
    typeName: 'AWS::Probe::Widget',
    schema: {
      createOnlyProperties: ['/properties/Name'],
      properties: { Name: {}, RetentionProperties: {} },
    },
    expected: ['retention-window'],
  },
  {
    label: 'createOnly + provisioned storage is a candidate',
    typeName: 'AWS::Probe::Widget',
    schema: {
      createOnlyProperties: ['/properties/Name'],
      properties: { Name: {}, AllocatedStorage: {} },
    },
    expected: ['storage-capacity'],
  },
  {
    label: 'createOnly + a deletion-protection switch is a candidate',
    typeName: 'AWS::Probe::Widget',
    schema: {
      createOnlyProperties: ['/properties/Name'],
      properties: { Name: {}, DeletionProtection: {} },
    },
    expected: ['deletion-protection'],
  },
  {
    label: 'createOnly + encryption AT REST is a candidate',
    typeName: 'AWS::Probe::Widget',
    schema: {
      createOnlyProperties: ['/properties/Name'],
      properties: { Name: {}, EncryptionAtRestOptions: {} },
    },
    expected: ['encryption-at-rest'],
  },
  {
    label:
      'a data-store noun is a candidate on the NAME alone — the AWS::Backup::BackupVault shape, ' +
      'whose every property is a pointer or a setting',
    typeName: 'AWS::Probe::ThingVault',
    schema: {
      createOnlyProperties: ['/properties/ThingVaultName'],
      properties: { ThingVaultName: {}, AccessPolicy: {}, Notifications: {} },
    },
    expected: ['data-store-noun'],
  },
  {
    label: 'no createOnly property means no replacement can be driven — not a candidate',
    typeName: 'AWS::Probe::ThingVault',
    schema: { properties: { SnapshotRetentionLimit: {}, RetentionPeriod: {} } },
    expected: null,
  },
  {
    label: 'createOnly with no signal at all is not a candidate',
    typeName: 'AWS::Probe::Widget',
    schema: {
      createOnlyProperties: ['/properties/Name'],
      properties: { Name: {}, Description: {}, RoleArn: {} },
    },
    expected: null,
  },
  {
    label:
      'a NESTED retention property does not fire — it describes what the type configures, ' +
      'not what the type holds',
    typeName: 'AWS::Probe::Widget',
    schema: {
      createOnlyProperties: ['/properties/Name'],
      properties: { Name: {}, LogConfiguration: {} },
    },
    expected: null,
  },
  {
    label:
      'an unanchored `Backup` substring does not fire — `BackupPlanId` is a pointer to a plan ' +
      '(the AWS::Backup::BackupSelection shape)',
    typeName: 'AWS::Probe::Widget',
    schema: {
      createOnlyProperties: ['/properties/Name'],
      properties: { Name: {}, BackupPlanId: {}, SourceBackupWindow: {} },
    },
    expected: null,
  },
  {
    label:
      'a generic `KmsKeyId` does not fire — every type that encrypts anything carries one, ' +
      'including types that store nothing',
    typeName: 'AWS::Probe::Widget',
    schema: {
      createOnlyProperties: ['/properties/Name'],
      properties: { Name: {}, KmsKeyId: {} },
    },
    expected: null,
  },
  {
    label:
      'a property name CONTAINING a signal word does not fire — the patterns are anchored on ' +
      'whole names, and without the anchors `MySnapshotWindowOverride` matches `SnapshotWindow`',
    typeName: 'AWS::Probe::Widget',
    schema: {
      createOnlyProperties: ['/properties/Name'],
      properties: {
        Name: {},
        MySnapshotWindowOverride: {},
        RetentionPeriodPolicyArn: {},
        // Suffix-shaped names are needed too: they fence the pattern's leading `^` anchor.
        SourceSnapshotWindow: {},
        SnapshotWindowOverride: {},
        DefaultRetentionPeriod: {},
      },
    },
    expected: null,
  },
  {
    label:
      'a property name merely CONTAINING `AllocatedStorage` does not fire — anchoring is per ' +
      'signal, and three of the six patterns were still unfenced after the first anchor pass',
    typeName: 'AWS::Probe::Widget',
    schema: {
      createOnlyProperties: ['/properties/Name'],
      properties: {
        Name: {},
        PreAllocatedStorageHint: {},
        StorageTypeOverride: {},
        PreAllocatedStorage: {},
      },
    },
    expected: null,
  },
  {
    label: 'a property name merely CONTAINING `DeletionProtection` does not fire',
    typeName: 'AWS::Probe::Widget',
    schema: {
      createOnlyProperties: ['/properties/Name'],
      properties: { Name: {}, DeletionProtectionPolicyArn: {}, HasDeletionProtection: {} },
    },
    expected: null,
  },
  {
    label: 'a property name merely CONTAINING `EncryptionAtRest` does not fire',
    typeName: 'AWS::Probe::Widget',
    schema: {
      createOnlyProperties: ['/properties/Name'],
      properties: { Name: {}, EncryptionAtRestOptionsArn: {}, RequireEncryptionAtRest: {} },
    },
    expected: null,
  },
  {
    label:
      'a type name CONTAINING a data-store noun before its last segment does not fire — the ' +
      'noun pattern is anchored on the END, and without the `$` `TableViewer` matches `Table`',
    typeName: 'AWS::Probe::TableViewer',
    schema: { createOnlyProperties: ['/properties/Name'], properties: { Name: {} } },
    expected: null,
  },
  {
    label:
      'the noun signal reads the LAST segment, not the whole type name — a SERVICE called ' +
      '`Table` must not make every one of its types a candidate',
    typeName: 'AWS::Table::Widget',
    schema: { createOnlyProperties: ['/properties/Name'], properties: { Name: {} } },
    expected: null,
  },
  {
    label:
      'a schema firing several signals reports ALL of them, sorted — a classifier that kept ' +
      'only the first would pass every single-signal case here',
    typeName: 'AWS::Probe::ThingCluster',
    schema: {
      createOnlyProperties: ['/properties/Name'],
      properties: { Name: {}, SnapshotWindow: {}, AllocatedStorage: {}, RetentionPeriod: {} },
    },
    expected: ['data-store-noun', 'retention-window', 'snapshot-or-backup', 'storage-capacity'],
  },
  {
    label:
      'a configuration-container noun does not fire — `Group` / `Environment` / `Pool` / ' +
      '`Queue` are deliberately outside the noun list',
    typeName: 'AWS::Probe::DeploymentGroup',
    schema: {
      createOnlyProperties: ['/properties/Name'],
      properties: { Name: {}, ServiceRoleArn: {} },
    },
    expected: null,
  },
  {
    label:
      "the LOOKUP name decides the noun signal, not the schema's own `typeName` — a stale or " +
      'hand-edited cache entry must not move a signal onto a different type',
    typeName: 'AWS::Probe::DeploymentGroup',
    schema: {
      typeName: 'AWS::Probe::ThingVault',
      createOnlyProperties: ['/properties/Name'],
      properties: { Name: {} },
    },
    expected: null,
  },
];

export function runSelfProbe(): string[] {
  const failures: string[] = [];
  if (process.env.CDKD_SELF_PROBE_FORCE_FAIL === '1') {
    failures.push('forced failure via CDKD_SELF_PROBE_FORCE_FAIL');
  }
  const empty = new Set<string>();
  for (const probe of SELF_PROBE_CASES) {
    const got = classifyCandidate(probe.typeName, probe.schema, empty);
    if (probe.expected === null) {
      if (got !== undefined) {
        failures.push(`${probe.label} — expected NOT a candidate, got [${got.signals.join(', ')}]`);
      }
      continue;
    }
    if (got === undefined) {
      failures.push(`${probe.label} — expected [${probe.expected.join(', ')}], got NOT a candidate`);
      continue;
    }
    if (got.signals.join(',') !== [...probe.expected].sort().join(',')) {
      failures.push(
        `${probe.label} — expected [${probe.expected.join(', ')}], got [${got.signals.join(', ')}]`
      );
    }
  }
  return failures;
}

export function loadTier2(path: string = COVERAGE_JSON): string[] {
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as { tier2?: readonly string[] };
  // Deduped: a duplicate tier2 entry would be counted and proposed twice.
  const tier2 = [...new Set(parsed.tier2 ?? [])];
  if (tier2.length === 0) {
    throw new Error(
      `No tier2 entries found in ${path}. ` +
        `Regenerate the audit with \`vp run audit:coverage:regenerate\` first.`
    );
  }
  return [...tier2].sort();
}

export function schemaCachePath(typeName: string, dir: string = SCHEMA_CACHE_DIR): string {
  return resolve(dir, `${typeName.replace(/::/g, '-')}.json`);
}

export type Sleep = (ms: number) => Promise<void>;
const defaultSleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export interface CfnClientLike {
  send(command: DescribeTypeCommand): Promise<{ Schema?: string }>;
}

export async function describeSchemaWithRetry(
  client: CfnClientLike,
  typeName: string,
  options: { retryDelaysMs?: readonly number[]; sleep?: Sleep } = {}
): Promise<string | undefined> {
  const delays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const sleep = options.sleep ?? defaultSleep;
  let attempt = 0;
  while (true) {
    try {
      const resp = await client.send(
        new DescribeTypeCommand({ Type: 'RESOURCE', TypeName: typeName })
      );
      return resp.Schema;
    } catch (err) {
      if (isRetryableDescribeTypeError(err) && attempt < delays.length) {
        const delayMs = delays[attempt] ?? 1000;
        await sleep(delayMs);
        attempt++;
        continue;
      }
      throw err;
    }
  }
}

export function deriveReport(
  tier2: readonly string[],
  readSchema: (typeName: string) => RegistrySchema | undefined,
  guardList: ReadonlySet<string> = STATEFUL_TYPES
): StatefulCandidateReport {
  const candidates: StatefulCandidate[] = [];
  const unreadable: string[] = [];
  let schemasRead = 0;
  let withCreateOnly = 0;
  let schemasWithNoProperties = 0;
  for (const typeName of tier2) {
    const schema = readSchema(typeName);
    if (schema === undefined) {
      unreadable.push(typeName);
      continue;
    }
    schemasRead++;
    if (topLevelPropertyNames(schema).length === 0) {
      schemasWithNoProperties++;
    }
    if ((schema.createOnlyProperties ?? []).length > 0) {
      withCreateOnly++;
    }
    const candidate = classifyCandidate(typeName, schema, guardList);
    if (candidate !== undefined) {
      candidates.push(candidate);
    }
  }
  candidates.sort((a, b) => a.typeName.localeCompare(b.typeName));
  unreadable.sort();

  const signalCounts: Record<string, number> = {};
  for (const signal of STATEFUL_SIGNALS) {
    signalCounts[signal.key] = candidates.filter((c) => c.signals.includes(signal.key)).length;
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    summary: {
      tier2Count: tier2.length,
      schemasRead,
      withCreateOnly,
      schemasWithNoProperties,
      candidateCount: candidates.length,
      guardedCount: candidates.filter((c) => c.guarded).length,
      unguardedCount: candidates.filter((c) => !c.guarded).length,
      signalCounts,
    },
    candidates,
    unreadable,
  };
}

export function undispositioned(
  report: StatefulCandidateReport,
  guardList: ReadonlySet<string> = STATEFUL_TYPES,
  notGuarded: ReadonlyMap<string, string> = NOT_GUARDED,
  keptGuarded: ReadonlyMap<string, string> = KEPT_GUARDED
): string[] {
  return report.candidates
    .filter(
      (c) =>
        !guardList.has(c.typeName) && !notGuarded.has(c.typeName) && !keptGuarded.has(c.typeName)
    )
    .map((c) => c.typeName)
    .sort();
}

export function staleNotGuardedEntries(
  report: StatefulCandidateReport,
  notGuarded: ReadonlyMap<string, string> = NOT_GUARDED,
  population: ReadonlyMap<string, readonly string[]> = new Map()
): string[] {
  const proposed = new Set(report.candidates.map((c) => c.typeName));
  return [...notGuarded.keys()].filter((t) => !proposed.has(t) && !population.has(t)).sort();
}

const CREATE_ONLY_CAPTURE = resolve(REPO_ROOT, 'tests/fixtures/cfn-registry-create-only-paths.json');
const TOP_LEVEL_CAPTURE = resolve(REPO_ROOT, 'tests/fixtures/cfn-registry-top-level-properties.json');
export const MIN_REGISTRY_POPULATION = 1700;

function captureTypes(json: string, label: string): Record<string, string[][]> {
  const types = (JSON.parse(json) as { types?: unknown }).types;
  if (typeof types !== 'object' || types === null || Object.keys(types).length === 0) {
    throw new Error(`${label}: no \`types\` map — refusing to read an empty population`);
  }
  for (const [typeName, paths] of Object.entries(types)) {
    const ok =
      Array.isArray(paths) &&
      paths.every(
        (p: unknown) =>
          Array.isArray(p) && p.length > 0 && p.every((seg) => typeof seg === 'string' && seg !== '')
      );
    if (!ok) throw new Error(`${label}: ${typeName} is not a list of property paths`);
  }
  return types as Record<string, string[][]>;
}

export function registryPopulation(
  createOnlyJson: string,
  topLevelJson: string,
  noUpdateHandler: ReadonlySet<string> = new Set()
): Map<string, string[]> {
  const createOnly = captureTypes(createOnlyJson, 'create-only capture');
  const topLevel = captureTypes(topLevelJson, 'top-level capture');
  const out = new Map<string, string[]>();
  // A type without an update handler is replaced on any change.
  for (const typeName of [...new Set([...Object.keys(createOnly), ...noUpdateHandler])].sort()) {
    if ((createOnly[typeName] ?? []).length === 0 && !noUpdateHandler.has(typeName)) continue;
    const names = topLevel[typeName];
    if (names !== undefined && (names.length === 0 || names.some((p) => p.length !== 1))) {
      throw new Error(`${typeName}: the top-level capture must list one-segment property paths`);
    }
    if (names === undefined) {
      throw new Error(
        `${typeName} can be replaced but has no top-level capture; refresh both captures`
      );
    }
    const properties = Object.fromEntries(names.map((path) => [path[0], {}]));
    out.set(typeName, signalsFor(typeName, { properties }));
  }
  return out;
}

export function loadRegistryPopulation(): Map<string, string[]> {
  return registryPopulation(
    readFileSync(CREATE_ONLY_CAPTURE, 'utf8'),
    readFileSync(TOP_LEVEL_CAPTURE, 'utf8'),
    NO_UPDATE_HANDLER_TYPES
  );
}

export function populationViolations(
  population: ReadonlyMap<string, readonly string[]>,
  guardList: ReadonlySet<string> = STATEFUL_TYPES,
  notGuarded: ReadonlyMap<string, string> = NOT_GUARDED,
  rows: readonly VerdictRow[] = VERDICTS
): string[] {
  const out: string[] = [];
  const kept = new Map(rows.filter((r) => r.verdict === 'GUARD').map((r) => [r.typeName, r.reason]));
  if (population.size < MIN_REGISTRY_POPULATION) {
    out.push(`registry population ${population.size} is below the floor ${MIN_REGISTRY_POPULATION}`);
  }
  const undecided = [...population.keys()].filter(
    (t) => !guardList.has(t) && !notGuarded.has(t) && !kept.has(t)
  );
  if (undecided.length > 0) {
    out.push(
      `${undecided.length} type(s) that can be replaced have no verdict — review each and add ` +
        `it to scripts/stateful-replacement-verdicts.tsv, or to STATEFUL_TYPES when it is a data ` +
        `store: ${undecided.join(', ')}`
    );
  }
  const names = rows.map((r) => r.typeName);
  const repeated = names.filter((t, i) => names.indexOf(t) !== i);
  if (repeated.length > 0) out.push(`the verdict file repeats: ${repeated.join(', ')}`);
  const stale = names.filter((t) => !population.has(t));
  if (stale.length > 0) {
    out.push(`verdict row(s) outside the population; remove them: ${stale.join(', ')}`);
  }
  const signalled = rows.filter(
    (r) => r.verdict === 'FREE' && (population.get(r.typeName) ?? []).length > 0
  );
  if (signalled.length > 0) {
    out.push(
      `a data-bearing signal fires on FREE row(s); review again, then make each GUARD or move it to ` +
        `NOT_GUARDED: ${signalled.map((r) => r.typeName).join(', ')}`
    );
  }
  const unargued = [...notGuarded]
    .filter(([, reason]) => reason.length <= 40 || !/^\((a|b|c)\)/.test(reason))
    .map(([t]) => t);
  if (unargued.length > 0) {
    out.push(
      `NOT_GUARDED reason(s) name no (a)/(b)/(c) write-off arm or are too short: ` +
        unargued.join(', ')
    );
  }
  const unexplained = [...kept].filter(([, reason]) => reason.length <= 40).map(([t]) => t);
  if (unexplained.length > 0) {
    out.push(`GUARD row(s) do not say what a delete can lose: ${unexplained.join(', ')}`);
  }
  const both = [...notGuarded.keys()].filter((t) => guardList.has(t));
  if (both.length > 0) {
    out.push(`in both STATEFUL_TYPES and NOT_GUARDED: ${both.join(', ')}`);
  }
  const twice = [...kept.keys()].filter((t) => guardList.has(t) || notGuarded.has(t));
  if (twice.length > 0) {
    out.push(`a GUARD row repeats a verdict given elsewhere: ${twice.join(', ')}`);
  }
  return out;
}

export function floorViolations(report: StatefulCandidateReport): string[] {
  const out: string[] = [];
  const s = report.summary;
  if (report.candidates.length !== s.candidateCount) {
    out.push(
      `summary.candidateCount ${s.candidateCount} disagrees with the ${report.candidates.length} ` +
        `candidate(s) actually in the report`
    );
  }
  const guarded = report.candidates.filter((c) => c.guarded).length;
  if (guarded !== s.guardedCount || report.candidates.length - guarded !== s.unguardedCount) {
    out.push(
      `summary guarded/unguarded ${s.guardedCount}/${s.unguardedCount} disagrees with the ` +
        `candidates' own flags ${guarded}/${report.candidates.length - guarded}`
    );
  }
  if (s.tier2Count - s.schemasRead !== report.unreadable.length) {
    out.push(
      `tier2Count ${s.tier2Count} minus schemasRead ${s.schemasRead} is ` +
        `${s.tier2Count - s.schemasRead}, but ${report.unreadable.length} type(s) are listed ` +
        `unreadable — a type that is neither read nor listed has been dropped silently`
    );
  }
  if (s.schemasWithNoProperties > FLOORS.maxSchemasWithNoProperties) {
    out.push(
      `${s.schemasWithNoProperties} schema(s) parsed but declare no top-level properties, over ` +
        `the ceiling ${FLOORS.maxSchemasWithNoProperties} — a truncated cache file reads as a ` +
        `cleared type, so re-run with --regenerate --refetch`
    );
  }
  if (s.withCreateOnly > s.schemasRead) {
    out.push(`withCreateOnly ${s.withCreateOnly} exceeds schemasRead ${s.schemasRead}`);
  }
  if (s.candidateCount > s.withCreateOnly) {
    out.push(`candidateCount ${s.candidateCount} exceeds withCreateOnly ${s.withCreateOnly}`);
  }
  if (s.tier2Count < FLOORS.tier2) {
    out.push(`tier2Count ${s.tier2Count} is below the floor ${FLOORS.tier2}`);
  }
  if (s.schemasRead < FLOORS.schemasRead) {
    out.push(`schemasRead ${s.schemasRead} is below the floor ${FLOORS.schemasRead}`);
  }
  if (s.withCreateOnly < FLOORS.withCreateOnly) {
    out.push(`withCreateOnly ${s.withCreateOnly} is below the floor ${FLOORS.withCreateOnly}`);
  }
  if (s.candidateCount < FLOORS.candidates) {
    out.push(`candidateCount ${s.candidateCount} is below the floor ${FLOORS.candidates}`);
  }
  const ceiling = Math.floor(s.withCreateOnly * SIGNAL_BOUNDS.maxShareOfCreateOnlyTypes);
  for (const signal of STATEFUL_SIGNALS) {
    const count = s.signalCounts[signal.key] ?? 0;
    if (count < SIGNAL_BOUNDS.minCandidatesPerSignal) {
      out.push(
        `signal \`${signal.key}\` fired on ${count} types — it disposes of nothing and is inert`
      );
    }
    if (count > ceiling) {
      out.push(
        `signal \`${signal.key}\` fired on ${count} of ${s.withCreateOnly} types with a ` +
          `createOnly property, over the ceiling ${ceiling} — a signal that fires on ` +
          `everything makes the review queue unreadable`
      );
    }
  }
  return out;
}

export function renderMarkdown(report: StatefulCandidateReport): string {
  const lines: string[] = [];
  lines.push('---');
  lines.push('title: "Tier-2 stateful candidates"');
  lines.push('unlisted: true');
  lines.push('---');
  lines.push('');
  lines.push('# Tier-2 Stateful Candidates');
  lines.push('');
  lines.push(
    'Auto-generated by `scripts/audit-stateful-candidates.ts` (issue #2553). Do not ' +
      'edit by hand; re-run the script to regenerate.'
  );
  lines.push('');
  lines.push(
    'A **candidate** is a tier-2 CloudFormation resource type — no cdkd SDK provider, ' +
      'so a replacement routes through Cloud Control API — whose registry schema ' +
      'declares at least one `createOnlyProperties` entry (so a rename is a ' +
      'property-driven replacement a plain `cdkd deploy` reaches with no flag) AND on ' +
      'which at least one data-bearing signal fires. Candidacy is a proposal for ' +
      'review, not a verdict: each one must end up in `STATEFUL_TYPES`, in ' +
      "the script's `NOT_GUARDED` map or in `scripts/stateful-replacement-verdicts.tsv`, and " +
      '`tests/unit/scripts/stateful-candidates.test.ts` fails on any that is in none.'
  );
  lines.push('');
  lines.push(`- Generated: \`${report.generatedAt}\``);
  lines.push(`- Schema version: ${report.schemaVersion}`);
  lines.push('');
  lines.push('## Summary');
  lines.push('');
  lines.push('| Measure | Count |');
  lines.push('|---------|-------|');
  lines.push(`| Tier-2 types considered | ${report.summary.tier2Count} |`);
  lines.push(`| Registry schemas read | ${report.summary.schemasRead} |`);
  lines.push(`| ...of which declare a createOnly property | ${report.summary.withCreateOnly} |`);
  lines.push(
    `| Schemas declaring no top-level properties | ${report.summary.schemasWithNoProperties} |`
  );
  lines.push(`| ...and fire a data-bearing signal (**candidates**) | ${report.summary.candidateCount} |`);
  lines.push(`| Candidates already guarded | ${report.summary.guardedCount} |`);
  lines.push(`| Candidates not guarded | ${report.summary.unguardedCount} |`);
  lines.push(`| Schemas unreadable (excluded, NOT cleared) | ${report.unreadable.length} |`);
  lines.push('');
  lines.push('## Signals');
  lines.push('');
  lines.push('| Signal | Candidates | What firing claims |');
  lines.push('|--------|-----------:|--------------------|');
  for (const signal of STATEFUL_SIGNALS) {
    lines.push(
      `| \`${signal.key}\` | ${report.summary.signalCounts[signal.key] ?? 0} | ${escapeCell(signal.rationale)} |`
    );
  }
  lines.push('');
  lines.push('## Candidates');
  lines.push('');
  lines.push('| Type | Guarded | Signals | createOnly properties |');
  lines.push('|------|---------|---------|-----------------------|');
  for (const c of report.candidates) {
    const createOnly = c.createOnlyProperties
      .map((p) => `\`${p.replace(/^\/properties\//, '')}\``)
      .join(', ');
    // Escape these cells: values come from AWS DescribeType, including third-party registry
    // schemas.
    lines.push(
      `| \`${escapeCell(c.typeName)}\` | ${c.guarded ? 'yes' : '**no**'} | ${c.signals.join(', ')} | ${escapeCell(createOnly)} |`
    );
  }
  lines.push('');
  if (report.unreadable.length > 0) {
    lines.push('## Unreadable schemas');
    lines.push('');
    lines.push(
      '`DescribeType` did not return a schema for these. They are excluded from the ' +
        'derivation and are NOT a clean result — re-run the regeneration to settle them.'
    );
    lines.push('');
    for (const t of report.unreadable) {
      lines.push(`- \`${t}\``);
    }
    lines.push('');
  }
  return lines.join('\n');
}

export function atomicWriteFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  try {
    writeFileSync(tmp, content);
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // keep the original error
    }
    throw err;
  }
}

export function loadCachedReport(path: string = OUTPUT_JSON): StatefulCandidateReport {
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as StatefulCandidateReport;
  if (parsed.schemaVersion !== SCHEMA_VERSION) {
    throw new Error(
      `cached report schema version ${parsed.schemaVersion} does not match ` +
        `expected ${SCHEMA_VERSION}; re-run with --regenerate`
    );
  }
  return parsed;
}

export function renderSummaryToStdout(report: StatefulCandidateReport): string {
  const lines: string[] = [];
  lines.push(`Generated: ${report.generatedAt}`);
  lines.push(`Tier-2 types considered:      ${report.summary.tier2Count}`);
  lines.push(`Registry schemas read:        ${report.summary.schemasRead}`);
  lines.push(`With a createOnly property:   ${report.summary.withCreateOnly}`);
  lines.push(`Schemas with no properties:   ${report.summary.schemasWithNoProperties}`);
  lines.push(`Candidates:                   ${report.summary.candidateCount}`);
  lines.push(`  guarded:                    ${report.summary.guardedCount}`);
  lines.push(`  not guarded:                ${report.summary.unguardedCount}`);
  lines.push(`Unreadable schemas:           ${report.unreadable.length}`);
  return lines.join('\n');
}

export function readCachedSchema(
  typeName: string,
  dir: string = SCHEMA_CACHE_DIR
): RegistrySchema | undefined {
  try {
    return coerceRegistrySchema(JSON.parse(readFileSync(schemaCachePath(typeName, dir), 'utf8')));
  } catch {
    return undefined;
  }
}

/**
 * Reject malformed shapes: a string `createOnlyProperties` would spread into characters and fake a
 * candidate.
 */
export function coerceRegistrySchema(value: unknown): RegistrySchema | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  const createOnly = raw['createOnlyProperties'];
  if (createOnly !== undefined) {
    if (!Array.isArray(createOnly) || createOnly.some((e) => typeof e !== 'string')) {
      return undefined;
    }
  }
  const properties = raw['properties'];
  if (properties !== undefined) {
    if (typeof properties !== 'object' || properties === null || Array.isArray(properties)) {
      return undefined;
    }
  }
  const typeName = raw['typeName'];
  if (typeName !== undefined && typeof typeName !== 'string') {
    return undefined;
  }
  return raw as RegistrySchema;
}

async function fetchSchemas(tier2: readonly string[], refetch: boolean): Promise<void> {
  mkdirSync(SCHEMA_CACHE_DIR, { recursive: true });
  const cached = new Set(readdirSync(SCHEMA_CACHE_DIR));
  const pending = refetch
    ? [...tier2]
    : tier2.filter((t) => !cached.has(`${t.replace(/::/g, '-')}.json`));
  if (pending.length === 0) {
    console.error(`[stateful-candidates] all ${tier2.length} schemas already cached`);
    return;
  }
  console.error(
    `[stateful-candidates] fetching ${pending.length} registry schemas ` +
      `(${tier2.length - pending.length} already cached)...`
  );
  const client = getAwsClients().cloudFormation;
  try {
    const unread = await fetchSchemaDocuments(client, pending, (typeName, schema) =>
      atomicWriteFile(schemaCachePath(typeName), schema)
    );
    if (unread.length > 0) {
      console.error(`[stateful-candidates] ${unread.length} schema(s) still unread after retry`);
    }
  } finally {
    client.destroy();
  }
}

export async function fetchSchemaDocuments(
  client: CfnClientLike,
  pending: readonly string[],
  onSchema: (typeName: string, schema: string) => void,
  options: { retryDelaysMs?: readonly number[]; sleep?: Sleep; serialRetryCap?: number } = {}
): Promise<string[]> {
  const fetchOne = async (
    typeName: string,
    retryDelaysMs: readonly number[],
    logFailure: boolean
  ): Promise<boolean> => {
    let schema: string | undefined;
    try {
      schema = await describeSchemaWithRetry(client, typeName, { ...options, retryDelaysMs });
    } catch (err) {
      if (logFailure) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[stateful-candidates] DescribeType failed for ${typeName}: ${msg}`);
      }
      return false;
    }
    if (schema === undefined) {
      if (logFailure) console.error(`[stateful-candidates] no Schema returned for ${typeName}`);
      return false;
    }
    // Outside the `try`: a failed cache write must not be logged or re-fetched as a failed read.
    onSchema(typeName, schema);
    return true;
  };

  const limit = pLimit(DEFAULT_CONCURRENCY);
  const missed: string[] = [];
  let done = 0;
  await Promise.all(
    pending.map((typeName) =>
      limit(async () => {
        const read = await fetchOne(
          typeName,
          options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS,
          false
        );
        if (!read) missed.push(typeName);
        done++;
        if (done % 25 === 0 || done === pending.length) {
          console.error(`[stateful-candidates] DescribeType: ${done}/${pending.length}`);
        }
      })
    )
  );
  if (missed.length === 0) return [];

  missed.sort();
  const cap = options.serialRetryCap ?? SERIAL_RETRY_CAP;
  if (missed.length > cap) {
    console.error(
      `[stateful-candidates] ${missed.length} type(s) unread, more than the ${cap} a serial ` +
        're-read is bounded to; not retrying'
    );
    return missed;
  }
  console.error(`[stateful-candidates] retrying ${missed.length} unread type(s) serially...`);
  const unread: string[] = [];
  for (const typeName of missed) {
    const read = await fetchOne(typeName, options.retryDelaysMs ?? SERIAL_RETRY_DELAYS_MS, true);
    if (!read) unread.push(typeName);
  }
  return unread;
}

function writeReport(report: StatefulCandidateReport): void {
  atomicWriteFile(OUTPUT_JSON, JSON.stringify(report, null, 2) + '\n');
  atomicWriteFile(OUTPUT_MARKDOWN, renderMarkdown(report));
  console.error('[stateful-candidates] wrote:');
  console.error(`  ${OUTPUT_JSON}`);
  console.error(`  ${OUTPUT_MARKDOWN}`);
  console.error(renderSummaryToStdout(report));
}

async function regenerate(refetch: boolean): Promise<void> {
  const tier2 = loadTier2();
  await fetchSchemas(tier2, refetch);
  writeReport(deriveReport(tier2, readCachedSchema));
}

function rederive(): void {
  writeReport(deriveReport(loadTier2(), readCachedSchema));
}

export function check(
  jsonPath: string = OUTPUT_JSON,
  verdictsPath: string = VERDICTS_FILE
): void {
  let report: StatefulCandidateReport;
  try {
    report = loadCachedReport(jsonPath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[stateful-candidates] cannot read cached report: ${msg}`);
    console.error(
      '[stateful-candidates] run `node scripts/audit-stateful-candidates.ts --regenerate` first'
    );
    process.exitCode = 1;
    return;
  }
  if (
    typeof report.summary !== 'object' ||
    report.summary === null ||
    typeof report.summary.signalCounts !== 'object' ||
    report.summary.signalCounts === null ||
    !Array.isArray(report.candidates) ||
    !Array.isArray(report.unreadable)
  ) {
    console.error(
      '[stateful-candidates] the cached report is missing `summary`, `candidates` or ' +
        '`unreadable`; re-run with --regenerate'
    );
    process.exitCode = 1;
    return;
  }
  const floors = floorViolations(report);
  let population: Map<string, string[]>;
  try {
    population = loadRegistryPopulation();
    floors.push(
      ...populationViolations(
        population,
        STATEFUL_TYPES,
        NOT_GUARDED,
        parseVerdicts(readFileSync(verdictsPath, 'utf8'))
      )
    );
  } catch (err) {
    population = new Map();
    floors.push(`cannot read the registry population: ${err instanceof Error ? err.message : String(err)}`);
  }
  for (const line of floors) {
    console.error(`[stateful-candidates] ${line}`);
  }
  const missing = undispositioned(report);
  const stale = staleNotGuardedEntries(report, NOT_GUARDED, population);
  if (missing.length > 0) {
    console.error(
      `[stateful-candidates] ${missing.length} candidate(s) have no verdict in STATEFUL_TYPES, ` +
        `NOT_GUARDED or the verdict file:`
    );
    for (const t of missing) {
      console.error(`  ${t}`);
    }
  }
  if (stale.length > 0) {
    console.error(
      `[stateful-candidates] ${stale.length} NOT_GUARDED entr(y|ies) are neither proposed by ` +
        `the derivation nor in the registry population, and dispose of nothing:`
    );
    for (const t of stale) {
      console.error(`  ${t}`);
    }
  }
  if (missing.length > 0 || stale.length > 0 || floors.length > 0) {
    process.exitCode = 1;
    return;
  }
  console.log(
    `[stateful-candidates] OK — all ${report.summary.candidateCount} candidates dispositioned, ` +
      `and all ${population.size} registry types that can be replaced have a verdict`
  );
}

const USAGE = `Usage: node scripts/audit-stateful-candidates.ts [MODE] [--refetch]

Modes (at most one):
  (none)        print the summary of the committed report
  --regenerate  fetch missing tier-2 registry schemas from AWS, then derive
  --rederive    re-derive offline from the cached schemas (no AWS calls)
  --check       fail if a candidate is undispositioned or an entry went stale
  --help        print this and exit 0

  --refetch     with --regenerate only: re-fetch every schema, ignoring the cache`;

/**
 * Rejects unknown args and multiple modes (`--help` included): a typo must not exit 0 without
 * checking.
 */
export function validateArgs(args: readonly string[]): string | undefined {
  const known = new Set(['--regenerate', '--rederive', '--check', '--refetch', '--help']);
  const unknown = args.filter((a) => !known.has(a));
  if (unknown.length > 0) {
    return `unknown argument(s): ${unknown.join(', ')}`;
  }
  const modes = args.filter((a) => a !== '--refetch');
  if (modes.length > 1) {
    return `at most one mode may be given, got: ${modes.join(', ')}`;
  }
  if (args.includes('--refetch') && !args.includes('--regenerate')) {
    return '--refetch is only meaningful with --regenerate';
  }
  return undefined;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const argError = validateArgs(args);
  if (argError !== undefined) {
    console.error(`[stateful-candidates] ${argError}`);
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  if (args.includes('--help')) {
    console.log(USAGE);
    return;
  }
  const probeFailures = runSelfProbe();
  if (probeFailures.length > 0) {
    console.error('[stateful-candidates] self-probe FAILED — the classifier is not trustworthy:');
    for (const line of probeFailures) {
      console.error(`  ${line}`);
    }
    process.exitCode = 1;
    return;
  }
  if (args.includes('--regenerate')) {
    await regenerate(args.includes('--refetch'));
    return;
  }
  if (args.includes('--rederive')) {
    rederive();
    return;
  }
  if (args.includes('--check')) {
    check();
    return;
  }
  try {
    console.log(renderSummaryToStdout(loadCachedReport()));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[stateful-candidates] cannot read cached report: ${msg}`);
    console.error(
      '[stateful-candidates] run `node scripts/audit-stateful-candidates.ts --regenerate` first'
    );
    process.exitCode = 1;
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(__filename)) {
  await main();
}

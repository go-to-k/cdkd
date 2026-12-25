import { READ_ONLY_ELEMENT_PATHS } from '../provisioning/read-only-element-paths.generated.js';
import { hasPlainPrototype } from '../utils/own-keys.js';
import { sameFilledValue } from './drift-filled-value.js';
import { sameScalarText } from './drift-scalar-text.js';
import { stripZoneIdSiblings } from './drift-zone-id-siblings.js';
import { canonicalizeListenerRuleConditions } from './drift-listener-rule-condition-echo.js';

interface FilledElementDefault {
  readonly path: readonly string[];
  readonly values?: readonly unknown[];
  readonly derived?: (
    value: unknown,
    parent: Record<string, unknown>,
    declared: unknown,
    bag: Record<string, unknown>
  ) => boolean;
  readonly holds?: (container: Record<string, unknown>) => boolean;
}

function elbv2ActionFilledDefaults(list: string): FilledElementDefault[] {
  const authDefaults = (config: string): FilledElementDefault[] => [
    { path: [list, '*', config, 'Scope'], values: ['openid'] },
    { path: [list, '*', config, 'SessionCookieName'], values: ['AWSELBAuthSessionCookie'] },
    { path: [list, '*', config, 'SessionTimeout'], values: [604800] },
    { path: [list, '*', config, 'OnUnauthenticatedRequest'], values: ['authenticate'] },
    { path: [list, '*', config, 'AuthenticationRequestExtraParams'], values: [{}] },
  ];
  return [
    ...authDefaults('AuthenticateOidcConfig'),
    { path: [list, '*', 'AuthenticateOidcConfig', 'UseExistingClientSecret'], values: [false] },
    ...authDefaults('AuthenticateCognitoConfig'),
    { path: [list, '*', 'FixedResponseConfig', 'ContentType'], values: ['text/plain'] },
    { path: [list, '*', 'RedirectConfig', 'Protocol'], values: ['#{protocol}'] },
    { path: [list, '*', 'RedirectConfig', 'Port'], values: ['#{port}'] },
    { path: [list, '*', 'RedirectConfig', 'Host'], values: ['#{host}'] },
    { path: [list, '*', 'RedirectConfig', 'Path'], values: ['/#{path}'] },
    { path: [list, '*', 'RedirectConfig', 'Query'], values: ['#{query}'] },
    {
      path: [list, '*', 'ForwardConfig'],
      derived: isSingleTargetForwardExpansion,
      holds: (action) => action['Type'] === 'forward',
    },
    {
      path: [list, '*', 'ForwardConfig', 'TargetGroupStickinessConfig'],
      values: [{ Enabled: false }],
    },
    // After the row above, which reads the pair whole.
    {
      path: [list, '*', 'TargetGroupArn'],
      derived: isSoleForwardTarget,
      holds: (action) => action['Type'] === 'forward',
    },
    ...filled([list, '*', 'ForwardConfig', 'TargetGroups', '*'], { Weight: 1 }),
  ];
}

function isSoleForwardTarget(value: unknown, action: Record<string, unknown>): boolean {
  const config = action['ForwardConfig'];
  const groups = isPlainObject(config) ? config['TargetGroups'] : undefined;
  if (action['Type'] !== 'forward' || !Array.isArray(groups) || groups.length !== 1) return false;
  return (
    typeof value === 'string' && isPlainObject(groups[0]) && groups[0]['TargetGroupArn'] === value
  );
}

const BACKUP_RULE_DEFAULTS: Readonly<Record<string, unknown>> = {
  CompletionWindowMinutes: 10080,
  StartWindowMinutes: 480,
  ScheduleExpression: 'cron(0 5 ? * * *)',
  ScheduleExpressionTimezone: 'Etc/UTC',
  RecoveryPointTags: {},
  CopyActions: [],
};

const CONTAINERS = ['ContainerDefinitions', '*'] as const;

const BEHAVIORS = ['DistributionConfig', 'CacheBehaviors', '*'] as const;
const ORIGINS = ['DistributionConfig', 'Origins', '*'] as const;
const BATCH_TASKS = ['EcsProperties', 'TaskProperties', '*'] as const;
const PIPELINE_ACTIONS = ['Stages', '*', 'Actions', '*'] as const;
const PIPELINE_TRIGGERS = ['Triggers', '*', 'GitConfiguration'] as const;
const DISTRIBUTIONS = ['Distributions', '*'] as const;
const LIGHTSAIL_DISKS = ['Hardware', 'Disks', '*'] as const;
const LIGHTSAIL_PORTS = ['Networking', 'Ports', '*'] as const;
const HLS_MANIFESTS = ['HlsPackage', 'HlsManifests', '*'] as const;
const DLM_SCHEDULES = ['PolicyDetails', 'Schedules', '*'] as const;
const DLM_SCRIPTS = [...DLM_SCHEDULES, 'CreateRule', 'Scripts', '*'] as const;
const LIFECYCLE_HOOKS = ['DeploymentConfiguration', 'LifecycleHooks', '*'] as const;
const HOOK_TIMEOUT = { Action: 'ROLLBACK', TimeoutInMinutes: 1440 };
const CAPACITY_PROVIDER_DEFAULTS = { Base: 0, Weight: 0 };

/** The read leaves out the replica's Availability Zone; a file system has one destination. */
const isRegionOfZone: FilledElementDefault['derived'] = (value, _destination, declared) => {
  const replication = isPlainObject(declared) ? declared['ReplicationConfiguration'] : undefined;
  const list = isPlainObject(replication) ? replication['Destinations'] : undefined;
  const sent: unknown = Array.isArray(list) ? list[0] : undefined;
  const zone = isPlainObject(sent) ? sent['AvailabilityZoneName'] : undefined;
  return typeof zone === 'string' && typeof value === 'string' && zone.slice(0, -1) === value;
};

/** A group id implies its account; a rule the template does not have keeps it in the report. */
const isOwnerOfDeclaredGroup: FilledElementDefault['derived'] = (_value, rule, declared) => {
  const group = rule['SourceSecurityGroupId'];
  const rules = isPlainObject(declared) ? declared['SecurityGroupIngress'] : undefined;
  return (
    typeof group === 'string' &&
    Array.isArray(rules) &&
    rules.some((own) => isPlainObject(own) && own['SourceSecurityGroupId'] === group)
  );
};

const EMR_BLOCK_DEVICES = ['EbsConfiguration', 'EbsBlockDeviceConfigs', '*'] as const;
const EMR_SCALING_RULES = ['AutoScalingPolicy', 'Rules', '*'] as const;
const EMR_SCALING_ALARM = [...EMR_SCALING_RULES, 'Trigger', 'CloudWatchAlarmDefinition'] as const;
const EMR_GROUPS: readonly (readonly string[])[] = [
  ['Instances', 'MasterInstanceGroup'],
  ['Instances', 'CoreInstanceGroup'],
  ['Instances', 'TaskInstanceGroups', '*'],
];
const EMR_FLEETS: readonly (readonly string[])[] = [
  ['Instances', 'MasterInstanceFleet'],
  ['Instances', 'CoreInstanceFleet'],
  ['Instances', 'TaskInstanceFleets', '*'],
];

const WAF_STATEMENT = ['Rules', '*', 'Statement'] as const;
/** A rule's own statement, and those one level below it. */
const WAF_STATEMENTS: readonly (readonly string[])[] = [
  WAF_STATEMENT,
  [...WAF_STATEMENT, 'NotStatement', 'Statement'],
  [...WAF_STATEMENT, 'AndStatement', 'Statements', '*'],
  [...WAF_STATEMENT, 'OrStatement', 'Statements', '*'],
  [...WAF_STATEMENT, 'RateBasedStatement', 'ScopeDownStatement'],
  [...WAF_STATEMENT, 'ManagedRuleGroupStatement', 'ScopeDownStatement'],
];
const WAF_FIELD_STATEMENTS = [
  'ByteMatchStatement',
  'RegexMatchStatement',
  'RegexPatternSetReferenceStatement',
  'SizeConstraintStatement',
  'SqliMatchStatement',
  'XssMatchStatement',
];
const WAF_MANAGED_CONFIGS = [
  ...WAF_STATEMENT,
  'ManagedRuleGroupStatement',
  'ManagedRuleGroupConfigs',
  '*',
] as const;

function filled(
  container: readonly string[],
  members: Readonly<Record<string, unknown>>
): FilledElementDefault[] {
  return Object.entries(members).map(([member, value]) => ({
    path: [...container, member],
    values: [value],
  }));
}

function isSingleTargetForwardExpansion(value: unknown, action: Record<string, unknown>): boolean {
  const target = action['TargetGroupArn'];
  if (action['Type'] !== 'forward' || typeof target !== 'string' || target === '') return false;
  if (!isPlainObject(value) || definedKeyCount(value) !== 2) return false;
  const groups = value['TargetGroups'];
  const stickiness = value['TargetGroupStickinessConfig'];
  if (!Array.isArray(groups) || groups.length !== 1 || !isPlainObject(groups[0])) return false;
  const group = groups[0];
  return (
    definedKeyCount(group) === 2 &&
    group['TargetGroupArn'] === target &&
    sameJsonOrScalarText(group['Weight'], 1) &&
    isPlainObject(stickiness) &&
    definedKeyCount(stickiness) === 1 &&
    sameJsonOrScalarText(stickiness['Enabled'], false)
  );
}

const OPEN_PORT: Readonly<Record<string, unknown>> = {
  AccessFrom: 'Anywhere (0.0.0.0/0 and ::/0)',
  CidrListAliases: [],
  Cidrs: ['0.0.0.0/0'],
  Ipv6Cidrs: ['::/0'],
};
const RESTRICTED_PORT: Readonly<Record<string, unknown>> = {
  AccessFrom: 'Custom',
  CidrListAliases: [],
  Cidrs: [],
  Ipv6Cidrs: [],
};

/** Lightsail opens a port to everyone only when the template names no source for it. */
function filledPortSource(
  member: string,
  port: Record<string, unknown>,
  declared: unknown
): unknown {
  const matches = valuesAt(declared, LIGHTSAIL_PORTS).filter(
    (item): item is Record<string, unknown> =>
      isPlainObject(item) &&
      ['FromPort', 'ToPort', 'Protocol'].every((key) => sameJsonOrScalarText(item[key], port[key]))
  );
  if (matches.length !== 1 || matches[0]![member] !== undefined) return undefined;
  const open = Object.keys(OPEN_PORT).every((key) => matches[0]![key] === undefined);
  return (open ? OPEN_PORT : RESTRICTED_PORT)[member];
}

/**
 * Add a row only from a measurement: a deploy that omitted the member read it back with exactly
 * this value.
 */
export const ARRAY_ELEMENT_FILLED_DEFAULTS: Readonly<
  Record<string, readonly FilledElementDefault[]>
> = {
  'AWS::ApiGateway::Authorizer': filled(
    ['JwtConfiguration', 'Issuers', '*', 'AdditionalClaims', '*'],
    { Required: false }
  ),
  'AWS::Budgets::Budget': filled(['ResourceTags', '*'], { Value: '' }),
  'AWS::Lambda::EventSourceMapping': filled(['Tags', '*'], { Value: '' }),
  'AWS::Lambda::Function': filled(['FileSystemConfigs', '*', 'S3FilesConfig'], {
    DirectS3Read: 'AUTO',
  }),
  'AWS::Lambda::NetworkConnector': filled(['Tags', '*'], { Value: '' }),
  'AWS::Route53Resolver::FirewallRuleGroup': [
    {
      path: ['FirewallRules', '*', 'FirewallDomainRedirectionAction'],
      values: ['INSPECT_REDIRECTION_DOMAIN'],
    },
  ],
  'AWS::S3::Bucket': [
    {
      path: ['BucketEncryption', 'ServerSideEncryptionConfiguration', '*', 'BucketKeyEnabled'],
      values: [false],
    },
  ],
  'AWS::Backup::BackupPlan': Object.entries(BACKUP_RULE_DEFAULTS).map(([member, value]) => ({
    path: ['BackupPlan', 'BackupPlanRule', '*', member],
    values: [value],
  })),
  'AWS::SSM::PatchBaseline': [
    { path: ['ApprovalRules', 'PatchRules', '*', 'EnableNonSecurity'], values: [false] },
    { path: ['ApprovalRules', 'PatchRules', '*', 'ComplianceLevel'], values: ['UNSPECIFIED'] },
  ],
  'AWS::AppSync::GraphQLApi': [
    ...filled(['AdditionalAuthenticationProviders', '*', 'OpenIDConnectConfig'], {
      AuthTTL: 0,
      IatTTL: 0,
    }),
    ...filled(['AdditionalAuthenticationProviders', '*', 'LambdaAuthorizerConfig'], {
      AuthorizerResultTtlInSeconds: 0,
    }),
  ],
  'AWS::AutoScaling::AutoScalingGroup': filled(['LifecycleHookSpecificationList', '*'], {
    DefaultResult: 'ABANDON',
    HeartbeatTimeout: 3600,
  }),
  'AWS::CloudTrail::Trail': [
    ...filled(['EventSelectors', '*'], {
      ReadWriteType: 'All',
      IncludeManagementEvents: true,
      ExcludeManagementEventSources: [],
      DataResources: [],
    }),
    ...filled(['EventSelectors', '*', 'DataResources', '*'], { Values: [] }),
  ],
  'AWS::CodeBuild::Project': [
    ...filled(['Environment', 'EnvironmentVariables', '*'], { Type: 'PLAINTEXT' }),
    ...filled(['SecondaryArtifacts', '*'], {
      EncryptionDisabled: false,
      NamespaceType: 'NONE',
      Packaging: 'NONE',
    }),
    {
      path: ['SecondaryArtifacts', '*', 'Name'],
      derived: (value, _artifact, _declared, project) =>
        typeof value === 'string' && value === project['Name'],
    },
    ...filled(['FileSystemLocations', '*'], {
      MountOptions: 'nfsvers=4.1,rsize=1048576,wsize=1048576,hard,timeo=600,retrans=2',
    }),
  ],
  'AWS::DynamoDB::GlobalTable': filled(['Replicas', '*', 'PointInTimeRecoverySpecification'], {
    PointInTimeRecoveryEnabled: false,
    RecoveryPeriodInDays: 35,
  }),
  'AWS::ECS::Cluster': filled(['DefaultCapacityProviderStrategy', '*'], CAPACITY_PROVIDER_DEFAULTS),
  'AWS::ECS::Service': [
    ...filled(['CapacityProviderStrategy', '*'], CAPACITY_PROVIDER_DEFAULTS),
    ...filled([...LIFECYCLE_HOOKS, 'TimeoutConfiguration'], HOOK_TIMEOUT),
    ...filled(LIFECYCLE_HOOKS, { TargetType: 'AWS_LAMBDA' }),
    {
      // The rows above can leave any part of a default one.
      path: [...LIFECYCLE_HOOKS, 'TimeoutConfiguration'],
      values: [{}, { Action: HOOK_TIMEOUT.Action }, { TimeoutInMinutes: 1440 }, HOOK_TIMEOUT],
    },
    ...filled(['GatewayConnectors', '*', 'HealthCheck'], { HealthCheckPath: '/' }),
    ...filled(['VolumeConfigurations', '*', 'ManagedEBSVolume', 'TagSpecifications', '*'], {
      Tags: [],
    }),
  ],
  'AWS::Events::Rule': [
    ...filled(['Targets', '*', 'EcsParameters'], {
      TaskCount: 1,
      EnableECSManagedTags: false,
      EnableExecuteCommand: false,
    }),
    ...filled(
      ['Targets', '*', 'EcsParameters', 'CapacityProviderStrategy', '*'],
      CAPACITY_PROVIDER_DEFAULTS
    ),
    ...filled(['Targets', '*', 'RedshiftDataParameters'], { WithEvent: false }),
  ],
  'AWS::Pipes::Pipe': filled(
    ['TargetParameters', 'EcsTaskParameters', 'CapacityProviderStrategy', '*'],
    CAPACITY_PROVIDER_DEFAULTS
  ),
  'AWS::Scheduler::Schedule': filled(
    ['Target', 'EcsParameters', 'CapacityProviderStrategy', '*'],
    CAPACITY_PROVIDER_DEFAULTS
  ),
  'AWS::S3Express::DirectoryBucket': filled(
    ['BucketEncryption', 'ServerSideEncryptionConfiguration', '*'],
    { BucketKeyEnabled: true }
  ),
  'AWS::SecretsManager::Secret': filled(['ReplicaRegions', '*'], {
    KmsKeyId: 'alias/aws/secretsmanager',
  }),
  'AWS::ECS::TaskDefinition': [
    ...filled([...CONTAINERS, 'HealthCheck'], { Interval: 30, Retries: 3, Timeout: 5 }),
    ...filled(['Volumes', '*'], { Host: {} }),
    ...filled(['Volumes', '*', 'DockerVolumeConfiguration'], { Driver: 'local', Scope: 'task' }),
    ...filled(['Volumes', '*', 'EFSVolumeConfiguration'], { RootDirectory: '/' }),
    ...filled(['Volumes', '*', 'S3FilesVolumeConfiguration'], { RootDirectory: '/' }),
    { path: [...CONTAINERS, 'Essential'], values: [true] },
    { path: [...CONTAINERS, 'PortMappings', '*', 'Protocol'], values: ['tcp'] },
    {
      // Under bridge networking 0 means a port chosen at run time, and any other value a fixed one.
      path: [...CONTAINERS, 'PortMappings', '*', 'HostPort'],
      derived: (value, mapping, declared) => {
        const mode = isPlainObject(declared) ? declared['NetworkMode'] : undefined;
        const fixed = mode === 'awsvpc' || mode === 'host';
        return sameJsonOrScalarText(value, fixed ? mapping['ContainerPort'] : 0);
      },
    },
  ],
  'AWS::Batch::JobDefinition': [
    ...filled(BATCH_TASKS, { PlatformVersion: 'LATEST', Volumes: [] }),
    ...filled([...BATCH_TASKS, 'Containers', '*'], {
      MountPoints: [],
      DependsOn: [],
      Secrets: [],
      Command: [],
      Environment: [],
      Ulimits: [],
    }),
  ],
  'AWS::CloudFront::Distribution': [
    ...filled(BEHAVIORS, {
      TrustedSigners: { Enabled: false, Quantity: 0 },
      TrustedKeyGroups: { Enabled: false, Quantity: 0 },
      AllowedMethods: ['GET', 'HEAD'],
      CachedMethods: ['GET', 'HEAD'],
      SmoothStreaming: false,
      Compress: false,
      LambdaFunctionAssociations: { Quantity: 0 },
      FunctionAssociations: { Quantity: 0 },
      FieldLevelEncryptionId: '',
      GrpcConfig: { Enabled: false },
    }),
    // Only a behavior without a cache policy holds these.
    ...filled(BEHAVIORS, { MinTTL: 0, DefaultTTL: 86400, MaxTTL: 31536000 }),
    ...filled([...BEHAVIORS, 'ForwardedValues'], {
      Cookies: { Forward: 'none' },
      Headers: { Quantity: 0 },
      QueryStringCacheKeys: { Quantity: 0 },
    }),
    ...filled([...BEHAVIORS, 'LambdaFunctionAssociations', '*'], { IncludeBody: false }),
    ...filled(['DistributionConfig', 'DefaultCacheBehavior', 'LambdaFunctionAssociations', '*'], {
      IncludeBody: false,
    }),
    ...filled(['DistributionConfig', 'CustomErrorResponses', '*'], {
      ErrorCachingMinTTL: 300,
      ResponseCode: '',
      ResponsePagePath: '',
    }),
    ...filled(['DistributionConfig', 'OriginGroups', 'Items', '*'], {
      SelectionCriteria: 'default',
    }),
    ...filled(ORIGINS, {
      OriginPath: '',
      ConnectionAttempts: 3,
      ConnectionTimeout: 10,
      OriginShield: { Enabled: false },
      OriginAccessControlId: '',
      OriginCustomHeaders: { Quantity: 0 },
    }),
    ...filled([...ORIGINS, 'CustomOriginConfig'], {
      HTTPPort: 80,
      HTTPSPort: 443,
      OriginReadTimeout: 30,
      OriginKeepaliveTimeout: 5,
      OriginSSLProtocols: ['TLSv1', 'TLSv1.1', 'TLSv1.2'],
    }),
    ...filled([...ORIGINS, 'S3OriginConfig'], { OriginReadTimeout: 30, OriginAccessIdentity: '' }),
    ...filled([...ORIGINS, 'VpcOriginConfig'], {
      OriginReadTimeout: 30,
      OriginKeepaliveTimeout: 5,
    }),
  ],
  'AWS::CloudWatch::MetricStream': [
    ...filled(['IncludeFilters', '*'], { MetricNames: [] }),
    ...filled(['ExcludeFilters', '*'], { MetricNames: [] }),
  ],
  'AWS::CodePipeline::CustomActionType': filled(['ConfigurationProperties', '*'], {
    Queryable: false,
  }),
  'AWS::CodePipeline::Pipeline': [
    ...filled(['Stages', '*'], { Blockers: [] }),
    ...filled(PIPELINE_ACTIONS, {
      InputArtifacts: [],
      OutputArtifacts: [],
      OutputVariables: [],
      Commands: [],
      Configuration: {},
      RunOrder: 1,
    }),
    ...filled([...PIPELINE_ACTIONS, 'OutputArtifacts', '*'], { Files: [] }),
    ...filled(PIPELINE_TRIGGERS, { PullRequest: [] }),
    ...filled([...PIPELINE_TRIGGERS, 'Push', '*', 'Branches'], { Excludes: [] }),
  ],
  'AWS::Cognito::IdentityPool': filled(['CognitoIdentityProviders', '*'], {
    ServerSideTokenCheck: false,
  }),
  'AWS::DLM::LifecyclePolicy': [
    ...filled([...DLM_SCHEDULES, 'CrossRegionCopyRules', '*'], {
      CopyTags: true,
      RetainRule: { Interval: 7, IntervalUnit: 'DAYS' },
    }),
    ...filled(['PolicyDetails', 'Actions', '*', 'CrossRegionCopy', '*'], {
      RetainRule: { Interval: 7, IntervalUnit: 'DAYS' },
    }),
    // What a rule by age reads back; the provider leaves out the interval of a rule by count.
    ...[
      ['RetainRule'],
      ['DeprecateRule'],
      ['FastRestoreRule'],
      ['ArchiveRule', 'RetainRule', 'RetentionArchiveTier'],
    ].flatMap((rule) => filled([...DLM_SCHEDULES, ...rule], { Count: 0 })),
    ...filled([...DLM_SCHEDULES, 'ShareRules', '*'], { UnshareInterval: 0 }),
    ...filled(DLM_SCRIPTS, {
      ExecuteOperationOnScriptFailure: true,
      MaximumRetryCount: 0,
      ExecutionHandlerService: 'AWS_SYSTEMS_MANAGER',
      ExecutionTimeout: 10,
      Stages: ['POST', 'PRE'],
    }),
  ],
  'AWS::EC2::SecurityGroup': [
    {
      path: ['SecurityGroupIngress', '*', 'SourceSecurityGroupOwnerId'],
      derived: isOwnerOfDeclaredGroup,
    },
  ],
  'AWS::EFS::FileSystem': [
    { path: ['ReplicationConfiguration', 'Destinations', '*', 'Region'], derived: isRegionOfZone },
  ],
  // The provider completes the other members of a cluster's groups and fleets.
  'AWS::EMR::Cluster': [
    ...[
      ...EMR_GROUPS,
      ...EMR_FLEETS.map((fleet) => [...fleet, 'InstanceTypeConfigs', '*']),
    ].flatMap((at) => filled([...at, ...EMR_BLOCK_DEVICES], { VolumesPerInstance: 1 })),
    ...filled(
      [
        'Instances',
        'TaskInstanceFleets',
        '*',
        'ResizeSpecifications',
        'OnDemandResizeSpecification',
      ],
      { TimeoutDurationMinutes: 120 }
    ),
    ...EMR_GROUPS.slice(1).flatMap((group) =>
      filled([...group, ...EMR_SCALING_ALARM], { Unit: 'NONE' })
    ),
  ],
  'AWS::EMR::InstanceFleetConfig': [
    ...filled(['InstanceTypeConfigs', '*'], {
      BidPriceAsPercentageOfOnDemandPrice: 100,
      WeightedCapacity: 1,
    }),
    ...filled(['InstanceTypeConfigs', '*', ...EMR_BLOCK_DEVICES], { VolumesPerInstance: 1 }),
  ],
  'AWS::EMR::InstanceGroupConfig': [
    ...filled(EMR_BLOCK_DEVICES, { VolumesPerInstance: 1 }),
    ...filled([...EMR_SCALING_RULES, 'Action', 'SimpleScalingPolicyConfiguration'], {
      AdjustmentType: 'CHANGE_IN_CAPACITY',
      CoolDown: 0,
    }),
    ...filled(EMR_SCALING_ALARM, {
      EvaluationPeriods: 1,
      Namespace: 'AWS/ElasticMapReduce',
      Statistic: 'AVERAGE',
      Unit: 'NONE',
    }),
    {
      path: [...EMR_SCALING_ALARM, 'Dimensions'],
      derived: (value, _alarm, declared) =>
        isPlainObject(declared) &&
        typeof declared['JobFlowId'] === 'string' &&
        sameFilledValue(value, [{ Key: 'JobFlowId', Value: declared['JobFlowId'] }]),
    },
  ],
  'AWS::ElasticLoadBalancing::LoadBalancer': [
    ...filled(['Listeners', '*'], { PolicyNames: [] }),
    {
      path: ['Listeners', '*', 'InstanceProtocol'],
      derived: (value, listener) =>
        typeof listener['Protocol'] === 'string' && value === listener['Protocol'].toUpperCase(),
    },
  ],
  'AWS::Glue::Crawler': [
    ...filled(['Targets', 'S3Targets', '*'], { Exclusions: [] }),
    ...filled(['Targets', 'DeltaTargets', '*'], {
      CreateNativeDeltaTable: false,
      WriteManifest: false,
    }),
    ...filled(['Targets', 'HudiTargets', '*'], { Exclusions: [], MaximumTraversalDepth: 10 }),
    ...filled(['Targets', 'IcebergTargets', '*'], { Exclusions: [], MaximumTraversalDepth: 10 }),
    ...filled(['Targets', 'JdbcTargets', '*'], {
      Exclusions: [],
      EnableAdditionalMetadata: [],
      Path: '%',
    }),
  ],
  'AWS::Glue::Database': filled(['DatabaseInput', 'CreateTableDefaultPermissions', '*'], {
    __type: 'PrincipalPermissions',
  }),
  'AWS::GuardDuty::Detector': filled(['Features', '*'], {
    AdditionalConfiguration: [{ Status: 'ENABLED', Name: 'RDS_DATA_RISK' }],
  }),
  'AWS::ImageBuilder::DistributionConfiguration': [
    ...filled(DISTRIBUTIONS, { FastLaunchConfigurations: [], LaunchTemplateConfigurations: [] }),
    ...filled([...DISTRIBUTIONS, 'AmiDistributionConfiguration'], {
      AmiTags: {},
      TargetAccountIds: [],
    }),
  ],
  'AWS::ImageBuilder::ImageRecipe': filled(['Components', '*'], { Parameters: [] }),
  'AWS::Lightsail::Instance': [
    ...filled(LIGHTSAIL_DISKS, { AttachmentState: 'attached', IsSystemDisk: false }),
    {
      path: [...LIGHTSAIL_DISKS, 'AttachedTo'],
      derived: (value, _disk, declared) =>
        isPlainObject(declared) && value !== undefined && value === declared['InstanceName'],
    },
    ...filled(LIGHTSAIL_PORTS, {
      AccessDirection: 'inbound',
      AccessType: 'public',
      CommonName: '',
    }),
    ...Object.keys(OPEN_PORT).map((member) => ({
      path: [...LIGHTSAIL_PORTS, member],
      derived: (value: unknown, port: Record<string, unknown>, declared: unknown) =>
        sameFilledValue(value, filledPortSource(member, port, declared)),
    })),
  ],
  'AWS::Bedrock::Flow': filled(['Definition', 'Nodes', '*'], { Inputs: [], Outputs: [] }),
  'AWS::Wisdom::AIGuardrail': filled(['TopicPolicyConfig', 'TopicsConfig', '*'], { Examples: [] }),
  'AWS::MediaPackageV2::OriginEndpoint': [
    ...filled(['DashManifests', '*'], {
      ManifestWindowSeconds: 60,
      Compactness: 'STANDARD',
      AudioTimelinePattern: 'NONE',
      UriPathType: 'LEAF',
      SegmentTemplateFormat: 'NUMBER_WITH_TIMELINE',
      BaseUrls: [],
      BandwidthReportingMode: 'AVERAGE',
      PeriodTriggers: ['AVAILS', 'DRM_KEY_ROTATION', 'SOURCE_CHANGES', 'SOURCE_DISRUPTIONS'],
      SuggestedPresentationDelaySeconds: 10,
      MinBufferTimeSeconds: 5,
      Profiles: [],
      MinUpdatePeriodSeconds: 2,
    }),
    ...filled(['HlsManifests', '*'], {
      ManifestWindowSeconds: 60,
      UriPathType: 'LEAF',
      UrlEncodeChildManifest: false,
    }),
  ],
  'AWS::CustomerProfiles::SegmentDefinition': [
    ...filled(['SegmentGroups', 'Groups', '*'], { SourceType: 'ALL', SourceSegments: [] }),
    ...filled(['SegmentGroups', 'Groups', '*', 'Dimensions', '*'], { CalculatedAttributes: {} }),
    ...filled(['SegmentGroups', 'Groups', '*', 'Dimensions', '*', 'ProfileAttributes'], {
      Attributes: {},
    }),
  ],
  'AWS::Connect::RoutingProfile': filled(['MediaConcurrencies', '*'], {
    CrossChannelBehavior: { BehaviorType: 'ROUTE_CURRENT_CHANNEL_ONLY' },
  }),
  'AWS::NetworkFirewall::Firewall': filled(['VpcEndpoint', 'SubnetMappings', '*'], {
    IPAddressType: 'IPV4',
  }),
  'AWS::MediaPackage::PackagingConfiguration': filled(HLS_MANIFESTS, {
    AdMarkers: 'NONE',
    ManifestName: 'index',
    ProgramDateTimeIntervalSeconds: 0,
    RepeatExtXKey: false,
    IncludeIframeOnlyStream: false,
  }),
  'AWS::RDS::DBProxy': [
    ...filled(['Auth', '*'], { AuthScheme: 'SECRETS', IAMAuth: 'DISABLED' }),
    {
      path: ['Auth', '*', 'ClientPasswordAuthType'],
      values: ['MYSQL_CACHING_SHA2_PASSWORD', 'POSTGRES_SCRAM_SHA_256'],
    },
    ...filled(['Tags', '*'], { Value: '' }),
  ],
  'AWS::RDS::DBProxyEndpoint': filled(['Tags', '*'], { Value: '' }),
  'AWS::RDS::DBProxyTargetGroup': filled(['Tags', '*'], { Value: '' }),
  'AWS::RDS::OptionGroup': filled(['OptionConfigurations', '*'], {
    VpcSecurityGroupMemberships: [],
    DBSecurityGroupMemberships: [],
  }),
  'AWS::ServiceCatalog::CloudFormationProduct': filled(['ProvisioningArtifactParameters', '*'], {
    Type: 'CLOUD_FORMATION_TEMPLATE',
  }),
  'AWS::WAFv2::RuleGroup': filled(['Rules', '*'], { RuleLabels: [] }),
  'AWS::WAFv2::WebACL': [
    ...filled([...WAF_STATEMENT, 'RateBasedStatement'], { EvaluationWindowSec: 300 }),
    ...WAF_STATEMENTS.flatMap((at) =>
      WAF_FIELD_STATEMENTS.flatMap((statement) =>
        filled([...at, statement, 'FieldToMatch', 'UriFragment'], { FallbackBehavior: 'MATCH' })
      )
    ),
    ...filled([...WAF_MANAGED_CONFIGS, 'AWSManagedRulesACFPRuleSet'], { EnableRegexInPath: false }),
    ...filled([...WAF_MANAGED_CONFIGS, 'AWSManagedRulesATPRuleSet'], { EnableRegexInPath: false }),
    ...filled([...WAF_MANAGED_CONFIGS, 'AWSManagedRulesBotControlRuleSet'], {
      EnableMachineLearning: true,
    }),
  ],
  'AWS::ElasticLoadBalancingV2::Listener': elbv2ActionFilledDefaults('DefaultActions'),
  'AWS::ElasticLoadBalancingV2::ListenerRule': elbv2ActionFilledDefaults('Actions'),
};

export function stripArrayElementMembers(
  bag: Record<string, unknown>,
  resourceType: string,
  declared: unknown
): Record<string, unknown> {
  let out = canonicalizeListenerRuleConditions(
    stripZoneIdSiblings(bag, resourceType, declared),
    resourceType
  );
  for (const path of READ_ONLY_ELEMENT_PATHS.get(resourceType) ?? []) {
    if (declaresPath(declared, path)) continue;
    out = stripAt(out, path, 0, () => true) as Record<string, unknown>;
  }
  for (const { path, values, derived, holds } of ARRAY_ELEMENT_FILLED_DEFAULTS[resourceType] ??
    []) {
    // A member every holding element declares stays, so --accept records it and revert list
    // pairing finds the item.
    if (declaredByEveryHolder(declared, path, holds)) continue;
    out = stripAt(
      out,
      path,
      0,
      (value, parent) =>
        (values ?? []).some((d) => sameJsonOrScalarText(value, d)) ||
        (derived !== undefined && derived(value, parent, declared, bag))
    ) as Record<string, unknown>;
  }
  return out;
}

function stripAt(
  node: unknown,
  path: readonly string[],
  index: number,
  strip: (value: unknown, parent: Record<string, unknown>) => boolean
): unknown {
  const segment = path[index];
  if (segment === undefined) return node;
  if (segment === '*') {
    if (!Array.isArray(node)) return node;
    let changed = false;
    const next = node.map((element: unknown) => {
      const stripped = stripAt(element, path, index + 1, strip);
      if (stripped !== element) changed = true;
      return stripped;
    });
    return changed ? next : node;
  }
  if (!isPlainObject(node) || !Object.hasOwn(node, segment)) return node;
  if (index === path.length - 1) {
    if (!strip(node[segment], node)) return node;
    const next = { ...node };
    delete next[segment];
    return next;
  }
  const child = stripAt(node[segment], path, index + 1, strip);
  if (child === node[segment]) return node;
  return { ...node, [segment]: child };
}

function declaresPath(properties: unknown, path: readonly string[], index = 0): boolean {
  const segment = path[index];
  if (segment === undefined) return properties !== undefined && properties !== null;
  if (segment === '*') {
    return Array.isArray(properties) && properties.some((e) => declaresPath(e, path, index + 1));
  }
  if (!isPlainObject(properties) || !Object.hasOwn(properties, segment)) return false;
  return declaresPath(properties[segment], path, index + 1);
}

function declaredByEveryHolder(
  properties: unknown,
  path: readonly string[],
  holds: (container: Record<string, unknown>) => boolean = () => true
): boolean {
  const holders = valuesAt(properties, path.slice(0, -1)).filter(
    (h) => !isPlainObject(h) || holds(h)
  );
  const member = path[path.length - 1]!;
  return (
    holders.length > 0 &&
    holders.every(
      (h) =>
        isPlainObject(h) &&
        Object.hasOwn(h, member) &&
        h[member] !== undefined &&
        h[member] !== null
    )
  );
}

function valuesAt(node: unknown, path: readonly string[], index = 0): unknown[] {
  const segment = path[index];
  if (segment === undefined) return node === undefined || node === null ? [] : [node];
  if (segment === '*') {
    return Array.isArray(node) ? node.flatMap((e) => valuesAt(e, path, index + 1)) : [];
  }
  if (!isPlainObject(node) || !Object.hasOwn(node, segment)) return [];
  return valuesAt(node[segment], path, index + 1);
}

function definedKeyCount(value: Record<string, unknown>): number {
  return Object.values(value).filter((v) => v !== undefined).length;
}

function sameJsonOrScalarText(a: unknown, b: unknown): boolean {
  return sameScalarText(a, b) || sameFilledValue(a, b);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' && value !== null && !Array.isArray(value) && hasPlainPrototype(value)
  );
}

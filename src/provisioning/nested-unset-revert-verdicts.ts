import { isDeepStrictEqual } from 'node:util';
import {
  isVpnTunnelDefault,
  VPN_TUNNEL_CIDRS,
  VPN_TUNNEL_DEFAULTS,
} from '../analyzer/drift-vpn-tunnels.js';
import type { UnsetRevertRoute } from './unset-revert-verdicts.js';

/**
 * How `drift --revert` puts back a NESTED member that was unset when cdkd recorded the resource.
 * Add a row only from a real-AWS measurement: set the member outside cdkd, revert, read it back.
 */
export type NestedUnsetVerdict = { readonly measuredOn: string; readonly evidence: string } & (
  | {
      /** The recorded read holds it even when unset, so the revert writes that value back. */
      readonly verdict: 'recorded';
    }
  | {
      /** The update clears it with no help: the API drops an omitted member, or the provider does. */
      readonly verdict: 'reset-by-omission';
    }
  | {
      /** AWS keeps an omitted member; this value clears it. */
      readonly verdict: 'reset-by-value';
      /**
       * `declared` is the template's own block when it holds no value, else undefined. `block` is
       * the live block around the member.
       */
      readonly clear: (
        live: unknown,
        declared: unknown,
        block: Readonly<Record<string, unknown>>
      ) => unknown;
      /** Set only where a cleared member does not read back as absent. */
      readonly readsBackCleared?: (live: unknown) => boolean;
      /** Clear it inside a block recorded as `{}` too: the provider sends nothing for such a block. */
      readonly intoEmptyBlock?: true;
    }
  | {
      /** AWS refuses the block without it, so it is never unset beside a recorded block. */
      readonly verdict: 'never-unset';
    }
  | {
      /** The comparison does not report it, so a revert never sends it. */
      readonly verdict: 'not-compared';
    }
  | {
      /** No in-place request clears it, or the one that does would disrupt the resource. */
      readonly verdict: 'irreversible';
      readonly reason: string;
      /**
       * AWS refuses an update leaving this live value, so the revert sends it back and withholds
       * the member rather than failing the rest of the resource.
       */
      readonly refusedFrom?: unknown;
      /** As `refusedFrom`, where AWS refuses any change of the member. */
      readonly refusesChange?: true;
      /** Send the live value: the update needs it beside a refused member. */
      readonly sendsLive?: true;
    }
);

/**
 * By route and type, then by dotted path. A `[Key]` segment is any element of the list at that
 * point, matched between two reads by its `Key` member.
 */
export type NestedUnsetVerdictTable = Readonly<
  Record<UnsetRevertRoute, ReadonlyMap<string, Readonly<Record<string, NestedUnsetVerdict>>>>
>;

export function nestedUnsetVerdictsFor(
  route: UnsetRevertRoute,
  resourceType: string
): Readonly<Record<string, NestedUnsetVerdict>> {
  return NESTED_UNSET_REVERT_VERDICTS[route].get(resourceType) ?? {};
}

/**
 * Properties whose SDK provider clears, on a revert, every nested member the desired bag lacks. The
 * provider cannot see the template, so a declared member must stay in that bag.
 */
export const PROVIDER_CLEARED_PROPERTIES: Readonly<Record<string, readonly string[]>> = {
  'AWS::ApiGateway::Stage': ['AccessLogSetting', 'CanarySetting', 'Variables'],
  'AWS::ApiGatewayV2::Integration': ['RequestParameters', 'RequestTemplates', 'ResponseParameters'],
  'AWS::ApiGatewayV2::Route': ['RequestModels', 'RequestParameters'],
  'AWS::ApiGatewayV2::Stage': ['RouteSettings', 'StageVariables'],
};

type Rows = Readonly<Record<string, NestedUnsetVerdict>>;

const MEASURED = '2026-12-23';

function rows(
  verdict: 'recorded' | 'reset-by-omission' | 'never-unset' | 'not-compared',
  evidence: string,
  paths: readonly string[]
): Rows {
  return Object.fromEntries(
    paths.map((path) => [path, { verdict, measuredOn: MEASURED, evidence }])
  );
}

const recorded = (...paths: string[]): Rows =>
  rows('recorded', 'the read at record time held it unset; the revert wrote it back', paths);
const omitted = (...paths: string[]): Rows =>
  rows('reset-by-omission', 'back to its unset read after a revert with no row for it', paths);
const neverUnset = (evidence: string, ...paths: string[]): Rows =>
  rows('never-unset', evidence, paths);
const notCompared = (evidence: string, ...paths: string[]): Rows =>
  rows('not-compared', evidence, paths);

function byValue(value: unknown, evidence: string, readsBackAs?: unknown): NestedUnsetVerdict {
  return {
    verdict: 'reset-by-value',
    measuredOn: MEASURED,
    evidence,
    clear: () => structuredClone(value),
    // Cloned first: a secret-resolved side has no prototype, which strict equality compares.
    ...(readsBackAs !== undefined && {
      readsBackCleared: (live) => isDeepStrictEqual(structuredClone(live), readsBackAs),
    }),
  };
}

function irreversible(
  reason: string,
  evidence: string,
  sent: { refusedFrom?: unknown; refusesChange?: true; sendsLive?: true } = {}
): NestedUnsetVerdict {
  return { verdict: 'irreversible', measuredOn: MEASURED, evidence, reason, ...sent };
}

const NO_REPLICA_POLICY = byValue(
  null,
  'kept when omitted; null has the provider call DeleteResourcePolicy (2026-12-24)'
);

const SERDE = 'ExtendedS3DestinationConfiguration.DataFormatConversionConfiguration';

/** The read drops an empty SerDe block, and AWS needs one named to clear its members. */
const emptySerDe = (choice: 'Deserializer' | 'Serializer'): NestedUnsetVerdict => ({
  verdict: 'reset-by-value',
  measuredOn: MEASURED,
  evidence: 'kept when the block was omitted; the SerDe sent as {} cleared every member of it',
  clear: (live, declared) => {
    if (declared !== undefined) return structuredClone(declared);
    const serDes = (live as Record<string, Record<string, unknown> | undefined>)[choice] ?? {};
    return { [choice]: Object.fromEntries(Object.keys(serDes).map((name) => [name, {}])) };
  },
});

const GLOBAL_TABLE_SCALING = [
  'WriteProvisionedThroughputSettings.WriteCapacityAutoScalingSettings',
  'GlobalSecondaryIndexes.[].WriteProvisionedThroughputSettings.WriteCapacityAutoScalingSettings',
  'Replicas.[].ReadProvisionedThroughputSettings.ReadCapacityAutoScalingSettings',
  'Replicas.[].GlobalSecondaryIndexes.[].ReadProvisionedThroughputSettings.ReadCapacityAutoScalingSettings',
];

const KINESIS_PRECISION = byValue(
  'MILLISECOND',
  'an omitted precision was kept or changed late; MILLISECOND, the default, reads back as sent',
  'MILLISECOND'
);

const FIREHOSE_BACKUP_STAYS_ON =
  'Firehose cannot turn S3 backup off once it is on. Replace the delivery stream to turn it off.';

const firehoseBackupMode = (refusedFrom: string): NestedUnsetVerdict =>
  irreversible(
    FIREHOSE_BACKUP_STAYS_ON,
    'UpdateDestination: "Disabling S3 backup is not currently supported."',
    { refusedFrom }
  );

const FIREHOSE_KEEPS = (member: string): string =>
  `Firehose keeps the last ${member} and accepts no empty one. Declare ${member} in the ` +
  'template to set it.';

const SCHEMA_DEFAULT = (member: string, value: string): string =>
  `Firehose keeps the last SchemaConfiguration.${member} and accepts no empty one. To return to ` +
  `its default, set it to ${value} in the template.`;

const HOOK_NEEDS_RECREATE =
  'AWS clears it only by deleting the lifecycle hook and creating it again, and an instance ' +
  'launched in between would skip the hook. Run the two calls yourself to clear it.';

const FSX_BACKUPS_ON =
  'Clearing it turns automatic backups off, and FSx may then delete the ones it took. ' +
  'To accept that, set AutomaticBackupRetentionDays to 0 in the template.';

const ATHENA_REMOVE = (flag: string): string =>
  'Cloud Control cannot clear it. Clear it with the Athena API: UpdateWorkGroup with ' +
  `ConfigurationUpdates.ResultConfigurationUpdates.${flag}=true.`;

const VPN_TUNNEL_OPTIONS: Rows = Object.fromEntries(
  VPN_TUNNEL_CIDRS.flatMap((cidr) =>
    Object.entries(VPN_TUNNEL_DEFAULTS).map(([option, value]): [string, NestedUnsetVerdict] => [
      `VpnTunnelOptionsSpecifications.[${cidr}].${option}`,
      {
        verdict: 'reset-by-value',
        measuredOn: '2026-12-28',
        evidence:
          'all 16 options set by hand on one IPv4 tunnel; a revert sent each default, read back as sent',
        clear: () => structuredClone(value),
        readsBackCleared: (live) => isVpnTunnelDefault(option, live),
      },
    ])
  )
);

export const NESTED_UNSET_REVERT_VERDICTS: NestedUnsetVerdictTable = {
  'cc-api': new Map<string, Rows>([
    ['AWS::ApiGateway::UsagePlan', recorded('Throttle.RateLimit', 'Quota.Offset')],
    [
      'AWS::ApplicationAutoScaling::ScalableTarget',
      recorded('SuspendedState.DynamicScalingInSuspended'),
    ],
    [
      'AWS::ApplicationAutoScaling::ScalingPolicy',
      omitted(
        'TargetTrackingScalingPolicyConfiguration.DisableScaleIn',
        'TargetTrackingScalingPolicyConfiguration.ScaleInCooldown'
      ),
    ],
    [
      'AWS::Athena::WorkGroup',
      {
        ...omitted(
          'WorkGroupConfiguration.BytesScannedCutoffPerQuery',
          'WorkGroupConfiguration.ResultConfiguration.EncryptionConfiguration',
          'WorkGroupConfiguration.ResultConfiguration.OutputLocation'
        ),
        'WorkGroupConfiguration.ResultConfiguration.ExpectedBucketOwner': irreversible(
          ATHENA_REMOVE('RemoveExpectedBucketOwner'),
          'a Cloud Control remove patch succeeded and kept it'
        ),
        'WorkGroupConfiguration.ResultConfiguration.AclConfiguration': irreversible(
          ATHENA_REMOVE('RemoveAclConfiguration'),
          'a Cloud Control remove patch succeeded and kept it'
        ),
      },
    ],
    [
      'AWS::Backup::BackupPlan',
      {
        ...omitted('BackupPlan.BackupPlanRule.[].Lifecycle'),
        ...recorded(
          'BackupPlan.BackupPlanRule.[].StartWindowMinutes',
          'BackupPlan.BackupPlanRule.[].RecoveryPointTags'
        ),
      },
    ],
    ['AWS::Backup::BackupVault', omitted('LockConfiguration.MaxRetentionDays')],
    [
      'AWS::CloudFront::CachePolicy',
      {
        'CachePolicyConfig.Comment': byValue(
          '',
          'a remove patch kept it; "" cleared it and reads back ""',
          ''
        ),
      },
    ],
    [
      'AWS::CloudFront::OriginRequestPolicy',
      {
        'OriginRequestPolicyConfig.Comment': byValue(
          '',
          'a remove patch kept it; "" cleared it and reads back ""',
          ''
        ),
      },
    ],
    [
      'AWS::CloudFront::ResponseHeadersPolicy',
      {
        ...omitted(
          'ResponseHeadersPolicyConfig.RemoveHeadersConfig',
          'ResponseHeadersPolicyConfig.CorsConfig.AccessControlMaxAgeSec'
        ),
        ...recorded('ResponseHeadersPolicyConfig.SecurityHeadersConfig.FrameOptions'),
        'ResponseHeadersPolicyConfig.Comment': byValue(
          '',
          'a remove patch kept it; "" cleared it and reads back ""',
          ''
        ),
      },
    ],
    ['AWS::EC2::VPNConnection', VPN_TUNNEL_OPTIONS],
    ['AWS::Location::PlaceIndex', recorded('DataSourceConfiguration.IntendedUse')],
    [
      'AWS::Logs::MetricFilter',
      omitted('MetricTransformations.[].DefaultValue', 'MetricTransformations.[].Unit'),
    ],
    [
      'AWS::RUM::AppMonitor',
      {
        ...omitted('AppMonitorConfiguration.EnableXRay', 'AppMonitorConfiguration.IdentityPoolId'),
        ...recorded(
          'AppMonitorConfiguration.SessionSampleRate',
          'AppMonitorConfiguration.FavoritePages'
        ),
      },
    ],
    [
      'AWS::SES::ConfigurationSet',
      {
        ...omitted('DeliveryOptions.MaxDeliverySeconds', 'DeliveryOptions.TlsPolicy'),
        ...recorded('ReputationOptions.ReputationMetricsEnabled', 'SendingOptions.SendingEnabled'),
        ...notCompared(
          'a block declared {} was not reported once AWS held the member',
          'SuppressionOptions.SuppressedReasons'
        ),
      },
    ],
    [
      'AWS::SES::EmailIdentity',
      {
        ...omitted('MailFromAttributes.MailFromDomain'),
        ...recorded('MailFromAttributes.BehaviorOnMxFailure', 'DkimAttributes.SigningEnabled'),
        ...notCompared(
          'a block declared {} was not reported once AWS held the member',
          'ConfigurationSetAttributes.ConfigurationSetName'
        ),
      },
    ],
    [
      'AWS::Synthetics::Canary',
      recorded('RunConfig.ActiveTracing', 'RunConfig.MemoryInMB', 'Schedule.DurationInSeconds'),
    ],
  ]),
  sdk: new Map<string, Rows>([
    [
      'AWS::ApiGateway::Method',
      {
        ...omitted(
          'Integration.ContentHandling',
          'Integration.Credentials',
          'Integration.TlsConfig'
        ),
        ...recorded(
          'Integration.TimeoutInMillis',
          'Integration.CacheNamespace',
          'Integration.CacheKeyParameters',
          'Integration.PassthroughBehavior'
        ),
      },
    ],
    [
      'AWS::ApiGateway::RestApi',
      {
        ...omitted('EndpointConfiguration.VpcEndpointIds'),
        ...recorded('EndpointConfiguration.IpAddressType'),
      },
    ],
    [
      'AWS::ApiGateway::Stage',
      {
        ...omitted(
          'AccessLogSetting.Format',
          'CanarySetting.StageVariableOverrides',
          'CanarySetting.StageVariableOverrides.*',
          'Variables.*'
        ),
        ...recorded('CanarySetting.PercentTraffic', 'CanarySetting.UseStageCache'),
        ...notCompared(
          'the read carries only the members the record declares per method',
          'MethodSettings.[].ThrottlingBurstLimit',
          'MethodSettings.[].ThrottlingRateLimit',
          'MethodSettings.[].MetricsEnabled',
          'MethodSettings.[].DataTraceEnabled',
          'MethodSettings.[].CachingEnabled',
          'MethodSettings.[].CacheTtlInSeconds',
          'MethodSettings.[].CacheDataEncrypted',
          'MethodSettings.[].LoggingLevel'
        ),
      },
    ],
    [
      'AWS::ApiGatewayV2::Api',
      {
        ...omitted(
          'CorsConfiguration.AllowHeaders',
          'CorsConfiguration.AllowMethods',
          'CorsConfiguration.ExposeHeaders',
          'CorsConfiguration.AllowOrigins'
        ),
        'CorsConfiguration.AllowCredentials': byValue(
          false,
          'kept when omitted; false reads back false',
          false
        ),
        'CorsConfiguration.MaxAge': byValue(0, 'kept when omitted; 0 reads back 0', 0),
      },
    ],
    [
      'AWS::ApiGatewayV2::Authorizer',
      neverUnset('CreateAuthorizer refused a JWT block without it', 'JwtConfiguration.Audience'),
    ],
    [
      'AWS::ApiGatewayV2::Integration',
      {
        ...omitted(
          'RequestParameters.*',
          'RequestTemplates.*',
          'ResponseParameters.*',
          'ResponseParameters.*.*'
        ),
        ...neverUnset(
          'CreateIntegration refused a TlsConfig without it',
          'TlsConfig.ServerNameToVerify'
        ),
      },
    ],
    ['AWS::ApiGatewayV2::Route', omitted('RequestModels.*', 'RequestParameters.*')],
    [
      'AWS::ApiGatewayV2::Stage',
      {
        ...omitted(
          'RouteSettings.*',
          'RouteSettings.*.ThrottlingBurstLimit',
          'RouteSettings.*.ThrottlingRateLimit',
          'RouteSettings.*.DetailedMetricsEnabled',
          'RouteSettings.*.DataTraceEnabled',
          'RouteSettings.*.LoggingLevel',
          'StageVariables.*'
        ),
        ...recorded(
          'DefaultRouteSettings.ThrottlingBurstLimit',
          'DefaultRouteSettings.ThrottlingRateLimit',
          'DefaultRouteSettings.DetailedMetricsEnabled',
          'DefaultRouteSettings.DataTraceEnabled',
          'DefaultRouteSettings.LoggingLevel'
        ),
        ...neverUnset(
          'CreateStage refused an access log without both members',
          'AccessLogSettings.Format',
          'AccessLogSettings.DestinationArn'
        ),
      },
    ],
    [
      'AWS::AutoScaling::AutoScalingGroup',
      {
        ...recorded(
          'AvailabilityZoneDistribution.CapacityDistributionStrategy',
          'InstanceLifecyclePolicy.RetentionTriggers',
          'InstanceLifecyclePolicy.RetentionTriggers.TerminateHookAbandon',
          'MixedInstancesPolicy.InstancesDistribution',
          'MixedInstancesPolicy.InstancesDistribution.OnDemandBaseCapacity',
          'MixedInstancesPolicy.InstancesDistribution.OnDemandPercentageAboveBaseCapacity',
          'MixedInstancesPolicy.InstancesDistribution.SpotAllocationStrategy',
          'MixedInstancesPolicy.InstancesDistribution.OnDemandAllocationStrategy',
          'MixedInstancesPolicy.InstancesDistribution.SpotInstancePools',
          'LifecycleHookSpecificationList.[].HeartbeatTimeout',
          'LifecycleHookSpecificationList.[].DefaultResult',
          'MetricsCollection.[].Metrics'
        ),
        ...omitted(
          'MixedInstancesPolicy.LaunchTemplate.Overrides.[].WeightedCapacity',
          'MixedInstancesPolicy.LaunchTemplate.Overrides.[].LaunchTemplateSpecification',
          'MixedInstancesPolicy.LaunchTemplate.Overrides.[].ImageId'
        ),
        ...neverUnset(
          'cdkd refuses the block without it',
          'CapacityReservationSpecification.CapacityReservationPreference'
        ),
        ...notCompared(
          'a block declared {} was not reported once AWS held the member',
          'InstanceMaintenancePolicy.MinHealthyPercentage',
          'InstanceMaintenancePolicy.MaxHealthyPercentage'
        ),
        'CapacityReservationSpecification.CapacityReservationTarget': {
          verdict: 'reset-by-value',
          measuredOn: MEASURED,
          evidence: 'kept when omitted unless the preference changed; its lists sent as [] drop it',
          clear: (live) =>
            Object.fromEntries(
              Object.keys(live as Record<string, unknown>).map((key) => [key, []])
            ),
        },
        'CapacityReservationSpecification.CapacityReservationTarget.CapacityReservationIds':
          byValue([], 'kept when omitted; [] reads back absent'),
        'CapacityReservationSpecification.CapacityReservationTarget.CapacityReservationResourceGroupArns':
          byValue([], 'kept when omitted; [] reads back absent'),
        'MixedInstancesPolicy.LaunchTemplate.Overrides': irreversible(
          'Auto Scaling ignores an empty Overrides list. To clear it, set the group to the plain ' +
            'launch template, then set the mixed instances policy again without Overrides.',
          'UpdateAutoScalingGroup accepted [] and an omitted list and kept the overrides'
        ),
        'MixedInstancesPolicy.InstancesDistribution.SpotMaxPrice': byValue(
          '',
          'kept when omitted; "" reads back absent'
        ),
        'LifecycleHookSpecificationList.[LifecycleHookName].NotificationTargetARN': byValue(
          '',
          'kept when omitted; "" reads back absent'
        ),
        'LifecycleHookSpecificationList.[LifecycleHookName].NotificationMetadata': irreversible(
          HOOK_NEEDS_RECREATE,
          'PutLifecycleHook kept it when omitted'
        ),
        'LifecycleHookSpecificationList.[LifecycleHookName].RoleARN': irreversible(
          HOOK_NEEDS_RECREATE,
          'PutLifecycleHook kept it when omitted'
        ),
      },
    ],
    [
      'AWS::CloudFront::Distribution',
      recorded(
        'DistributionConfig.DefaultCacheBehavior.LambdaFunctionAssociations.[].IncludeBody',
        'DistributionConfig.Comment',
        'DistributionConfig.DefaultRootObject',
        'DistributionConfig.HttpVersion',
        'DistributionConfig.PriceClass',
        'DistributionConfig.Logging.IncludeCookies',
        'DistributionConfig.Logging.Prefix',
        'DistributionConfig.Origins.[].OriginPath',
        'DistributionConfig.Origins.[].ConnectionTimeout',
        'DistributionConfig.Origins.[].ConnectionAttempts'
      ),
    ],
    [
      'AWS::Cognito::UserPool',
      {
        ...recorded(
          'Policies.PasswordPolicy.MinimumLength',
          'Policies.SignInPolicy',
          'Policies.SignInPolicy.AllowedFirstAuthFactors',
          'SmsConfiguration.SnsRegion'
        ),
        ...omitted('SmsConfiguration.ExternalId'),
      },
    ],
    [
      'AWS::DLM::LifecyclePolicy',
      {
        ...recorded(
          'PolicyDetails.Schedules.[].CrossRegionCopyRules.[].CopyTags',
          'PolicyDetails.Schedules.[].CrossRegionCopyRules.[].RetainRule'
        ),
        ...omitted(
          'PolicyDetails.Schedules.[].CrossRegionCopyRules.[].DeprecateRule',
          'PolicyDetails.Schedules.[].CrossRegionCopyRules.[].CmkArn',
          'PolicyDetails.Schedules.[].CopyTags'
        ),
      },
    ],
    [
      'AWS::DynamoDB::Table',
      {
        ...recorded(
          'ContributorInsightsSpecification.Mode',
          'PointInTimeRecoverySpecification.RecoveryPeriodInDays',
          'SSESpecification.KMSMasterKeyId'
        ),
        ...omitted(
          'OnDemandThroughput.MaxWriteRequestUnits',
          'OnDemandThroughput.MaxReadRequestUnits',
          'GlobalSecondaryIndexes.[].OnDemandThroughput.MaxWriteRequestUnits',
          'GlobalSecondaryIndexes.[].OnDemandThroughput.MaxReadRequestUnits'
        ),
        ...notCompared(
          'drift reports it only where the template declares it',
          'WarmThroughput.WriteUnitsPerSecond',
          'WarmThroughput.ReadUnitsPerSecond',
          'GlobalSecondaryIndexes.[].WarmThroughput.WriteUnitsPerSecond',
          'GlobalSecondaryIndexes.[].WarmThroughput.ReadUnitsPerSecond',
          'GlobalSecondaryIndexes.[].ContributorInsightsSpecification.Mode'
        ),
        'KinesisStreamSpecification.ApproximateCreationDateTimePrecision': KINESIS_PRECISION,
      },
    ],
    [
      'AWS::DynamoDB::GlobalTable',
      {
        ...recorded(
          'Replicas.[].PointInTimeRecoverySpecification.RecoveryPeriodInDays',
          'Replicas.[].SSESpecification.KMSMasterKeyId'
        ),
        'Replicas.[Region].ResourcePolicy': NO_REPLICA_POLICY,
        'Replicas.[Region].ReplicaStreamSpecification': NO_REPLICA_POLICY,
        ...omitted(
          'WriteOnDemandThroughputSettings.MaxWriteRequestUnits',
          'GlobalSecondaryIndexes.[].WriteOnDemandThroughputSettings.MaxWriteRequestUnits',
          'Replicas.[].ReadOnDemandThroughputSettings.MaxReadRequestUnits',
          'Replicas.[].GlobalSecondaryIndexes.[].ReadOnDemandThroughputSettings.MaxReadRequestUnits',
          'SSESpecification.SSEType',
          ...GLOBAL_TABLE_SCALING.flatMap((settings) =>
            ['DisableScaleIn', 'ScaleInCooldown', 'ScaleOutCooldown'].map(
              (member) => `${settings}.TargetTrackingScalingPolicyConfiguration.${member}`
            )
          )
        ),
        ...notCompared(
          'drift reports it only where the template declares it',
          'WarmThroughput.WriteUnitsPerSecond',
          'WarmThroughput.ReadUnitsPerSecond',
          'GlobalSecondaryIndexes.[].WarmThroughput.WriteUnitsPerSecond',
          'GlobalSecondaryIndexes.[].WarmThroughput.ReadUnitsPerSecond',
          'Replicas.[].ContributorInsightsSpecification.Mode',
          'Replicas.[].GlobalSecondaryIndexes.[].ContributorInsightsSpecification.Mode'
        ),
        ...notCompared(
          'AWS stores no such setting',
          ...GLOBAL_TABLE_SCALING.map((settings) => `${settings}.SeedCapacity`)
        ),
        'Replicas.[Region].KinesisStreamSpecification.ApproximateCreationDateTimePrecision':
          KINESIS_PRECISION,
      },
    ],
    [
      'AWS::EC2::Instance',
      recorded(
        'CreditSpecification.CPUCredits',
        'MetadataOptions.HttpTokens',
        'MetadataOptions.HttpEndpoint',
        'MetadataOptions.HttpPutResponseHopLimit',
        'MetadataOptions.HttpProtocolIpv6',
        'MetadataOptions.InstanceMetadataTags'
      ),
    ],
    [
      'AWS::EC2::Subnet',
      recorded(
        'PrivateDnsNameOptionsOnLaunch.HostnameType',
        'PrivateDnsNameOptionsOnLaunch.EnableResourceNameDnsARecord',
        'PrivateDnsNameOptionsOnLaunch.EnableResourceNameDnsAAAARecord'
      ),
    ],
    [
      'AWS::ECS::Service',
      {
        ...recorded(
          'DeploymentConfiguration.MaximumPercent',
          'DeploymentConfiguration.MinimumHealthyPercent',
          'DeploymentConfiguration.DeploymentCircuitBreaker',
          'DeploymentConfiguration.Strategy',
          'DeploymentConfiguration.BakeTimeInMinutes',
          'NetworkConfiguration.AwsvpcConfiguration.AssignPublicIp',
          'NetworkConfiguration.AwsvpcConfiguration.SecurityGroups'
        ),
        'DeploymentConfiguration.Alarms': byValue(
          { AlarmNames: [], Enable: false, Rollback: false },
          'kept when omitted; the empty block reads back as itself',
          { AlarmNames: [], Enable: false, Rollback: false }
        ),
        'DeploymentConfiguration.LifecycleHooks': byValue(
          [],
          'kept when omitted; the empty list reads back as itself',
          []
        ),
      },
    ],
    [
      'AWS::ElasticLoadBalancingV2::Listener',
      {
        ...recorded(
          'MutualAuthentication.IgnoreClientCertificateExpiry',
          'MutualAuthentication.AdvertiseTrustStoreCaNames'
        ),
        ...neverUnset('it is the only member', 'Certificates.[].CertificateArn'),
      },
    ],
    ['AWS::ElasticLoadBalancingV2::TargetGroup', recorded('Matcher.HttpCode', 'Matcher.GrpcCode')],
    [
      'AWS::IAM::User',
      notCompared('the read does not report a change of it', 'LoginProfile.PasswordResetRequired'),
    ],
    [
      'AWS::EMR::InstanceFleetConfig',
      recorded(
        'ResizeSpecifications.SpotResizeSpecification.TimeoutDurationMinutes',
        'ResizeSpecifications.OnDemandResizeSpecification.TimeoutDurationMinutes'
      ),
    ],
    [
      'AWS::FSx::FileSystem',
      {
        ...recorded(
          'LustreConfiguration.DataCompressionType',
          'LustreConfiguration.AutoImportPolicy',
          'LustreConfiguration.WeeklyMaintenanceStartTime',
          'LustreConfiguration.LogConfiguration.Destination',
          'OpenZFSConfiguration.CopyTagsToBackups',
          'OpenZFSConfiguration.CopyTagsToVolumes',
          'OpenZFSConfiguration.WeeklyMaintenanceStartTime'
        ),
        'LustreConfiguration.AutomaticBackupRetentionDays': irreversible(
          FSX_BACKUPS_ON,
          'kept when omitted; 0 cleared it and the daily start time'
        ),
        'LustreConfiguration.DailyAutomaticBackupStartTime': irreversible(
          FSX_BACKUPS_ON,
          'kept when omitted; a retention of 0 cleared it'
        ),
      },
    ],
    [
      'AWS::RDS::DBCluster',
      notCompared(
        'drift reports it only where the template declares it',
        'ServerlessV2ScalingConfiguration.SecondsUntilAutoPause'
      ),
    ],
    [
      'AWS::RDS::DBInstance',
      {
        ...neverUnset(
          'CreateDBInstance refused the volume without it',
          'AdditionalStorageVolumes.[].StorageType'
        ),
        ...recorded(
          'AdditionalStorageVolumes.[].Iops',
          'AdditionalStorageVolumes.[].StorageThroughput'
        ),
        'AdditionalStorageVolumes.[VolumeName].MaxAllocatedStorage': {
          verdict: 'reset-by-value',
          measuredOn: MEASURED,
          evidence: 'kept when omitted, 0 refused; the size of the volume reads back as absent',
          clear: (_live, _declared, volume) => volume['AllocatedStorage'],
        },
        'MasterUserSecret.KmsKeyId': irreversible(
          'RDS changes the KMS key of a managed master password only by turning the managed ' +
            'password off and on again, which creates a new secret. Run the two calls yourself ' +
            'to change it.',
          `ModifyDBInstance: "You can't change an existing master user secret KMS key."`,
          { refusesChange: true }
        ),
      },
    ],
    [
      'AWS::RDS::DBProxy',
      {
        ...recorded('Auth.[].IAMAuth', 'Auth.[].ClientPasswordAuthType'),
        'Auth.[SecretArn].Description': irreversible(
          'RDS drops it only by pointing the proxy at another secret and back, and connections ' +
            'fail in between. Declare a Description in the template to set it.',
          'ModifyDBProxy kept it when omitted and refused ""; a swap of the secret cleared it'
        ),
      },
    ],
    [
      'AWS::GameLift::GameServerGroup',
      notCompared(
        'the read returns neither block',
        'AutoScalingPolicy.EstimatedInstanceWarmup',
        'LaunchTemplate.Version'
      ),
    ],
    [
      'AWS::Glue::Crawler',
      {
        ...recorded(
          'RecrawlPolicy.RecrawlBehavior',
          'SchemaChangePolicy.DeleteBehavior',
          'SchemaChangePolicy.UpdateBehavior',
          'LakeFormationConfiguration.AccountId'
        ),
        'Schedule.ScheduleExpression': {
          verdict: 'reset-by-value',
          measuredOn: MEASURED,
          evidence: 'kept when omitted; "" reads back absent',
          clear: () => '',
          intoEmptyBlock: true,
        },
      },
    ],
    [
      'AWS::Glue::Job',
      recorded(
        'Command.PythonVersion',
        'ExecutionProperty.MaxConcurrentRuns',
        'NotificationProperty.NotifyDelayAfter'
      ),
    ],
    [
      'AWS::KinesisFirehose::DeliveryStream',
      {
        ...recorded(
          'ExtendedS3DestinationConfiguration.BufferingHints.IntervalInSeconds',
          'ExtendedS3DestinationConfiguration.BufferingHints.SizeInMBs',
          'ExtendedS3DestinationConfiguration.CompressionFormat',
          'ExtendedS3DestinationConfiguration.EncryptionConfiguration',
          'ExtendedS3DestinationConfiguration.ProcessingConfiguration.Processors',
          'ExtendedS3DestinationConfiguration.ProcessingConfiguration.Enabled',
          'HttpEndpointDestinationConfiguration.RequestConfiguration.CommonAttributes',
          'HttpEndpointDestinationConfiguration.RequestConfiguration.ContentEncoding',
          'HttpEndpointDestinationConfiguration.RetryOptions.DurationInSeconds',
          'HttpEndpointDestinationConfiguration.BufferingHints.IntervalInSeconds',
          'HttpEndpointDestinationConfiguration.BufferingHints.SizeInMBs',
          'HttpEndpointDestinationConfiguration.S3Configuration.CompressionFormat',
          'HttpEndpointDestinationConfiguration.S3Configuration.BufferingHints.SizeInMBs',
          'SplunkDestinationConfiguration.HECAcknowledgmentTimeoutInSeconds',
          'SplunkDestinationConfiguration.RetryOptions.DurationInSeconds',
          'SplunkDestinationConfiguration.BufferingHints.IntervalInSeconds',
          'SplunkDestinationConfiguration.BufferingHints.SizeInMBs',
          'AmazonopensearchserviceDestinationConfiguration.IndexRotationPeriod',
          'AmazonopensearchserviceDestinationConfiguration.RetryOptions.DurationInSeconds',
          'AmazonopensearchserviceDestinationConfiguration.BufferingHints.IntervalInSeconds',
          'AmazonopensearchserviceDestinationConfiguration.BufferingHints.SizeInMBs'
        ),
        ...neverUnset(
          'CreateDeliveryStream refused the block without it',
          `${SERDE}.SchemaConfiguration.RoleARN`
        ),
        ...omitted(
          `${SERDE}.InputFormatConfiguration.Deserializer.OpenXJsonSerDe.CaseInsensitive`,
          `${SERDE}.InputFormatConfiguration.Deserializer.OpenXJsonSerDe.ColumnToJsonKeyMappings`,
          `${SERDE}.InputFormatConfiguration.Deserializer.HiveJsonSerDe.TimestampFormats`,
          `${SERDE}.OutputFormatConfiguration.Serializer.ParquetSerDe.Compression`,
          `${SERDE}.OutputFormatConfiguration.Serializer.ParquetSerDe.BlockSizeBytes`,
          `${SERDE}.OutputFormatConfiguration.Serializer.ParquetSerDe.EnableDictionaryCompression`,
          `${SERDE}.OutputFormatConfiguration.Serializer.OrcSerDe.Compression`
        ),
        [`${SERDE}.InputFormatConfiguration`]: emptySerDe('Deserializer'),
        [`${SERDE}.OutputFormatConfiguration`]: emptySerDe('Serializer'),
        [`${SERDE}.SchemaConfiguration.VersionId`]: byValue(
          'LATEST',
          'kept when omitted, "" refused; LATEST, the default, reads back as sent',
          'LATEST'
        ),
        [`${SERDE}.SchemaConfiguration.Region`]: irreversible(
          SCHEMA_DEFAULT('Region', "the stream's own Region"),
          'kept when omitted, "" refused'
        ),
        [`${SERDE}.SchemaConfiguration.CatalogId`]: irreversible(
          SCHEMA_DEFAULT('CatalogId', 'your own account id'),
          'kept when omitted, "" refused'
        ),
        'ExtendedS3DestinationConfiguration.DynamicPartitioningConfiguration.RetryOptions': byValue(
          { DurationInSeconds: 300 },
          'kept when omitted; the default reads back as sent',
          { DurationInSeconds: 300 }
        ),
        'ExtendedS3DestinationConfiguration.S3BackupMode': firehoseBackupMode('Enabled'),
        'ExtendedS3DestinationConfiguration.S3BackupConfiguration': irreversible(
          FIREHOSE_BACKUP_STAYS_ON,
          'it stays with the backup mode AWS refuses to turn off',
          { sendsLive: true }
        ),
        'HttpEndpointDestinationConfiguration.S3BackupMode': firehoseBackupMode('AllData'),
        'SplunkDestinationConfiguration.S3BackupMode': firehoseBackupMode('AllEvents'),
        'HttpEndpointDestinationConfiguration.EndpointConfiguration.Name': irreversible(
          FIREHOSE_KEEPS('EndpointConfiguration.Name'),
          'kept when omitted, "" refused'
        ),
        'RedshiftDestinationConfiguration.CopyCommand.CopyOptions': byValue(
          '',
          'kept when omitted; "" reads back as sent',
          ''
        ),
        'RedshiftDestinationConfiguration.CopyCommand.DataTableColumns': byValue(
          '',
          'kept when omitted; "" reads back as sent',
          ''
        ),
        'HttpEndpointDestinationConfiguration.SecretsManagerConfiguration': {
          verdict: 'reset-by-value',
          measuredOn: MEASURED,
          evidence: 'kept when omitted, {} refused; Enabled false keeps the ARNs and stops the use',
          clear: () => ({ Enabled: false }),
          readsBackCleared: (live) =>
            (live as { Enabled?: unknown } | undefined)?.Enabled === false,
        },
      },
    ],
    [
      'AWS::Lambda::EventSourceMapping',
      {
        ...recorded(
          'ProvisionedPollerConfig.MaximumPollers',
          'ProvisionedPollerConfig.MinimumPollers'
        ),
        ...omitted('DestinationConfig.OnFailure.Destination'),
      },
    ],
    [
      'AWS::LakeFormation::DataLakeSettings',
      neverUnset(
        'the schema requires the member, and cdkd refuses an entry without it before any call; Lake Formation refuses one without its principal',
        'Admins.[].DataLakePrincipalIdentifier',
        'ReadOnlyAdmins.[].DataLakePrincipalIdentifier',
        'ExternalDataFilteringAllowList.[].DataLakePrincipalIdentifier',
        'CreateDatabaseDefaultPermissions.[].Permissions',
        'CreateDatabaseDefaultPermissions.[].Principal',
        'CreateDatabaseDefaultPermissions.[].Principal.DataLakePrincipalIdentifier',
        'CreateTableDefaultPermissions.[].Permissions',
        'CreateTableDefaultPermissions.[].Principal',
        'CreateTableDefaultPermissions.[].Principal.DataLakePrincipalIdentifier'
      ),
    ],
    [
      'AWS::Lambda::Function',
      {
        ...recorded(
          'TracingConfig.Mode',
          'EphemeralStorage.Size',
          'LoggingConfig.ApplicationLogLevel',
          'LoggingConfig.SystemLogLevel',
          'LoggingConfig.LogGroup',
          'FunctionScalingConfig.MinExecutionEnvironments',
          'VpcConfig.Ipv6AllowedForDualStack'
        ),
        ...omitted(
          'Environment.Variables',
          'Environment.Variables.*',
          'FunctionScalingConfig.MaxExecutionEnvironments'
        ),
        ...notCompared(
          'a block declared {} was not reported once AWS held the member',
          'DeadLetterConfig.TargetArn'
        ),
      },
    ],
    [
      'AWS::Pipes::Pipe',
      {
        'LogConfiguration.IncludeExecutionData': byValue(
          [],
          'kept when omitted; [] reads back absent'
        ),
      },
    ],
    [
      'AWS::S3Tables::Table',
      recorded(
        'Compaction.TargetFileSizeMB',
        'SnapshotManagement.MaxSnapshotAgeHours',
        'SnapshotManagement.MinSnapshotsToKeep'
      ),
    ],
    [
      'AWS::S3Tables::TableBucket',
      recorded(
        'StorageClassConfiguration.StorageClass',
        'UnreferencedFileRemoval.UnreferencedDays',
        'UnreferencedFileRemoval.NoncurrentDays'
      ),
    ],
  ]),
};

/** cfn-verdict: cc-top-level-removal-refusals-batch-11 (dated in scripts/cfn-verdicts.ts) */
import { refused16 } from './cc-top-level-removals-batch-16.js';
import { KEPT_15, RESET_15 } from './cc-top-level-removals-batch-15.js';
import { KEPT_CMK_UNLESS_CUSTOM, keptWithReadOnly8874 } from './cc-lifted-removal-rows.js';
import { KEPT_14, RESET_14 } from './cc-top-level-removals-batch-14.js';
import { KEPT_13, RESET_13, refusedViaCc13 } from './cc-top-level-removals-batch-13.js';
import type { CcRemovalMeasurement } from './cc-top-level-removals.js';

const BATCH_11 = { measuredOn: '2026-12-20', evidence: '#8040' } as const;
export const RESET_11: CcRemovalMeasurement = { ...BATCH_11, verdict: 'reset' };
export const KEPT_11: CcRemovalMeasurement = { ...BATCH_11, verdict: 'kept-cfn-parity' };

type Condition = Pick<
  CcRemovalMeasurement,
  'onlyWhileDeclared' | 'onlyWhileUndeclared' | 'onlyWhileSetUnchanged'
>;

export function refused11(
  cause: string,
  nextStep: string,
  when: Condition = {}
): CcRemovalMeasurement {
  return { ...BATCH_11, verdict: 'refuse-cfn-fails', cause, nextStep, ...when };
}

export function refusedViaCc11(
  cause: string,
  nextStep: string,
  when: Condition = {}
): CcRemovalMeasurement {
  return { ...refused11(cause, nextStep, when), onlyViaCloudControl: true };
}

export function omitted11(
  reason: string,
  onlyWhileUndeclared?: readonly string[]
): CcRemovalMeasurement {
  return {
    ...BATCH_11,
    verdict: 'kept-cfn-parity',
    omitRemoval: reason,
    ...(onlyWhileUndeclared ? { onlyWhileUndeclared } : {}),
  };
}

export const MASTER_USER_SECRET_11 = omitted11(
  "Cloud Control's remove drops the read-only MasterUserSecret.SecretArn AWS holds and fails; CloudFormation keeps the secret and its key"
);

const ROUTING_POLICIES = [
  'AZAffinity',
  'CidrRoutingConfig',
  'Failover',
  'GeoLocation',
  'MultiValueAnswer',
  'Region',
  'Weight',
];
export function recordSetRouting11(property: string): CcRemovalMeasurement {
  return refusedViaCc11(
    'Route 53 needs a routing policy on a record with a SetIdentifier',
    `remove SetIdentifier as well, or keep ${property}`,
    {
      onlyWhileDeclared: ['SetIdentifier'],
      onlyWhileUndeclared: ROUTING_POLICIES.filter((other) => other !== property),
    }
  );
}

export const CC_TOP_LEVEL_REMOVALS_BATCH_11: ReadonlyArray<
  readonly [string, Readonly<Record<string, CcRemovalMeasurement>>]
> = [
  [
    'AWS::AutoScaling::AutoScalingGroup',
    {
      AvailabilityZoneIds: KEPT_14,
      AvailabilityZones: KEPT_14,
      NotificationConfiguration: RESET_14,
      ServiceLinkedRoleARN: KEPT_14,
      AvailabilityZoneDistribution: RESET_11,
      AvailabilityZoneImpairmentPolicy: RESET_11,
      CapacityRebalance: KEPT_11,
      CapacityReservationSpecification: RESET_11,
      Cooldown: KEPT_11,
      DefaultInstanceWarmup: KEPT_11,
      DeletionProtection: KEPT_11,
      DesiredCapacity: KEPT_11,
      DesiredCapacityType: KEPT_11,
      HealthCheckGracePeriod: KEPT_11,
      HealthCheckType: KEPT_11,
      InstanceLifecyclePolicy: KEPT_11,
      InstanceMaintenancePolicy: RESET_11,
      LaunchTemplate: KEPT_11,
      LifecycleHookSpecificationList: RESET_11,
      LoadBalancerNames: RESET_11,
      MaxInstanceLifetime: RESET_11,
      MetricsCollection: RESET_11,
      MixedInstancesPolicy: KEPT_11,
      NewInstancesProtectedFromScaleIn: KEPT_11,
      NotificationConfigurations: RESET_11,
      PlacementGroup: RESET_11,
      Tags: RESET_11,
      TargetGroupARNs: RESET_11,
      TerminationPolicies: KEPT_11,
      TrafficSources: RESET_11,
      VPCZoneIdentifier: KEPT_11,
    },
  ],
  [
    'AWS::CloudTrail::Trail',
    {
      AggregationConfigurations: RESET_14,
      AdvancedEventSelectors: RESET_11,
      CloudWatchLogsLogGroupArn: refusedViaCc11(
        'CloudTrail needs a log group and a role ARN together ("You must specify a log group and a role ARN")',
        'remove CloudWatchLogsRoleArn as well, or keep CloudWatchLogsLogGroupArn',
        { onlyWhileDeclared: ['CloudWatchLogsRoleArn'] }
      ),
      CloudWatchLogsRoleArn: refusedViaCc11(
        'CloudTrail needs a log group and a role ARN together ("You must specify a log group and a role ARN")',
        'remove CloudWatchLogsLogGroupArn as well, or keep CloudWatchLogsRoleArn',
        { onlyWhileDeclared: ['CloudWatchLogsLogGroupArn'] }
      ),
      EnableLogFileValidation: RESET_11,
      EventSelectors: RESET_11,
      IncludeGlobalServiceEvents: RESET_15,
      InsightSelectors: RESET_11,
      IsMultiRegionTrail: RESET_11,
      KMSKeyId: RESET_11,
      RecursiveLogging: KEPT_11,
      S3KeyPrefix: RESET_11,
      SnsTopicName: RESET_11,
      Tags: RESET_11,
    },
  ],
  ['AWS::CloudWatch::AccessProfile', { Description: KEPT_11, Tags: RESET_11 }],
  ['AWS::CloudWatch::Domain', { Tags: RESET_11 }],
  ['AWS::Config::AggregationAuthorization', { Tags: RESET_11 }],
  [
    'AWS::Config::ConfigurationAggregator',
    {
      AccountAggregationSources: refused11(
        'AWS Config needs an account or organization source on an aggregator',
        'keep AccountAggregationSources, or declare OrganizationAggregationSource in the same deploy',
        { onlyWhileUndeclared: ['OrganizationAggregationSource'] }
      ),
      Tags: RESET_11,
    },
  ],
  ['AWS::DataSync::Agent', { AgentName: KEPT_11, Tags: RESET_11 }],
  [
    'AWS::DataSync::LocationAzureBlob',
    {
      CmkSecretConfig: KEPT_CMK_UNLESS_CUSTOM,
      AzureBlobType: KEPT_13,
      CustomSecretConfig: KEPT_13,
      AgentArns: KEPT_11,
      AzureAccessTier: KEPT_11,
      FederatedIdentity: KEPT_11,
      Tags: RESET_11,
    },
  ],
  [
    'AWS::DataSync::LocationFSxWindows',
    {
      CustomSecretConfig: KEPT_15,
      Domain: KEPT_15,
      Tags: RESET_15,
      CmkSecretConfig: KEPT_CMK_UNLESS_CUSTOM,
    },
  ],
  [
    'AWS::DataSync::LocationHDFS',
    {
      CmkSecretConfig: keptWithReadOnly8874('CmkSecretConfig.SecretArn'),
      CustomSecretConfig: KEPT_13,
      QopConfiguration: KEPT_13,
      BlockSize: KEPT_11,
      KerberosPrincipal: KEPT_11,
      KmsKeyProviderUri: KEPT_11,
      ReplicationFactor: KEPT_11,
      SimpleUser: KEPT_11,
      Tags: RESET_11,
    },
  ],
  ['AWS::DataSync::LocationNFS', { MountOptions: KEPT_11, Tags: RESET_11 }],
  [
    'AWS::DataSync::LocationObjectStorage',
    {
      CmkSecretConfig: KEPT_CMK_UNLESS_CUSTOM,
      CustomSecretConfig: KEPT_13,
      ServerCertificate: KEPT_13,
      AccessKey: KEPT_11,
      AgentArns: KEPT_11,
      FederatedIdentity: KEPT_11,
      ServerPort: KEPT_11,
      ServerProtocol: KEPT_11,
      Subdirectory: omitted11(
        'cdkd refused the removal of the write-only Subdirectory, while CloudFormation completes it and AWS keeps the subdirectory in the location URI'
      ),
      Tags: RESET_11,
    },
  ],
  ['AWS::DataSync::LocationS3', { S3StorageClass: KEPT_11, Tags: RESET_11 }],
  [
    'AWS::DataSync::LocationSMB',
    {
      CmkSecretConfig: keptWithReadOnly8874('CmkSecretConfig.SecretArn'),
      CustomSecretConfig: KEPT_13,
      AuthenticationType: KEPT_11,
      DnsIpAddresses: KEPT_11,
      Domain: KEPT_11,
      KerberosPrincipal: KEPT_11,
      MountOptions: KEPT_11,
      Tags: RESET_11,
      User: KEPT_11,
    },
  ],
  [
    'AWS::DataSync::Task',
    {
      CloudWatchLogGroupArn: KEPT_14,
      Excludes: RESET_11,
      Includes: RESET_11,
      ManifestConfig: KEPT_11,
      Name: KEPT_11,
      Options: KEPT_11,
      Schedule: RESET_11,
      Tags: RESET_11,
      TaskReportConfig: KEPT_11,
    },
  ],
  [
    'AWS::EC2::CapacityReservation',
    {
      EndDate: omitted11(
        'Cloud Control sends an EndDateType-only modification that EC2 rejects ("The following parameter is missing: EndDate"); CloudFormation completes and AWS keeps the end date',
        ['EndDateType']
      ),
      EndDateType: KEPT_11,
      InstanceMatchCriteria: KEPT_11,
      TagSpecifications: RESET_11,
    },
  ],
  [
    'AWS::EC2::CapacityReservationFleet',
    { TagSpecifications: RESET_11, TotalTargetCapacity: KEPT_11 },
  ],
  [
    'AWS::EC2::FcaPolicy',
    {
      Description: refused11(
        'EC2 needs at least one of NatFcaPolicyDocument, InstanceFcaPolicyDocument, PcxFcaPolicyDocument, ShowBackEnabled or Description, and Cloud Control reports success while the policy keeps the value',
        'keep Description, or keep another of those properties',
        {
          onlyWhileUndeclared: [
            'InstanceFcaPolicyDocument',
            'NatFcaPolicyDocument',
            'PcxFcaPolicyDocument',
            'ShowBackEnabled',
          ],
        }
      ),
      InstanceFcaPolicyDocument: refused11(
        'EC2 needs at least one of NatFcaPolicyDocument, InstanceFcaPolicyDocument, PcxFcaPolicyDocument, ShowBackEnabled or Description, and Cloud Control reports success while the policy keeps the value',
        'keep InstanceFcaPolicyDocument, or keep another of those properties',
        {
          onlyWhileUndeclared: [
            'Description',
            'NatFcaPolicyDocument',
            'PcxFcaPolicyDocument',
            'ShowBackEnabled',
          ],
        }
      ),
      NatFcaPolicyDocument: refused11(
        'EC2 needs at least one of NatFcaPolicyDocument, InstanceFcaPolicyDocument, PcxFcaPolicyDocument, ShowBackEnabled or Description, and Cloud Control reports success while the policy keeps the value',
        'keep NatFcaPolicyDocument, or keep another of those properties',
        {
          onlyWhileUndeclared: [
            'Description',
            'InstanceFcaPolicyDocument',
            'PcxFcaPolicyDocument',
            'ShowBackEnabled',
          ],
        }
      ),
      PcxFcaPolicyDocument: refused11(
        'EC2 needs at least one of NatFcaPolicyDocument, InstanceFcaPolicyDocument, PcxFcaPolicyDocument, ShowBackEnabled or Description, and Cloud Control reports success while the policy keeps the value',
        'keep PcxFcaPolicyDocument, or keep another of those properties',
        {
          onlyWhileUndeclared: [
            'Description',
            'InstanceFcaPolicyDocument',
            'NatFcaPolicyDocument',
            'ShowBackEnabled',
          ],
        }
      ),
      ShowBackEnabled: KEPT_11,
      Tags: RESET_11,
    },
  ],
  [
    'AWS::EC2::GatewayRouteTableAssociation',
    {
      RouteTableId: refused11(
        'RouteTableId is a required property, so CloudFormation and Cloud Control both reject the update',
        'keep RouteTableId in the template'
      ),
    },
  ],
  [
    'AWS::EC2::IPAM',
    {
      Description: RESET_11,
      EnablePrivateGua: RESET_11,
      MeteredAccount: RESET_11,
      OperatingRegions: RESET_11,
      Tags: RESET_11,
      Tier: KEPT_11,
    },
  ],
  [
    'AWS::EC2::IPAMPool',
    {
      AllocationDefaultNetmaskLength: RESET_11,
      AllocationMaxNetmaskLength: RESET_11,
      AllocationMinNetmaskLength: RESET_11,
      AllocationResourceTags: RESET_11,
      AutoImport: KEPT_11,
      Description: KEPT_11,
      ProvisionedCidrs: RESET_11,
      Tags: RESET_11,
    },
  ],
  ['AWS::EC2::IPAMPrefixListResolver', { Description: RESET_11, Rules: KEPT_11, Tags: RESET_11 }],
  ['AWS::EC2::IPAMPrefixListResolverTarget', { Tags: RESET_11 }],
  [
    'AWS::EC2::IPAMResourceDiscovery',
    { OperatingRegions: RESET_14, Description: KEPT_11, Tags: RESET_11 },
  ],
  ['AWS::EC2::IPAMResourceDiscoveryAssociation', { Tags: RESET_11 }],
  [
    'AWS::EC2::IPAMScope',
    {
      Description: refused11(
        'EC2 rejects an IPAM scope update with nothing to modify ("The request must contain a modification to the ipam scope")',
        'keep Description in the template',
        { onlyWhileUndeclared: ['ExternalAuthorityConfiguration'] }
      ),
      Tags: RESET_11,
    },
  ],
  ['AWS::EC2::IPv4Pool', { Tags: RESET_11 }],
  [
    'AWS::EC2::Instance',
    {
      EbsOptimized: refusedViaCc13(
        'EC2 rejects the attribute update with nothing to modify',
        'keep EbsOptimized in the template'
      ),
      InstanceType: refusedViaCc13(
        'EC2 rejects the attribute update with nothing to modify',
        'keep InstanceType in the template'
      ),
      Volumes: RESET_13,
      Affinity: refusedViaCc11(
        'EC2 keeps HostId only on an instance with host affinity',
        'remove HostId as well, or keep Affinity',
        { onlyWhileDeclared: ['HostId'] }
      ),
      CreditSpecification: KEPT_11,
      DisableApiTermination: refusedViaCc11(
        'removing DisableApiTermination sends EC2 no value ("No attributes specified")',
        'set DisableApiTermination explicitly to true or false'
      ),
      HostId: KEPT_11,
      IamInstanceProfile: RESET_11,
      InstanceInitiatedShutdownBehavior: refusedViaCc11(
        'removing InstanceInitiatedShutdownBehavior sends EC2 no value ("No attributes specified")',
        'set InstanceInitiatedShutdownBehavior explicitly to stop or terminate'
      ),
      MetadataOptions: KEPT_11,
      Monitoring: RESET_11,
      SourceDestCheck: RESET_11,
      Tags: RESET_11,
      UserData: RESET_11,
    },
  ],
  ['AWS::EC2::IpamExternalResourceVerificationToken', { Tags: RESET_11 }],
  ['AWS::EC2::NetworkInsightsAccessScope', { Tags: RESET_11 }],
  ['AWS::EC2::NetworkInsightsAccessScopeAnalysis', { Tags: RESET_11 }],
  ['AWS::EC2::NetworkInsightsAnalysis', { Tags: RESET_11 }],
  ['AWS::EC2::NetworkInsightsPath', { Tags: RESET_11 }],
  [
    'AWS::EC2::NetworkInterfaceAttachment',
    {
      EnaSrdSpecification: refused16(
        'EC2 rejects the update with nothing else to change ("No attributes specified")',
        'keep EnaSrdSpecification in the template',
        { unlessSiblingChanges: ['EnaQueueCount'] }
      ),
      DeleteOnTermination: RESET_11,
      EnaQueueCount: refused11(
        'removing EnaQueueCount sends EC2 an attachment update it rejects ("Only one attachment property can be specified")',
        'keep EnaQueueCount in the template'
      ),
    },
  ],
  [
    'AWS::EC2::RouteServer',
    { PersistRoutes: RESET_11, SnsNotificationsEnabled: KEPT_11, Tags: RESET_11 },
  ],
  ['AWS::EC2::RouteServerEndpoint', { Tags: RESET_11 }],
  ['AWS::EC2::RouteServerPeer', { Tags: RESET_11 }],
  ['AWS::EC2::SecondaryNetwork', { Tags: RESET_11 }],
  ['AWS::EC2::Snapshot', { Tags: RESET_11 }],
  [
    'AWS::EC2::TrafficMirrorSession',
    { Description: RESET_11, PacketLength: RESET_11, Tags: RESET_11, VirtualNetworkId: RESET_11 },
  ],
  ['AWS::EC2::TransitGatewayAttachment', { Options: KEPT_11, Tags: RESET_11 }],
  ['AWS::EC2::TransitGatewayAttachmentNatConfiguration', { NatSystemRouteSupport: KEPT_11 }],
  ['AWS::EC2::TransitGatewayConnect', { Tags: RESET_11 }],
  ['AWS::EC2::TransitGatewayConnectPeer', { Tags: RESET_11 }],
  ['AWS::EC2::TransitGatewayMulticastDomain', { Options: KEPT_11, Tags: RESET_11 }],
  [
    'AWS::EC2::TransitGatewayNetworkFunctionAttachment',
    {
      Tags: RESET_11,
    },
  ],
  ['AWS::EC2::TransitGatewayPeeringAttachment', { Tags: RESET_11 }],
  ['AWS::EC2::TransitGatewayPolicyTable', { Tags: RESET_11 }],
  ['AWS::EC2::VPCBlockPublicAccessExclusion', { Tags: RESET_11 }],
  [
    'AWS::EC2::VPCEncryptionControl',
    {
      Mode: refused11(
        'the VPC encryption control handler fails on a missing Mode',
        'keep Mode in the template'
      ),
      Tags: RESET_11,
    },
  ],
  [
    'AWS::EC2::VerifiedAccessEndpoint',
    {
      PolicyDocument: RESET_13,
      Description: KEPT_11,
      PolicyEnabled: KEPT_11,
      SseSpecification: KEPT_11,
      Tags: RESET_11,
    },
  ],
  [
    'AWS::EC2::VerifiedAccessGroup',
    {
      Description: KEPT_11,
      PolicyDocument: refused11(
        'Verified Access requires a policy document while the policy is enabled',
        'keep PolicyDocument, or remove PolicyEnabled as well',
        { onlyWhileSetUnchanged: 'PolicyEnabled' }
      ),
      PolicyEnabled: refused11(
        'Verified Access rejects a policy document on a group whose policy is not enabled',
        'remove PolicyDocument as well, or keep PolicyEnabled',
        { onlyWhileDeclared: ['PolicyDocument'] }
      ),
      SseSpecification: KEPT_11,
      Tags: RESET_11,
    },
  ],
  [
    'AWS::EC2::VerifiedAccessTrustProvider',
    { OidcOptions: KEPT_13, Description: KEPT_11, SseSpecification: KEPT_11, Tags: RESET_11 },
  ],
];

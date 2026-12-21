/**
 * #8040 batch 10, us-east-1. Each comparison removed one property through
 * Cloud Control (an SDK-backed type moved there with `--recreate-via-cc-api`
 * and held with `--pin-cc-api`) and through CloudFormation, and read the
 * service API before and after. Types measured in an earlier batch keep their
 * rows there and use the constants below.
 *
 * A refusal is unconditional only where no sibling can lift it. Where a
 * sibling's presence lifts it, the row is refused only in the measured shape
 * (`onlyWhileDeclared` / `onlyWhileUndeclared`, or `onlyWhileMemberDeclared`
 * for a sibling's member, #8673); where any other sibling value or the
 * removed value decides, the row stays unmeasured.
 *
 * cfn-verdict: cc-top-level-removal-refusals-batch-10 (dated in scripts/cfn-verdicts.ts)
 */
import { refusedViaCc13 } from './cc-top-level-removals-batch-13.js';
import { KEPT_11 } from './cc-top-level-removals-batch-11.js';
import type { CcRemovalMeasurement } from './cc-top-level-removals.js';

const BATCH_10 = { measuredOn: '2026-12-19', evidence: '#8040' } as const;
export const RESET_10: CcRemovalMeasurement = { ...BATCH_10, verdict: 'reset' };
export const KEPT_10: CcRemovalMeasurement = { ...BATCH_10, verdict: 'kept-cfn-parity' };

/**
 * #8672: AWS stores no value in the measured shape, and CloudFormation
 * completed the removal (#8040 batch 10). Re-measured through Cloud Control
 * with the removal sent: the update completed and AWS still held nothing.
 */
export function neverHeld8672(
  onlyWhileValue: NonNullable<CcRemovalMeasurement['onlyWhileValue']>
): CcRemovalMeasurement {
  return { measuredOn: '2026-12-20', evidence: '#8672', verdict: 'reset', onlyWhileValue };
}
const GLUE_CATALOG = neverHeld8672({ property: 'Type', values: ['GLUE'] });

type Condition = Pick<
  CcRemovalMeasurement,
  'onlyWhileDeclared' | 'onlyWhileUndeclared' | 'onlyWhileMemberDeclared'
>;

/** CloudFormation failed the removal (a Cloud Control-only type); Cloud Control failed it or reported success while AWS kept the value. */
export function refused10(
  cause: string,
  nextStep: string,
  when: Condition = {}
): CcRemovalMeasurement {
  return { ...BATCH_10, verdict: 'refuse-cfn-fails', cause, nextStep, ...when };
}

/** As {@link refused10}, on a type whose SDK provider decides its own route. */
export function refusedViaCc10(
  cause: string,
  nextStep: string,
  when: Condition = {}
): CcRemovalMeasurement {
  return { ...refused10(cause, nextStep, when), onlyViaCloudControl: true };
}

/**
 * CloudFormation completed the removal and AWS kept the value, while the
 * Cloud Control `remove` failed or cleared it (#8169): the update leaves the
 * key out of its patch. Each was re-deployed with this omission in #8040.
 */
export function omitted10(
  reason: string,
  onlyWhileUndeclared?: readonly string[]
): CcRemovalMeasurement {
  return {
    ...BATCH_10,
    verdict: 'kept-cfn-parity',
    omitRemoval: reason,
    ...(onlyWhileUndeclared ? { onlyWhileUndeclared } : {}),
  };
}

// Glue reads one job capacity back under all four keys (#8643). A lone
// `remove` left the handler re-sending the others, so the job kept its
// capacity where CloudFormation resets it to 10 DPUs (G.1X, 10 workers).
const GLUE_CAPACITY = ['AllocatedCapacity', 'MaxCapacity', 'NumberOfWorkers', 'WorkerType'];
const otherCapacityKeys = (key: string): readonly string[] =>
  GLUE_CAPACITY.filter((other) => other !== key);
function glueWorkers(property: string, other: string): CcRemovalMeasurement {
  return {
    ...refusedViaCc10(
      'Glue sets WorkerType and NumberOfWorkers together ("Please set both Worker Type and Number of Workers.")',
      `remove ${other} together with ${property}, or keep ${property}`,
      { onlyWhileDeclared: [other] }
    ),
    removeReadBack: otherCapacityKeys(property),
  };
}
export const GLUE_JOB_CAPACITY_10: Readonly<Record<string, CcRemovalMeasurement>> = {
  AllocatedCapacity: { ...RESET_10, removeReadBack: otherCapacityKeys('AllocatedCapacity') },
  MaxCapacity: { ...RESET_10, removeReadBack: otherCapacityKeys('MaxCapacity') },
  NumberOfWorkers: glueWorkers('NumberOfWorkers', 'WorkerType'),
  WorkerType: glueWorkers('WorkerType', 'NumberOfWorkers'),
};

// CloudWatch rejects an alarm left without a member its form needs. Each
// row names the siblings whose presence makes another form valid.
const SINGLE_METRIC_ALTERNATIVES = ['Metrics', 'EvaluationCriteria'];
function alarmMember(property: string, alternatives: readonly string[]): CcRemovalMeasurement {
  return refusedViaCc10(
    `CloudWatch requires ${property} for this form of alarm`,
    `keep ${property} in the template, or switch the alarm to a form that does not use it`,
    { onlyWhileUndeclared: alternatives }
  );
}
export const ALARM_10: Readonly<Record<string, CcRemovalMeasurement>> = {
  ComparisonOperator: alarmMember('ComparisonOperator', ['EvaluationCriteria']),
  EvaluationCriteria: refusedViaCc10(
    'CloudWatch requires EvaluationCriteria while EvaluationInterval is declared',
    'remove EvaluationInterval as well, or keep EvaluationCriteria',
    { onlyWhileDeclared: ['EvaluationInterval'] }
  ),
  EvaluationInterval: refusedViaCc10(
    'CloudWatch requires EvaluationInterval for an alarm on PromQL criteria',
    'keep EvaluationInterval in the template',
    { onlyWhileDeclared: ['EvaluationCriteria'] }
  ),
  EvaluationPeriods: alarmMember('EvaluationPeriods', ['EvaluationCriteria']),
  ExtendedStatistic: alarmMember('ExtendedStatistic', ['Statistic', ...SINGLE_METRIC_ALTERNATIVES]),
  MetricName: alarmMember('MetricName', SINGLE_METRIC_ALTERNATIVES),
  Metrics: alarmMember('Metrics', ['MetricName', 'EvaluationCriteria']),
  Namespace: alarmMember('Namespace', SINGLE_METRIC_ALTERNATIVES),
  Period: alarmMember('Period', SINGLE_METRIC_ALTERNATIVES),
  Statistic: alarmMember('Statistic', ['ExtendedStatistic', ...SINGLE_METRIC_ALTERNATIVES]),
  Threshold: alarmMember('Threshold', ['ThresholdMetricId', 'EvaluationCriteria']),
};

// A VTL function needs its version and both templates (each also in an S3
// location); a JavaScript one needs its code.
const VTL_FUNCTION_NEXT = 'keep it, or switch the function to a JavaScript Runtime and Code';
export const APPSYNC_FUNCTION_10: Readonly<Record<string, CcRemovalMeasurement>> = {
  Code: refused10(
    'AppSync requires Code for the declared Runtime',
    'keep Code, or CodeS3Location',
    {
      onlyWhileDeclared: ['Runtime'],
      onlyWhileUndeclared: ['CodeS3Location'],
    }
  ),
  FunctionVersion: refused10(
    'AppSync requires FunctionVersion for a VTL function',
    VTL_FUNCTION_NEXT,
    {
      onlyWhileUndeclared: ['Runtime'],
    }
  ),
  RequestMappingTemplate: refused10(
    'AppSync requires a request mapping template for a VTL function',
    VTL_FUNCTION_NEXT,
    { onlyWhileUndeclared: ['Runtime', 'RequestMappingTemplateS3Location'] }
  ),
  ResponseMappingTemplate: refused10(
    'AppSync requires a response mapping template for a VTL function',
    VTL_FUNCTION_NEXT,
    { onlyWhileUndeclared: ['Runtime', 'ResponseMappingTemplateS3Location'] }
  ),
  Runtime: refused10(
    'without a Runtime AppSync reads the function as VTL, which needs FunctionVersion',
    'keep Runtime, or declare FunctionVersion and mapping templates',
    { onlyWhileUndeclared: ['FunctionVersion'] }
  ),
};
export const APPSYNC_RESOLVER_10: Readonly<Record<string, CcRemovalMeasurement>> = {
  Code: refusedViaCc10(
    'AppSync requires Code for the declared Runtime',
    'keep Code, or CodeS3Location',
    {
      onlyWhileDeclared: ['Runtime'],
      onlyWhileUndeclared: ['CodeS3Location'],
    }
  ),
  Kind: refusedViaCc10(
    'without Kind the resolver becomes a UNIT resolver, which needs a DataSourceName',
    'keep Kind: PIPELINE, or declare DataSourceName',
    { onlyWhileUndeclared: ['DataSourceName'] }
  ),
  Runtime: refusedViaCc10(
    'AppSync does not take Code on a resolver without a Runtime',
    'remove Code with Runtime and declare mapping templates, or keep Runtime',
    { onlyWhileDeclared: ['Code'] }
  ),
};

// Measured on a task with Targets; a task without targets may omit both. An
// empty Targets list counts as declared and is refused too (unmeasured).
function maintenanceTaskLimit(property: string): CcRemovalMeasurement {
  return refused10(
    `Systems Manager requires ${property} on a maintenance window task with targets`,
    `keep ${property} in the template`,
    { onlyWhileDeclared: ['Targets'] }
  );
}
export const MAINTENANCE_TASK_10 = {
  MaxConcurrency: maintenanceTaskLimit('MaxConcurrency'),
  MaxErrors: maintenanceTaskLimit('MaxErrors'),
} as const;

export const MANAGED_LOGIN_SETTINGS_10 = refused10(
  'Cognito requires exactly one of UseCognitoProvidedValues or Settings',
  'declare UseCognitoProvidedValues: true in the same deploy, or keep Settings',
  { onlyWhileUndeclared: ['UseCognitoProvidedValues'] }
);

// As batch 8's DefaultRouteTableAssociation: CloudFormation sends an empty
// modification, while Cloud Control reports success and AWS keeps the value.
export const TRANSIT_GATEWAY_SG_REFERENCING_10: CcRemovalMeasurement = {
  ...refused10(
    'CloudFormation sends an empty transit gateway modification that EC2 rejects, and Cloud Control reports success while the gateway keeps the setting',
    'keep SecurityGroupReferencingSupport or declare a Description',
    {
      onlyWhileUndeclared: [
        'AssociationDefaultRouteTableId',
        'AutoAcceptSharedAttachments',
        'DefaultRouteTableAssociation',
        'DefaultRouteTablePropagation',
        'Description',
        'DnsSupport',
        'EncryptionSupport',
        'PropagationDefaultRouteTableId',
        'VpnEcmpSupport',
      ],
    }
  ),
  onlyWhileSetUnchanged: 'TransitGatewayCidrBlocks',
};

// EC2 needs exactly one target on a route.
// cfn-verdict: cc-top-level-removal-refusals-batch-10
const ROUTE_TARGETS = [
  'CarrierGatewayId',
  'CoreNetworkArn',
  'EgressOnlyInternetGatewayId',
  'GatewayId',
  'InstanceId',
  'LocalGatewayId',
  'NatGatewayId',
  'NetworkInterfaceId',
  'OdbNetworkArn',
  'TransitGatewayId',
  'VpcEndpointId',
  'VpcPeeringConnectionId',
] as const;
function routeTarget(property: (typeof ROUTE_TARGETS)[number]): CcRemovalMeasurement {
  return refusedViaCc10(
    'a route needs exactly one target, and CloudFormation fails the update that leaves none',
    `keep ${property}, or declare the route's new target in the same deploy`,
    { onlyWhileUndeclared: ROUTE_TARGETS.filter((key) => key !== property) }
  );
}

function gatewayAttachment(property: string, other: string): CcRemovalMeasurement {
  return refusedViaCc10(
    'EC2 requires either InternetGatewayId or VpnGatewayId on a gateway attachment',
    `keep ${property}, or declare ${other} in the same deploy`,
    { onlyWhileUndeclared: [other] }
  );
}

// Cloud Control keeps the subnets and reports success.
// cfn-verdict: cc-top-level-removal-refusals-batch-10
function loadBalancerSubnets(property: string, other: string): CcRemovalMeasurement {
  return refusedViaCc10(
    'CloudFormation fails the update with "At least one subnet must be specified", and Cloud Control reports success while the load balancer keeps its subnets',
    `keep ${property}, or declare ${other} in the same deploy`,
    { onlyWhileUndeclared: [other] }
  );
}

function policyDocument(kind: string): CcRemovalMeasurement {
  return refused10(
    `IAM rejects an inline ${kind} policy without a document ("Policy document cannot be empty")`,
    'keep PolicyDocument in the template, or remove the policy resource'
  );
}

export const CC_TOP_LEVEL_REMOVALS_BATCH_10: ReadonlyArray<
  readonly [string, Readonly<Record<string, CcRemovalMeasurement>>]
> = [
  [
    'AWS::ApiGateway::Authorizer',
    {
      AuthType: KEPT_10,
      AuthorizerCredentials: KEPT_10,
      AuthorizerResultTtlInSeconds: KEPT_10,
      AuthorizerUri: KEPT_10,
      IdentitySource: KEPT_10,
      IdentityValidationExpression: KEPT_10,
    },
  ],
  [
    'AWS::ApiGatewayV2::Authorizer',
    { IdentityValidationExpression: KEPT_10, JwtConfiguration: KEPT_10 },
  ],
  ['AWS::ApiGatewayV2::VpcLink', { Tags: RESET_10 }],
  ['AWS::AppSync::ApiKey', { Description: KEPT_10, Expires: KEPT_10 }],
  [
    'AWS::Athena::CapacityReservation',
    { CapacityAssignmentConfiguration: RESET_10, Tags: RESET_10 },
  ],
  [
    'AWS::Athena::DataCatalog',
    {
      Description: RESET_10,
      Tags: RESET_10,
      ConnectionType: GLUE_CATALOG,
      Error: GLUE_CATALOG,
    },
  ],
  [
    'AWS::EC2::EIP',
    // The instance association is released, as under CloudFormation.
    { InstanceId: RESET_10, Tags: RESET_10 },
  ],
  ['AWS::EC2::InstanceConnectEndpoint', { Tags: RESET_10 }],
  [
    'AWS::EC2::NatGateway',
    {
      AvailabilityZoneAddresses: refusedViaCc13(
        'EC2 rejects an empty AvailabilityZoneAddresses on a regional NAT gateway',
        'keep AvailabilityZoneAddresses in the template'
      ),
      // The read model pairs each secondary allocation with its private
      // address. With the addresses undeclared too, both are removed and the
      // address is released, as under CloudFormation; a lone remove failed in
      // the handler. With them declared, CloudFormation fails too (#8660).
      // cfn-verdict: cc-top-level-removal-refusals-batch-10
      SecondaryAllocationIds: {
        ...refusedViaCc10(
          'the NAT gateway handler fails this update while SecondaryPrivateIpAddresses stays declared, under CloudFormation too ("getSecondaryAllocationIds() is null")',
          'remove SecondaryPrivateIpAddresses together with SecondaryAllocationIds, or keep SecondaryAllocationIds',
          { onlyWhileDeclared: ['SecondaryPrivateIpAddresses'] }
        ),
        evidence: '#8660',
        removeReadBack: ['SecondaryPrivateIpAddresses'],
      },
      SecondaryPrivateIpAddressCount: RESET_10,
      SecondaryPrivateIpAddresses: KEPT_10,
      Tags: RESET_10,
    },
  ],
  [
    'AWS::EC2::Route',
    Object.fromEntries(
      (
        [
          'EgressOnlyInternetGatewayId',
          'GatewayId',
          'InstanceId',
          'NatGatewayId',
          'NetworkInterfaceId',
          'TransitGatewayId',
          'VpcPeeringConnectionId',
        ] as const
      ).map((property) => [property, routeTarget(property)])
    ),
  ],
  ['AWS::EC2::TrafficMirrorTarget', { Tags: RESET_10 }],
  ['AWS::EC2::TransitGatewayRouteTable', { Tags: RESET_10 }],
  ['AWS::EC2::TransitGatewayVpcAttachment', { Options: KEPT_10, Tags: RESET_10 }],
  [
    'AWS::EC2::VPCGatewayAttachment',
    {
      InternetGatewayId: gatewayAttachment('InternetGatewayId', 'VpnGatewayId'),
      VpnGatewayId: gatewayAttachment('VpnGatewayId', 'InternetGatewayId'),
    },
  ],
  [
    'AWS::EC2::VPCPeeringConnection',
    {
      PeerVpcPeeringConnectionOptions: RESET_10,
      Tags: RESET_10,
      VpcPeeringConnectionOptions: RESET_10,
    },
  ],
  [
    'AWS::ECS::Service',
    {
      AvailabilityZoneRebalancing: KEPT_10,
      CapacityProviderStrategy: KEPT_10,
      DeploymentConfiguration: KEPT_10,
      DesiredCount: KEPT_10,
      EnableECSManagedTags: KEPT_10,
      EnableExecuteCommand: KEPT_10,
      HealthCheckGracePeriodSeconds: KEPT_10,
      LaunchType: KEPT_10,
      LoadBalancers: KEPT_10,
      NetworkConfiguration: KEPT_10,
      PlacementConstraints: KEPT_10,
      PlacementStrategies: KEPT_10,
      PlatformVersion: KEPT_10,
      PropagateTags: KEPT_10,
      ServiceRegistries: KEPT_10,
      Tags: RESET_10,
      TaskDefinition: KEPT_10,
      VpcLatticeConfigurations: RESET_10,
    },
  ],
  ['AWS::ECS::TaskDefinition', { Tags: RESET_10 }],
  ['AWS::EFS::AccessPoint', { AccessPointTags: RESET_10 }],
  [
    'AWS::EFS::FileSystem',
    {
      BackupPolicy: RESET_10,
      FileSystemPolicy: RESET_10,
      FileSystemProtection: RESET_10,
      FileSystemTags: RESET_10,
      LifecyclePolicies: RESET_10,
      ThroughputMode: KEPT_10,
    },
  ],
  [
    'AWS::ElasticLoadBalancingV2::Listener',
    {
      AlpnPolicy: KEPT_10,
      Certificates: KEPT_10,
      ListenerAttributes: KEPT_10,
      Port: KEPT_10,
      Protocol: KEPT_10,
      SslPolicy: KEPT_10,
      Tags: RESET_10,
    },
  ],
  [
    'AWS::ElasticLoadBalancingV2::LoadBalancer',
    {
      EnablePrefixForIpv6SourceNat: KEPT_10,
      EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic: KEPT_10,
      IpAddressType: RESET_10,
      LoadBalancerAttributes: KEPT_10,
      SecurityGroups: refusedViaCc10(
        'Elastic Load Balancing cannot take every security group away from a load balancer',
        'keep SecurityGroups in the template, or declare the new groups'
      ),
      SubnetMappings: loadBalancerSubnets('SubnetMappings', 'Subnets'),
      Subnets: loadBalancerSubnets('Subnets', 'SubnetMappings'),
      Tags: RESET_10,
    },
  ],
  [
    'AWS::Events::EventBusPolicy',
    {
      Statement: refused10(
        'EventBridge needs a Statement or an Action for a bus policy ("Action parameter is missing")',
        'keep Statement, or declare Action and Principal in the same deploy',
        { onlyWhileUndeclared: ['Action'] }
      ),
    },
  ],
  ['AWS::Glue::Connection', { Tags: RESET_10 }],
  [
    'AWS::Glue::Crawler',
    {
      Classifiers: KEPT_10,
      Configuration: KEPT_10,
      CrawlerSecurityConfiguration: KEPT_10,
      DatabaseName: KEPT_10,
      Description: KEPT_10,
      LakeFormationConfiguration: KEPT_10,
      RecrawlPolicy: KEPT_10,
      Schedule: KEPT_10,
      SchemaChangePolicy: KEPT_10,
      TablePrefix: KEPT_10,
      Tags: RESET_10,
    },
  ],
  [
    'AWS::Glue::Job',
    {
      Connections: RESET_10,
      DefaultArguments: RESET_10,
      Description: RESET_10,
      ExecutionClass: RESET_10,
      ExecutionProperty: RESET_10,
      ...GLUE_JOB_CAPACITY_10,
      GlueVersion: KEPT_10,
      JobMode: RESET_10,
      JobRunQueuingEnabled: RESET_10,
      LogUri: RESET_10,
      MaintenanceWindow: RESET_10,
      MaxRetries: RESET_10,
      NonOverridableArguments: RESET_10,
      NotificationProperty: RESET_10,
      SecurityConfiguration: RESET_10,
      Tags: RESET_10,
      Timeout: RESET_10,
    },
  ],
  [
    'AWS::Glue::Trigger',
    { Description: RESET_10, EventBatchingCondition: RESET_10, Tags: RESET_10 },
  ],
  ['AWS::IAM::Group', { ManagedPolicyArns: RESET_10, Path: KEPT_10, Policies: RESET_10 }],
  ['AWS::IAM::GroupPolicy', { PolicyDocument: policyDocument('group') }],
  ['AWS::IAM::ManagedPolicy', { Groups: RESET_10, Roles: RESET_10, Users: RESET_10 }],
  [
    'AWS::IAM::Role',
    {
      Description: RESET_10,
      ManagedPolicyArns: RESET_10,
      MaxSessionDuration: KEPT_10,
      // IAM reports the unset value as MaxSessionDuration's.
      MaxSigninSessionDuration: RESET_10,
      PermissionsBoundary: RESET_10,
      Policies: RESET_10,
      Tags: RESET_10,
    },
  ],
  ['AWS::IAM::RolePolicy', { PolicyDocument: policyDocument('role') }],
  [
    'AWS::IAM::User',
    {
      Groups: RESET_10,
      ManagedPolicyArns: RESET_10,
      Path: KEPT_10,
      PermissionsBoundary: RESET_10,
      Policies: RESET_10,
      Tags: RESET_10,
    },
  ],
  ['AWS::IAM::UserPolicy', { PolicyDocument: policyDocument('user') }],
  [
    'AWS::KMS::Key',
    {
      Description: RESET_10,
      EnableKeyRotation: RESET_10,
      Enabled: RESET_10,
      KeyPolicy: RESET_10,
      Tags: RESET_10,
    },
  ],
  [
    'AWS::Kinesis::Stream',
    {
      DesiredShardLevelMetrics: KEPT_10,
      MaxRecordSizeInKiB: RESET_10,
      RecordDistributionStrategy: KEPT_10,
      RetentionPeriodHours: KEPT_10,
      StreamEncryption: RESET_10,
      Tags: RESET_10,
    },
  ],
  [
    'AWS::Lambda::EventSourceMapping',
    {
      BatchSize: RESET_10,
      BisectBatchOnFunctionError: RESET_10,
      DestinationConfig: RESET_10,
      Enabled: RESET_10,
      FilterCriteria: RESET_10,
      FunctionResponseTypes: RESET_10,
      KmsKeyArn: KEPT_10,
      LoggingConfig: RESET_10,
      MaximumBatchingWindowInSeconds: RESET_10,
      MaximumRecordAgeInSeconds: RESET_10,
      MaximumRetryAttempts: RESET_10,
      MetricsConfig: RESET_10,
      ParallelizationFactor: RESET_10,
      ProvisionedPollerConfig: KEPT_10,
      ScalingConfig: RESET_10,
      SourceAccessConfigurations: KEPT_10,
      Tags: RESET_10,
      Topics: refusedViaCc10(
        'Lambda cannot change the topics of a Kafka event source mapping',
        'keep Topics in the template, or replace the mapping'
      ),
      TumblingWindowInSeconds: RESET_10,
      DocumentDBEventSourceConfig: KEPT_11,
    },
  ],
  ['AWS::Lambda::Url', { Cors: RESET_10, InvokeMode: KEPT_10 }],
  [
    'AWS::Logs::Delivery',
    {
      FieldDelimiter: KEPT_10,
      RecordFields: KEPT_10,
      S3EnableHiveCompatiblePath: KEPT_10,
      S3SuffixPath: KEPT_10,
      Tags: RESET_10,
    },
  ],
  ['AWS::Logs::DeliveryDestination', { Tags: RESET_10 }],
  [
    'AWS::Logs::DeliverySource',
    {
      LogType: refusedViaCc10(
        'CloudWatch Logs requires a log type on a delivery source',
        'keep LogType in the template'
      ),
      Tags: RESET_10,
    },
  ],
  ['AWS::S3::StorageLens', { Tags: RESET_10 }],
  [
    'AWS::SNS::Subscription',
    {
      DeliveryPolicy: RESET_10,
      FilterPolicy: RESET_10,
      // Refused alone and together with FilterPolicy.
      FilterPolicyScope: refusedViaCc10(
        'SNS rejects a null filter policy scope',
        'keep FilterPolicyScope in the template'
      ),
      RawMessageDelivery: RESET_10,
      RedrivePolicy: RESET_10,
      ReplayPolicy: RESET_10,
    },
  ],
  [
    'AWS::SecretsManager::Secret',
    { Description: KEPT_10, KmsKeyId: KEPT_10, ReplicaRegions: RESET_10, Tags: RESET_10 },
  ],
];

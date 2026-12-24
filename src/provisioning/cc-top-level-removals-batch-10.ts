/** cfn-verdict: cc-top-level-removal-refusals-batch-10 (dated in scripts/cfn-verdicts.ts) */
import { refused16, refusedViaCc16 } from './cc-top-level-removals-batch-16.js';
import { refusedViaCc15 } from './cc-top-level-removals-batch-15.js';
import {
  KEPT_14,
  RESET_14,
  refusedViaCc14,
  refusedViaCc8876,
} from './cc-top-level-removals-batch-14.js';
import { refusedViaCc13 } from './cc-top-level-removals-batch-13.js';
import { KEPT_11 } from './cc-top-level-removals-batch-11.js';
import type { CcRemovalMeasurement } from './cc-top-level-removals.js';

const BATCH_10 = { measuredOn: '2026-12-19', evidence: '#8040' } as const;
export const RESET_10: CcRemovalMeasurement = { ...BATCH_10, verdict: 'reset' };
export const KEPT_10: CcRemovalMeasurement = { ...BATCH_10, verdict: 'kept-cfn-parity' };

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

export function refused10(
  cause: string,
  nextStep: string,
  when: Condition = {}
): CcRemovalMeasurement {
  return { ...BATCH_10, verdict: 'refuse-cfn-fails', cause, nextStep, ...when };
}

export function refusedViaCc10(
  cause: string,
  nextStep: string,
  when: Condition = {}
): CcRemovalMeasurement {
  return { ...refused10(cause, nextStep, when), onlyViaCloudControl: true };
}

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

// Glue reads one job capacity back under all four keys, so a lone `remove` keeps the capacity.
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
      JwtConfiguration: refusedViaCc16(
        'API Gateway requires JwtConfiguration while Type is JWT',
        'keep JwtConfiguration, or set Type to a value other than JWT in the same deploy',
        { onlyWhileSiblingValue: { property: 'Type', values: ['JWT'] } }
      ),
      ProviderARNs: refusedViaCc16(
        'API Gateway requires ProviderARNs while Type is COGNITO_USER_POOLS',
        'keep ProviderARNs, or set Type to a value other than COGNITO_USER_POOLS in the same deploy',
        { onlyWhileSiblingValue: { property: 'Type', values: ['COGNITO_USER_POOLS'] } }
      ),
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
    { IdentitySource: RESET_14, IdentityValidationExpression: KEPT_10, JwtConfiguration: KEPT_10 },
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
      Parameters: refused16(
        'Athena requires Parameters while Type is LAMBDA or GLUE or HIVE',
        'keep Parameters in the template',
        { onlyWhileSiblingValue: { property: 'Type', values: ['LAMBDA', 'GLUE', 'HIVE'] } }
      ),
      Description: RESET_10,
      Tags: RESET_10,
      ConnectionType: GLUE_CATALOG,
      Error: GLUE_CATALOG,
    },
  ],
  ['AWS::EC2::EIP', { InstanceId: RESET_10, Tags: RESET_10 }],
  ['AWS::EC2::InstanceConnectEndpoint', { Tags: RESET_10 }],
  [
    'AWS::EC2::NatGateway',
    {
      AvailabilityZoneAddresses: refusedViaCc13(
        'EC2 rejects an empty AvailabilityZoneAddresses on a regional NAT gateway',
        'keep AvailabilityZoneAddresses in the template'
      ),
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
    {
      // cfn-verdict: cc-top-level-removal-refusals-batch-10
      CarrierGatewayId: refusedViaCc15(
        'a route needs exactly one target, and CloudFormation fails the update that leaves none',
        'keep CarrierGatewayId in the template',
        {
          onlyWhileUndeclared: [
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
          ],
        }
      ),
      // cfn-verdict: cc-top-level-removal-refusals-batch-10
      CoreNetworkArn: refusedViaCc15(
        'a route needs exactly one target, and CloudFormation fails the update that leaves none',
        'keep CoreNetworkArn in the template',
        {
          onlyWhileUndeclared: [
            'CarrierGatewayId',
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
          ],
        }
      ),
      // cfn-verdict: cc-top-level-removal-refusals-batch-10
      VpcEndpointId: refusedViaCc14(
        'a route needs exactly one target, and CloudFormation fails the update that leaves none',
        'keep VpcEndpointId in the template',
        {
          onlyWhileUndeclared: [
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
            'VpcPeeringConnectionId',
          ],
        }
      ),
      ...Object.fromEntries(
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
    },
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
      DeploymentController: KEPT_14,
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
      ProvisionedThroughputInMibps: refusedViaCc16(
        'EFS requires ProvisionedThroughputInMibps while ThroughputMode is provisioned',
        'keep ProvisionedThroughputInMibps, or set ThroughputMode to a value other than provisioned in the same deploy',
        { onlyWhileSiblingValue: { property: 'ThroughputMode', values: ['provisioned'] } }
      ),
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
      MutualAuthentication: KEPT_14,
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
      Ipv4IpamPoolId: RESET_14,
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
    {
      Predicate: refusedViaCc16(
        'Glue requires Predicate while Type is CONDITIONAL',
        'keep Predicate, or set Type to a value other than CONDITIONAL in the same deploy',
        { onlyWhileSiblingValue: { property: 'Type', values: ['CONDITIONAL'] } }
      ),
      Schedule: refusedViaCc16(
        'Glue requires Schedule while Type is SCHEDULED',
        'keep Schedule, or set Type to a value other than SCHEDULED in the same deploy',
        { onlyWhileSiblingValue: { property: 'Type', values: ['SCHEDULED'] } }
      ),
      Description: RESET_10,
      EventBatchingCondition: RESET_10,
      Tags: RESET_10,
    },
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
      // cfn-verdict: kinesis-on-demand-mode-removal
      StreamModeDetails: refusedViaCc8876(
        'an on-demand stream becomes provisioned without StreamModeDetails, and CloudFormation fails that update without a shard count ("ShardCount is expected when StreamMode=PROVISIONED")',
        'keep StreamModeDetails in the template, or declare the ShardCount the stream should have',
        {
          onlyWhileUndeclared: ['ShardCount'],
          onlyWhileRecordedMember: {
            property: 'StreamModeDetails',
            member: 'StreamMode',
            value: 'ON_DEMAND',
          },
        }
      ),
      Tags: RESET_10,
    },
  ],
  [
    'AWS::Lambda::EventSourceMapping',
    {
      Queues: refusedViaCc14(
        'Lambda cannot update Queues on an event source mapping',
        'keep Queues in the template'
      ),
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
      SubscriptionRoleArn: refusedViaCc16(
        'SNS requires SubscriptionRoleArn while Protocol is firehose',
        'keep SubscriptionRoleArn, or set Protocol to a value other than firehose in the same deploy',
        { onlyWhileSiblingValue: { property: 'Protocol', values: ['firehose'] } }
      ),
      DeliveryPolicy: RESET_10,
      FilterPolicy: RESET_10,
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
    {
      Type: KEPT_14,
      Description: KEPT_10,
      KmsKeyId: KEPT_10,
      ReplicaRegions: RESET_10,
      Tags: RESET_10,
    },
  ],
];

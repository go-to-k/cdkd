/**
 * Add a row only from a real-AWS measurement, for an update writing the key alone (full replace:
 * every input member must be read back).
 */

export type UnsetRevertVerdict =
  | {
      readonly verdict: 'reset-by-operation';
      readonly measuredOn: string;
      readonly evidence: string;
    }
  | {
      readonly verdict: 'reset-by-value';
      readonly value: unknown;
      readonly measuredOn: string;
      readonly evidence: string;
    }
  | {
      readonly verdict: 'irreversible';
      readonly reason: string;
      readonly measuredOn: string;
      readonly evidence: string;
    };

export type UnsetRevertRoute = 'cc-api' | 'sdk';

const M = { measuredOn: '2026-12-14', evidence: '#8280' } as const;
const BY_OPERATION: UnsetRevertVerdict = { ...M, verdict: 'reset-by-operation' };
const BY_OPERATION_8283: UnsetRevertVerdict = {
  measuredOn: '2026-12-14',
  evidence: '#8283',
  verdict: 'reset-by-operation',
};
const BY_EMPTY_STRING: UnsetRevertVerdict = { ...M, verdict: 'reset-by-value', value: '' };
const S3_VERSIONING: UnsetRevertVerdict = {
  ...M,
  verdict: 'irreversible',
  reason:
    'S3 cannot turn versioning off once it has been enabled; removing it leaves the bucket Suspended, not unset',
};

const EMR_CREATE_ONLY: UnsetRevertVerdict = {
  measuredOn: '2026-12-17',
  evidence: '#8448',
  verdict: 'irreversible',
  reason:
    'EMR fixes it when the cluster is created and no EMR call changes or removes it afterwards; only a replacement puts the recorded value back',
};

const M_9015 = { measuredOn: '2026-12-23', evidence: '#9015' } as const;
const SG_MAX_RULES: UnsetRevertVerdict = { ...M_9015, verdict: 'reset-by-operation' };

const BY_OPERATION_9152: UnsetRevertVerdict = {
  measuredOn: '2026-12-24',
  evidence: '#9152',
  verdict: 'reset-by-operation',
};
const BY_OPERATION_9964: UnsetRevertVerdict = {
  measuredOn: '2027-01-01',
  evidence: '#9964',
  verdict: 'reset-by-operation',
};
const M_9286 = { measuredOn: '2026-12-25', evidence: '#9286' } as const;
const M_8878 = { measuredOn: '2026-12-22', evidence: '#8878' } as const;

const DATA_LAKE_SHARED: UnsetRevertVerdict = {
  measuredOn: '2026-12-23',
  evidence: '#8998',
  verdict: 'irreversible',
  reason:
    'the data lake settings of a Region are shared, and MutationType APPEND only adds, so a value this resource does not declare may belong to another stack and stays',
};
const M_9003 = { measuredOn: '2026-12-23', evidence: '#9003' } as const;

const M_8448 = { measuredOn: '2026-12-17', evidence: '#8448' } as const;
const FIREHOSE_OPENSEARCH_SWITCH: UnsetRevertVerdict = {
  ...M_8448,
  verdict: 'irreversible',
  reason:
    'Firehose refuses a destination-type change between the Elasticsearch / Amazonopensearchservice / AmazonOpenSearchServerless family and a destination outside it (measured); a switch within the family was not measured and is refused regardless, so the destination the stream was recorded with is not put back in place',
};
const FIREHOSE_SOURCE: UnsetRevertVerdict = {
  ...M_8448,
  verdict: 'irreversible',
  reason:
    "Firehose has no call that changes a delivery stream's source, so the source the stream was recorded with cannot be put back in place",
};

const MICROVM_REBUILT_WITHOUT: UnsetRevertVerdict = {
  measuredOn: '2026-12-17',
  evidence: '#8527',
  verdict: 'reset-by-operation',
};

const ECS_SERVICE_CLEARED: UnsetRevertVerdict = {
  measuredOn: '2026-12-17',
  evidence: '#8545',
  verdict: 'reset-by-operation',
};

const ECS_UNTAGGED: UnsetRevertVerdict = {
  measuredOn: '2026-12-17',
  evidence: '#8545',
  verdict: 'reset-by-operation',
};

/**
 * The `[]` value is required for `PlacementConstraints` / `PlacementStrategies`: `updateService`
 * sends nothing for a removed one.
 */
const ECS_SERVICE_EMPTY_LIST: UnsetRevertVerdict = {
  measuredOn: '2026-12-17',
  evidence: '#8552',
  verdict: 'reset-by-value',
  value: [],
};

const S3_OBJECT_LOCK: UnsetRevertVerdict = {
  measuredOn: '2026-12-18',
  evidence: '#8568',
  verdict: 'irreversible',
  reason: 'S3 cannot turn Object Lock off once it has been enabled on a bucket',
};

export const UNSET_REVERT_VERDICTS: Readonly<
  Record<UnsetRevertRoute, ReadonlyMap<string, Readonly<Record<string, UnsetRevertVerdict>>>>
> = {
  'cc-api': new Map<string, Readonly<Record<string, UnsetRevertVerdict>>>([
    ['AWS::EC2::SecurityGroup', { MaxRules: SG_MAX_RULES }],
    ['AWS::S3::Bucket', { VersioningConfiguration: S3_VERSIONING }],
  ]),
  sdk: new Map<string, Readonly<Record<string, UnsetRevertVerdict>>>([
    [
      'AWS::S3::Bucket',
      { VersioningConfiguration: S3_VERSIONING, ObjectLockConfiguration: S3_OBJECT_LOCK },
    ],
    [
      'AWS::KinesisFirehose::DeliveryStream',
      {
        SnowflakeDestinationConfiguration: {
          verdict: 'irreversible',
          reason:
            'Firehose refuses a destination-type change to or from Snowflake, so the destination the stream was recorded with cannot be put back in place',
          measuredOn: '2026-12-17',
          evidence: '#8458',
        },
        ElasticsearchDestinationConfiguration: FIREHOSE_OPENSEARCH_SWITCH,
        AmazonopensearchserviceDestinationConfiguration: FIREHOSE_OPENSEARCH_SWITCH,
        AmazonOpenSearchServerlessDestinationConfiguration: FIREHOSE_OPENSEARCH_SWITCH,
        IcebergDestinationConfiguration: {
          verdict: 'irreversible',
          reason:
            'Firehose refuses a destination-type change to or from Iceberg, so the destination the stream was recorded with cannot be put back in place',
          ...M_8448,
        },
        KinesisStreamSourceConfiguration: FIREHOSE_SOURCE,
        MSKSourceConfiguration: FIREHOSE_SOURCE,
      },
    ],
    [
      'AWS::EMR::Cluster',
      {
        Configurations: EMR_CREATE_ONLY,
        KerberosAttributes: EMR_CREATE_ONLY,
        MonitoringConfiguration: EMR_CREATE_ONLY,
        PlacementGroupConfigs: EMR_CREATE_ONLY,
        SessionEnabled: EMR_CREATE_ONLY,
      },
    ],
    [
      'AWS::ECS::Cluster',
      {
        ServiceConnectDefaults: { ...M_8448, verdict: 'reset-by-value', value: { Namespace: '' } },
        Tags: ECS_UNTAGGED,
      },
    ],
    // 365 is KMS's default period, which drift does not report; the period exists only while
    // rotation is on.
    [
      'AWS::KMS::Key',
      { RotationPeriodInDays: { ...M_8448, verdict: 'reset-by-value', value: 365 } },
    ],
    [
      'AWS::ApiGatewayV2::Route',
      { RequestParameters: { ...M_8448, verdict: 'reset-by-operation' } },
    ],
    [
      'AWS::Logs::DeliveryDestination',
      { DeliveryDestinationPolicy: { ...M_8448, verdict: 'reset-by-operation' } },
    ],
    [
      'AWS::Lambda::MicrovmImage',
      {
        Description: MICROVM_REBUILT_WITHOUT,
        AdditionalOsCapabilities: MICROVM_REBUILT_WITHOUT,
        Hooks: MICROVM_REBUILT_WITHOUT,
        EnvironmentVariables: MICROVM_REBUILT_WITHOUT,
        KmsKeyIdentifier: {
          measuredOn: '2026-12-17',
          evidence: 'lambda-microvm-image integ Phase 1d (#5825)',
          verdict: 'reset-by-operation',
        },
      },
    ],
    [
      'AWS::ECS::Service',
      {
        ServiceConnectConfiguration: ECS_SERVICE_CLEARED,
        VolumeConfigurations: ECS_SERVICE_CLEARED,
        VpcLatticeConfigurations: ECS_SERVICE_CLEARED,
        Tags: ECS_UNTAGGED,
        LoadBalancers: ECS_SERVICE_EMPTY_LIST,
        ServiceRegistries: ECS_SERVICE_EMPTY_LIST,
        PlacementConstraints: ECS_SERVICE_EMPTY_LIST,
        PlacementStrategies: ECS_SERVICE_EMPTY_LIST,
      },
    ],
    ['AWS::ECS::TaskDefinition', { Tags: ECS_UNTAGGED }],
    ['AWS::DynamoDB::Table', { ResourcePolicy: BY_OPERATION_9152 }],
    ['AWS::EC2::VPCEndpoint', { PolicyDocument: BY_OPERATION_9152 }],
    ['AWS::EFS::FileSystem', { FileSystemPolicy: BY_OPERATION_9152 }],
    ['AWS::Glue::Connection', { Tags: BY_OPERATION_9152 }],
    ['AWS::Glue::Crawler', { Tags: BY_OPERATION_9152 }],
    ['AWS::Glue::Job', { Tags: BY_OPERATION_9152 }],
    ['AWS::Glue::Trigger', { Tags: BY_OPERATION_9152 }],
    ['AWS::Glue::Workflow', { Tags: BY_OPERATION_9152 }],
    ['AWS::Logs::LogGroup', { ResourcePolicyDocument: BY_OPERATION_9152 }],
    [
      'AWS::ApiGateway::Method',
      { AuthorizationScopes: { ...M_9286, verdict: 'reset-by-value', value: [] } },
    ],
    ['AWS::ApiGateway::Stage', { MethodSettings: { ...M_9286, verdict: 'reset-by-operation' } }],
    [
      'AWS::Cognito::UserPool',
      { EnabledMfas: { ...M_9286, verdict: 'reset-by-value', value: [] } },
    ],
    [
      'AWS::Lambda::EventSourceMapping',
      { FilterCriteria: { ...M_9286, verdict: 'reset-by-operation' } },
    ],
    ['AWS::SSM::Parameter', { Policies: { ...M_9286, verdict: 'reset-by-value', value: [] } }],
    ['AWS::SQS::Queue', { RedriveAllowPolicy: BY_OPERATION }],
    ['AWS::SNS::Subscription', { FilterPolicy: BY_OPERATION }],
    ['AWS::Lambda::Function', { ReservedConcurrentExecutions: BY_OPERATION }],
    ['AWS::ECR::Repository', { LifecyclePolicy: BY_OPERATION }],
    [
      'AWS::CloudWatch::Alarm',
      { DatapointsToAlarm: BY_OPERATION, EvaluateLowSampleCountPercentile: BY_OPERATION_9964 },
    ],
    [
      'AWS::Events::Rule',
      {
        Description: BY_OPERATION,
        EventPattern: BY_OPERATION_9964,
        ScheduleExpression: BY_OPERATION_9964,
      },
    ],
    ['AWS::EC2::SecurityGroup', { MaxRules: SG_MAX_RULES, Tags: BY_OPERATION }],
    ['AWS::IAM::User', { Tags: BY_OPERATION_8283 }],
    ['AWS::EC2::VPC', { Tags: BY_OPERATION_8283 }],
    ['AWS::EC2::Subnet', { Tags: BY_OPERATION_8283 }],
    ['AWS::EC2::InternetGateway', { Tags: BY_OPERATION_8283 }],
    ['AWS::EC2::NatGateway', { Tags: BY_OPERATION_8283 }],
    ['AWS::EC2::RouteTable', { Tags: BY_OPERATION_8283 }],
    ['AWS::EC2::NetworkAcl', { Tags: BY_OPERATION_8283 }],
    ['AWS::EC2::EIP', { Tags: BY_OPERATION_8283 }],
    [
      'AWS::LakeFormation::DataLakeSettings',
      {
        Admins: DATA_LAKE_SHARED,
        AllowExternalDataFiltering: DATA_LAKE_SHARED,
        AllowFullTableExternalDataAccess: DATA_LAKE_SHARED,
        AuthorizedSessionTagValueList: DATA_LAKE_SHARED,
        CreateDatabaseDefaultPermissions: DATA_LAKE_SHARED,
        CreateTableDefaultPermissions: DATA_LAKE_SHARED,
        ExternalDataFilteringAllowList: DATA_LAKE_SHARED,
        Parameters: DATA_LAKE_SHARED,
        ReadOnlyAdmins: DATA_LAKE_SHARED,
        TrustedResourceOwners: DATA_LAKE_SHARED,
      },
    ],
    [
      'AWS::EC2::TransitGatewayMeteringPolicy',
      {
        MiddleboxAttachmentIds: { ...M_8878, verdict: 'reset-by-operation' },
        Tags: { ...M_8878, verdict: 'reset-by-operation' },
        TransitGatewayId: {
          ...M_8878,
          verdict: 'irreversible',
          reason: 'EC2 has no call that moves a metering policy to another transit gateway',
        },
      },
    ],
    [
      'AWS::FraudDetector::Detector',
      {
        Description: { ...M_9003, verdict: 'reset-by-operation' },
        DetectorVersionStatus: { ...M_9003, verdict: 'reset-by-operation' },
        RuleExecutionMode: { ...M_9003, verdict: 'reset-by-operation' },
        Tags: { ...M_9003, verdict: 'reset-by-operation' },
      },
    ],
    [
      'AWS::S3Vectors::VectorBucket',
      {
        LoggingConfiguration: {
          measuredOn: '2026-12-16',
          evidence: '#8389',
          verdict: 'reset-by-operation',
        },
      },
    ],
    [
      'AWS::ApiGateway::RestApi',
      {
        Description: BY_EMPTY_STRING,
        MinimumCompressionSize: BY_EMPTY_STRING,
        Policy: { ...BY_OPERATION_9152, verdict: 'reset-by-value', value: '' },
      },
    ],
  ]),
};

export function measuredUnsetRevertVerdict(
  route: UnsetRevertRoute,
  resourceType: string,
  key: string
): UnsetRevertVerdict | undefined {
  const rows = UNSET_REVERT_VERDICTS[route].get(resourceType);
  return rows !== undefined && Object.hasOwn(rows, key) ? rows[key] : undefined;
}

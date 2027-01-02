import { sameFilledValue } from '../drift-filled-value.js';
import { verbatimEchoDriftKeys } from '../drift-verbatim-paths.js';
import { isPlainObject } from './members.js';

const EMPTY_CONTAINER_MEMBERS: readonly (readonly string[])[] = [
  ['Command'],
  ['CredentialSpecs'],
  ['DependsOn'],
  ['DnsSearchDomains'],
  ['DnsServers'],
  ['DockerLabels'],
  ['DockerSecurityOptions'],
  ['EntryPoint'],
  ['Environment'],
  ['EnvironmentFiles'],
  ['ExtraHosts'],
  ['FirelensConfiguration', 'Options'],
  ['Links'],
  ['LinuxParameters'],
  ['LinuxParameters', 'Capabilities'],
  ['LinuxParameters', 'Capabilities', 'Add'],
  ['LinuxParameters', 'Capabilities', 'Drop'],
  ['LinuxParameters', 'Devices'],
  ['LinuxParameters', 'Tmpfs'],
  ['LogConfiguration', 'Options'],
  ['LogConfiguration', 'SecretOptions'],
  ['MountPoints'],
  ['PortMappings'],
  ['ResourceRequirements'],
  ['Secrets'],
  ['SystemControls'],
  ['Ulimits'],
  ['VolumesFrom'],
];

/**
 * Members a read leaves out when they were sent as `{}` or `[]`. Add a row only from a measurement
 * or from the provider's own read; `*` is each element of a list.
 */
export const EMPTY_OMITTED_PATHS: Readonly<Record<string, readonly (readonly string[])[]>> = {
  'AWS::ApiGateway::Method': [
    ['Integration', 'RequestParameters'],
    ['Integration', 'RequestTemplates'],
  ],
  'AWS::ApiGateway::Stage': [['AccessLogSetting'], ['CanarySetting']],
  'AWS::ApiGatewayV2::Integration': [['RequestParameters'], ['ResponseParameters']],
  'AWS::AppSync::GraphQLApi': [['EnvironmentVariables'], ['LambdaAuthorizerConfig']],
  'AWS::CertificateManager::AcmeEndpoint': [['CertificateAuthority']],
  'AWS::DynamoDB::GlobalTable': [
    ['GlobalSecondaryIndexes', '*', 'ReadOnDemandThroughputSettings'],
    ['GlobalSecondaryIndexes', '*', 'WriteOnDemandThroughputSettings'],
    ['GlobalSecondaryIndexes', '*', 'ReadProvisionedThroughputSettings'],
    ['Replicas', '*', 'ReadOnDemandThroughputSettings'],
    ['Replicas', '*', 'GlobalSecondaryIndexes', '*', 'ReadOnDemandThroughputSettings'],
  ],
  'AWS::DynamoDB::Table': [
    ['OnDemandThroughput'],
    ['GlobalSecondaryIndexes', '*', 'OnDemandThroughput'],
  ],
  'AWS::ECR::Repository': [['LifecyclePolicy']],
  'AWS::ECS::Cluster': [['Configuration']],
  'AWS::ECS::Service': [
    ['GatewayConnectors', '*', 'DeregistrationDelay'],
    ['ServiceConnectConfiguration', 'Services', '*', 'Timeout'],
  ],
  'AWS::ECS::TaskDefinition': [
    ['RuntimePlatform'],
    ...EMPTY_CONTAINER_MEMBERS.map((path) => ['ContainerDefinitions', '*', ...path]),
  ],
  'AWS::Glue::Trigger': [['Actions', '*', 'NotificationProperty']],
  'AWS::Lambda::Function': [['DeadLetterConfig']],
  'AWS::S3::Bucket': [
    ['AnalyticsConfigurations', '*', 'StorageClassAnalysis'],
    ['AnalyticsConfigurations', '*', 'TagFilters'],
    ['IntelligentTieringConfigurations', '*', 'TagFilters'],
    ['MetricsConfigurations', '*', 'TagFilters'],
    ['InventoryConfigurations', '*', 'OptionalFields'],
    ['ReplicationConfiguration', 'Rules', '*', 'Filter'],
  ],
  'AWS::S3Express::DirectoryBucket': [['InventoryConfigurations', '*', 'OptionalFields']],
  'AWS::SNS::Subscription': [['FilterPolicy']],
  'AWS::Scheduler::Schedule': [['Target', 'SqsParameters']],
};

/** Not one holding an empty block: AWS fills such a block with its defaults. */
function isWithoutMembers(value: unknown): boolean {
  return Array.isArray(value)
    ? value.length === 0
    : isPlainObject(value) && Object.keys(value).length === 0;
}

/** Those of the rows `sent` holds empty: whatever AWS holds there was not sent. */
export function pathsSentEmpty(
  resourceType: string,
  sent: Readonly<Record<string, unknown>>
): string[] {
  return (EMPTY_OMITTED_PATHS[resourceType] ?? [])
    .filter(
      (path) =>
        !path.includes('*') &&
        isWithoutMembers(
          path.reduce<unknown>((at, key) => (isPlainObject(at) ? at[key] : undefined), sent)
        )
    )
    .map((path) => path.join('.'));
}

/** Where a member only AWS holds is a difference, also against the template. */
export function wholeComparedPaths(
  resourceType: string,
  sent: Readonly<Record<string, unknown>>
): readonly string[] {
  const empty = pathsSentEmpty(resourceType, sent);
  const verbatim = verbatimEchoDriftKeys(resourceType);
  return empty.length === 0 ? verbatim : [...verbatim, ...empty];
}

/** Also an object holding only empty containers: a read drops that whole. */
export function isEmptyContainer(value: unknown): boolean {
  return Array.isArray(value)
    ? value.length === 0
    : isPlainObject(value) && Object.values(value).every(isEmptyContainer);
}

/** Numbers a read leaves out when they are 0. Add a row only from a measurement. */
export const ZERO_OMITTED_PATHS: Readonly<Record<string, readonly (readonly string[])[]>> = {
  'AWS::FSx::FileSystem': [['OntapConfiguration', 'AutomaticBackupRetentionDays']],
};

/** For a fact of the element that no template default decides. */
export const ANY_VALUE: unique symbol = Symbol('any value');

const DYNAMODB_OFF = {
  SSESpecification: { SSEEnabled: false },
  TimeToLiveSpecification: { AttributeName: ANY_VALUE, Enabled: false },
};

/**
 * Settings sent as off that AWS answers as never set. Add a row only from a measurement; a baseline
 * that turns one on keeps it compared.
 */
export const OFF_OMITTED: Readonly<
  Record<string, Readonly<Record<string, Readonly<Record<string, unknown>>>>>
> = {
  // Left out by the provider's own read.
  'AWS::DynamoDB::GlobalTable': DYNAMODB_OFF,
  'AWS::DynamoDB::Table': DYNAMODB_OFF,
  'AWS::EFS::FileSystem': { BackupPolicy: { Status: 'DISABLED' } },
};

export function isOff(value: unknown, off: Readonly<Record<string, unknown>>): boolean {
  return (
    isPlainObject(value) &&
    Object.keys(value).every((key) => Object.hasOwn(off, key)) &&
    Object.entries(off).every(
      ([key, sent]) => sent === ANY_VALUE || sameFilledValue(value[key], sent)
    )
  );
}

interface BlankDefault {
  readonly sent: readonly unknown[];
  readonly reads: (value: unknown) => boolean;
}

const isEmptyList = (value: unknown): boolean => Array.isArray(value) && value.length === 0;

/** Properties sent blank that AWS reads back as its default. Add a row only from a measurement. */
export const DEFAULT_WHEN_BLANK: Readonly<Record<string, Readonly<Record<string, BlankDefault>>>> =
  {
    'AWS::CodeBuild::Project': {
      EncryptionKey: {
        sent: [''],
        reads: (value) =>
          typeof value === 'string' && /^arn:[^:]+:kms:[^:]+:\d+:alias\/aws\/s3$/.test(value),
      },
    },
    'AWS::SSM::Parameter': { Policies: { sent: [''], reads: isEmptyList } },
  };

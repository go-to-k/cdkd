/**
 * AWS returns some values in another spelling than the one it was sent. Rewrites only the AWS side,
 * and only where it names the very value the baseline holds.
 */
import { hasPlainPrototype } from '../utils/own-keys.js';
import { sameFilledValue } from './drift-filled-value.js';
import { parseJsonDocument } from './drift-json-document.js';
import { LOG_GROUP_ARN_PATHS, sameLogGroupArn } from './drift-log-group-arns.js';
import { alignMapKeys } from './drift-map-keys.js';
import { sameScalarText } from './drift-scalar-text.js';
import { POLICY_TEXT_KEYS, samePolicyText } from './drift-verbatim-paths.js';

const EMR_FLEET_ENUMS: readonly (readonly string[])[] = [
  ['LaunchSpecifications', 'OnDemandSpecification', 'AllocationStrategy'],
  [
    'LaunchSpecifications',
    'OnDemandSpecification',
    'CapacityReservationOptions',
    'CapacityReservationPreference',
  ],
  ['LaunchSpecifications', 'OnDemandSpecification', 'CapacityReservationOptions', 'UsageStrategy'],
  ['LaunchSpecifications', 'SpotSpecification', 'AllocationStrategy'],
  ['ResizeSpecifications', 'OnDemandResizeSpecification', 'AllocationStrategy'],
  [
    'ResizeSpecifications',
    'OnDemandResizeSpecification',
    'CapacityReservationOptions',
    'CapacityReservationPreference',
  ],
  [
    'ResizeSpecifications',
    'OnDemandResizeSpecification',
    'CapacityReservationOptions',
    'UsageStrategy',
  ],
  ['ResizeSpecifications', 'SpotResizeSpecification', 'AllocationStrategy'],
];

/**
 * Enum members AWS returns in its own letter case. Add a row only from a measurement; a trailing
 * `*` covers the elements of a list, and one before a member pairs its elements by position.
 */
export const ENUM_CASE_PATHS: Readonly<Record<string, readonly (readonly string[])[]>> = {
  'AWS::Batch::ComputeEnvironment': [['Type'], ['State'], ['ComputeResources', 'Type']],
  'AWS::EMR::Cluster': [
    ['Instances', 'MasterInstanceFleet'],
    ['Instances', 'CoreInstanceFleet'],
    ['Instances', 'TaskInstanceFleets', '*'],
  ].flatMap((fleet) => EMR_FLEET_ENUMS.map((member) => [...fleet, ...member])),
  'AWS::EMR::InstanceFleetConfig': EMR_FLEET_ENUMS,
  'AWS::EMRServerless::Application': [['Type']],
  'AWS::SES::ConfigurationSetEventDestination': [['EventDestination', 'MatchingEventTypes', '*']],
};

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
  'AWS::CertificateManager::AcmeEndpoint': [['CertificateAuthority']],
  'AWS::DynamoDB::GlobalTable': [
    ['GlobalSecondaryIndexes', '*', 'ReadOnDemandThroughputSettings'],
    ['GlobalSecondaryIndexes', '*', 'WriteOnDemandThroughputSettings'],
    ['GlobalSecondaryIndexes', '*', 'ReadProvisionedThroughputSettings'],
    ['Replicas', '*', 'ReadOnDemandThroughputSettings'],
    ['Replicas', '*', 'GlobalSecondaryIndexes', '*', 'ReadOnDemandThroughputSettings'],
  ],
  'AWS::DynamoDB::Table': [['GlobalSecondaryIndexes', '*', 'OnDemandThroughput']],
  'AWS::ECS::Service': [
    ['GatewayConnectors', '*', 'DeregistrationDelay'],
    ['ServiceConnectConfiguration', 'Services', '*', 'Timeout'],
  ],
  'AWS::ECS::TaskDefinition': EMPTY_CONTAINER_MEMBERS.map((path) => [
    'ContainerDefinitions',
    '*',
    ...path,
  ]),
  'AWS::Glue::Trigger': [['Actions', '*', 'NotificationProperty']],
  'AWS::Lambda::Function': [['DeadLetterConfig']],
  'AWS::S3::Bucket': [
    ['AnalyticsConfigurations', '*', 'StorageClassAnalysis'],
    ['ReplicationConfiguration', 'Rules', '*', 'Filter'],
  ],
  'AWS::Scheduler::Schedule': [['Target', 'SqsParameters']],
};

/** Numbers a read leaves out when they are 0. Add a row only from a measurement. */
export const ZERO_OMITTED_PATHS: Readonly<Record<string, readonly (readonly string[])[]>> = {
  'AWS::FSx::FileSystem': [['OntapConfiguration', 'AutomaticBackupRetentionDays']],
};

/**
 * Settings sent as off that AWS answers as never set. Add a row only from a measurement; a baseline
 * that turns one on keeps it compared.
 */
export const OFF_OMITTED: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  'AWS::EFS::FileSystem': { BackupPolicy: { Status: 'DISABLED' } },
};

/**
 * Properties that name another resource, where AWS reads back the ARN for a name or the name for an
 * ARN, with what precedes the name in the ARN's resource part. Add a row only from a measurement:
 * in free-form data a name and an ARN are two values.
 */
export const RESOURCE_NAME_KEYS: Readonly<
  Record<string, Readonly<Record<string, readonly string[]>>>
> = {
  'AWS::CodeBuild::Project': { EncryptionKey: ['key/', ''] },
  'AWS::EC2::Instance': { IamInstanceProfile: ['instance-profile/'] },
  'AWS::ECS::Service': { Cluster: ['cluster/'], TaskDefinition: ['task-definition/'] },
  'AWS::Events::Rule': { EventBusName: ['event-bus/'] },
  'AWS::Glue::Crawler': { Role: ['role/'] },
  'AWS::KMS::Alias': { TargetKeyId: ['key/'] },
  'AWS::Lambda::Alias': { FunctionName: ['function:'] },
  'AWS::Lambda::EventSourceMapping': { FunctionName: ['function:'] },
  'AWS::Lambda::Url': { TargetFunctionArn: ['function:'] },
  'AWS::SageMaker::ModelPackage': { ModelPackageGroupName: ['model-package-group/'] },
};

/** AWS accepts only an ARN of the resource's own account, and Region if it has one, here. */
export const LOCAL_ONLY_TYPES: ReadonlySet<string> = new Set([
  'AWS::EC2::Instance',
  'AWS::Glue::Crawler',
  'AWS::KMS::Alias',
]);

/**
 * Lists sent as ARNs whose read keeps only the names, so the account and Region cannot be compared.
 * Add a row only from a measurement; `prefix` precedes the name in the ARN's resource part.
 */
export const ARN_LIST_READ_AS_NAMES: Readonly<
  Record<string, readonly { readonly path: readonly string[]; readonly prefix: string }[]>
> = {
  'AWS::SecurityAgent::AgentSpace': [
    { path: ['AwsResources', 'LogGroups', '*'], prefix: 'log-group:' },
    { path: ['AwsResources', 'S3Buckets', '*'], prefix: '' },
  ],
  'AWS::VpcLattice::Listener': [
    {
      path: ['DefaultAction', 'Forward', 'TargetGroups', '*', 'TargetGroupIdentifier'],
      prefix: 'targetgroup/',
    },
  ],
  'AWS::VpcLattice::Rule': [
    {
      path: ['Action', 'Forward', 'TargetGroups', '*', 'TargetGroupIdentifier'],
      prefix: 'targetgroup/',
    },
  ],
};

export type TextSpelling =
  | 'lower-case'
  | 'trailing-dot'
  | 'trailing-newline'
  | 'full-version'
  | 'scalar-text'
  | 'cost-expression';

/**
 * Strings AWS stores in a normal form of its own. Add a row only from a measurement; a `*` covers
 * the members of a map, or pairs the elements of a list by position. `full-version` is a version
 * sent by its leading numbers, `cost-expression` a Cost Explorer filter whose tag keys come back with
 * their `user:` prefix.
 */
export const TEXT_SPELLING_PATHS: Readonly<
  Record<string, readonly { readonly path: readonly string[]; readonly as: TextSpelling }[]>
> = {
  'AWS::CE::AnomalyMonitor': [{ path: ['MonitorSpecification'], as: 'cost-expression' }],
  'AWS::CloudFront::PublicKey': [
    { path: ['PublicKeyConfig', 'EncodedKey'], as: 'trailing-newline' },
  ],
  'AWS::ElastiCache::CacheCluster': [
    { path: ['CacheSubnetGroupName'], as: 'lower-case' },
    { path: ['EngineVersion'], as: 'full-version' },
  ],
  'AWS::CodePipeline::Pipeline': [
    { path: ['Stages', '*', 'Actions', '*', 'Configuration', '*'], as: 'scalar-text' },
  ],
  'AWS::ElastiCache::SubnetGroup': [{ path: ['CacheSubnetGroupName'], as: 'lower-case' }],
  'AWS::Neptune::DBClusterParameterGroup': [{ path: ['Parameters', '*'], as: 'scalar-text' }],
  'AWS::Neptune::DBParameterGroup': [{ path: ['Parameters', '*'], as: 'scalar-text' }],
  'AWS::RDS::DBCluster': [{ path: ['EngineVersion'], as: 'full-version' }],
  'AWS::RDS::DBInstance': [{ path: ['EngineVersion'], as: 'full-version' }],
  'AWS::RDS::DBProxy': [{ path: ['DBProxyName'], as: 'lower-case' }],
  'AWS::RDS::DBProxyEndpoint': [{ path: ['DBProxyName'], as: 'lower-case' }],
  'AWS::Route53::HostedZone': [{ path: ['Name'], as: 'trailing-dot' }],
  'AWS::Route53Resolver::ResolverRule': [{ path: ['DomainName'], as: 'trailing-dot' }],
};

/** Types whose template takes `Tags` as a map and whose read returns a list of Key and Value. */
export const TAG_MAP_TYPES: ReadonlySet<string> = new Set([
  'AWS::Glue::Connection',
  'AWS::Glue::Crawler',
  'AWS::Glue::Job',
  'AWS::Glue::Trigger',
  'AWS::Glue::Workflow',
]);

/** Lists sent empty that AWS reads back as its default. Add a row only from a measurement. */
export const FILLED_WHEN_EMPTY: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  'AWS::CloudTrail::Trail': {
    EventSelectors: [
      {
        ReadWriteType: 'All',
        IncludeManagementEvents: true,
        DataResources: [],
        ExcludeManagementEventSources: [],
      },
    ],
  },
};

/** For a fact of the element that no template default decides. */
export const ANY_VALUE: unique symbol = Symbol('any value');

interface FilledOnRead {
  /** The element or object that takes the members. */
  readonly path: readonly string[];
  readonly members: Readonly<Record<string, unknown>>;
  /** The member that pairs an element with the baseline's; by position without one. */
  readonly by?: string;
  /** Pairs each element with the one equal to it but for `members`, for a list AWS reorders. */
  readonly unordered?: true;
}

/**
 * List-element members AWS fills in whose loss is a change, so a baseline that holds one keeps it
 * compared. Add a row only from a measurement.
 */
export const FILLED_ON_READ: Readonly<Record<string, readonly FilledOnRead[]>> = {
  // AWS answers with the launch template's id and its name, whichever one was sent.
  'AWS::AutoScaling::AutoScalingGroup': [
    {
      path: [
        'MixedInstancesPolicy',
        'LaunchTemplate',
        'Overrides',
        '*',
        'LaunchTemplateSpecification',
      ],
      members: { LaunchTemplateId: ANY_VALUE, LaunchTemplateName: ANY_VALUE },
    },
  ],
  // AWS names the source group's account; the group id already implies it.
  'AWS::EC2::SecurityGroup': [
    {
      path: ['SecurityGroupIngress', '*'],
      members: { SourceSecurityGroupOwnerId: ANY_VALUE },
      unordered: true,
    },
  ],
  'AWS::EFS::FileSystem': [
    {
      path: ['ReplicationConfiguration', 'Destinations', '*'],
      members: { FileSystemId: ANY_VALUE },
    },
  ],
  'AWS::ElasticLoadBalancingV2::TargetGroup': [
    { path: ['Targets', '*'], members: { AvailabilityZone: ANY_VALUE }, by: 'Id' },
  ],
  'AWS::DLM::LifecyclePolicy': [
    {
      path: ['PolicyDetails', 'Schedules', '*', 'CreateRule'],
      members: { Times: ANY_VALUE },
      by: 'Name',
    },
  ],
  'AWS::EMR::InstanceFleetConfig': [
    {
      path: ['InstanceTypeConfigs', '*'],
      members: { EbsConfiguration: ANY_VALUE },
      by: 'InstanceType',
    },
  ],
  'AWS::Lightsail::Instance': [
    {
      path: ['Hardware', 'Disks', '*'],
      members: { SizeInGb: ANY_VALUE, IOPS: ANY_VALUE },
      by: 'DiskName',
    },
  ],
  'AWS::S3::Bucket': [
    {
      path: ['BucketEncryption', 'ServerSideEncryptionConfiguration', '*'],
      members: { BlockedEncryptionTypes: { EncryptionType: ['SSE-C'] } },
    },
    { path: ['ReplicationConfiguration', 'Rules', '*'], members: { Id: ANY_VALUE } },
  ],
  'AWS::SSM::Document': [{ path: ['Requires', '*'], members: { Version: ANY_VALUE }, by: 'Name' }],
  'AWS::S3Express::DirectoryBucket': [
    { path: ['LifecycleConfiguration', 'Rules', '*'], members: { Id: ANY_VALUE } },
  ],
};

/**
 * Whole list elements AWS adds beside the declared ones, told apart by `Name`. Add an element only
 * from a measurement; a baseline that names one keeps it compared.
 */
export const FILLED_LIST_ELEMENTS: Readonly<
  Record<
    string,
    readonly {
      readonly path: readonly string[];
      readonly within?: { readonly key: string; readonly value: string };
      readonly elements: readonly Readonly<Record<string, unknown>>[];
    }[]
  >
> = {
  'AWS::GuardDuty::Detector': [
    {
      path: ['Features'],
      elements: [
        {
          Name: 'RUNTIME_MONITORING',
          Status: 'DISABLED',
          AdditionalConfiguration: [
            { Name: 'EC2_AGENT_MANAGEMENT', Status: 'DISABLED' },
            { Name: 'ECS_FARGATE_AGENT_MANAGEMENT', Status: 'DISABLED' },
            { Name: 'EKS_ADDON_MANAGEMENT', Status: 'DISABLED' },
          ],
        },
        {
          Name: 'EKS_RUNTIME_MONITORING',
          Status: 'DISABLED',
          AdditionalConfiguration: [{ Name: 'EKS_ADDON_MANAGEMENT', Status: 'DISABLED' }],
        },
        { Name: 'AI_ANALYST', Status: 'DISABLED' },
        { Name: 'AI_PROTECTION', Status: 'DISABLED' },
        { Name: 'EBS_MALWARE_PROTECTION', Status: 'ENABLED' },
        { Name: 'EKS_AUDIT_LOGS', Status: 'ENABLED' },
        { Name: 'LAMBDA_NETWORK_LOGS', Status: 'ENABLED' },
        { Name: 'S3_DATA_EVENTS', Status: 'ENABLED' },
      ],
    },
  ],
  'AWS::RDS::OptionGroup': [
    {
      path: ['OptionConfigurations', '*', 'OptionSettings'],
      within: { key: 'OptionName', value: 'MARIADB_AUDIT_PLUGIN' },
      elements: [
        { Name: 'SERVER_AUDIT', Value: 'FORCE_PLUS_PERMANENT' },
        { Name: 'SERVER_AUDIT_EVENTS', Value: 'CONNECT,QUERY' },
        { Name: 'SERVER_AUDIT_EXCL_USERS' },
        { Name: 'SERVER_AUDIT_FILE_PATH', Value: '/rdsdbdata/log/audit/' },
        { Name: 'SERVER_AUDIT_FILE_ROTATE_SIZE' },
        { Name: 'SERVER_AUDIT_FILE_ROTATIONS' },
        { Name: 'SERVER_AUDIT_INCL_USERS' },
        { Name: 'SERVER_AUDIT_LOGGING', Value: 'ON' },
        { Name: 'SERVER_AUDIT_QUERY_LOG_LIMIT', Value: '1024' },
      ],
    },
  ],
};

const FUNCTION_URL = 'AWS::Lambda::Url';
const RESILIENCE_APP = 'AWS::ResilienceHub::App';
const USER_POOL = 'AWS::Cognito::UserPool';

export function alignAwsSpellings(
  resourceType: string,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  ownArns: readonly string[] = []
): Record<string, unknown> {
  let out =
    resourceType === FUNCTION_URL
      ? withQualifierApart(baseline, aws)
      : alignMapKeys(resourceType, baseline, aws);
  for (const [key, prefixes] of Object.entries(RESOURCE_NAME_KEYS[resourceType] ?? {})) {
    const sent = baseline[key];
    const read = out[key];
    if (typeof sent !== 'string' || typeof read !== 'string') continue;
    const own = LOCAL_ONLY_TYPES.has(resourceType) ? undefined : ownArns;
    if (sameResource(sent, unversioned(sent, read, resourceType, key), prefixes, own))
      out = { ...out, [key]: sent };
  }
  for (const path of ENUM_CASE_PATHS[resourceType] ?? []) {
    out = alignSpelling(baseline, out, path, sameEnum) as Record<string, unknown>;
  }
  for (const path of LOG_GROUP_ARN_PATHS[resourceType] ?? []) {
    out = alignSpelling(baseline, out, path, sameLogGroupArn) as Record<string, unknown>;
  }
  for (const { path, prefix } of ARN_LIST_READ_AS_NAMES[resourceType] ?? []) {
    out = alignSpelling(baseline, out, path, (sent, read) => {
      const arn = parseArn(sent.replace(/:\*$/, ''));
      return arn !== undefined && arnNames(arn, read, [prefix]);
    }) as Record<string, unknown>;
  }
  for (const path of EMPTY_OMITTED_PATHS[resourceType] ?? []) {
    out = withOmitted(baseline, out, path, isEmptyContainer) as Record<string, unknown>;
  }
  for (const path of ZERO_OMITTED_PATHS[resourceType] ?? []) {
    out = withOmitted(baseline, out, path, isZero) as Record<string, unknown>;
  }
  for (const [key, off] of Object.entries(OFF_OMITTED[resourceType] ?? {})) {
    const isOff = (value: unknown): boolean => sameFilledValue(value, off);
    out = withOmitted(baseline, out, [key], isOff) as Record<string, unknown>;
  }
  for (const { path, as } of TEXT_SPELLING_PATHS[resourceType] ?? []) {
    out = alignText(baseline, out, path, as) as Record<string, unknown>;
  }
  for (const [key, value] of Object.entries(FILLED_WHEN_EMPTY[resourceType] ?? {})) {
    const sent = baseline[key];
    if (Array.isArray(sent) && sent.length === 0 && sameFilledValue(out[key], value)) {
      out = { ...out, [key]: sent };
    }
  }
  for (const key of POLICY_TEXT_KEYS[resourceType] ?? []) {
    if (samePolicyText(baseline[key], out[key])) out = { ...out, [key]: baseline[key] };
  }
  if (TAG_MAP_TYPES.has(resourceType) && sameTagMap(baseline['Tags'], out['Tags'])) {
    out = { ...out, Tags: baseline['Tags'] };
  }
  if (resourceType === RESILIENCE_APP) {
    const { AppTemplateBody: sent } = baseline;
    if (sameAppTemplate(sent, out['AppTemplateBody'])) out = { ...out, AppTemplateBody: sent };
  }
  return resourceType === USER_POOL ? alignUserPoolSchema(baseline, out) : out;
}

/** A task definition named by family alone runs whichever revision was the latest at the write. */
function unversioned(sent: string, read: string, resourceType: string, key: string): string {
  return resourceType === 'AWS::ECS::Service' && key === 'TaskDefinition' && !sent.includes(':')
    ? read.replace(/:\d+$/, '')
    : read;
}

/** Resilience Hub adds the component it keeps for every app and writes the version as a number. */
const APP_COMMON_COMPONENT = {
  id: 'appcommon',
  name: 'appcommon',
  type: 'AWS::ResilienceHub::AppCommonAppComponent',
  resourceNames: [],
};

function sameAppTemplate(sent: unknown, read: unknown): boolean {
  if (typeof sent !== 'string' || typeof read !== 'string') return false;
  const [own, live] = [parseJsonDocument(sent), parseJsonDocument(read)];
  if (!isPlainObject(own) || !isPlainObject(live)) return false;
  const [mine, theirs] = [own['appComponents'], live['appComponents']];
  if (!Array.isArray(mine) || !Array.isArray(theirs)) return false;
  const version = ({ version: v }: Record<string, unknown>): unknown =>
    Number.isFinite(Number(v)) ? Number(v) : v;
  const isCommon = (item: unknown): boolean => sameFilledValue(item, APP_COMMON_COMPONENT);
  return sameFilledValue(
    { ...own, version: version(own) },
    {
      ...live,
      version: version(live),
      appComponents: mine.some(isCommon) ? theirs : theirs.filter((item) => !isCommon(item)),
    }
  );
}

/** A function URL's read returns the qualifier at the end of the function's ARN, not on its own. */
function withQualifierApart(
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>
): Record<string, unknown> {
  const { TargetFunctionArn: sent, Qualifier: qualifier } = baseline;
  const read = aws['TargetFunctionArn'];
  if (typeof sent !== 'string' || typeof read !== 'string') return aws;
  if (typeof qualifier !== 'string' || qualifier === '' || holds(aws, 'Qualifier')) return aws;
  const suffix = `:${qualifier}`;
  // `arn:aws:lambda:<region>:<account>:function:<name>`: a function may be named as the qualifier.
  if (!read.endsWith(suffix) || read.split(':').length !== 8) return aws;
  const qualified = read === sent || read.endsWith(`:function:${sent}`);
  const target = qualified ? read : read.slice(0, -suffix.length);
  return { ...aws, TargetFunctionArn: target, Qualifier: qualifier };
}

/**
 * Drops a filled-in member only from an element that is otherwise the baseline's own: beside a real
 * change it stays, so `--accept` records it. Run it after both sides lost their other defaults.
 */
export function withoutFilledOnRead(
  resourceType: string,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>
): Record<string, unknown> {
  let out = aws;
  const onRead = FILLED_ON_READ[resourceType] ?? [];
  for (const row of onRead) {
    out = withoutFilled(baseline, out, row.path, row) as Record<string, unknown>;
  }
  for (const { path, within, elements } of FILLED_LIST_ELEMENTS[resourceType] ?? []) {
    out = withoutFilledElements(baseline, out, path, elements, within) as Record<string, unknown>;
  }
  return out;
}

function spelledAs(sent: string, read: string, as: TextSpelling): boolean {
  switch (as) {
    case 'lower-case':
      return read === sent.toLowerCase();
    case 'trailing-dot':
      return sent !== '' && read === `${sent}.`;
    case 'trailing-newline':
      return read === `${sent}\n`;
    case 'full-version':
      return /^\d+(\.\d+)*$/.test(sent) && read.startsWith(`${sent}.`);
    case 'scalar-text':
      return false;
    case 'cost-expression': {
      const own = parseStringsOnlyJson(sent);
      return (
        isPlainObject(own) && sameFilledValue(asReadCostExpression(own), parseStringsOnlyJson(read))
      );
    }
  }
}

/** A Cost Explorer filter holds no number, so a digit run in it is text that parsing keeps. */
function parseStringsOnlyJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** A tag key without a prefix is a user-defined tag's, and a null member is left out. */
function asReadCostExpression(sent: unknown): unknown {
  if (Array.isArray(sent)) return sent.map(asReadCostExpression);
  if (!isPlainObject(sent)) return sent;
  const members = Object.entries(sent).filter(([, value]) => value !== null);
  return Object.fromEntries(
    members.map(([name, value]) => {
      const read = asReadCostExpression(value);
      if (name !== 'Tags' || !isPlainObject(read)) return [name, read];
      const { Key: key } = read;
      const bare = typeof key === 'string' && !/^(?:user|aws):/.test(key);
      return [name, bare ? { ...read, Key: `user:${key}` } : read];
    })
  );
}

function alignText(
  baseline: unknown,
  aws: unknown,
  path: readonly string[],
  as: TextSpelling
): unknown {
  const [segment, ...rest] = path;
  if (segment === undefined) {
    const same =
      typeof baseline === 'string' && typeof aws === 'string'
        ? spelledAs(baseline, aws, as)
        : as === 'scalar-text' && sameScalarText(baseline, aws);
    return same ? baseline : aws;
  }
  if (segment === '*' && Array.isArray(baseline) && Array.isArray(aws)) {
    return aws.map((item: unknown, i) =>
      i < baseline.length ? alignText(baseline[i], item, rest, as) : item
    );
  }
  if (!isPlainObject(baseline) || !isPlainObject(aws)) return aws;
  let out = aws;
  for (const key of segment === '*' ? Object.keys(baseline) : [segment]) {
    if (!holds(baseline, key) || !holds(aws, key)) continue;
    const next = alignText(baseline[key], aws[key], rest, as);
    if (next !== aws[key]) out = { ...out, [key]: next };
  }
  return out;
}

function sameTagMap(sent: unknown, read: unknown): boolean {
  if (!isPlainObject(sent) || !Array.isArray(read)) return false;
  const live = new Map<unknown, unknown>();
  for (const tag of read) {
    if (!isPlainObject(tag) || Object.keys(tag).length !== 2) return false;
    if (!holds(tag, 'Key') || !holds(tag, 'Value')) return false;
    live.set(tag['Key'], tag['Value']);
  }
  const entries = Object.entries(sent);
  return (
    live.size === read.length &&
    live.size === entries.length &&
    entries.every(
      ([key, value]) =>
        live.has(key) && (live.get(key) === value || sameScalarText(value, live.get(key)))
    )
  );
}

interface ArnParts {
  readonly partition: string;
  readonly region: string;
  readonly account: string;
  readonly resource: string;
}

function parseArn(value: string): ArnParts | undefined {
  const parts = value.split(':');
  if (parts.length < 6 || parts[0] !== 'arn') return undefined;
  return {
    partition: parts[1]!,
    region: parts[3]!,
    account: parts[4]!,
    resource: parts.slice(5).join(':'),
  };
}

function arnNames(arn: ArnParts, name: string, prefixes: readonly string[]): boolean {
  return name !== '' && prefixes.some((prefix) => arn.resource === `${prefix}${name}`);
}

/**
 * A bare name means the resource's own account and Region, so an ARN from anywhere else is another
 * resource even when its name matches. `ownArns` undefined: no other ARN is possible.
 */
function sameResource(
  sent: string,
  read: string,
  prefixes: readonly string[],
  ownArns: readonly string[] | undefined
): boolean {
  const sentArn = parseArn(sent);
  const readArn = parseArn(read);
  const arn = sentArn ?? readArn;
  if (arn === undefined || (sentArn !== undefined && readArn !== undefined)) return false;
  // Every Region's replica of a multi-Region key has the same id.
  if (ownArns === undefined && arn.resource.startsWith('key/mrk-')) return false;
  if (!arnNames(arn, sentArn === undefined ? sent : read, prefixes)) return false;
  return (
    ownArns === undefined ||
    ownArns.some((value) => {
      const own = parseArn(value);
      return (
        own !== undefined &&
        own.account !== '' &&
        own.partition === arn.partition &&
        own.account === arn.account &&
        own.region === arn.region
      );
    })
  );
}

/** The one baseline spelling of `item`, unless either list already holds the match on its own. */
function matchingSpelling(
  baseline: readonly unknown[],
  aws: readonly unknown[],
  item: string,
  same: (sent: string) => boolean
): string | undefined {
  if (baseline.includes(item)) return undefined;
  const matches = baseline.filter(
    (sent): sent is string => typeof sent === 'string' && !aws.includes(sent) && same(sent)
  );
  return matches.length === 1 ? matches[0] : undefined;
}

function foldEnum(value: string): string {
  return value.replace(/[_-]/g, '').toUpperCase();
}

const sameEnum = (sent: string, read: string): boolean => foldEnum(sent) === foldEnum(read);

function alignSpelling(
  baseline: unknown,
  aws: unknown,
  path: readonly string[],
  same: (sent: string, read: string) => boolean
): unknown {
  const [segment, ...rest] = path;
  if (segment === undefined) {
    return typeof baseline === 'string' && typeof aws === 'string' && same(baseline, aws)
      ? baseline
      : aws;
  }
  if (segment === '*') {
    if (!Array.isArray(baseline) || !Array.isArray(aws)) return aws;
    if (rest.length > 0) {
      return mapChanged(aws, (item, i) => alignSpelling(baseline[i], item, rest, same));
    }
    return mapChanged(aws, (item) =>
      typeof item === 'string'
        ? (matchingSpelling(baseline, aws, item, (sent) => same(sent, item)) ?? item)
        : item
    );
  }
  if (!isPlainObject(baseline) || !isPlainObject(aws)) return aws;
  if (!holds(baseline, segment) || !holds(aws, segment)) return aws;
  const next = alignSpelling(baseline[segment], aws[segment], rest, same);
  return next === aws[segment] ? aws : { ...aws, [segment]: next };
}

const isZero = (value: unknown): boolean => value === 0 || value === '0';

function withOmitted(
  baseline: unknown,
  aws: unknown,
  path: readonly string[],
  omitted: (value: unknown) => boolean
): unknown {
  const [segment, ...rest] = path;
  if (segment === undefined) return aws;
  if (segment === '*') {
    if (!Array.isArray(baseline) || !Array.isArray(aws)) return aws;
    return mapChanged(aws, (item, i) => withOmitted(baseline[i], item, rest, omitted));
  }
  if (!isPlainObject(baseline) || !isPlainObject(aws) || !holds(baseline, segment)) return aws;
  if (rest.length > 0) {
    if (!holds(aws, segment)) return aws;
    const next = withOmitted(baseline[segment], aws[segment], rest, omitted);
    return next === aws[segment] ? aws : { ...aws, [segment]: next };
  }
  return omitted(baseline[segment]) && !holds(aws, segment)
    ? { ...aws, [segment]: baseline[segment] }
    : aws;
}

function withoutFilled(
  baseline: unknown,
  aws: unknown,
  path: readonly string[],
  row: FilledOnRead
): unknown {
  const [segment, ...rest] = path;
  if (segment === undefined) return withoutFilledMembers(baseline, aws, row.members);
  if (segment === '*') {
    if (!Array.isArray(baseline) || !Array.isArray(aws)) return aws;
    const pairs = row.unordered
      ? pairsByContent(baseline, aws, row.members)
      : aws.map((_item, i) => pairedElement(baseline, aws, i, row.by));
    return ownElementsOr(
      aws,
      baseline,
      pairs,
      mapChanged(aws, (item, i) => withoutFilled(pairs[i], item, rest, row))
    );
  }
  if (!isPlainObject(baseline) || !isPlainObject(aws) || !holds(aws, segment)) return aws;
  const next = withoutFilled(baseline[segment], aws[segment], rest, row);
  return next === aws[segment] ? aws : { ...aws, [segment]: next };
}

function withoutFilledMembers(
  baseline: unknown,
  aws: unknown,
  members: Readonly<Record<string, unknown>>
): unknown {
  if (!isPlainObject(baseline) || !isPlainObject(aws)) return aws;
  const own = Object.fromEntries(
    Object.entries(aws).filter(
      ([key, value]) =>
        holds(baseline, key) ||
        !Object.hasOwn(members, key) ||
        !(members[key] === ANY_VALUE || sameFilledValue(value, members[key]))
    )
  );
  return sameContent(baseline, own) ? own : aws;
}

/** Like `withoutFilled`, only when the elements left are the baseline's own. */
function withoutFilledElements(
  baseline: unknown,
  aws: unknown,
  path: readonly string[],
  elements: readonly Readonly<Record<string, unknown>>[],
  within: { readonly key: string; readonly value: string } | undefined
): unknown {
  const [segment, ...rest] = path;
  if (segment === '*') {
    if (!Array.isArray(baseline) || !Array.isArray(aws)) return aws;
    const pairs = aws.map((_item, i) => pairedElement(baseline, aws, i, within?.key));
    return ownElementsOr(
      aws,
      baseline,
      pairs,
      mapChanged(aws, (item, i) => withoutFilledElements(pairs[i], item, rest, elements, within))
    );
  }
  if (segment !== undefined) {
    if (!isPlainObject(baseline) || !isPlainObject(aws)) return aws;
    if (!holds(aws, segment)) return aws;
    if (rest.length === 0 && within !== undefined) {
      if (baseline[within.key] !== within.value || aws[within.key] !== within.value) return aws;
      const read = aws[segment];
      if (!holds(baseline, segment) && Array.isArray(read)) {
        const filledIn = read.every((item) => elements.some((e) => sameFilledValue(item, e)));
        return filledIn ? { ...aws, [segment]: undefined } : aws;
      }
    }
    if (!holds(baseline, segment)) return aws;
    const next = withoutFilledElements(baseline[segment], aws[segment], rest, elements, within);
    return next === aws[segment] ? aws : { ...aws, [segment]: next };
  }
  if (!Array.isArray(baseline) || !Array.isArray(aws)) return aws;
  if (!baseline.every(isPlainObject) || !aws.every(isPlainObject)) return aws;
  const named = new Set(baseline.map((item) => item['Name']));
  const own = aws.filter(
    (item) => named.has(item['Name']) || !elements.some((filled) => sameFilledValue(item, filled))
  );
  if (own.length !== baseline.length) return aws;
  const matched = baseline.every((item) => {
    const live = own.filter((other) => other['Name'] === item['Name']);
    return live.length === 1 && (sameFilledValue(item, live[0]) || sameContent(item, live[0]));
  });
  return matched ? baseline : aws;
}

/** Also an object holding only empty containers: a read drops that whole. */
function isEmptyContainer(value: unknown): boolean {
  return Array.isArray(value)
    ? value.length === 0
    : isPlainObject(value) && Object.values(value).every(isEmptyContainer);
}

/**
 * A pool returns every standard attribute, not only the declared ones, and prefixes a custom one.
 * AWS lets nobody change or remove an attribute, so only one added outside cdkd can differ.
 */
function alignUserPoolSchema(
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>
): Record<string, unknown> {
  const sent = baseline['Schema'];
  const read = aws['Schema'];
  if (!Array.isArray(sent) || !Array.isArray(read)) return aws;
  if (!read.every(isPlainObject) || !sent.every(isPlainObject)) return aws;
  // Only a read holds `sub`: such a baseline already uses AWS's spelling.
  if (sent.some((a) => a['Name'] === 'sub')) return aws;
  const unmatched = new Set(read);
  const aligned: unknown[] = [];
  for (const attribute of sent) {
    const name = attribute['Name'];
    const prefix = attribute['DeveloperOnlyAttribute'] === true ? 'dev:custom:' : 'custom:';
    const live =
      read.find((a) => a['Name'] === name) ??
      read.find((a) => typeof name === 'string' && a['Name'] === `${prefix}${name}`);
    if (live === undefined || !unmatched.delete(live)) return aws;
    aligned.push(
      coversDeclared({ ...ATTRIBUTE_DEFAULTS, ...attribute, Name: live['Name'] }, live)
        ? attribute
        : live
    );
  }
  for (const attribute of unmatched) {
    if (!isUntouchedStandardAttribute(attribute)) aligned.push(attribute);
  }
  return { ...aws, Schema: aligned };
}

const ATTRIBUTE_DEFAULTS = { Required: false, Mutable: true };

function isUntouchedStandardAttribute(attribute: Record<string, unknown>): boolean {
  const name = attribute['Name'];
  if (name === 'sub') return true;
  return (
    typeof name === 'string' &&
    !name.includes(':') &&
    attribute['Required'] !== true &&
    attribute['Mutable'] !== false
  );
}

/** --accept records a list whole: beside a changed, added or removed element all keep theirs. */
function ownElementsOr(
  aws: readonly unknown[],
  baseline: readonly unknown[],
  pairs: readonly unknown[],
  own: readonly unknown[]
): readonly unknown[] {
  const same =
    own.length === baseline.length && own.every((item, i) => sameContent(pairs[i], item));
  return same ? own : aws;
}

function pairsByContent(
  baseline: readonly unknown[],
  aws: readonly unknown[],
  members: Readonly<Record<string, unknown>>
): readonly unknown[] {
  const left = [...baseline];
  return aws.map((item) => {
    const at = left.findIndex((own) => sameContent(own, withoutFilledMembers(own, item, members)));
    return at < 0 ? undefined : left.splice(at, 1)[0];
  });
}

function pairedElement(
  baseline: readonly unknown[],
  aws: readonly unknown[],
  index: number,
  by: string | undefined
): unknown {
  if (by === undefined) return baseline[index];
  const item = aws[index];
  if (!isPlainObject(item) || !holds(item, by)) return undefined;
  const same = (other: unknown): boolean => isPlainObject(other) && other[by] === item[by];
  const matches = baseline.filter(same);
  return matches.length === 1 && aws.filter(same).length === 1 ? matches[0] : undefined;
}

function coversDeclared(sent: unknown, read: unknown): boolean {
  if (Array.isArray(sent)) {
    return (
      Array.isArray(read) &&
      sent.length === read.length &&
      (sameScalars(sent, read) || sent.every((item, i) => coversDeclared(item, read[i])))
    );
  }
  if (isPlainObject(sent)) {
    return Object.entries(sent).every(
      ([key, value]) =>
        value === undefined || (isPlainObject(read) && coversDeclared(value, read[key]))
    );
  }
  return sent === read || sameScalarText(sent, read);
}

/** AWS returns some lists in its own order; where order matters, the comparison still reports it. */
function sameScalars(a: readonly unknown[], b: readonly unknown[]): boolean {
  return [...a, ...b].every((item) => typeof item !== 'object') && sameFilledValue(a, b);
}

function sameContent(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) {
    const left: unknown[] = [...b];
    return (
      a.length === b.length &&
      a.every((item) => {
        const at = left.findIndex((other) => sameContent(item, other));
        if (at >= 0) left.splice(at, 1);
        return at >= 0;
      })
    );
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].every((key) =>
      sameContent(a[key], b[key])
    );
  }
  return a === b || sameScalarText(a, b);
}

function mapChanged(
  list: readonly unknown[],
  map: (item: unknown, index: number) => unknown
): readonly unknown[] {
  const next = list.map(map);
  return next.some((item, i) => item !== list[i]) ? next : list;
}

function holds(value: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(value, key) && value[key] !== undefined && value[key] !== null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' && value !== null && !Array.isArray(value) && hasPlainPrototype(value)
  );
}

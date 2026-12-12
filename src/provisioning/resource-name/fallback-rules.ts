import { coerceCfnBoolean } from '../config-shape.js';
import type { ResourceNameOptions } from './generate.js';

/**
 * How cdkd names one type's resource when the template does not.
 *
 * The ONE generator per type (go-to-k/cdkd#5095): the SDK provider calls
 * `generatedNameFor` and a Cloud Control create fills the same name
 * through `applyDefaultNameForFallback`, so a resource gets the same
 * name on either route. The only differences are `legacy`'s, each kept so
 * that no stack without an instance id changes a name it already generates.
 */
export interface GeneratedNameRule {
  nameProperty: string;
  options: ResourceNameOptions;
  /** Put before the generated name: a log group's `/cdkd/`. */
  prefix?: string;
  /**
   * A directory bucket: the name ends with the required `--<zone id>--x-s3`,
   * and `options.maxLength` bounds the whole name.
   */
  zoneSuffix?: true;
  /**
   * A prefix the service refuses a name to start with (a security group's
   * `sg-`): a generated name starting with it, case-insensitively, drops the
   * prefix's last character (`sg-app-...` becomes `sgapp-...`). Several
   * prefixes: the first one the name starts with.
   */
  refusedPrefix?: string | readonly string[];
  /**
   * `nameProperty` is a key of this object property, not of the resource's
   * top level (a Glue connection's `ConnectionInput.Name`).
   */
  nestedIn?: string;
  /**
   * Characters the name must leave free under `options.maxLength` for these
   * properties, for a name AWS derives from it (go-to-k/cdkd#5984: an
   * express-configuration DBCluster's writer `<cluster>-instance-1` is itself
   * at most 63). Read by both routes, so they keep naming it alike.
   */
  reservedLength?: (properties: Record<string, unknown>) => number;
  /**
   * A suffix the service requires the name to end with for these properties
   * (go-to-k/cdkd#6100: a FIFO queue's `.fifo`). It counts toward
   * `options.maxLength` and survives truncation. Read by both routes, so they
   * keep naming it alike.
   */
  nameSuffix?: (properties: Record<string, unknown>) => string;
  /**
   * The service refuses `-` in the name: each `-` of the generated name
   * becomes this (go-to-k/cdkd#8086: a Backup report plan's `_`). Read by
   * both routes.
   */
  separator?: '_';
  /**
   * A stack WITHOUT an instance id (a legacy stack) keeps what each route
   * generated before go-to-k/cdkd#5095. A stack with one always uses the rule.
   */
  legacy?: {
    /**
     * The SDK provider sent the bare logical id (`AWS::CodeBuild::Project`,
     * the security group, trail, Glue and Firehose types).
     */
    sdk?: 'logicalId';
    /**
     * The Cloud Control create filled nothing (`'none'`: the handler named the
     * resource), or a name under these options.
     */
    cloudControl?: 'none' | ResourceNameOptions;
  };
  /**
   * The entry does not admit its type to orphan adoption
   * (`explicitNamePropertyFor`): a type added for its generated name
   * alone, never checked against `ADOPTION_REFUSED_TYPES`' three tests.
   */
  notAdopted?: true;
}

/**
 * go-to-k/cdkd#6100: `.fifo` when `property` reads true, as CloudFormation
 * reads a boolean (`'true'` too), for a FIFO queue's or topic's name.
 */
function fifoSuffix(property: string): (properties: Record<string, unknown>) => string {
  return (properties) => (coerceCfnBoolean(properties[property]) === true ? '.fifo' : '');
}

/**
 * The generated-name rule of every type cdkd names (see
 * {@link GeneratedNameRule}).
 *
 * A Cloud Control create fills the name from here, for a type with an SDK
 * provider (its provider names the resource with the same rule) and for one
 * without: `AWS::Lambda::CapacityProvider`'s Cloud Control create handler fails
 * without a name its schema leaves optional (issue #3174). The name is filled
 * on a create only; the update path takes it back out
 * (`withoutGeneratedFallbackName`).
 *
 * `AWS::Events::EventBus` has no entry: its CloudFormation schema requires
 * `Name`, so neither route generates one (the SDK provider refuses a missing
 * name, and Cloud Control refuses it as CloudFormation does).
 */
export const FALLBACK_NAME_RULES: Record<string, GeneratedNameRule> = {
  // The SDK provider's pattern keeps `.`. A logical id or stack name never
  // holds one, so the Cloud Control fill names nothing differently.
  'AWS::S3::Bucket': {
    nameProperty: 'BucketName',
    options: { maxLength: 63, lowercase: true, allowedPattern: /[^a-z0-9.-]/g },
  },
  // go-to-k/cdkd#6100: SQS refuses a FIFO queue whose name does not end with
  // `.fifo`, and CloudFormation names an un-named one
  // `<stack>-<logicalId>-<random>.fifo`, the suffix inside the 80 characters.
  'AWS::SQS::Queue': {
    nameProperty: 'QueueName',
    options: { maxLength: 80 },
    nameSuffix: fifoSuffix('FifoQueue'),
  },
  // ...and SNS a FIFO topic's (an L1 `CfnTopic`; CDK names an L2 FIFO topic).
  'AWS::SNS::Topic': {
    nameProperty: 'TopicName',
    options: { maxLength: 256 },
    nameSuffix: fifoSuffix('FifoTopic'),
  },
  'AWS::Lambda::Function': { nameProperty: 'FunctionName', options: { maxLength: 64 } },
  'AWS::Lambda::LayerVersion': { nameProperty: 'LayerName', options: { maxLength: 64 } },
  // No SDK provider — Cloud Control only. The schema does not require the
  // name, yet a create without one fails with `Resource Handler Internal
  // Failure` (issue #3174). The schema's maxLength 140 is the ARN form's; the
  // service refuses a NAME over 64 (measured, go-to-k/cdkd#5064). The default
  // `allowedPattern` emits a subset of `[a-zA-Z0-9-_]+`.
  'AWS::Lambda::CapacityProvider': {
    nameProperty: 'CapacityProviderName',
    options: { maxLength: 64 },
  },
  // go-to-k/cdkd#6555: the same, for a metric stream (no SDK provider): the
  // schema leaves `Name` optional, and a create without one fails with
  // `Cannot invoke "java.lang.CharSequence.length()" because "this.text" is
  // null`. PutMetricStream takes 1-255 characters of `[A-Za-z0-9_-]` (255
  // accepted and 256 refused, measured); the default `allowedPattern` emits a
  // subset. No `legacy`: every Cloud Control create without a name failed, so
  // no legacy stack holds a handler-named stream to keep. Not adopted: added
  // for its generated name alone.
  'AWS::CloudWatch::MetricStream': {
    nameProperty: 'Name',
    options: { maxLength: 255 },
    notAdopted: true,
  },

  'AWS::IAM::Role': { nameProperty: 'RoleName', options: { maxLength: 64 } },
  'AWS::IAM::Policy': { nameProperty: 'PolicyName', options: { maxLength: 64 } },
  'AWS::IAM::ManagedPolicy': {
    nameProperty: 'ManagedPolicyName',
    options: { maxLength: 128 },
  },
  'AWS::IAM::User': { nameProperty: 'UserName', options: { maxLength: 64 } },
  'AWS::IAM::Group': { nameProperty: 'GroupName', options: { maxLength: 128 } },
  'AWS::IAM::InstanceProfile': {
    nameProperty: 'InstanceProfileName',
    options: { maxLength: 128 },
  },
  'AWS::DynamoDB::Table': { nameProperty: 'TableName', options: { maxLength: 255 } },
  'AWS::ECR::Repository': {
    nameProperty: 'RepositoryName',
    options: { maxLength: 256, lowercase: true },
  },
  'AWS::ECS::Cluster': { nameProperty: 'ClusterName', options: { maxLength: 255 } },
  'AWS::ECS::Service': { nameProperty: 'ServiceName', options: { maxLength: 255 } },
  // `/cdkd/` + 506 = 512. A legacy stack's Cloud Control fill had no prefix.
  'AWS::Logs::LogGroup': {
    nameProperty: 'LogGroupName',
    options: { maxLength: 506, allowedPattern: /[^a-zA-Z0-9-/_]/g },
    prefix: '/cdkd/',
    legacy: { cloudControl: { maxLength: 512 } },
  },
  // PutMetricAlarm: 1-255 characters.
  'AWS::CloudWatch::Alarm': { nameProperty: 'AlarmName', options: { maxLength: 255 } },
  'AWS::Events::Rule': { nameProperty: 'Name', options: { maxLength: 64 } },
  // PutAlarm: `\w[\w\-]*\w`, no stated length limit; CloudWatch's 255 is assumed.
  'AWS::Lightsail::Alarm': { nameProperty: 'AlarmName', options: { maxLength: 255 } },
  'AWS::Kinesis::Stream': { nameProperty: 'Name', options: { maxLength: 128 } },
  'AWS::StepFunctions::StateMachine': {
    nameProperty: 'StateMachineName',
    options: { maxLength: 80 },
  },
  'AWS::SecretsManager::Secret': {
    nameProperty: 'Name',
    options: { maxLength: 512, allowedPattern: /[^a-zA-Z0-9-/_]/g },
  },
  // go-to-k/cdkd#6272: no leading `/`, as CloudFormation names one. CDK builds
  // an auto-named parameter's ARN as `parameter/` + Ref, so `/<name>` granted
  // `parameter//<name>`, which matches nothing. SSM stores a one-level `/x` as
  // `x`, so an existing record's `/<name>` is the same parameter, which the
  // next deploy re-spells by re-deriving THIS rule's name
  // (`src/deployment/ssm-slashed-name-heal.ts`, go-to-k/cdkd#6274): a change
  // to these options stops that heal matching the names created under them.
  'AWS::SSM::Parameter': {
    nameProperty: 'Name',
    options: { maxLength: 1023, allowedPattern: /[^a-zA-Z0-9-/_]/g },
  },
  'AWS::Cognito::UserPool': { nameProperty: 'UserPoolName', options: { maxLength: 128 } },
  'AWS::ElastiCache::SubnetGroup': {
    nameProperty: 'CacheSubnetGroupName',
    options: { maxLength: 255, lowercase: true },
  },
  'AWS::ElastiCache::CacheCluster': {
    nameProperty: 'ClusterName',
    options: { maxLength: 40, lowercase: true },
  },
  'AWS::RDS::DBSubnetGroup': {
    nameProperty: 'DBSubnetGroupName',
    options: { maxLength: 255, lowercase: true },
  },
  'AWS::RDS::DBCluster': {
    nameProperty: 'DBClusterIdentifier',
    options: { maxLength: 63, lowercase: true },
    reservedLength: (properties) =>
      properties['WithExpressConfiguration'] === true ||
      properties['WithExpressConfiguration'] === 'true'
        ? '-instance-1'.length
        : 0,
  },
  'AWS::RDS::DBInstance': {
    nameProperty: 'DBInstanceIdentifier',
    options: { maxLength: 63, lowercase: true },
  },
  // DocumentDB — RDS-shaped API; same name constraints.
  'AWS::DocDB::DBSubnetGroup': {
    nameProperty: 'DBSubnetGroupName',
    options: { maxLength: 255, lowercase: true },
  },
  'AWS::DocDB::DBCluster': {
    nameProperty: 'DBClusterIdentifier',
    options: { maxLength: 63, lowercase: true },
  },
  'AWS::DocDB::DBInstance': {
    nameProperty: 'DBInstanceIdentifier',
    options: { maxLength: 63, lowercase: true },
  },
  // Neptune — RDS-shaped API; same name constraints.
  'AWS::Neptune::DBSubnetGroup': {
    nameProperty: 'DBSubnetGroupName',
    options: { maxLength: 255, lowercase: true },
  },
  'AWS::Neptune::DBCluster': {
    nameProperty: 'DBClusterIdentifier',
    options: { maxLength: 63, lowercase: true },
  },
  'AWS::Neptune::DBInstance': {
    nameProperty: 'DBInstanceIdentifier',
    options: { maxLength: 63, lowercase: true },
  },
  'AWS::ElasticLoadBalancingV2::LoadBalancer': {
    nameProperty: 'Name',
    options: { maxLength: 32 },
  },
  'AWS::ElasticLoadBalancingV2::TargetGroup': {
    nameProperty: 'Name',
    options: { maxLength: 32 },
  },
  'AWS::WAFv2::WebACL': { nameProperty: 'Name', options: { maxLength: 128 } },
  // CreateProject: 2-150 characters. A legacy stack's SDK provider named the
  // project after the bare logical id, and a Cloud Control create uses the
  // rule's name.
  'AWS::CodeBuild::Project': {
    nameProperty: 'Name',
    options: { maxLength: 150 },
    legacy: { sdk: 'logicalId' },
  },
  // The whole name, zone suffix included, is at most 63 characters. The Cloud
  // Control create reads the zone id from `LocationName`; without one it is
  // refused rather than sent a name AWS rejects.
  'AWS::S3Express::DirectoryBucket': {
    nameProperty: 'BucketName',
    options: { maxLength: 63, lowercase: true },
    zoneSuffix: true,
  },
  // go-to-k/cdkd#5095: the SDK provider generated these names and Cloud
  // Control had no rule. The schema REQUIRES the name of these three, so their
  // Cloud Control create failed on every stack.
  'AWS::CodeCommit::Repository': { nameProperty: 'RepositoryName', options: { maxLength: 100 } },
  'AWS::RDS::DBProxy': { nameProperty: 'DBProxyName', options: { maxLength: 64 } },
  'AWS::RDS::DBProxyEndpoint': {
    nameProperty: 'DBProxyEndpointName',
    options: { maxLength: 64 },
  },
  // go-to-k/cdkd#5309: the SDK provider refused a missing name, which the
  // schema leaves optional (CloudFormation generates one). 3-63 characters of
  // lowercase letters, digits and `-`: the generator emits that, a stack name
  // starts with a letter, and the suffix is hex. A legacy stack's Cloud
  // Control create still leaves the name to the handler.
  'AWS::S3Vectors::VectorBucket': {
    nameProperty: 'VectorBucketName',
    options: { maxLength: 63, lowercase: true },
    legacy: { cloudControl: 'none' },
    notAdopted: true,
  },
  // go-to-k/cdkd#5348: the same, for a Cloud Map service. CreateService takes
  // DNS labels of `[a-zA-Z0-9_-]`, each at most 63 characters, starting and
  // ending with a letter, digit or `_`: the generator emits one label of
  // letters, digits and `-` that starts with a stack name and ends with the
  // hex suffix or the logical id. The schema sets no limit.
  'AWS::ServiceDiscovery::Service': {
    nameProperty: 'Name',
    options: { maxLength: 63 },
    legacy: { cloudControl: 'none' },
    notAdopted: true,
  },
  // The same, for an EventBridge archive: the SDK provider names an archive
  // the template does not (CloudFormation generates one). CreateArchive takes
  // 1-48 characters of `[.\-_A-Za-z0-9]`, which the generator emits. A legacy
  // stack's Cloud Control create still leaves the name to the handler.
  'AWS::Events::Archive': {
    nameProperty: 'ArchiveName',
    options: { maxLength: 48 },
    legacy: { cloudControl: 'none' },
    notAdopted: true,
  },
  // The same, for an SSM document (go-to-k/cdkd#8052): CreateDocument takes
  // 3-128 characters of `[a-zA-Z0-9_\-.]`, which the generator emits, and
  // refuses a name starting with `aws-`, `amazon` or `amzn`, in any case, while
  // `aws`, `amazo` and `amz` alone pass (measured us-east-1, 2026-12-11; CloudFormation's
  // handler drops such a stack name from the names it generates). A legacy
  // stack's Cloud Control create still leaves the name to the handler.
  'AWS::SSM::Document': {
    nameProperty: 'Name',
    options: { maxLength: 128 },
    refusedPrefix: ['aws-', 'amazon', 'amzn'],
    legacy: { cloudControl: 'none' },
    notAdopted: true,
  },
  // go-to-k/cdkd#8063: no SDK provider. The schemas leave `Name` optional, and
  // the Cloud Control handler names an un-named one `random-<uuid>` on EACH
  // invocation: the create's re-invocation re-sends it under the same client
  // token with another name, and VPC Lattice refuses that ("The request uses
  // the same client token as a previous, but non-identical request"; measured,
  // ap-northeast-1, 2026-12-11: an `IP` target group in a VPC, 2 of 2 deploys,
  // and a service with no properties, 1 direct create; other target group
  // types were not measured). CloudFormation names one
  // `<stack>-<logical id>-<random>`, lowercased. The schemas take 3-128 (target
  // group) / 3-40 (service) characters of `[a-z0-9-]` with no leading,
  // trailing or doubled `-`, which the generator emits, and refuse a name
  // starting `tg-` / `svc-`. No `legacy`: every MEASURED un-named create
  // failed. A legacy stack holding a handler-named one of an unmeasured shape
  // keeps it: the name is filled on a create only, and the update path takes
  // it back out. A service network, listener and
  // rule create in one invocation (measured), so the handler still names them
  // (tests/unit/provisioning/vpclattice-generated-name-8063.test.ts).
  'AWS::VpcLattice::TargetGroup': {
    nameProperty: 'Name',
    options: { maxLength: 128, lowercase: true },
    refusedPrefix: 'tg-',
    notAdopted: true,
  },
  'AWS::VpcLattice::Service': {
    nameProperty: 'Name',
    options: { maxLength: 40, lowercase: true },
    refusedPrefix: 'svc-',
    notAdopted: true,
  },
  // go-to-k/cdkd#8086: no SDK provider. The schemas leave the name optional,
  // and the Cloud Control handler names an un-named one with a random string
  // (`<25>-<12>` of `[a-z0-9]`, `[A-Za-z0-9]` for DMS) that may start with a
  // digit, which these services refuse: "Identifiers must begin with a
  // letter". Measured us-east-1, 2026-12-12: a direct un-named create of each
  // type marked (m) got such a name, and a DocumentDB subscription, a DMS
  // endpoint and certificate and a Backup report plan were refused on a
  // digit-first one; the API refuses a digit-first name for every (m) type. The rest share the services' rule
  // ("must begin with a letter") and were not created un-named (each takes
  // minutes and a billed instance, or, for a DMS subnet group, an
  // account-level role): cdkd names them as CloudFormation would rather than
  // leave the first character to chance. The generator emits a stack name
  // first, which starts with a letter, and no doubled or trailing `-`.
  // A handler that names the resource `<letter...>-<random>` was measured to
  // be safe and keeps naming it (RDS `rds-`, Neptune, a Redshift parameter
  // group `<letter>-`): tests/unit/provisioning/cc-handler-name-first-letter-8086.test.ts.
  // No `legacy`: the name is filled on a create only, and the update path
  // takes it back out, so a resource already named by the handler keeps its name.
  // (m) 255 accepted, 256 refused (measured); stored lowercase.
  'AWS::DAX::ParameterGroup': {
    nameProperty: 'ParameterGroupName',
    options: { maxLength: 255, lowercase: true },
    notAdopted: true,
  },
  // (m) 255 accepted, 256 refused (measured).
  'AWS::DAX::SubnetGroup': {
    nameProperty: 'SubnetGroupName',
    options: { maxLength: 255, lowercase: true },
    notAdopted: true,
  },
  // CreateCluster: 1-20 characters.
  'AWS::DAX::Cluster': {
    nameProperty: 'ClusterName',
    options: { maxLength: 20, lowercase: true },
    notAdopted: true,
  },
  // (m) The issue's case: "Invalid cluster parameter group name: 4yrb...".
  'AWS::DocDB::DBClusterParameterGroup': {
    nameProperty: 'Name',
    options: { maxLength: 255, lowercase: true },
    notAdopted: true,
  },
  // (m) "Invalid subscription name: 7yg8..." (measured).
  'AWS::DocDB::EventSubscription': {
    nameProperty: 'SubscriptionName',
    options: { maxLength: 255, lowercase: true },
    notAdopted: true,
  },
  // (m) 255 accepted, 256 refused (measured; the schema says "less than 255").
  'AWS::DMS::EventSubscription': {
    nameProperty: 'SubscriptionName',
    options: { maxLength: 255 },
    notAdopted: true,
  },
  // (m) "The parameter EndpointIdentifier is not a valid identifier" (measured);
  // 255 accepted, 256 refused.
  'AWS::DMS::Endpoint': {
    nameProperty: 'EndpointIdentifier',
    options: { maxLength: 255, lowercase: true },
    notAdopted: true,
  },
  // (m) 1 of 3 un-named creates refused ("Identifiers must begin with a
  // letter", measured).
  'AWS::DMS::Certificate': {
    nameProperty: 'CertificateIdentifier',
    options: { maxLength: 255, lowercase: true },
    notAdopted: true,
  },
  // A digit-first identifier is refused (measured); stored lowercase.
  'AWS::DMS::ReplicationSubnetGroup': {
    nameProperty: 'ReplicationSubnetGroupIdentifier',
    options: { maxLength: 255, lowercase: true },
    notAdopted: true,
  },
  // 1-63 characters, stored lowercase.
  'AWS::DMS::ReplicationInstance': {
    nameProperty: 'ReplicationInstanceIdentifier',
    options: { maxLength: 63, lowercase: true },
    notAdopted: true,
  },
  'AWS::DMS::ReplicationTask': {
    nameProperty: 'ReplicationTaskIdentifier',
    options: { maxLength: 255, lowercase: true },
    notAdopted: true,
  },
  // 1-40 characters, stored lowercase.
  'AWS::ElastiCache::ReplicationGroup': {
    nameProperty: 'ReplicationGroupId',
    options: { maxLength: 40, lowercase: true },
    notAdopted: true,
  },
  // 1-63 characters, lowercase.
  'AWS::Redshift::Cluster': {
    nameProperty: 'ClusterIdentifier',
    options: { maxLength: 63, lowercase: true },
    notAdopted: true,
  },
  // 3-28 characters of `[a-z0-9-]`, starting with a lowercase letter.
  'AWS::OpenSearchService::Domain': {
    nameProperty: 'DomainName',
    options: { maxLength: 28, lowercase: true },
    notAdopted: true,
  },
  'AWS::Elasticsearch::Domain': {
    nameProperty: 'DomainName',
    options: { maxLength: 28, lowercase: true },
    notAdopted: true,
  },
  // 1-63 characters, RDS's identifier rule. Unmeasured: other RDS handlers
  // name theirs `rds-...` (measured), so this rule may be unneeded, and it is
  // harmless.
  'AWS::RDS::DBShardGroup': {
    nameProperty: 'DBShardGroupIdentifier',
    options: { maxLength: 63, lowercase: true },
    notAdopted: true,
  },
  'AWS::NeptuneGraph::Graph': {
    nameProperty: 'GraphName',
    options: { maxLength: 63, lowercase: true },
    notAdopted: true,
  },
  // 3-40 characters.
  'AWS::Timestream::InfluxDBInstance': {
    nameProperty: 'Name',
    options: { maxLength: 40, lowercase: true },
    notAdopted: true,
  },
  'AWS::Timestream::InfluxDBCluster': {
    nameProperty: 'Name',
    options: { maxLength: 40, lowercase: true },
    notAdopted: true,
  },
  // (m) 1-256 characters of `[a-zA-Z0-9_]`, starting with a letter: the
  // handler's mixed-case random name was refused ("Report plan names must ...
  // start with a letter", measured), so the generator's `-` becomes `_`.
  'AWS::Backup::ReportPlan': {
    nameProperty: 'ReportPlanName',
    options: { maxLength: 256 },
    separator: '_',
    notAdopted: true,
  },
  // (m) The same rule and handler shape (an un-named create got
  // `vd8CSrKX..._...`).
  'AWS::Backup::Framework': {
    nameProperty: 'FrameworkName',
    options: { maxLength: 256 },
    separator: '_',
    notAdopted: true,
  },
  // The schema's pattern: `[a-z][a-z0-9-]+`, at most 28.
  'AWS::ObservabilityAdmin::TelemetryPipelines': {
    nameProperty: 'Name',
    options: { maxLength: 28, lowercase: true },
    notAdopted: true,
  },
  // The schema's pattern: `^[a-z][a-z0-9-]{2,31}$`.
  'AWS::OpenSearchServerless::SecurityConfig': {
    nameProperty: 'Name',
    options: { maxLength: 32, lowercase: true },
    notAdopted: true,
  },
  // ...and the handler named these, which a legacy stack keeps.
  'AWS::Scheduler::Schedule': {
    nameProperty: 'Name',
    options: { maxLength: 64 },
    legacy: { cloudControl: 'none' },
  },
  'AWS::AutoScaling::AutoScalingGroup': {
    nameProperty: 'AutoScalingGroupName',
    options: { maxLength: 255 },
    legacy: { cloudControl: 'none' },
  },
  'AWS::DynamoDB::GlobalTable': {
    nameProperty: 'TableName',
    options: { maxLength: 255 },
    legacy: { cloudControl: 'none' },
  },
  'AWS::ECS::TaskDefinition': {
    nameProperty: 'Family',
    options: { maxLength: 255 },
    legacy: { cloudControl: 'none' },
    notAdopted: true,
  },
  'AWS::Lambda::NetworkConnector': {
    nameProperty: 'Name',
    options: { maxLength: 64 },
    legacy: { cloudControl: 'none' },
    notAdopted: true,
  },
  'AWS::Pipes::Pipe': {
    nameProperty: 'Name',
    options: { maxLength: 64 },
    legacy: { cloudControl: 'none' },
    notAdopted: true,
  },
  // go-to-k/cdkd#5095: the SDK provider sent the bare logical id, unique per
  // VPC / account and region only, so two stacks with one logical id, or a
  // replacement, collided. A legacy stack keeps it; its Cloud Control create
  // still leaves the name to the handler. None was ever admitted to adoption.
  // CreateSecurityGroup: up to 255 characters, not starting with `sg-`.
  'AWS::EC2::SecurityGroup': {
    nameProperty: 'GroupName',
    options: { maxLength: 255 },
    refusedPrefix: 'sg-',
    legacy: { sdk: 'logicalId', cloudControl: 'none' },
    notAdopted: true,
  },
  // 3-128 characters, letters, digits, `.`, `_`, `-`, starting and ending with
  // a letter or digit: the generator emits `[a-zA-Z0-9-]`, a stack name starts
  // with a letter, and the suffix is hex.
  'AWS::CloudTrail::Trail': {
    nameProperty: 'TrailName',
    options: { maxLength: 128 },
    legacy: { sdk: 'logicalId', cloudControl: 'none' },
    notAdopted: true,
  },
  // Glue names: 1-255 characters (CreateJob / CreateCrawler / CreateTrigger /
  // CreateConnection `Name`).
  'AWS::Glue::Job': {
    nameProperty: 'Name',
    options: { maxLength: 255 },
    legacy: { sdk: 'logicalId', cloudControl: 'none' },
    notAdopted: true,
  },
  'AWS::Glue::Crawler': {
    nameProperty: 'Name',
    options: { maxLength: 255 },
    legacy: { sdk: 'logicalId', cloudControl: 'none' },
    notAdopted: true,
  },
  // Budgets allows 100 characters. Cloud Control had no handlers for the type
  // until 2026-09, so there is no legacy Cloud Control name to keep.
  'AWS::Budgets::Budget': {
    nameProperty: 'BudgetName',
    nestedIn: 'Budget',
    options: { maxLength: 100, allowedPattern: /[^a-zA-Z0-9\-_.]/g },
    notAdopted: true,
  },
  'AWS::Glue::Connection': {
    nameProperty: 'Name',
    nestedIn: 'ConnectionInput',
    options: { maxLength: 255 },
    legacy: { sdk: 'logicalId', cloudControl: 'none' },
    notAdopted: true,
  },
  'AWS::Glue::Trigger': {
    nameProperty: 'Name',
    options: { maxLength: 255 },
    legacy: { sdk: 'logicalId', cloudControl: 'none' },
    notAdopted: true,
  },
  // go-to-k/cdkd#7366: the SDK provider refused a workflow without `Name`
  // (CloudFormation generates one), so it has no legacy SDK name to keep.
  'AWS::Glue::Workflow': {
    nameProperty: 'Name',
    options: { maxLength: 255 },
    legacy: { cloudControl: 'none' },
    notAdopted: true,
  },
  // go-to-k/cdkd#7366: the SDK provider refused a stage without `StageName`
  // (CloudFormation generates one), so it has no legacy SDK name to keep.
  // CreateStage takes `[a-zA-Z0-9_-]` up to 128 characters (128 accepted, 129
  // refused, measured 2026-12-01); the default `allowedPattern` emits a subset.
  'AWS::ApiGateway::Stage': {
    nameProperty: 'StageName',
    options: { maxLength: 128 },
    legacy: { cloudControl: 'none' },
    notAdopted: true,
  },
  // 1-64 characters of `[a-zA-Z0-9._-]`.
  'AWS::KinesisFirehose::DeliveryStream': {
    nameProperty: 'DeliveryStreamName',
    options: { maxLength: 64 },
    legacy: { sdk: 'logicalId', cloudControl: 'none' },
    notAdopted: true,
  },
};

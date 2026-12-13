/**
 * How a type's colliding name is read from a property bag, for
 * {@link reverseReplacementNewHoldsName}. `name` lists alternative paths (the
 * first that yields a name wins); `scope` lists the properties that place the
 * name — two resources of one name in different scopes are two resources, so
 * a scope that differs means the new resource cannot hold the old one's name.
 * An absent scope property reads as `scopeDefaults[i]` when one is given.
 */
export interface NameKey {
  readonly name: ReadonlyArray<readonly string[]>;
  readonly scope?: ReadonlyArray<readonly string[]>;
  readonly scopeDefaults?: ReadonlyArray<string | undefined>;
}

export const flat = (property: string): NameKey => ({ name: [[property]] });

/**
 * A per-type table's OWN entry: a resource type is template text, and an
 * inherited key (`constructor`, `__proto__`, `toString`) must read as absent,
 * never as an entry.
 */
export function ownEntry<T>(table: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

/**
 * go-to-k/cdkd#8124: a name key MEASURED on AWS for a type with no SDK provider
 * (so created through Cloud Control) whose single, create-only primary
 * identifier is its name. Each row licenses `--replace`'s delete-first and the
 * rollback's reverse-replacement delete, so it is added only after a
 * measurement showed all three of: the Cloud Control identifier IS the declared
 * name (the read model echoes it); a second create of the same name fails with
 * the handler code `AlreadyExists`, the one Cloud Control code
 * `isNameCollisionErrorFrom` credits; and whether the name space folds case
 * (a case-only variant created a SECOND resource, or the pattern refuses
 * upper case). `evidence` cites that measurement: date, region, and AWS's
 * collision text.
 */
export interface MeasuredNameKey {
  readonly property: string;
  /**
   * A create-only property that places the name, kept as a SCOPE when the
   * measurement did not show the name unique across it: a scope move then
   * reads as another resource and refuses, never as the same name.
   */
  readonly scope?: string;
  readonly evidence: string;
}

export const MEASURED_STATEFUL_NAME_KEYS: Readonly<Record<string, MeasuredNameKey>> = {
  'AWS::Backup::BackupVault': {
    property: 'BackupVaultName',
    evidence:
      '2026-12-12 us-east-1: AlreadyExists "Backup vault with the same name already exists"; ' +
      'a case-only variant created a second vault (case-sensitive)',
  },
  'AWS::Backup::LogicallyAirGappedBackupVault': {
    property: 'BackupVaultName',
    evidence:
      '2026-12-12 us-east-1: AlreadyExists "Backup vault with the same name already exists"; ' +
      'a case-only variant created a second vault (case-sensitive)',
  },
  'AWS::CloudFront::KeyValueStore': {
    property: 'Name',
    evidence:
      "2026-12-12 us-east-1: AlreadyExists \"Resource of type 'AWS::CloudFront::KeyValueStore' " +
      'with identifier ... already exists." (CloudFront 409); a case-only variant created a ' +
      'second store (case-sensitive)',
  },
  'AWS::CustomerProfiles::Domain': {
    property: 'DomainName',
    evidence:
      '2026-12-12 us-east-1: AlreadyExists "Domain <name> already exists"; a case-only variant ' +
      'created a second domain (case-sensitive)',
  },
  'AWS::ECR::PublicRepository': {
    property: 'RepositoryName',
    evidence:
      "2026-12-12 us-east-1: AlreadyExists \"Resource of type 'AWS::ECR::PublicRepository' with " +
      "identifier '<name>' already exists.\"; the pattern refuses upper case",
  },
  'AWS::EKS::Cluster': {
    property: 'Name',
    evidence:
      '2026-12-12 us-east-1: AlreadyExists "Cluster already exists with name: <name>" (EKS 409); ' +
      'a case-only variant created a second cluster (case-sensitive)',
  },
  // The identifier is stored lower-cased (Cloud Control reads it back as
  // `l8124arg...` for a create of `L8124aRg...`), and a create of the
  // lower-cased spelling collided too: a case-insensitive name space.
  'AWS::ElastiCache::ReplicationGroup': {
    property: 'ReplicationGroupId',
    evidence:
      "2026-12-12 us-east-1: AlreadyExists \"Resource of type 'AWS::ElastiCache::ReplicationGroup' " +
      "with identifier '<lower-cased name>' already exists.\"; the lower-cased spelling collided " +
      'too (case-insensitive)',
  },
  'AWS::ElastiCache::ServerlessCache': {
    property: 'ServerlessCacheName',
    evidence:
      '2026-12-12 us-east-1: AlreadyExists "Serverless Cache already exists"; the lower-cased ' +
      'spelling collided too (case-insensitive)',
  },
  // The two domain types share one name space (an Elasticsearch create of an
  // OpenSearch domain's name failed `AlreadyExists` too); a `Type` change
  // between them still refuses, as `SHARED_NAME_SPACES` does not list them.
  'AWS::Elasticsearch::Domain': {
    property: 'DomainName',
    evidence:
      '2026-12-12 us-east-1: AlreadyExists "Domain <name> already exists"; the pattern refuses ' +
      'upper case',
  },
  'AWS::KinesisVideo::Stream': {
    property: 'Name',
    evidence:
      '2026-12-12 us-east-1: AlreadyExists "The stream <name> already exists."; a case-only ' +
      'variant created a second stream (case-sensitive)',
  },
  'AWS::Lightsail::Bucket': {
    property: 'BucketName',
    evidence:
      "2026-12-12 us-east-1: AlreadyExists \"Resource of type 'Bucket' with identifier '<name>' " +
      'already exists."; the pattern refuses upper case',
  },
  // go-to-k/cdkd#8246: each identifier below is the name alone, so the name
  // space spans the region and no create-only parent is kept as a scope; a
  // second create in another AvailabilityZone (disk, database) or of a
  // snapshot of another source collided too.
  'AWS::Lightsail::Database': {
    property: 'RelationalDatabaseName',
    evidence:
      "2026-12-14 us-east-1: AlreadyExists \"Resource of type 'RelationalDatabase' with " +
      "identifier '<name>' already exists.\" (in another AvailabilityZone too); a case-only " +
      'variant created a second database (case-sensitive)',
  },
  'AWS::Lightsail::DatabaseSnapshot': {
    property: 'RelationalDatabaseSnapshotName',
    evidence:
      "2026-12-14 us-east-1: AlreadyExists \"Resource of type 'RelationalDatabaseSnapshot' with " +
      "identifier '<name>' already exists.\" (naming another RelationalDatabaseName too); a " +
      'case-only variant created a second snapshot (case-sensitive)',
  },
  'AWS::Lightsail::Disk': {
    property: 'DiskName',
    evidence:
      "2026-12-14 us-east-1: AlreadyExists \"Resource of type 'Disk' with identifier '<name>' " +
      'already exists." (in another AvailabilityZone too); a case-only variant created a second ' +
      'disk (case-sensitive)',
  },
  'AWS::Lightsail::DiskSnapshot': {
    property: 'DiskSnapshotName',
    evidence:
      "2026-12-14 us-east-1: AlreadyExists \"Resource of type 'DiskSnapshot' with identifier " +
      "'<name>' already exists.\" (of another DiskName too); a case-only variant created a " +
      'second snapshot (case-sensitive)',
  },
  'AWS::Lightsail::InstanceSnapshot': {
    property: 'InstanceSnapshotName',
    evidence:
      "2026-12-14 us-east-1: AlreadyExists \"Resource of type 'InstanceSnapshot' with identifier " +
      "'<name>' already exists.\" (naming another InstanceName too); a case-only variant " +
      'created a second snapshot (case-sensitive)',
  },
  'AWS::Location::GeofenceCollection': {
    property: 'CollectionName',
    evidence:
      "2026-12-12 us-east-1: AlreadyExists \"Resource of type 'AWS::Location::GeofenceCollection' " +
      "with identifier '<name>' already exists.\"; a case-only variant created a second " +
      'collection (case-sensitive)',
  },
  'AWS::Location::Tracker': {
    property: 'TrackerName',
    evidence:
      "2026-12-14 us-east-1: AlreadyExists \"Resource of type 'AWS::Location::Tracker' with " +
      "identifier '<name>' already exists.\"; a case-only variant created a second tracker " +
      '(case-sensitive)',
  },
  'AWS::MemoryDB::Cluster': {
    property: 'ClusterName',
    evidence:
      '2026-12-12 us-east-1: AlreadyExists "Cluster with specified name already exists."; ' +
      'upper case is refused ("must contain only lowercase ASCII letters")',
  },
  'AWS::OpenSearchService::Domain': {
    property: 'DomainName',
    evidence:
      "2026-12-12 us-east-1: AlreadyExists \"Resource of type 'AWS::OpenSearchService::Domain' " +
      "with identifier '<name>' already exists.\"; the pattern refuses upper case " +
      '("[a-z][a-z0-9\\-]+")',
  },
  'AWS::Redshift::Cluster': {
    property: 'ClusterIdentifier',
    evidence:
      "2026-12-12 us-east-1: AlreadyExists \"Resource of type 'AWS::Redshift::Cluster' with " +
      'identifier \'<name>\' already exists."; an upper-case identifier is refused ("Cannot ' +
      'create cluster with identifier containing uppercase letter")',
  },
  'AWS::RedshiftServerless::Namespace': {
    property: 'NamespaceName',
    evidence:
      '2026-12-12 us-east-1: AlreadyExists "The namespace <name> already exists."; the pattern ' +
      'refuses upper case',
  },
  'AWS::RedshiftServerless::Snapshot': {
    property: 'SnapshotName',
    scope: 'NamespaceName',
    evidence:
      '2026-12-12 us-east-1: AlreadyExists "Cannot create the snapshot because a snapshot with ' +
      'the same identifier <name> already exists."; the pattern refuses upper case; measured ' +
      'within one NamespaceName only, hence the scope',
  },
  'AWS::Rekognition::Collection': {
    property: 'CollectionId',
    evidence:
      '2026-12-12 us-east-1: AlreadyExists "The collection id: <name> already exists"; a ' +
      'case-only variant created a second collection (case-sensitive)',
  },
};

/**
 * The name key of every type whose name is NOT read by the generic
 * {@link explicitNamePropertyFor} rule — a nested name, a name placed by a
 * parent (scope), or a type absent from that table — keyed by type.
 */
export const REVERSE_REPLACEMENT_NAME_KEYS: Readonly<Record<string, NameKey>> = {
  'AWS::ApiGateway::Stage': { name: [['StageName']], scope: [['RestApiId']] },
  'AWS::ApiGatewayV2::Stage': { name: [['StageName']], scope: [['ApiId']] },
  'AWS::AppSync::DataSource': { name: [['Name']], scope: [['ApiId']] },
  'AWS::AppSync::Resolver': { name: [['FieldName']], scope: [['ApiId'], ['TypeName']] },
  'AWS::BedrockAgentCore::Evaluator': flat('EvaluatorName'),
  'AWS::BedrockAgentCore::Runtime': flat('AgentRuntimeName'),
  'AWS::Budgets::Budget': { name: [['Budget', 'BudgetName']] },
  'AWS::CloudTrail::Trail': flat('TrailName'),
  'AWS::Cognito::UserPoolIdentityProvider': {
    name: [['ProviderName']],
    scope: [['UserPoolId']],
  },
  'AWS::EC2::SecurityGroup': { name: [['GroupName']], scope: [['VpcId']] },
  'AWS::ECS::Service': {
    name: [['ServiceName']],
    scope: [['Cluster']],
    scopeDefaults: ['default'],
  },
  // Not in the adoption table (its generated-name rule is `notAdopted`); the
  // name is account + region scoped, and the physical id is the name.
  'AWS::Events::Archive': flat('ArchiveName'),
  'AWS::Events::Rule': {
    name: [['Name']],
    scope: [['EventBusName']],
    scopeDefaults: ['default'],
  },
  'AWS::Glue::Connection': { name: [['ConnectionInput', 'Name']] },
  'AWS::Glue::Crawler': flat('Name'),
  'AWS::Glue::Database': { name: [['DatabaseInput', 'Name'], ['DatabaseName']] },
  'AWS::Glue::Job': flat('Name'),
  'AWS::Glue::SecurityConfiguration': flat('Name'),
  // The provider's precedence (`TableInput.Name ?? Name`), placed by the
  // database AND the catalog: a `CatalogId` move is another address (#3932).
  'AWS::Glue::Table': {
    name: [['TableInput', 'Name'], ['Name']],
    scope: [['DatabaseName'], ['CatalogId']],
  },
  'AWS::Glue::Trigger': flat('Name'),
  'AWS::Glue::Workflow': flat('Name'),
  'AWS::Kinesis::StreamConsumer': { name: [['ConsumerName']], scope: [['StreamARN']] },
  'AWS::KinesisFirehose::DeliveryStream': flat('DeliveryStreamName'),
  'AWS::KMS::Alias': flat('AliasName'),
  'AWS::Lambda::MicrovmImage': flat('Name'),
  'AWS::Lambda::NetworkConnector': flat('Name'),
  'AWS::Lambda::WebFunctionEndpoint': { name: [['EndpointName']], scope: [['FunctionName']] },
  // The create-only `Name` is the physical id, unique per account and region;
  // the SDK create refuses an existing one rather than upserting it.
  'AWS::Logs::DeliveryDestination': flat('Name'),
  'AWS::Logs::DeliverySource': flat('Name'),
  // The schema's create-only `Name` is the pipe's physical id (issue #4423).
  'AWS::Pipes::Pipe': flat('Name'),
  'AWS::RDS::DBProxyTargetGroup': { name: [['TargetGroupName']], scope: [['DBProxyName']] },
  'AWS::S3Tables::TableBucket': flat('TableBucketName'),
  'AWS::S3Vectors::VectorBucket': flat('VectorBucketName'),
  // go-to-k/cdkd#8052: as the archive above; a document name is account +
  // region scoped, and the physical id is the name.
  'AWS::SSM::Document': flat('Name'),
  'AWS::Scheduler::Schedule': {
    name: [['Name']],
    scope: [['GroupName']],
    scopeDefaults: ['default'],
  },
  'AWS::ServiceDiscovery::HttpNamespace': flat('Name'),
  'AWS::ServiceDiscovery::PrivateDnsNamespace': { name: [['Name']], scope: [['Vpc']] },
  'AWS::ServiceDiscovery::PublicDnsNamespace': flat('Name'),
  'AWS::ServiceDiscovery::Service': { name: [['Name']], scope: [['NamespaceId']] },
  'AWS::WAFv2::WebACL': { name: [['Name']], scope: [['Scope']] },
  ...Object.fromEntries(
    Object.entries(MEASURED_STATEFUL_NAME_KEYS).map(([type, row]): [string, NameKey] => [
      type,
      row.scope === undefined
        ? flat(row.property)
        : { name: [[row.property]], scope: [[row.scope]] },
    ])
  ),
};

/**
 * Types no name proves a holder for, so a collision on one is refused: the
 * name is not unique (Route 53 hosted zones, ACM certificates, EMR clusters,
 * Cognito user pools), the write is an upsert (an inline IAM policy), the
 * name-shaped create-only property names a PARENT, or — a nested stack — the
 * child's `<parent>~<logicalId>` is a state key AWS never sees, so no AWS
 * collision can be the stack's own (a child resource's collision reaches the
 * parent only through the anchor residual in `retryable-errors/name-collision.ts`).
 */
export const NOT_NAME_KEYED_TYPES: ReadonlySet<string> = new Set([
  'AWS::CertificateManager::Certificate',
  'AWS::CloudFormation::Stack',
  'AWS::CloudWatch::AnomalyDetector',
  'AWS::Cognito::UserPool',
  'AWS::EC2::Instance',
  'AWS::EC2::SecurityGroupIngress',
  // `ServiceName` names the endpoint SERVICE; the endpoint id is AWS-assigned.
  'AWS::EC2::VPCEndpoint',
  'AWS::EFS::FileSystem',
  'AWS::EMR::Cluster',
  'AWS::EMR::InstanceFleetConfig',
  'AWS::EMR::InstanceGroupConfig',
  'AWS::IAM::AccessKey',
  'AWS::IAM::Policy',
  'AWS::Lambda::EventInvokeConfig',
  'AWS::Lambda::Permission',
  // `FunctionName` names the parent; the revision id is AWS-assigned.
  'AWS::Lambda::WebFunctionRevision',
  // `DeliverySourceName` names the parent source; the delivery id is AWS-assigned.
  'AWS::Logs::Delivery',
  'AWS::Route53::HostedZone',
  // `HostedZoneName` names the parent zone; a group has no name of its own.
  'AWS::Route53::RecordSetGroup',
]);

/**
 * Types whose NAME space ignores case (the service lower-cases the name, or
 * refuses a second spelling), so a case-only difference is the same name.
 * Every other type compares names EXACTLY: `Orders` and `orders` are two
 * DynamoDB tables, and a folded match there would "prove" the wrong holder.
 * A type missing here only refuses a case-only rename — the safe direction.
 */
export const CASE_INSENSITIVE_NAME_TYPES: ReadonlySet<string> = new Set([
  // Each is a service that stores the identifier lower-cased (RDS, DocDB,
  // Neptune and ElastiCache identifiers and subnet groups) or refuses a second
  // spelling of it (IAM names). Unverified services stay out.
  'AWS::DocDB::DBCluster',
  'AWS::DocDB::DBInstance',
  'AWS::DocDB::DBSubnetGroup',
  'AWS::ElastiCache::CacheCluster',
  // go-to-k/cdkd#8124, measured: a create of the lower-cased spelling of a
  // live one collided (`MEASURED_STATEFUL_NAME_KEYS`).
  'AWS::ElastiCache::ReplicationGroup',
  'AWS::ElastiCache::ServerlessCache',
  'AWS::ElastiCache::SubnetGroup',
  'AWS::IAM::Group',
  'AWS::IAM::InstanceProfile',
  'AWS::IAM::ManagedPolicy',
  'AWS::IAM::Role',
  'AWS::IAM::User',
  'AWS::Neptune::DBCluster',
  'AWS::Neptune::DBInstance',
  'AWS::Neptune::DBSubnetGroup',
  'AWS::RDS::DBCluster',
  'AWS::RDS::DBInstance',
  'AWS::RDS::DBSubnetGroup',
]);

/**
 * Types whose name space folds ASCII case only: Glue stores a table name
 * lower-cased, and the provider's own rename check folds ASCII alone (#3932).
 * Kept apart from {@link CASE_INSENSITIVE_NAME_TYPES}, whose full Unicode fold
 * could equate two names the service keeps apart — a false holder, deleted.
 */
export const ASCII_CASE_INSENSITIVE_NAME_TYPES: ReadonlySet<string> = new Set(['AWS::Glue::Table']);

/**
 * go-to-k/cdkd#4692: the key under which two physical ids of `resourceType`
 * name the same resource — case-folded for a type in
 * {@link CASE_INSENSITIVE_NAME_TYPES} (ASCII only for
 * {@link ASCII_CASE_INSENSITIVE_NAME_TYPES}), exact for every other. A
 * provider records the id as the template spelled it, so `MyCluster` and
 * `mycluster` are one RDS cluster. Only for a check whose MATCH keeps a
 * resource (a record holds it): a fold can merge ids, so a match must never
 * be what licenses a delete.
 */
export function physicalIdKey(resourceType: string, physicalId: string): string {
  if (CASE_INSENSITIVE_NAME_TYPES.has(resourceType)) return physicalId.toLowerCase();
  if (ASCII_CASE_INSENSITIVE_NAME_TYPES.has(resourceType)) {
    return physicalId.replace(/[A-Z]/g, (c) => c.toLowerCase());
  }
  return physicalId;
}

/** Whether `a` and `b` name the same resource of `resourceType` ({@link physicalIdKey}). */
export function samePhysicalId(resourceType: string, a: string, b: string): boolean {
  return physicalIdKey(resourceType, a) === physicalIdKey(resourceType, b);
}

/**
 * Types whose physical id never proves the name the holder holds: a
 * `<database>|<table>` id where either name may carry `|`, so the id's tail
 * (`a|b` ends in `b`) or the whole id (`x|y`) can name another table (#3932).
 * Only the recorded name proves one.
 */
export const NO_PHYSICAL_ID_NAME_PROOF: ReadonlySet<string> = new Set(['AWS::Glue::Table']);

/**
 * Types whose SDK provider mints `applyDefaultNameForFallback`'s name VERBATIM
 * for a nameless create on every stack, legacy ones included (both read
 * `generatedNameFor`'s rule, go-to-k/cdkd#5095; none of these has a `legacy`
 * override). Only for these does the `generated` bag name what the create
 * sent; every other type ignores it, so a name one route generates
 * differently (a legacy stack's log group or SSM parameter on Cloud Control)
 * can only refuse, never prove a holder. Adding a type is a deliberate edit
 * of the pinned literal.
 * A type in {@link SENT_NAME_REWRITTEN} is never here: its provider derives
 * even an EXPLICIT name, so that table owns its whole name.
 */
export const GENERATED_NAME_VERBATIM: ReadonlySet<string> = new Set([
  'AWS::CloudWatch::Alarm',
  'AWS::DocDB::DBCluster',
  'AWS::DocDB::DBInstance',
  'AWS::DocDB::DBSubnetGroup',
  'AWS::DynamoDB::Table',
  'AWS::ECR::Repository',
  'AWS::ECS::Cluster',
  'AWS::ECS::Service',
  'AWS::ElastiCache::CacheCluster',
  'AWS::ElastiCache::SubnetGroup',
  'AWS::Events::Rule',
  'AWS::Kinesis::Stream',
  'AWS::Lambda::Function',
  'AWS::Neptune::DBCluster',
  'AWS::Neptune::DBInstance',
  'AWS::Neptune::DBSubnetGroup',
  'AWS::RDS::DBCluster',
  'AWS::RDS::DBInstance',
  'AWS::RDS::DBSubnetGroup',
  'AWS::SecretsManager::Secret',
  'AWS::SNS::Topic',
  'AWS::SQS::Queue',
  'AWS::StepFunctions::StateMachine',
  'AWS::WAFv2::WebACL',
]);

/**
 * Types whose SDK provider sends `generateResourceNameWithFallback(<property>,
 * logicalId, { maxLength })` — for an explicit name too — so the name AWS is
 * asked for is NOT the recorded one: it depends on the stack-name scope
 * (`withStackScope`) and the prefix flag (`withSkipPrefix`) — the failed
 * deploy's flag, which `cdkd rollback` restores from the journal segment
 * (go-to-k/cdkd#4018), unless {@link replayPrefixChoice} finds that the OTHER
 * flag created the old resource (go-to-k/cdkd#4024) — and the default pattern
 * rewrites `_` and `.` to `-`. So a recorded name proves nothing here: the
 * name the re-create sends is derived IN THE CURRENT SCOPE by the provider's
 * own generator, and only the new resource's physical id naming THAT name
 * proves a holder. Fenced against the generator's callers in
 * `src/provisioning/providers/`.
 */
export const SENT_NAME_REWRITTEN: Readonly<
  Record<string, { readonly property: string; readonly maxLength: number }>
> = {
  'AWS::ElasticLoadBalancingV2::LoadBalancer': { property: 'Name', maxLength: 32 },
  'AWS::ElasticLoadBalancingV2::TargetGroup': { property: 'Name', maxLength: 32 },
  'AWS::IAM::Group': { property: 'GroupName', maxLength: 128 },
  'AWS::IAM::InstanceProfile': { property: 'InstanceProfileName', maxLength: 128 },
  'AWS::IAM::ManagedPolicy': { property: 'ManagedPolicyName', maxLength: 128 },
  'AWS::IAM::Role': { property: 'RoleName', maxLength: 64 },
  'AWS::IAM::User': { property: 'UserName', maxLength: 64 },
};

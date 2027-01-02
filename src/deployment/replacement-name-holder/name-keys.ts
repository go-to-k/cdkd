import { LOWER_CASE_NAME_TYPES, type RecordedId } from '../../provisioning/stored-name.js';

/**
 * `name` lists alternative paths, first hit wins; a differing `scope` means another resource; an
 * absent scope reads as `scopeDefaults[i]`.
 */
export interface NameKey {
  readonly name: ReadonlyArray<readonly string[]>;
  readonly scope?: ReadonlyArray<readonly string[]>;
  readonly scopeDefaults?: ReadonlyArray<string | undefined>;
}

export const flat = (property: string): NameKey => ({ name: [[property]] });

/** Own keys only: a template's resource type such as `__proto__` or `toString` must read as absent. */
export function ownEntry<T>(table: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

/**
 * Rows license deletes: add one only once AWS shows id = name, duplicate create fails
 * `AlreadyExists`, and case folding is known.
 */
export interface MeasuredNameKey {
  readonly property: string;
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
  'AWS::Events::Archive': flat('ArchiveName'),
  'AWS::Events::Rule': {
    name: [['Name']],
    scope: [['EventBusName']],
    scopeDefaults: ['default'],
  },
  'AWS::Glue::Connection': { name: [['ConnectionInput', 'Name']], scope: [['CatalogId']] },
  'AWS::Glue::Crawler': flat('Name'),
  'AWS::Glue::Database': {
    name: [['DatabaseInput', 'Name'], ['DatabaseName']],
    scope: [['CatalogId']],
  },
  'AWS::Glue::Job': flat('Name'),
  'AWS::Glue::SecurityConfiguration': flat('Name'),
  // Name order must match the provider's `TableInput.Name ?? Name`.
  'AWS::Glue::Table': {
    name: [['TableInput', 'Name'], ['Name']],
    scope: [['DatabaseName'], ['CatalogId']],
  },
  'AWS::Glue::Trigger': flat('Name'),
  'AWS::Glue::Workflow': flat('Name'),
  'AWS::FraudDetector::Detector': flat('DetectorId'),
  'AWS::Kinesis::StreamConsumer': { name: [['ConsumerName']], scope: [['StreamARN']] },
  'AWS::KinesisFirehose::DeliveryStream': flat('DeliveryStreamName'),
  'AWS::KMS::Alias': flat('AliasName'),
  'AWS::Lambda::MicrovmImage': flat('Name'),
  'AWS::Lambda::NetworkConnector': flat('Name'),
  'AWS::Lambda::WebFunctionEndpoint': { name: [['EndpointName']], scope: [['FunctionName']] },
  'AWS::Logs::DeliveryDestination': flat('Name'),
  'AWS::Logs::DeliverySource': flat('Name'),
  'AWS::Pipes::Pipe': flat('Name'),
  'AWS::RDS::DBProxyTargetGroup': { name: [['TargetGroupName']], scope: [['DBProxyName']] },
  'AWS::S3Tables::TableBucket': flat('TableBucketName'),
  'AWS::S3Vectors::VectorBucket': flat('VectorBucketName'),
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
 * Types where no name proves a holder (not unique, upsert, parent's name, nested stack): a
 * collision is refused.
 */
export const NOT_NAME_KEYED_TYPES: ReadonlySet<string> = new Set([
  'AWS::CertificateManager::Certificate',
  'AWS::CloudFormation::Stack',
  'AWS::CloudWatch::AnomalyDetector',
  'AWS::Cognito::UserPool',
  'AWS::EC2::Instance',
  'AWS::EC2::SecurityGroupIngress',
  'AWS::EC2::TransitGatewayMeteringPolicy',
  'AWS::EC2::VPCEndpoint',
  'AWS::EFS::FileSystem',
  'AWS::EMR::Cluster',
  'AWS::EMR::InstanceFleetConfig',
  'AWS::EMR::InstanceGroupConfig',
  'AWS::IAM::AccessKey',
  'AWS::IAM::Policy',
  'AWS::Lambda::EventInvokeConfig',
  'AWS::Lambda::Permission',
  'AWS::Lambda::WebFunctionRevision',
  'AWS::Logs::Delivery',
  'AWS::Route53::HostedZone',
  'AWS::Route53::RecordSetGroup',
]);

/**
 * Only verified case-insensitive name spaces: folding a case-sensitive one would "prove" the wrong
 * holder.
 */
export const CASE_INSENSITIVE_NAME_TYPES: ReadonlySet<string> = new Set([
  'AWS::DocDB::DBCluster',
  'AWS::DocDB::DBInstance',
  'AWS::DocDB::DBSubnetGroup',
  'AWS::ElastiCache::CacheCluster',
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
  'AWS::RDS::DBProxy',
  'AWS::RDS::DBProxyEndpoint',
  'AWS::RDS::DBSubnetGroup',
]);

/**
 * ASCII fold only: a full Unicode fold could equate names Glue keeps apart and delete a false
 * holder.
 */
export const ASCII_CASE_INSENSITIVE_NAME_TYPES: ReadonlySet<string> = new Set(['AWS::Glue::Table']);

/** A case fold can merge ids, so use a match only to keep a resource, never to license a delete. */
export function physicalIdKey(resourceType: string, physicalId: string): string {
  if (CASE_INSENSITIVE_NAME_TYPES.has(resourceType) || LOWER_CASE_NAME_TYPES.has(resourceType)) {
    return physicalId.toLowerCase();
  }
  if (ASCII_CASE_INSENSITIVE_NAME_TYPES.has(resourceType)) {
    return physicalId.replace(/[A-Z]/g, (c) => c.toLowerCase());
  }
  return physicalId;
}

/** `===` on two recorded ids, where the spellings AWS folds into one resource are equal too. */
export function samePhysicalId(
  resourceType: string,
  a: string | undefined,
  b: string | undefined
): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return a === b;
  return physicalIdKey(resourceType, a) === physicalIdKey(resourceType, b);
}

/** `samePhysicalId` of two records; across types only an equal id counts. */
export function sameRecordedId(a: RecordedId, b: RecordedId): boolean {
  return a.resourceType !== undefined && a.resourceType === b.resourceType
    ? samePhysicalId(a.resourceType, a.physicalId, b.physicalId)
    : a.physicalId === b.physicalId;
}

/** A `<database>|<table>` id proves no name, since either part may contain `|`. */
export const NO_PHYSICAL_ID_NAME_PROOF: ReadonlySet<string> = new Set(['AWS::Glue::Table']);

/**
 * Only types whose provider sends the generated fallback name verbatim on every stack; never one
 * in SENT_NAME_REWRITTEN.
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
 * Providers here rewrite even explicit names (stack prefix, `_`/`.` to `-`, length cap), so a
 * recorded name proves nothing.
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

// Keep the `.ts` extension: a script imports this under bare `node`, which resolves specifiers
// literally.
import { toFiniteNumber } from './dynamodb-warm-throughput.ts';
import { UNREVIEWED_STATEFUL_TYPES } from './unreviewed-safety.generated.ts';

// Data-bearing types. Must include every snapshot-capable type and every type whose provider
// delete reads `forceDataDelete`.
export const STATEFUL_TYPES: ReadonlySet<string> = new Set([
  'AWS::RDS::DBInstance',
  'AWS::RDS::DBCluster',
  'AWS::DocDB::DBInstance',
  'AWS::DocDB::DBCluster',
  'AWS::Neptune::DBInstance',
  'AWS::Neptune::DBCluster',
  'AWS::DynamoDB::Table',
  'AWS::DynamoDB::GlobalTable',
  'AWS::Redshift::Cluster',
  'AWS::ElastiCache::CacheCluster',
  'AWS::ElastiCache::ReplicationGroup',
  'AWS::EFS::FileSystem',
  'AWS::FSx::FileSystem',
  'AWS::S3::Bucket',
  // Unconditional: the emptiness probe's ListObjectVersions is a general-purpose-bucket API.
  'AWS::S3Express::DirectoryBucket',
  'AWS::S3Tables::TableBucket',
  'AWS::S3Tables::Table',
  // S3Tables::Namespace is deliberately absent: AWS refuses to delete a namespace that still holds
  // a table.
  'AWS::S3Vectors::VectorBucket',
  'AWS::ECR::Repository',
  'AWS::EC2::Volume',
  'AWS::EMR::Cluster',
  'AWS::Kinesis::Stream',
  'AWS::Elasticsearch::Domain',
  'AWS::OpenSearchService::Domain',
  'AWS::Cognito::UserPool',
  'AWS::SecretsManager::Secret',
  'AWS::SSM::Parameter',
  // Deleting a CloudHSM cluster destroys its key material: every ciphertext under those keys
  // becomes undecryptable, including data in other stacks.
  'AWS::CloudHSM::Cluster',
  'AWS::KMS::Key',
  'AWS::KMS::ReplicaKey',
  'AWS::IAM::WorkloadIdentityProvider',
  'AWS::CodeCommit::Repository',
  'AWS::Glue::Database',
  'AWS::Glue::Table',
  'AWS::Logs::LogGroup',
  'AWS::CloudFront::Distribution',
  'AWS::CloudFormation::Stack',

  'AWS::Cassandra::Table',
  'AWS::DocDBElastic::Cluster',
  'AWS::Lightsail::Database',
  'AWS::Timestream::Database',
  'AWS::Timestream::Table',
  'AWS::Timestream::InfluxDBCluster',
  'AWS::Timestream::InfluxDBInstance',
  'AWS::DSQL::Cluster',
  'AWS::ODB::AutonomousDatabase',
  'AWS::ODB::AutonomousDatabaseBackup',
  'AWS::ODB::CloudAutonomousVmCluster',
  'AWS::ODB::CloudVmCluster',
  'AWS::RedshiftServerless::Namespace',
  'AWS::RedshiftServerless::Snapshot',
  'AWS::NeptuneGraph::Graph',
  'AWS::NeptuneGraph::GraphSnapshot',
  'AWS::RDS::DBSnapshot',
  'AWS::RDS::ClusterSnapshot',
  'AWS::DynamoDB::Backup',
  'AWS::DocDBElastic::ClusterSnapshot',
  'AWS::ElastiCache::Snapshot',
  'AWS::FSx::Backup',
  'AWS::FSx::Snapshot',
  'AWS::MemoryDB::Snapshot',
  'AWS::Redshift::Snapshot',
  'AWS::Timestream::InfluxDBBackup',
  'AWS::EC2::Snapshot',
  'AWS::KinesisAnalyticsV2::Snapshot',
  'AWS::StorageGateway::Volume',
  'AWS::FSx::FileCache',
  'AWS::DirectoryService::MicrosoftAD',
  'AWS::SageMaker::NotebookInstance',
  'AWS::Cloud9::EnvironmentEC2',
  'AWS::AgentRegistry::Registry',
  'AWS::Kinesis::Channel',
  'AWS::Transfer::HostKey',
  'AWS::EventsV2::EventBus',
  'AWS::HealthAgent::Domain',
  'AWS::SMSVOICE::NotifyConfiguration',
  'AWS::WellArchitected::AgentProfile',
  'AWS::WellArchitected::AgentOrganizationalProfile',

  'AWS::MemoryDB::Cluster',
  'AWS::MemoryDB::MultiRegionCluster',
  'AWS::ElastiCache::ServerlessCache',
  'AWS::MSK::Cluster',
  'AWS::MSK::ServerlessCluster',
  'AWS::MSK::Channel',
  'AWS::AmazonMQ::Broker',
  'AWS::OSIS::Pipeline',
  'AWS::KinesisVideo::Stream',
  'AWS::Events::Archive',

  'AWS::OpenSearchServerless::Collection',
  'AWS::OpenSearchServerless::Index',
  'AWS::OpenSearchServerless::CollectionIndex',
  'AWS::Kendra::Index',
  'AWS::QBusiness::Index',
  'AWS::QBusiness::Application',
  'AWS::Rekognition::Collection',
  'AWS::Location::GeofenceCollection',
  'AWS::S3Vectors::Index',
  'AWS::Bedrock::KnowledgeBase',
  'AWS::Bedrock::DataAutomationLibrary',
  'AWS::OpenSearchMemory::Space',

  'AWS::Lightsail::Bucket',
  'AWS::S3Outposts::Bucket',
  'AWS::HealthImaging::Datastore',
  'AWS::HealthLake::FHIRDatastore',
  'AWS::FSx::Volume',
  'AWS::SES::MailManagerArchive',
  'AWS::WorkspacesInstances::Volume',

  'AWS::IoTAnalytics::Channel',
  'AWS::IoTAnalytics::Datastore',
  'AWS::IoTAnalytics::Dataset',

  'AWS::CodeArtifact::Domain',
  'AWS::CodeArtifact::Repository',
  'AWS::ECR::PublicRepository',
  'AWS::ECR::PublicPremiumRepository',

  'AWS::Backup::BackupVault',
  'AWS::Backup::LogicallyAirGappedBackupVault',

  'AWS::EKS::Cluster',
  'AWS::SageMaker::Cluster',
  'AWS::SageMaker::Domain',

  'AWS::Cases::Domain',
  'AWS::CustomerProfiles::Domain',
  'AWS::DataZone::Domain',
  'AWS::Connect::Instance',
  'AWS::APIPortal::Product',

  'AWS::CleanRooms::IdMappingTable',
  'AWS::CleanRooms::IntermediateTable',

  'AWS::CloudFront::KeyValueStore',
  'AWS::Connect::DataTable',

  'AWS::AppConfig::ConfigurationProfile',

  'AWS::AIOps::InvestigationGroup',
  'AWS::IoTSiteWise::Workspace',
  'AWS::CloudWatch::Space',
  'AWS::Rbin::Rule',

  'AWS::SMSVOICE::PhoneNumber',
  'AWS::SMSVOICE::SenderId',
  'AWS::Connect::PhoneNumber',

  'AWS::Omics::VariantStore',
  'AWS::Omics::AnnotationStore',
  'AWS::Lightsail::Disk',
  'AWS::Lightsail::DiskSnapshot',
  'AWS::Lightsail::DatabaseSnapshot',
  'AWS::Lightsail::InstanceSnapshot',
  'AWS::ElastiCache::ServerlessCacheSnapshot',
  'AWS::WorkSpaces::Workspace',
  'AWS::APS::Workspace',
  'AWS::Grafana::Workspace',
  'AWS::MSK::Topic',
  'AWS::BedrockAgentCore::Memory',
  'AWS::SageMaker::Space',
  'AWS::QLDB::Ledger',
  'AWS::Location::Tracker',
]);

/**
 * What AWS keeps after a stateful type's delete, shown in its replacement refusal. No ids in
 * values.
 */
export const STATEFUL_REPLACE_LEFTOVERS: ReadonlyMap<string, string> = new Map([
  [
    'AWS::SageMaker::Domain',
    "the old domain's home EFS file system and its security groups are retained by AWS and keep billing",
  ],
  [
    'AWS::RDS::DBInstance',
    'when the old instance replicates its automated backups to another region, the replicated backups are retained by AWS and keep billing',
  ],
  [
    'AWS::EFS::FileSystem',
    'when the old file system is a replication source, its destination file system is retained by AWS and keeps billing',
  ],
  [
    'AWS::Redshift::Cluster',
    'when the old cluster copies its snapshots to another region, the copies are retained by AWS there and keep billing',
  ],
  [
    'AWS::RedshiftServerless::Namespace',
    'when the old namespace copies its snapshots to another region, the copies are retained by AWS there and keep billing',
  ],
]);

/** Out-of-scope refusal: `--force-stateful-recreation` does not bypass it. */
export const MULTI_REGION_RECREATE_BLOCKED_TYPES: ReadonlySet<string> = new Set([
  'AWS::DynamoDB::GlobalTable',
]);

export type StatefulReason =
  | 'always'
  | 'unreviewed'
  | 'has-objects'
  | 'has-retention'
  | 'has-log-events'
  | null;

/**
 * A positive in either bag wins: the observed bag holds 0 for no policy. CloudFormation may give
 * the value as a string.
 */
function logGroupHasPositiveRetention(
  recordedProperties: Record<string, unknown> | undefined,
  observedProperties: Record<string, unknown> | undefined
): boolean {
  for (const bag of [observedProperties, recordedProperties]) {
    const retention = toFiniteNumber(bag?.['RetentionInDays']);
    if (retention !== undefined && retention > 0) return true;
  }
  return false;
}

/** For S3 buckets and log groups `null` can mean "defer to the live probe", not "not stateful". */
export function isStatefulRecreateTargetSync(
  resourceType: string,
  recordedProperties: Record<string, unknown> | undefined,
  observedProperties: Record<string, unknown> | undefined
): StatefulReason {
  if (!STATEFUL_TYPES.has(resourceType)) {
    return UNREVIEWED_STATEFUL_TYPES.has(resourceType) ? 'unreviewed' : null;
  }
  if (resourceType === 'AWS::Logs::LogGroup') {
    if (logGroupHasPositiveRetention(recordedProperties, observedProperties)) {
      return 'has-retention';
    }
    // Unset or zero retention means never expire, not empty: defer to the live probe.
    return null;
  }
  if (resourceType === 'AWS::S3::Bucket') {
    return null;
  }
  return 'always';
}

/**
 * No probe runs mid-deploy, so fail closed. The deploy engine skips this check under
 * UpdateReplacePolicy Retain, but not under Snapshot.
 */
export function isStatefulRecreateTargetForReplace(
  resourceType: string,
  recordedProperties: Record<string, unknown> | undefined,
  observedProperties: Record<string, unknown> | undefined
): StatefulReason {
  const sync = isStatefulRecreateTargetSync(resourceType, recordedProperties, observedProperties);
  if (sync) return sync;
  if (resourceType === 'AWS::S3::Bucket') {
    return 'has-objects';
  }
  if (resourceType === 'AWS::Logs::LogGroup') {
    return 'has-log-events';
  }
  return null;
}

export function renderStatefulReason(reason: StatefulReason): string {
  switch (reason) {
    case 'always':
      return 'destroy loses all data in the resource';
    case 'unreviewed':
      return 'replacing this type may lose data because its data retention has not been reviewed';
    case 'has-objects':
      // Keep hedged: this reason also covers inconclusive and never-run probes.
      return 'S3 bucket is not provably empty';
    case 'has-retention':
      return 'log group retains data (RetentionInDays > 0)';
    case 'has-log-events':
      // Keep hedged: this reason also covers failed, inconclusive and never-run probes.
      return 'log group is not provably empty';
    case null:
      return '(not stateful)';
  }
}

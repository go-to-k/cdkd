import {
  alternateNamePropertiesFor,
  explicitNamePropertyFor,
} from '../../../provisioning/resource-name.js';
import { findTopLevelRequiredViolation } from '../../../provisioning/top-level-required.js';
import { reverseReplacementNameKeyKind } from '../../replacement-name-holder/holder-probe.js';
import { CASE_INSENSITIVE_NAME_TYPES } from '../../replacement-name-holder/name-keys.js';
import type { PropertyChange } from '../../../types/state.js';

interface DeclaredName {
  readonly name: readonly string[];
  readonly scope?: readonly string[];
}

/**
 * Only words refusal messages, and makes `drift --accept` keep an attribute. Never use it for the
 * name-holder proof, which licenses deletes, or for adoption.
 */
const STATEFUL_NAMES: Readonly<Record<string, DeclaredName>> = {
  'AWS::Backup::BackupVault': { name: ['BackupVaultName'] },
  'AWS::Backup::LogicallyAirGappedBackupVault': { name: ['BackupVaultName'] },
  'AWS::CloudFront::KeyValueStore': { name: ['Name'] },
  'AWS::CustomerProfiles::Domain': { name: ['DomainName'] },
  'AWS::ECR::PublicPremiumRepository': { name: ['RepositoryName'] },
  'AWS::ECR::PublicRepository': { name: ['RepositoryName'] },
  'AWS::EKS::Cluster': { name: ['Name'] },
  'AWS::ElastiCache::ReplicationGroup': { name: ['ReplicationGroupId'] },
  'AWS::ElastiCache::ServerlessCache': { name: ['ServerlessCacheName'] },
  'AWS::Elasticsearch::Domain': { name: ['DomainName'] },
  'AWS::Events::Archive': { name: ['ArchiveName'] },
  'AWS::Glue::Database': { name: ['DatabaseName'] },
  'AWS::IoTAnalytics::Channel': { name: ['ChannelName'] },
  'AWS::IoTAnalytics::Datastore': { name: ['DatastoreName'] },
  'AWS::IoTAnalytics::Dataset': { name: ['DatasetName'] },
  'AWS::KinesisVideo::Stream': { name: ['Name'] },
  'AWS::Lightsail::Bucket': { name: ['BucketName'] },
  'AWS::Lightsail::Database': { name: ['RelationalDatabaseName'] },
  'AWS::Lightsail::DatabaseSnapshot': { name: ['RelationalDatabaseSnapshotName'] },
  'AWS::Lightsail::Disk': { name: ['DiskName'] },
  'AWS::Lightsail::DiskSnapshot': { name: ['DiskSnapshotName'] },
  'AWS::Lightsail::InstanceSnapshot': { name: ['InstanceSnapshotName'] },
  'AWS::Location::GeofenceCollection': { name: ['CollectionName'] },
  'AWS::Location::Tracker': { name: ['TrackerName'] },
  'AWS::MemoryDB::Cluster': { name: ['ClusterName'] },
  'AWS::Omics::AnnotationStore': { name: ['Name'] },
  'AWS::Omics::VariantStore': { name: ['Name'] },
  'AWS::OpenSearchService::Domain': { name: ['DomainName'] },
  'AWS::RDS::DBClusterEndpoint': { name: ['DBClusterEndpointIdentifier'] },
  'AWS::Redshift::Cluster': { name: ['ClusterIdentifier'] },
  'AWS::RedshiftServerless::Namespace': { name: ['NamespaceName'] },
  'AWS::RedshiftServerless::Snapshot': { name: ['SnapshotName'] },
  'AWS::Rekognition::Collection': { name: ['CollectionId'] },
  'AWS::Timestream::Database': { name: ['DatabaseName'] },
  'AWS::Wisdom::KnowledgeBase': { name: ['Name'] },
  'AWS::AmazonMQ::Broker': { name: ['BrokerName'] },
  'AWS::CodeArtifact::Domain': { name: ['DomainName'] },
  'AWS::CodeArtifact::Repository': { name: ['RepositoryName'], scope: ['DomainName'] },
  'AWS::DocDBElastic::Cluster': { name: ['ClusterName'] },
  'AWS::OpenSearchServerless::Collection': { name: ['Name'] },
  'AWS::S3Tables::TableBucket': { name: ['TableBucketName'] },
  'AWS::S3Vectors::VectorBucket': { name: ['VectorBucketName'] },
  'AWS::SageMaker::NotebookInstance': { name: ['NotebookInstanceName'] },
  'AWS::Timestream::Table': { name: ['TableName'], scope: ['DatabaseName'] },
};

const NESTED_NAMES: Readonly<Record<string, readonly DeclaredName[]>> = {
  'AWS::Glue::Database': [{ name: ['DatabaseInput', 'Name'] }],
  'AWS::Glue::Table': [
    { name: ['TableInput', 'Name'], scope: ['DatabaseName', 'CatalogId'] },
    { name: ['Name'], scope: ['DatabaseName', 'CatalogId'] },
  ],
};

/** AWS does not keep these names unique, so a replacement keeping one does not collide. */
const NON_UNIQUE_NAME_TYPES: ReadonlySet<string> = new Set(['AWS::Cognito::UserPool']);

export function declaredNamesFor(resourceType: string): readonly DeclaredName[] {
  if (NON_UNIQUE_NAME_TYPES.has(resourceType)) return [];
  const top = explicitNamePropertyFor(resourceType);
  const primary = top === undefined ? STATEFUL_NAMES[resourceType] : { name: [top] };
  return [
    ...(NESTED_NAMES[resourceType] ?? []),
    ...(primary === undefined ? [] : [primary]),
    ...alternateNamePropertiesFor(resourceType).map((p) => ({ name: [p] })),
  ];
}

export function declaredNamePropertyFor(resourceType: string): string | undefined {
  const names = declaredNamesFor(resourceType).filter((n) => n.name.length === 1);
  return names[0]?.name[0];
}

function valueAt(bag: unknown, path: readonly string[]): unknown {
  return path.reduce<unknown>(
    (v, k) =>
      typeof v === 'object' && v !== null && !Array.isArray(v) && Object.hasOwn(v, k)
        ? (v as Record<string, unknown>)[k]
        : undefined,
    bag
  );
}

const declared = (value: unknown): boolean => value !== undefined && value !== null && value !== '';

export function keptDeclaredName(
  change: {
    desiredProperties?: Record<string, unknown>;
    propertyChanges?: readonly Pick<PropertyChange, 'path' | 'oldValue' | 'newValue'>[];
  },
  oldResourceType: string,
  resourceType: string
): string | undefined {
  if (oldResourceType !== resourceType) return undefined;
  const fold = CASE_INSENSITIVE_NAME_TYPES.has(resourceType);
  const same = (a: unknown, b: unknown): boolean =>
    a === b ||
    (fold && typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase());
  const moved = (path: readonly string[]): boolean =>
    (change.propertyChanges ?? []).some((pc) => {
      if (pc.path !== path[0]) return false;
      const before = valueAt(pc.oldValue, path.slice(1));
      const after = valueAt(pc.newValue, path.slice(1));
      return path.length === 1
        ? before === undefined || !same(before, after)
        : !same(before, after);
    });
  const names = declaredNamesFor(resourceType);
  if (names.some((n) => moved(n.name))) return undefined;
  const kept = names.find(
    (n) =>
      declared(valueAt(change.desiredProperties, n.name)) &&
      !(n.scope ?? []).some((s) => moved([s]))
  );
  return kept?.name.join('.');
}

/** `change X or remove it`, without the removal where the schema requires the name. */
export function nameChangeAdvice(
  resourceType: string,
  name: string
): 'change' | 'change or remove' {
  const required = findTopLevelRequiredViolation(resourceType, {}, undefined)?.missing ?? [];
  return required.includes(name) ? 'change' : 'change or remove';
}

export function replaceFreesKeptName(resourceType: string): boolean {
  return reverseReplacementNameKeyKind(resourceType) === 'keyed';
}

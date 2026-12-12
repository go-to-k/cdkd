import {
  alternateNamePropertiesFor,
  explicitNamePropertyFor,
} from '../../../provisioning/resource-name.js';
import type { ResourceChange } from '../../../types/state.js';

/**
 * go-to-k/cdkd#8122: which property, when a template declares it, fixes a
 * STATEFUL type's physical name. Read ONLY to word the stateful replacement
 * refusal's next step (`preflight.ts`): a wrong row changes a sentence, never
 * what cdkd creates, deletes or proves. It is NOT the name-holder proof's
 * table (`replacement-name-holder/name-keys.ts`, which licenses `--replace`'s
 * delete-first and rollback deletes) nor the adoption table
 * (`explicitNamePropertyFor`), and neither may read it:
 * `stateful-declared-name-8122.test.ts` fails on any importer but
 * `preflight.ts`.
 *
 * Rows: the type's registry primary identifier when that is one create-only,
 * settable property (the declared value is then the physical id, unique per
 * account and region), plus two unique names behind an ARN identifier. The
 * test derives the primary-identifier population from the committed schema
 * fixtures and fails on a stateful type it names that this table and
 * `explicitNamePropertyFor` both miss.
 */
const STATEFUL_NAME_PROPERTIES: Readonly<Record<string, string>> = {
  'AWS::Backup::BackupVault': 'BackupVaultName',
  'AWS::Backup::LogicallyAirGappedBackupVault': 'BackupVaultName',
  'AWS::CloudFront::KeyValueStore': 'Name',
  'AWS::CustomerProfiles::Domain': 'DomainName',
  'AWS::ECR::PublicPremiumRepository': 'RepositoryName',
  'AWS::ECR::PublicRepository': 'RepositoryName',
  'AWS::EKS::Cluster': 'Name',
  'AWS::ElastiCache::ReplicationGroup': 'ReplicationGroupId',
  'AWS::ElastiCache::ServerlessCache': 'ServerlessCacheName',
  'AWS::Elasticsearch::Domain': 'DomainName',
  'AWS::Events::Archive': 'ArchiveName',
  'AWS::Glue::Database': 'DatabaseName',
  'AWS::IoTAnalytics::Channel': 'ChannelName',
  'AWS::IoTAnalytics::Datastore': 'DatastoreName',
  'AWS::IoTAnalytics::Dataset': 'DatasetName',
  'AWS::KinesisVideo::Stream': 'Name',
  'AWS::Lightsail::Bucket': 'BucketName',
  'AWS::Lightsail::Database': 'RelationalDatabaseName',
  'AWS::Location::GeofenceCollection': 'CollectionName',
  'AWS::MemoryDB::Cluster': 'ClusterName',
  'AWS::OpenSearchService::Domain': 'DomainName',
  'AWS::Redshift::Cluster': 'ClusterIdentifier',
  'AWS::RedshiftServerless::Namespace': 'NamespaceName',
  'AWS::RedshiftServerless::Snapshot': 'SnapshotName',
  'AWS::Rekognition::Collection': 'CollectionId',
  'AWS::Timestream::Database': 'DatabaseName',
  // Unique names behind an ARN primary identifier.
  'AWS::S3Tables::TableBucket': 'TableBucketName',
  'AWS::S3Vectors::VectorBucket': 'VectorBucketName',
};

/**
 * Types `explicitNamePropertyFor` names whose name AWS does NOT keep unique: a
 * second user pool under the same `UserPoolName` is created beside the first,
 * so a replacement keeping it does not collide.
 */
const NON_UNIQUE_NAME_TYPES: ReadonlySet<string> = new Set(['AWS::Cognito::UserPool']);

/** The property naming `resourceType`'s physical name, for the refusal text only. */
export function declaredNamePropertyFor(resourceType: string): string | undefined {
  if (NON_UNIQUE_NAME_TYPES.has(resourceType)) return undefined;
  return explicitNamePropertyFor(resourceType) ?? STATEFUL_NAME_PROPERTIES[resourceType];
}

/**
 * The name property a replacement of `change` keeps: declared in the template
 * and not changed by this deploy. The replacement is created before the old
 * resource is deleted, so it asks AWS for the name the old resource still
 * holds and the create collides, as CloudFormation refuses to replace a
 * custom-named resource. `undefined` across a Type change (two name spaces),
 * for an undeclared name (cdkd's generated name moves with the replacement's
 * name generation), and for a name this deploy changes.
 */
export function keptDeclaredName(
  change: Pick<ResourceChange, 'desiredProperties' | 'propertyChanges'>,
  oldResourceType: string,
  resourceType: string
): string | undefined {
  if (oldResourceType !== resourceType) return undefined;
  const primary = declaredNamePropertyFor(resourceType);
  if (primary === undefined) return undefined;
  // `BucketNamePrefix` fixes a bucket's name as `BucketName` does.
  const properties = [primary, ...alternateNamePropertiesFor(resourceType)];
  const desired = change.desiredProperties ?? {};
  const changed = new Set((change.propertyChanges ?? []).map((pc) => pc.path));
  // A rename of either one gives the replacement a new name.
  if (properties.some((p) => changed.has(p))) return undefined;
  return properties.find((p) => {
    const value = Object.hasOwn(desired, p) ? desired[p] : undefined;
    return value !== undefined && value !== null && value !== '';
  });
}

import {
  alternateNamePropertiesFor,
  explicitNamePropertyFor,
} from '../../../provisioning/resource-name.js';
import { reverseReplacementNameKeyKind } from '../../replacement-name-holder/holder-probe.js';
import { CASE_INSENSITIVE_NAME_TYPES } from '../../replacement-name-holder/name-keys.js';
import type { PropertyChange } from '../../../types/state.js';

/**
 * Where a type's physical name sits: `name` is its path (top level, or nested
 * under a container), `scope` the create-only properties that place it (a
 * Timestream table lives in its database): moving the scope moves the name.
 */
interface DeclaredName {
  readonly name: readonly string[];
  readonly scope?: readonly string[];
}

/**
 * go-to-k/cdkd#8122: where a STATEFUL type's physical name sits when a
 * template declares it, for the types `explicitNamePropertyFor` misses. Read
 * ONLY to word the stateful replacement refusals' next step: a wrong row
 * changes a sentence, never what cdkd creates, deletes or proves. It is NOT
 * the name-holder proof's table (`replacement-name-holder/name-keys.ts`, which
 * licenses `--replace`'s delete-first and rollback deletes) nor the adoption
 * table (`explicitNamePropertyFor`), and neither may read it:
 * `stateful-declared-name-8122.test.ts` pins its importers.
 *
 * Rows: the type's registry primary identifier when that is one create-only,
 * settable property (the declared value is then the physical id, unique per
 * account and region), then names AWS keeps unique behind an id or ARN
 * identifier. The test derives the primary-identifier population from the
 * committed schema fixtures and fails on a stateful type it names that no row
 * covers.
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
  'AWS::Redshift::Cluster': { name: ['ClusterIdentifier'] },
  'AWS::RedshiftServerless::Namespace': { name: ['NamespaceName'] },
  'AWS::RedshiftServerless::Snapshot': { name: ['SnapshotName'] },
  'AWS::Rekognition::Collection': { name: ['CollectionId'] },
  'AWS::Timestream::Database': { name: ['DatabaseName'] },
  // Unique names behind an id or ARN primary identifier.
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

/**
 * Names a template may set NESTED, which the CDK constructs emit: the Glue
 * alpha `Database` sets `DatabaseInput.Name`, and a table's name is
 * `TableInput.Name` (the providers read `nested ?? top-level`).
 */
const NESTED_NAMES: Readonly<Record<string, readonly DeclaredName[]>> = {
  'AWS::Glue::Database': [{ name: ['DatabaseInput', 'Name'] }],
  'AWS::Glue::Table': [
    { name: ['TableInput', 'Name'], scope: ['DatabaseName', 'CatalogId'] },
    { name: ['Name'], scope: ['DatabaseName', 'CatalogId'] },
  ],
};

/**
 * Types `explicitNamePropertyFor` names whose name AWS does NOT keep unique: a
 * second user pool under the same `UserPoolName` is created beside the first,
 * so a replacement keeping it does not collide.
 */
const NON_UNIQUE_NAME_TYPES: ReadonlySet<string> = new Set(['AWS::Cognito::UserPool']);

/** Every place `resourceType`'s physical name may be declared, nested ones first. */
export function declaredNamesFor(resourceType: string): readonly DeclaredName[] {
  if (NON_UNIQUE_NAME_TYPES.has(resourceType)) return [];
  const top = explicitNamePropertyFor(resourceType);
  const primary = top === undefined ? STATEFUL_NAMES[resourceType] : { name: [top] };
  return [
    ...(NESTED_NAMES[resourceType] ?? []),
    ...(primary === undefined ? [] : [primary]),
    // `BucketNamePrefix` fixes a bucket's name as `BucketName` does.
    ...alternateNamePropertiesFor(resourceType).map((p) => ({ name: [p] })),
  ];
}

/** The top-level declared-name property of `resourceType`, for the test. */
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

/**
 * The name a replacement keeps, rendered as its path (`ReplicationGroupId`,
 * `DatabaseInput.Name`): declared in the template, with neither it nor its
 * scope changed by this deploy. The replacement is created before the old
 * resource is deleted, so it asks AWS for the name the old resource still
 * holds and the create collides, the shape CloudFormation stops at for a
 * custom-named resource. A case-only change on a type whose name space folds
 * case is no change. `undefined` across a Type change (two name spaces), for
 * an undeclared name (cdkd's generated name moves with the replacement's name
 * generation), and for a name or scope this deploy moves.
 */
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
  // A path moves when the property holding it changed and the value at the
  // path differs (a nested name beside another member's change stays put).
  // A change to a top-level name moves it unless both sides read as one name
  // (one carrying no values reads as moved, the plain advice).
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
  // Any declared name moving gives the replacement a new name.
  if (names.some((n) => moved(n.name))) return undefined;
  const kept = names.find(
    (n) =>
      declared(valueAt(change.desiredProperties, n.name)) &&
      !(n.scope ?? []).some((s) => moved([s]))
  );
  return kept?.name.join('.');
}

/**
 * `--replace` frees a kept name only where the holder proof can show the old
 * resource holds it (`create-first.ts`'s #3979 check, which keys on
 * `nameKeyFor`): elsewhere the delete-first retry is refused too, so the
 * named next step stands under `--replace` as well. Read, never written.
 */
export function replaceFreesKeptName(resourceType: string): boolean {
  return reverseReplacementNameKeyKind(resourceType) === 'keyed';
}

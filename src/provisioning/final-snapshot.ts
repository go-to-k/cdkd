import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { CdkdError } from '../utils/error-handler.js';
import { safeMsg } from '../utils/display-safe.js';
import { logicalIdShown, resourceTypeShown } from './composite-id.js';
import { buildFinalSnapshotIdentifier } from './final-snapshot/shared.js';

// The bodies live in the `final-snapshot/` sibling directory (go-to-k/cdkd#5835);
// this entry re-exports every symbol it exported before, so importers are unchanged.
export {
  finalSnapshotNamePrefix,
  finalSnapshotNameCut,
  buildFinalSnapshotIdentifier,
  EBS_FINAL_SNAPSHOT_TAG_KEY,
  finalSnapshotDelays,
} from './final-snapshot/shared.js';
export { createEbsFinalSnapshot } from './final-snapshot/ebs.js';
export {
  createPreDeleteFinalSnapshot,
  createRedshiftFinalSnapshot,
  createReplicationGroupFinalSnapshot,
} from './final-snapshot/pre-delete.js';
export type {
  PreDeleteSnapshotClients,
  PreDeleteSnapshotOptions,
} from './final-snapshot/pre-delete.js';

/**
 * `DeletionPolicy: Snapshot` support (issues #1352 / #1353).
 *
 * CloudFormation creates a final snapshot BEFORE deleting a resource whose
 * `DeletionPolicy` is `Snapshot`. cdkd historically treated the policy as
 * `Delete` (no snapshot — silent data loss vs CFn, live-A/B-confirmed on
 * `AWS::EC2::Volume`). The delete paths now honor the policy through the
 * two mechanisms below; a Snapshot-tagged type supported by NEITHER (or one
 * routed via Cloud Control, which has no snapshot notion) is refused with an
 * actionable error unless `--skip-final-snapshot` opts into the data loss.
 *
 * The full CFn-documented Snapshot-capable type list (CFn refuses the
 * attribute on anything else): AWS::EC2::Volume, AWS::ElastiCache::CacheCluster,
 * AWS::ElastiCache::ReplicationGroup, AWS::Neptune::DBCluster,
 * AWS::RDS::DBCluster, AWS::RDS::DBInstance, AWS::Redshift::Cluster,
 * AWS::DocDB::DBCluster — all covered by one of the two mechanisms.
 */

/**
 * Types whose delete API takes an atomic final-snapshot parameter. The
 * destroy paths generate a snapshot identifier and pass it via
 * `DeleteContext.finalSnapshotIdentifier`; the type's SDK provider flips its
 * delete call from `SkipFinalSnapshot: true` to the final-snapshot form.
 */
export const ATOMIC_FINAL_SNAPSHOT_TYPES: ReadonlySet<string> = new Set([
  'AWS::RDS::DBInstance',
  'AWS::RDS::DBCluster',
  'AWS::Neptune::DBCluster',
  'AWS::DocDB::DBCluster',
  'AWS::ElastiCache::CacheCluster',
]);

/**
 * Types with no atomic delete parameter, where cdkd snapshots explicitly
 * BEFORE the (routing-layer-agnostic) delete via
 * `createPreDeleteFinalSnapshot`. All three are CC-API-routed (no SDK
 * provider), so the pre-delete snapshot lives at the delete call sites, not
 * in a provider: `AWS::EC2::Volume` (EC2 `CreateSnapshot`, issue #1352),
 * `AWS::Redshift::Cluster` (`CreateClusterSnapshot`, issue #1353), and
 * `AWS::ElastiCache::ReplicationGroup` (ElastiCache `CreateSnapshot`
 * against the replication group, issue #1353).
 *
 * The two sets are DISJOINT by construction and must stay that way:
 * {@link finalSnapshotMechanism} tests the atomic set first, so a type in
 * both would silently take the atomic arm and never be snapshotted here.
 * Pinned by `final-snapshot.test.ts`.
 */
export const PRE_DELETE_SNAPSHOT_TYPES: ReadonlySet<string> = new Set([
  'AWS::EC2::Volume',
  'AWS::Redshift::Cluster',
  'AWS::ElastiCache::ReplicationGroup',
]);

/**
 * go-to-k/cdkd#7906, go-to-k/cdkd#7915: the atomic types whose Cloud
 * Control-routed delete under a `Snapshot` policy is handed to their SDK
 * provider with the final-snapshot identifier. The RDS and Neptune ones are
 * also handed there under a `Delete` policy (#3993, #4029); the cache cluster
 * only under `Snapshot`, since its Cloud Control handler takes no snapshot of
 * its own (measured by `cc-final-snapshot-handlers`). The keys of
 * `SDK_DELETE_FAMILIES` and `SNAPSHOT_SDK_DELETE_FAMILIES`
 * (`cloud-control/delete-guards.ts`), pinned equal by
 * `cc-routed-final-snapshot-7906.test.ts`; kept here so this module loads no
 * Cloud Control code. The cache cluster's Cloud Control identifier is its
 * `ClusterName` (the schema's only `primaryIdentifier`), the cache cluster id
 * `ElastiCacheProvider` deletes by.
 *
 * `AWS::DocDB::DBCluster` is the one atomic type left out: Cloud Control has
 * no handlers for it (`SDK_PROVIDER_NON_PROVISIONABLE_TYPES`), so cdkd never
 * routes it there and no Cloud Control record of it exists to hand off; a
 * record claiming one is refused (`cc-routed-snapshot-class-7915.test.ts`).
 */
export const CC_ROUTED_SDK_SNAPSHOT_TYPES: ReadonlySet<string> = new Set([
  'AWS::RDS::DBCluster',
  'AWS::RDS::DBInstance',
  'AWS::Neptune::DBCluster',
  'AWS::ElastiCache::CacheCluster',
]);

/**
 * Whether `CloudControlProvider.delete` can hand this record to its SDK
 * provider (issues #3993, #4029, go-to-k/cdkd#7906, go-to-k/cdkd#7915), for
 * a {@link CC_ROUTED_SDK_SNAPSHOT_TYPES} type: an RDS instance or a cache
 * cluster always; a cluster unless its record names a global cluster cdkd
 * cannot detach it from. An RDS cluster's `GlobalClusterIdentifier` must be
 * a string (`RDSProvider` detaches it by that name); a Neptune cluster may
 * record none (`NeptuneProvider` has no detach). `false` for any other type.
 * Pure, so the plan preview, the call sites and `deletesThroughSdkProvider`
 * read one rule.
 */
export function ccSdkHandOffAccepts(
  resourceType: string,
  properties: Record<string, unknown> | undefined
): boolean {
  if (!CC_ROUTED_SDK_SNAPSHOT_TYPES.has(resourceType)) return false;
  if (resourceType === 'AWS::RDS::DBInstance') return true;
  if (resourceType === 'AWS::ElastiCache::CacheCluster') return true;
  const globalCluster = properties?.['GlobalClusterIdentifier'];
  if (globalCluster === undefined || globalCluster === null) return true;
  if (resourceType === 'AWS::Neptune::DBCluster') {
    return typeof globalCluster === 'string' && globalCluster.trim() === '';
  }
  return typeof globalCluster === 'string';
}

/**
 * The `DeletionPolicy` a delete must honor: the recorded one, or, when none
 * is recorded, CloudFormation's DEFAULT (issue #4030). That default is
 * `Delete` for every type except `AWS::RDS::DBCluster` and an
 * `AWS::RDS::DBInstance` without `DBClusterIdentifier`, where it is
 * `Snapshot` (CloudFormation Template Reference, "DeletionPolicy attribute").
 *
 * DeletionPolicy ONLY: `UpdateReplacePolicy` defaults to `Delete` for every
 * type, so a replacement delete never reads this. Applied where a delete
 * CONSUMES the policy, never where it is recorded: the recorded value is what
 * `cdkd diff` compares against the template's attribute.
 */
export function effectiveDeletionPolicy<P extends string>(
  resourceType: string,
  recorded: P | undefined,
  properties: Record<string, unknown> | undefined
): P | 'Snapshot' | undefined {
  if (recorded !== undefined) return recorded;
  if (resourceType === 'AWS::RDS::DBCluster') return 'Snapshot';
  if (
    resourceType === 'AWS::RDS::DBInstance' &&
    properties?.['DBClusterIdentifier'] === undefined
  ) {
    return 'Snapshot';
  }
  return undefined;
}

/**
 * The policy a REPLACEMENT's delete of the old resource honors, for
 * `DeleteContext.deletionPolicy` (issue #4029): its `UpdateReplacePolicy`,
 * whose CloudFormation default is `Delete` for every type (unlike
 * {@link effectiveDeletionPolicy}'s RDS exception).
 */
export function replacementDeletePolicy(updateReplacePolicy: string | undefined): string {
  return updateReplacePolicy ?? 'Delete';
}

/**
 * How a `Snapshot`-policy delete of a given (resourceType, routing layer) is
 * carried out — or why it cannot be.
 *
 *   - `atomic-delete-parameter`: the provider's delete call takes the
 *     identifier ({@link ATOMIC_FINAL_SNAPSHOT_TYPES} on the SDK route).
 *   - `pre-delete-snapshot`: cdkd snapshots explicitly first via
 *     `createPreDeleteFinalSnapshot`, then deletes plainly.
 *   - `cc-sdk-provider`: a {@link CC_ROUTED_SDK_SNAPSHOT_TYPES} type routed
 *     through Cloud Control whose record {@link ccSdkHandOffAccepts}. The executing site builds the identifier
 *     ({@link ccRoutedFinalSnapshotIdentifier}) and `CloudControlProvider.delete`
 *     hands the delete to the type's SDK provider, which takes the snapshot
 *     (go-to-k/cdkd#7906). A live RDS read replica or cluster member, which a
 *     pure (type, route) matrix cannot see, is deleted without one
 *     (go-to-k/cdkd#6047).
 *   - `refuse-cc-routed`: any other atomic type routed through Cloud Control,
 *     or a cluster its record keeps there (a global-cluster membership),
 *     whose `DeleteResource` has no final-snapshot parameter
 *     ({@link ccRoutedFinalSnapshotError}).
 *   - `refuse-unsupported-type`: no mechanism at all
 *     ({@link unsupportedFinalSnapshotError}).
 */
export type FinalSnapshotMechanism =
  | 'atomic-delete-parameter'
  | 'pre-delete-snapshot'
  | 'cc-sdk-provider'
  | 'refuse-cc-routed'
  | 'refuse-unsupported-type';

/**
 * The mechanism matrix as a PURE function of (type, route) — issue #1366.
 *
 * Extracted so the executor that ACTS on it and the plan preview that
 * DESCRIBES it read one source: the preview used to promise "final snapshot,
 * then delete" for every Snapshot-policy resource, including the shapes the
 * replay was about to refuse. Deciding this in the CLI's label layer rather
 * than in the pure classifier is deliberate — whether a refusal actually
 * happens ALSO depends on `--skip-final-snapshot`, a flag the classifier
 * cannot see, and the label functions take it.
 *
 * `provisionedBy` must be the route the DELETE will take (state record first,
 * journaled op as the legacy fallback), not merely the op's recorded one —
 * a gate judging a different route than the delete uses is worse than none.
 */
export function finalSnapshotMechanism(
  resourceType: string,
  provisionedBy: 'sdk' | 'cc-api' | undefined,
  /** The properties the delete sends, where the caller holds them. */
  properties?: Record<string, unknown>
): FinalSnapshotMechanism {
  if (ATOMIC_FINAL_SNAPSHOT_TYPES.has(resourceType)) {
    if (provisionedBy !== 'cc-api') return 'atomic-delete-parameter';
    return ccSdkHandOffAccepts(resourceType, properties) ? 'cc-sdk-provider' : 'refuse-cc-routed';
  }
  if (PRE_DELETE_SNAPSHOT_TYPES.has(resourceType)) return 'pre-delete-snapshot';
  return 'refuse-unsupported-type';
}

/**
 * Will a `Snapshot`-policy delete of this (type, route) be REFUSED rather
 * than carried out? The plan preview's question (issue #1366).
 */
export function refusesFinalSnapshot(
  resourceType: string,
  provisionedBy: 'sdk' | 'cc-api' | undefined,
  properties?: Record<string, unknown>
): boolean {
  const mechanism = finalSnapshotMechanism(resourceType, provisionedBy, properties);
  return mechanism === 'refuse-cc-routed' || mechanism === 'refuse-unsupported-type';
}

/**
 * {@link refusesFinalSnapshot} for a rollback's planned `Snapshot` delete:
 * under `--skip-final-snapshot` nothing is refused, every shape plain-deletes.
 * One predicate for the `cdkd rollback` preview's state and its new-copy
 * verdict (go-to-k/cdkd#7570).
 */
export function plannedFinalSnapshotRefused(
  resourceType: string,
  provisionedBy: 'sdk' | 'cc-api' | undefined,
  skipFinalSnapshot: boolean,
  properties?: Record<string, unknown>
): boolean {
  return !skipFinalSnapshot && refusesFinalSnapshot(resourceType, provisionedBy, properties);
}

/**
 * Is this one of the typed final-snapshot failures the destroy call sites
 * must RETHROW before applying their "not found = already deleted"
 * idempotency heuristics? (Those heuristics match message substrings; a raw
 * snapshot-poll NotFound would otherwise be read as "resource already
 * deleted" and strand a live, un-snapshotted volume outside state.)
 */
export function isFinalSnapshotError(error: unknown): boolean {
  return (
    error instanceof CdkdError &&
    (error.code === 'FINAL_SNAPSHOT_FAILED' ||
      error.code === 'FINAL_SNAPSHOT_TIMEOUT' ||
      error.code === 'FINAL_SNAPSHOT_UNSUPPORTED')
  );
}

/**
 * Refusal for an atomic-final-snapshot type outside
 * {@link CC_ROUTED_SDK_SNAPSHOT_TYPES} whose state records
 * `provisionedBy: 'cc-api'` (#614 SDK-unwired routing / `--recreate-via-cc-api`).
 * Cloud Control `DeleteResource` has no final-snapshot parameter and
 * `CloudControlProvider` cannot honor `finalSnapshotIdentifier` for it, so
 * deleting via that route would silently drop the promised snapshot — refuse
 * instead.
 */
export function ccRoutedFinalSnapshotError(
  logicalId: string,
  resourceType: string,
  skipFlagHint: string
): CdkdError {
  return new CdkdError(
    // Both values come from a state record, and this line names an `aws`
    // command and the `--skip-final-snapshot` flag: each is named only when
    // plain, described otherwise, here in the builder so every caller is
    // covered (go-to-k/cdkd#4265, go-to-k/cdkd#3950's S1 rule).
    `${logicalIdShown(logicalId)} (${resourceTypeShown(resourceType)}) has DeletionPolicy: Snapshot, but the resource is ` +
      `managed via the Cloud Control API route (provisionedBy: cc-api), which has no ` +
      `final-snapshot delete parameter — deleting it now would destroy its data WITHOUT ` +
      `the final snapshot the policy promises. Create a snapshot manually ` +
      `(e.g. aws rds create-db-snapshot / aws elasticache create-snapshot), then re-run ` +
      `with ${skipFlagHint} to delete WITHOUT cdkd's final snapshot (DATA LOSS otherwise), ` +
      `or retain the resource (DeletionPolicy: Retain) and delete it manually.`,
    'FINAL_SNAPSHOT_UNSUPPORTED'
  );
}

/**
 * The final-snapshot identifier a Cloud Control-routed atomic type's delete
 * under a `Snapshot` policy carries (go-to-k/cdkd#7906), for every delete path
 * (destroy, a deploy's removal and replacement deletes, rollback):
 *
 *   - outside {@link CC_ROUTED_SDK_SNAPSHOT_TYPES}, or a cluster whose
 *     `properties` (the bag the delete sends) keep it on Cloud Control
 *     ({@link ccSdkHandOffAccepts}: a global-cluster membership cdkd cannot
 *     detach): refused ({@link ccRoutedFinalSnapshotError}) before any
 *     delete;
 *   - a live RDS read replica or cluster member
 *     ({@link ccRoutedInstanceTakesNoSnapshot}): `undefined`, a plain Cloud
 *     Control delete, whose handler takes no snapshot of either
 *     (go-to-k/cdkd#6047);
 *   - otherwise the identifier, which `CloudControlProvider.delete` hands with
 *     the delete to the type's SDK provider: that provider sends it as the
 *     atomic final-snapshot parameter, with the record's
 *     `DeleteAutomatedBackups`. Never `DeleteResource`, whose handler would
 *     take an untagged snapshot of its own (#3993).
 */
export async function ccRoutedFinalSnapshotIdentifier(input: {
  resourceType: string;
  logicalId: string;
  physicalId: string;
  region: string | undefined;
  logger: {
    info(message: string): void;
    warn(message: string): void;
    debug?(message: string): void;
  };
  skipFlagHint: string;
  mask?: (text: string) => string;
  /** The properties the delete sends: `CloudControlProvider.delete` judges the hand-off on them. */
  properties?: Record<string, unknown> | undefined;
}): Promise<string | undefined> {
  const { resourceType, logicalId, physicalId, skipFlagHint } = input;
  if (!ccSdkHandOffAccepts(resourceType, input.properties)) {
    throw ccRoutedFinalSnapshotError(logicalId, resourceType, skipFlagHint);
  }
  if (await ccRoutedInstanceTakesNoSnapshot(input)) return undefined;
  return buildFinalSnapshotIdentifier(physicalId, resourceType);
}

/**
 * go-to-k/cdkd#6047: is this Cloud Control-routed delete under a `Snapshot`
 * policy an `AWS::RDS::DBInstance` that cannot take a final snapshot: a LIVE
 * read replica (of an instance or of a cluster) or a live cluster member?
 * CloudFormation's RDS delete handler deletes either WITHOUT one whatever its
 * `DeletionPolicy` (`DeleteHandler.decideSnapshotIdentifier`:
 * `isSnapshotPossible = !isReadReplica && dbClusterIdentifier empty`, read
 * off the live instance; RDS refuses `FinalDBSnapshotIdentifier` on both), so
 * {@link ccRoutedFinalSnapshotIdentifier} asks this first, and on `true`
 * lets the delete go to Cloud Control's `DeleteResource`. Its handler re-reads
 * the instance and decides again: one promoted in between gets the handler's
 * own snapshot, never none.
 *
 * Read live in `region` (the stack's, where the delete goes), never from the
 * record: a replica promoted outside cdkd holds its own data now and takes
 * the snapshot, and a replica whose record lacks the source (a `cdkd import`)
 * is still a replica. `false` for any other type, an unresolved region, a
 * read that fails or lists nothing: the delete then goes to the SDK provider
 * with the final snapshot, which RDS refuses on a replica, so nothing is
 * deleted without one (go-to-k/cdkd#7906). A failed read is warned with AWS's
 * reason; an instance AWS reports gone is left to the SDK provider's
 * already-deleted arm, which checks the region (debug only). One
 * `DescribeDBInstances` per such delete.
 */
export async function ccRoutedInstanceTakesNoSnapshot(input: {
  resourceType: string;
  logicalId: string;
  physicalId: string;
  region: string | undefined;
  logger: {
    info(message: string): void;
    warn(message: string): void;
    debug?(message: string): void;
  };
  /** The delete's masker: the physical id, and AWS's text quoting it, may be secret-derived. */
  mask?: (text: string) => string;
}): Promise<boolean> {
  const { resourceType, logicalId, physicalId, region, logger } = input;
  if (resourceType !== 'AWS::RDS::DBInstance') return false;
  if (region === undefined || region === '') return false;
  const mask = input.mask ?? ((text: string) => text);
  // Loaded on demand: the module imports the RDS SDK client, which stays off
  // every command's startup path (go-to-k/cdkd#4521).
  const { describeDBInstanceInRegion, isLiveReadReplica } =
    await import('./providers/rds/read-replica.js');
  let reason: string | undefined;
  try {
    const live = await describeDBInstanceInRegion(physicalId, region);
    if (isLiveReadReplica(live)) reason = 'it is a read replica';
    else if ((live?.DBClusterIdentifier ?? '') !== '') reason = 'it is a DB cluster member';
  } catch (error) {
    // go-to-k/cdkd#7906: an instance already gone has nothing to snapshot; the
    // SDK provider's delete settles it (region-checked), so no warning.
    if ((error as { name?: unknown } | null)?.name === 'DBInstanceNotFoundFault') {
      logger.debug?.(
        safeMsg`${logicalId}: DescribeDBInstances reports no such instance; its delete settles it`
      );
      return false;
    }
    // A warning: a read replica among such reads is then refused by RDS, and
    // the fix may be the read itself (a throttle, a missing
    // rds:DescribeDBInstances grant).
    logger.warn(
      mask(
        `Could not read whether ${logicalIdShown(logicalId)} is a read replica or cluster member, ` +
          `which CloudFormation deletes without a final snapshot, so it is deleted with one ` +
          `(RDS refuses that on a read replica): ${describeAwsFailure(error).detail}.`
      )
    );
    return false;
  }
  if (reason === undefined) return false;
  logger.info(
    mask(
      `Deleting ${logicalIdShown(logicalId)} without a final snapshot: ${reason}, ` +
        `whose Snapshot policy CloudFormation ignores`
    )
  );
  return true;
}

/**
 * Build the refusal error for a Snapshot-tagged type cdkd cannot snapshot.
 * Thrown by the delete call sites BEFORE any delete is issued. Since #1353
 * every CFn-documented Snapshot-capable type is covered, so this only fires
 * for a type CloudFormation itself would refuse the attribute on (hand-
 * edited templates / imported state).
 */
export function unsupportedFinalSnapshotError(
  logicalId: string,
  resourceType: string,
  skipFlagHint: string
): CdkdError {
  return new CdkdError(
    // Named only when plain, as in `ccRoutedFinalSnapshotError`.
    `${logicalIdShown(logicalId)} (${resourceTypeShown(resourceType)}) has DeletionPolicy: Snapshot, but cdkd does not ` +
      `implement final snapshots for this type (CloudFormation itself only supports Snapshot ` +
      `on: EC2 Volume, ElastiCache CacheCluster / ReplicationGroup, Neptune / RDS / DocDB ` +
      `clusters, RDS instances, Redshift clusters). ` +
      `Deleting it now would destroy its data WITHOUT the final snapshot the policy promises. ` +
      `Re-run with ${skipFlagHint} to delete WITHOUT a final snapshot (DATA LOSS), or retain ` +
      `the resource (DeletionPolicy: Retain) and delete it manually after snapshotting.`,
    'FINAL_SNAPSHOT_UNSUPPORTED'
  );
}

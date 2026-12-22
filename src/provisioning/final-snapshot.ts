import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { CdkdError } from '../utils/error-handler.js';
import { safeMsg } from '../utils/display-safe.js';
import { logicalIdShown, resourceTypeShown } from './composite-id.js';
import { buildFinalSnapshotIdentifier } from './final-snapshot/shared.js';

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

export const ATOMIC_FINAL_SNAPSHOT_TYPES: ReadonlySet<string> = new Set([
  'AWS::RDS::DBInstance',
  'AWS::RDS::DBCluster',
  'AWS::Neptune::DBCluster',
  'AWS::DocDB::DBCluster',
  'AWS::ElastiCache::CacheCluster',
]);

/**
 * Must stay disjoint from ATOMIC_FINAL_SNAPSHOT_TYPES, which is tested first and would skip the
 * pre-delete snapshot.
 */
export const PRE_DELETE_SNAPSHOT_TYPES: ReadonlySet<string> = new Set([
  'AWS::EC2::Volume',
  'AWS::Redshift::Cluster',
  'AWS::ElastiCache::ReplicationGroup',
]);

/**
 * Must match the keys of SDK_DELETE_FAMILIES and SNAPSHOT_SDK_DELETE_FAMILIES; kept here to avoid
 * loading Cloud Control code.
 */
export const CC_ROUTED_SDK_SNAPSHOT_TYPES: ReadonlySet<string> = new Set([
  'AWS::RDS::DBCluster',
  'AWS::RDS::DBInstance',
  'AWS::Neptune::DBCluster',
  'AWS::ElastiCache::CacheCluster',
  'AWS::DocDB::DBCluster',
]);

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
 * DeletionPolicy only: UpdateReplacePolicy always defaults to Delete. Apply where consumed, never
 * where recorded, since diff compares the recorded value.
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

export function replacementDeletePolicy(updateReplacePolicy: string | undefined): string {
  return updateReplacePolicy ?? 'Delete';
}

export type FinalSnapshotMechanism =
  | 'atomic-delete-parameter'
  | 'pre-delete-snapshot'
  | 'cc-sdk-provider'
  | 'refuse-cc-routed'
  | 'refuse-unsupported-type';

/** provisionedBy must be the route the DELETE will take, not merely the op's recorded one. */
export function finalSnapshotMechanism(
  resourceType: string,
  provisionedBy: 'sdk' | 'cc-api' | undefined,
  properties?: Record<string, unknown>
): FinalSnapshotMechanism {
  if (ATOMIC_FINAL_SNAPSHOT_TYPES.has(resourceType)) {
    if (provisionedBy !== 'cc-api') return 'atomic-delete-parameter';
    return ccSdkHandOffAccepts(resourceType, properties) ? 'cc-sdk-provider' : 'refuse-cc-routed';
  }
  if (PRE_DELETE_SNAPSHOT_TYPES.has(resourceType)) return 'pre-delete-snapshot';
  return 'refuse-unsupported-type';
}

export function refusesFinalSnapshot(
  resourceType: string,
  provisionedBy: 'sdk' | 'cc-api' | undefined,
  properties?: Record<string, unknown>
): boolean {
  const mechanism = finalSnapshotMechanism(resourceType, provisionedBy, properties);
  return mechanism === 'refuse-cc-routed' || mechanism === 'refuse-unsupported-type';
}

export function plannedFinalSnapshotRefused(
  resourceType: string,
  provisionedBy: 'sdk' | 'cc-api' | undefined,
  skipFinalSnapshot: boolean,
  properties?: Record<string, unknown>
): boolean {
  return !skipFinalSnapshot && refusesFinalSnapshot(resourceType, provisionedBy, properties);
}

/**
 * Must be rethrown before "not found = already deleted" heuristics, or a live un-snapshotted
 * resource is dropped from state.
 */
export function isFinalSnapshotError(error: unknown): boolean {
  return (
    error instanceof CdkdError &&
    (error.code === 'FINAL_SNAPSHOT_FAILED' ||
      error.code === 'FINAL_SNAPSHOT_TIMEOUT' ||
      error.code === 'FINAL_SNAPSHOT_UNSUPPORTED')
  );
}

export function ccRoutedFinalSnapshotError(
  logicalId: string,
  resourceType: string,
  skipFlagHint: string
): CdkdError {
  return new CdkdError(
    // State values: show only when plain, since this line names an aws command and a flag.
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
 * CFn deletes read replicas and cluster members without a snapshot; read live, not from state. On
 * read failure return false so nothing is deleted unsnapshotted.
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
  mask?: (text: string) => string;
}): Promise<boolean> {
  const { resourceType, logicalId, physicalId, region, logger } = input;
  if (resourceType !== 'AWS::RDS::DBInstance') return false;
  if (region === undefined || region === '') return false;
  const mask = input.mask ?? ((text: string) => text);
  // Lazy import keeps the RDS SDK client off every command's startup path.
  const { describeDBInstanceInRegion, isLiveReadReplica } =
    await import('./providers/rds/read-replica.js');
  let reason: string | undefined;
  try {
    const live = await describeDBInstanceInRegion(physicalId, region);
    if (isLiveReadReplica(live)) reason = 'it is a read replica';
    else if ((live?.DBClusterIdentifier ?? '') !== '') reason = 'it is a DB cluster member';
  } catch (error) {
    if ((error as { name?: unknown } | null)?.name === 'DBInstanceNotFoundFault') {
      logger.debug?.(
        safeMsg`${logicalId}: DescribeDBInstances reports no such instance; its delete settles it`
      );
      return false;
    }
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

export function unsupportedFinalSnapshotError(
  logicalId: string,
  resourceType: string,
  skipFlagHint: string
): CdkdError {
  return new CdkdError(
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

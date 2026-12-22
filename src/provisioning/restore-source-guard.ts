import { markNonRetryable } from '../deployment/retryable-errors.js';
import { safeMsg } from '../utils/display-safe.js';
import { ProvisioningError } from '../utils/error-handler.js';
import { parseZonedTimestamp } from './providers/rds/zoned-timestamp.js';

const RESTORING_TYPES: ReadonlySet<string> = new Set([
  'AWS::DocDB::DBCluster',
  'AWS::Neptune::DBCluster',
  'AWS::RDS::DBCluster',
]);

export interface RestoreSourceScope {
  region?: string | undefined;
  account?: string | undefined;
  attributes?: Record<string, unknown> | undefined;
}

function clusterName(identifier: string): string {
  return (identifier.split(':').pop() ?? identifier).toLowerCase();
}

/**
 * Unknown region or account counts as the same, keeping the refusal: the deletion it guards cannot
 * be undone.
 */
function elsewhere(identifier: string, scope: RestoreSourceScope): boolean {
  if (!identifier.startsWith('arn:')) return false;
  const [, , , region, account] = identifier.split(':');
  const differs = (carried: string | undefined, known: string | undefined): boolean =>
    Boolean(carried) && known !== undefined && carried !== known;
  return differs(region, scope.region) || differs(account, scope.account);
}

/**
 * AWS deletes a cluster's automated snapshots (`rds:<cluster>-YYYY-MM-DD-HH-MM`) with it; manual
 * ones survive.
 */
function automatedSnapshotOf(
  snapshot: string,
  name: string,
  arnSegment = ':cluster-snapshot:'
): boolean {
  const id = snapshot.startsWith('arn:') ? (snapshot.split(arnSegment)[1] ?? '') : snapshot;
  const match = /^rds:(.+)-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}$/i.exec(id);
  return match !== null && match[1]!.toLowerCase() === name;
}

export function declaresInstancePointInTime(properties: Record<string, unknown>): boolean {
  const latest = properties['UseLatestRestorableTime'];
  if (latest === true || (typeof latest === 'string' && latest.toLowerCase() === 'true')) {
    return true;
  }
  return ['RestoreTime', 'SourceDBInstanceAutomatedBackupsArn', 'SourceDbiResourceId'].some(
    (key) => properties[key] != null && properties[key] !== ''
  );
}

export const POINT_IN_TIME_NO_SOURCE_REASON =
  'the template names no source to restore to a point in time from (SourceDBInstanceIdentifier, SourceDbiResourceId or SourceDBInstanceAutomatedBackupsArn), so cdkd cannot read its engine; declare Engine or a source, as CloudFormation requires ("Cannot fetch the engine")';

export function pointInTimeTemplateRefusal(
  properties: Record<string, unknown>
): string | undefined {
  const time = properties['RestoreTime'];
  if (time != null && !(typeof time === 'string' && time.trim() === '')) {
    if (typeof time !== 'string' || parseZonedTimestamp(time) === undefined) {
      return 'RestoreTime must be an ISO 8601 timestamp with a time zone, such as 2026-01-01T00:00:00Z';
    }
  }
  const latest = properties['UseLatestRestorableTime'];
  if (
    latest != null &&
    typeof latest !== 'boolean' &&
    !(typeof latest === 'string' && ['true', 'false'].includes(latest.toLowerCase()))
  ) {
    return 'UseLatestRestorableTime must be true or false';
  }
  for (const key of ['SourceDBInstanceAutomatedBackupsArn', 'SourceDbiResourceId']) {
    const value = properties[key];
    if (value != null && typeof value !== 'string') return `${key} must be a string`;
  }
  if (!declaresInstancePointInTime(properties)) return undefined;
  const engine = properties['Engine'];
  const named = [
    'SourceDBInstanceIdentifier',
    'SourceDbiResourceId',
    'SourceDBInstanceAutomatedBackupsArn',
  ];
  if (
    !(typeof engine === 'string' && engine !== '') &&
    !named.some((key) => typeof properties[key] === 'string' && properties[key] !== '')
  ) {
    return POINT_IN_TIME_NO_SOURCE_REASON;
  }
  return undefined;
}

function refuseInstancePointInTimeFromItself(
  resourceType: string,
  properties: Record<string, unknown>,
  physicalId: string,
  logicalId: string,
  scope: RestoreSourceScope
): void {
  const refuse = (key: string): never => {
    throw markNonRetryable(
      new ProvisioningError(
        safeMsg`${resourceType} ${logicalId}: ${key} names the DB instance this creates or replaces, whose delete removes the automated backups a point-in-time restore reads; restore from another instance's backups instead. Nothing was changed.`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  };
  const source = properties['SourceDBInstanceIdentifier'];
  if (
    typeof source === 'string' &&
    source !== '' &&
    clusterName(source) === clusterName(physicalId) &&
    !elsewhere(source, scope)
  ) {
    refuse('SourceDBInstanceIdentifier');
  }
  const own = scope.attributes?.['DbiResourceId'];
  if (typeof own !== 'string' || own === '') return;
  const resourceId = properties['SourceDbiResourceId'];
  if (typeof resourceId === 'string' && resourceId.toLowerCase() === own.toLowerCase()) {
    refuse('SourceDbiResourceId');
  }
}

/**
 * Delete-first replacements must call this BEFORE the delete. Keep this a leaf: the deploy engine
 * must not load a provider. `properties` is resolved.
 */
export function refuseRestoreFromItself(
  resourceType: string,
  properties: Record<string, unknown>,
  physicalId: string,
  logicalId: string,
  scope: RestoreSourceScope
): void {
  if (resourceType === 'AWS::RDS::DBInstance') {
    const refusal = pointInTimeTemplateRefusal(properties);
    if (refusal !== undefined) {
      throw markNonRetryable(
        new ProvisioningError(
          safeMsg`${resourceType} ${logicalId}: ${refusal}; nothing was changed.`,
          resourceType,
          logicalId,
          physicalId
        )
      );
    }
    // Test point-in-time before replica and snapshot: it reads neither, and the delete removes the
    // source's automated backups.
    if (declaresInstancePointInTime(properties)) {
      refuseInstancePointInTimeFromItself(resourceType, properties, physicalId, logicalId, scope);
      return;
    }
    const instanceSnapshot = properties['DBSnapshotIdentifier'];
    const replica = ['SourceDBInstanceIdentifier', 'SourceDBClusterIdentifier'].some(
      (key) => typeof properties[key] === 'string' && properties[key] !== ''
    );
    if (
      !replica &&
      typeof instanceSnapshot === 'string' &&
      automatedSnapshotOf(instanceSnapshot, clusterName(physicalId), ':snapshot:') &&
      !elsewhere(instanceSnapshot, scope)
    ) {
      throw markNonRetryable(
        new ProvisioningError(
          safeMsg`${resourceType} ${logicalId}: DBSnapshotIdentifier names an automated snapshot of the DB instance this creates or replaces, which its delete removes; restore from a manual snapshot instead. Nothing was changed.`,
          resourceType,
          logicalId,
          physicalId
        )
      );
    }
    return;
  }
  if (!RESTORING_TYPES.has(resourceType)) return;
  const snapshot = properties['SnapshotIdentifier'];
  if (
    typeof snapshot === 'string' &&
    automatedSnapshotOf(snapshot, clusterName(physicalId)) &&
    !elsewhere(snapshot, scope)
  ) {
    throw markNonRetryable(
      new ProvisioningError(
        safeMsg`${resourceType} ${logicalId}: SnapshotIdentifier names an automated snapshot of the cluster this creates or replaces, which its delete removes; restore from a manual snapshot instead. Nothing was changed.`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }
  const sourceResourceId = properties['SourceDbClusterResourceId'];
  const ownResourceId = scope.attributes?.['DBClusterResourceId'];
  if (
    resourceType === 'AWS::RDS::DBCluster' &&
    typeof sourceResourceId === 'string' &&
    typeof ownResourceId === 'string' &&
    ownResourceId !== '' &&
    sourceResourceId.toLowerCase() === ownResourceId.toLowerCase()
  ) {
    throw markNonRetryable(
      new ProvisioningError(
        safeMsg`${resourceType} ${logicalId}: SourceDbClusterResourceId must be another cluster's than the one this replaces; nothing was changed.`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }
  const source = properties['SourceDBClusterIdentifier'];
  if (typeof source !== 'string' || clusterName(source) !== clusterName(physicalId)) return;
  if (elsewhere(source, scope)) return;
  throw markNonRetryable(
    new ProvisioningError(
      safeMsg`${resourceType} ${logicalId}: SourceDBClusterIdentifier must be another cluster than the one this creates or replaces; nothing was changed.`,
      resourceType,
      logicalId,
      physicalId
    )
  );
}

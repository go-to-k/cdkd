import type { ModifyDBClusterCommandInput } from '@aws-sdk/client-neptune';
import { isDeepStrictEqual } from 'node:util';
import { enclosingDeadlineRemainingMs } from '../../../deployment/resource-deadline.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import type { UpdateContext } from '../../../types/resource.js';
import { definedAttributes, stringifyIfAssigned } from '../../attribute-map.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { isProceedDbStatus } from '../deletion-protection-compensation.js';

/** The dotted keys stay for existing records and readers; `Fn::GetAtt` uses the plain names. */
export function clusterAttributes(
  cluster:
    | {
        Endpoint?: string | undefined;
        Port?: number | undefined;
        ReaderEndpoint?: string | undefined;
        DBClusterArn?: string | undefined;
        DbClusterResourceId?: string | undefined;
      }
    | undefined
): Record<string, unknown> {
  return definedAttributes({
    Endpoint: cluster?.Endpoint,
    Port: stringifyIfAssigned(cluster?.Port),
    ReadEndpoint: cluster?.ReaderEndpoint,
    'Endpoint.Address': cluster?.Endpoint,
    'Endpoint.Port': stringifyIfAssigned(cluster?.Port),
    'ReadEndpoint.Address': cluster?.ReaderEndpoint,
    ClusterResourceId: cluster?.DbClusterResourceId,
  });
}

export function instanceAttributes(
  instance:
    | {
        Endpoint?: { Address?: string | undefined; Port?: number | undefined } | undefined;
        DBInstanceArn?: string | undefined;
      }
    | undefined
): Record<string, unknown> {
  return definedAttributes({
    Endpoint: instance?.Endpoint?.Address,
    Port: stringifyIfAssigned(instance?.Endpoint?.Port),
    'Endpoint.Address': instance?.Endpoint?.Address,
    'Endpoint.Port': stringifyIfAssigned(instance?.Endpoint?.Port),
    Arn: instance?.DBInstanceArn,
  });
}

export function isDbIdentifier(id: string): boolean {
  return id.length <= 63 && /^[A-Za-z](?:-?[A-Za-z0-9])*$/.test(id);
}

/**
 * CloudFormation keeps these live values when the template drops them (measured), so never reset
 * them; `Port` is the legacy spelling of `DBPort`.
 */
export const CLUSTER_KEPT_ON_REMOVAL = [
  'EngineVersion',
  'PreferredBackupWindow',
  'PreferredMaintenanceWindow',
  'DBClusterParameterGroupName',
  'DeletionProtection',
  'IamAuthEnabled',
  'BackupRetentionPeriod',
  'DBPort',
  'Port',
  'CopyTagsToSnapshot',
] as const;

export const INSTANCE_KEPT_ON_REMOVAL = [
  'DBParameterGroupName',
  'PreferredMaintenanceWindow',
  'AutoMinorVersionUpgrade',
] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function stringList(value: unknown): string[] | undefined {
  if (value == null) return [];
  if (!Array.isArray(value)) return undefined;
  return value.every((item) => typeof item === 'string') ? (value as string[]) : undefined;
}

export function logExportChange(
  desired: readonly string[],
  previous: readonly string[]
): { EnableLogTypes?: string[]; DisableLogTypes?: string[] } | undefined {
  const enable = desired.filter((type) => !previous.includes(type));
  const disable = previous.filter((type) => !desired.includes(type));
  if (enable.length === 0 && disable.length === 0) return undefined;
  return {
    ...(enable.length > 0 && { EnableLogTypes: enable }),
    ...(disable.length > 0 && { DisableLogTypes: disable }),
  };
}

/** Do not use bare `Number`: it reads `''` as 0 and `true` as 1. */
export function serverlessScalingToSend(
  value: unknown
): { MinCapacity: number; MaxCapacity: number } | null | undefined {
  if (value == null) return undefined;
  if (!isPlainObject(value)) return null;
  const min = cfnCapacity(value['MinCapacity']);
  const max = cfnCapacity(value['MaxCapacity']);
  if (min === undefined || max === undefined) return null;
  return { MinCapacity: min, MaxCapacity: max };
}

function cfnCapacity(value: unknown): number | undefined {
  const usable = typeof value === 'number' || (typeof value === 'string' && value.trim() !== '');
  const capacity = usable ? Number(value) : Number.NaN;
  return Number.isFinite(capacity) ? capacity : undefined;
}

export function isMajorEngineChange(previous: unknown, desired: unknown): boolean {
  if (typeof previous !== 'string' || typeof desired !== 'string') return false;
  const major = (version: string): string => version.split('.').slice(0, 2).join('.');
  return major(previous) !== major(desired);
}

/** AWS answers an idle resource with `{}` or with an empty `PendingCloudwatchLogsExports` inside. */
export function holdsPendingValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'object') return Object.values(value).some(holdsPendingValue);
  return true;
}

/** `backing-up` counts as unmoving, so a nightly backup does not refuse a deploy. */
export function isUnmovingDbStatus(status: string | undefined): boolean {
  return isProceedDbStatus(status) || status === 'backing-up';
}

export const SETTLE_MAX_WAIT_MS = 300_000;

export const ROLE_AVAILABLE_MAX_WAIT_MS = 1_800_000;

export const CLUSTER_AVAILABLE_MAX_WAIT_MS = 1_800_000;

export const DEADLINE_MARGIN_MS = 30_000;

export const DEFAULT_CLUSTER_PORT = 8182;

/** What CloudFormation sends for `StorageEncrypted: true` with no `KmsKeyId`. */
export const DEFAULT_STORAGE_KEY = 'alias/aws/rds';

/** The retention a CloudFormation snapshot restore sets when none is declared. */
const DEFAULT_RESTORED_BACKUP_RETENTION = 1;

export function restoreWaitMs(): number {
  const remaining = enclosingDeadlineRemainingMs() - DEADLINE_MARGIN_MS;
  return Number.isFinite(remaining)
    ? Math.max(CLUSTER_AVAILABLE_MAX_WAIT_MS, remaining)
    : CLUSTER_AVAILABLE_MAX_WAIT_MS;
}

export const RESTORE_VALUE_REFUSALS: ReadonlySet<string> = new Set([
  'InvalidParameterValue',
  'InvalidParameterCombination',
]);

export type ClusterRestore =
  | { kind: 'snapshot'; snapshotIdentifier: string }
  | {
      kind: 'point-in-time';
      sourceDBClusterIdentifier: string;
      restoreToTime: Date | undefined;
    };

/**
 * As CloudFormation, source wins over snapshot. Malformed keys are refused even on replay, or an
 * empty cluster is made. Offset-less times are UTC.
 */
export function readClusterRestore(
  properties: Record<string, unknown>,
  resourceType: string,
  logicalId: string
): ClusterRestore | undefined {
  const refuse = (key: string, expected: string): never => {
    throw markNonRetryable(
      new ProvisioningError(
        safeMsg`Neptune DBCluster ${logicalId}: ${key} must be ${expected}; nothing was changed.`,
        resourceType,
        logicalId
      )
    );
  };
  const identifier = (key: string): string | undefined => {
    const value = properties[key];
    if (value == null) return undefined;
    return typeof value === 'string' ? value : refuse(key, 'a string');
  };
  const snapshotIdentifier = identifier('SnapshotIdentifier') || undefined;
  const sourceDBClusterIdentifier = identifier('SourceDBClusterIdentifier') || undefined;
  if (sourceDBClusterIdentifier !== undefined) {
    const declared = properties['RestoreToTime'];
    const restoreToTime =
      declared == null
        ? undefined
        : new Date(
            typeof declared !== 'string'
              ? NaN
              : /(?:z|[+-]\d{2}:?\d{2})$/i.test(declared)
                ? declared
                : `${declared}Z`
          );
    if (restoreToTime !== undefined && Number.isNaN(restoreToTime.getTime())) {
      return refuse('RestoreToTime', 'a timestamp');
    }
    return { kind: 'point-in-time', sourceDBClusterIdentifier, restoreToTime };
  }
  return snapshotIdentifier === undefined ? undefined : { kind: 'snapshot', snapshotIdentifier };
}

export function ignoredRestoreKeys(restore: ClusterRestore | undefined): readonly string[] {
  if (restore?.kind === 'point-in-time') return ['SnapshotIdentifier', 'AvailabilityZones'];
  const pointInTimeKeys = ['RestoreToTime', 'RestoreType', 'UseLatestRestorableTime'];
  return restore === undefined
    ? ['SnapshotIdentifier', 'SourceDBClusterIdentifier', ...pointInTimeKeys]
    : ['SourceDBClusterIdentifier', ...pointInTimeKeys];
}

export function declaresSnapshot(properties: Record<string, unknown>): boolean {
  return properties['SnapshotIdentifier'] != null && properties['SnapshotIdentifier'] !== '';
}

function isRestoredRecord(previous: Record<string, unknown>): boolean {
  return (
    declaresSnapshot(previous) ||
    (previous['SourceDBClusterIdentifier'] != null && previous['SourceDBClusterIdentifier'] !== '')
  );
}

/**
 * A restored cluster may record a value AWS refused, so these are sent only on change, or every
 * later update would fail.
 */
export function sentOnUpdate(
  properties: Record<string, unknown>,
  previous: Record<string, unknown>
): (key: string) => unknown {
  return (key) =>
    isRestoredRecord(previous) && isDeepStrictEqual(previous[key], properties[key])
      ? undefined
      : properties[key];
}

export interface RestoreFollowUp {
  parity: Omit<ModifyDBClusterCommandInput, 'DBClusterIdentifier'> | undefined;
  declared: Omit<ModifyDBClusterCommandInput, 'DBClusterIdentifier'>[];
}

/**
 * Declared values CloudFormation drops go in separate calls whose refusal only warns; omitted keys
 * follow CloudFormation.
 */
export function restoreFollowUp(
  properties: Record<string, unknown>,
  restore: ClusterRestore,
  restoredEngineVersion: string | undefined
): RestoreFollowUp {
  const nonEmpty = <T extends object>(members: T): T | undefined =>
    Object.keys(members).length > 0 ? members : undefined;
  const declaredRetention = properties['BackupRetentionPeriod'];
  const retention = declaredRetention != null ? Number(declaredRetention) : undefined;
  const snapshotDeclared = declaresSnapshot(properties);
  const pointInTime = restore.kind === 'point-in-time';
  const engineVersion = properties['EngineVersion'] as string | undefined;
  const engineChange =
    pointInTime && engineVersion != null && engineVersion !== restoredEngineVersion;
  const majorUpgrade = engineChange && isMajorEngineChange(restoredEngineVersion, engineVersion);
  return {
    parity: nonEmpty({
      ...(snapshotDeclared && {
        BackupRetentionPeriod: retention ?? DEFAULT_RESTORED_BACKUP_RETENTION,
      }),
    }),
    declared: [
      nonEmpty({
        ...(!snapshotDeclared && retention !== undefined && { BackupRetentionPeriod: retention }),
      }),
      nonEmpty({
        ...(properties['PreferredBackupWindow'] != null && {
          PreferredBackupWindow: properties['PreferredBackupWindow'] as string,
        }),
        ...(properties['PreferredMaintenanceWindow'] != null && {
          PreferredMaintenanceWindow: properties['PreferredMaintenanceWindow'] as string,
        }),
      }),
      nonEmpty({
        ...(pointInTime &&
          properties['CopyTagsToSnapshot'] != null && {
            CopyTagsToSnapshot: properties['CopyTagsToSnapshot'] as boolean,
          }),
      }),
      nonEmpty({
        ...(pointInTime &&
          properties['DBClusterParameterGroupName'] != null && {
            DBClusterParameterGroupName: properties['DBClusterParameterGroupName'] as string,
          }),
        ...(engineChange && { EngineVersion: engineVersion }),
        ...(majorUpgrade && { AllowMajorVersionUpgrade: true }),
        ...(majorUpgrade &&
          properties['DBInstanceParameterGroupName'] != null && {
            DBInstanceParameterGroupName: properties['DBInstanceParameterGroupName'] as string,
          }),
      }),
    ].filter((group) => group !== undefined),
  };
}

export const CLUSTER_MODIFY_KEYS = [
  'EngineVersion',
  'DeletionProtection',
  'BackupRetentionPeriod',
  'PreferredBackupWindow',
  'PreferredMaintenanceWindow',
  'DBClusterParameterGroupName',
  'IamAuthEnabled',
  'VpcSecurityGroupIds',
  'DBPort',
  'Port',
  'CopyTagsToSnapshot',
  'NetworkType',
  'ServerlessScalingConfiguration',
  'EnableCloudwatchLogsExports',
] as const;

export const INSTANCE_MODIFY_KEYS = [
  'DBInstanceClass',
  'DBParameterGroupName',
  'PreferredMaintenanceWindow',
  'AutoMinorVersionUpgrade',
  'DeletionProtection',
  'PubliclyAccessible',
] as const;

export function markChangedUnsettled(
  keys: readonly string[],
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined
): void {
  for (const key of keys) {
    if (!isDeepStrictEqual(properties[key], previousProperties[key])) {
      context?.markUnsettled?.(key);
    }
  }
}

export const CLUSTER_UNMEASURED_ON_REMOVAL = [
  'NetworkType',
  'ServerlessScalingConfiguration',
] as const;

export function securityGroupListChanged(
  sent: readonly string[] | undefined,
  previous: unknown
): boolean {
  if (sent === undefined) return false;
  const before = Array.isArray(previous)
    ? previous.filter((id): id is string => typeof id === 'string')
    : [];
  return [...sent].sort().join(' ') !== [...before].sort().join(' ');
}

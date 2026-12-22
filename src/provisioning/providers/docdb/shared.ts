import { type ModifyDBClusterCommandInput } from '@aws-sdk/client-docdb';
import { enclosingDeadlineRemainingMs } from '../../../deployment/resource-deadline.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { coerceCfnBoolean } from '../../config-shape.js';
import type { UpdateContext } from '../../../types/resource.js';
import { definedAttributes, stringifyIfAssigned } from '../../attribute-map.js';
import { dynamicReferenceTokens, SECRET_MASK } from '../../../deployment/secret-redaction.js';
import { removedTemplateKeys } from '../../update-removal.js';

/**
 * Any supplied password resets credentials, so send only a changed one; never read `{{resolve:` or
 * `***` as equal. Never log it.
 */
export function masterUserPasswordToSend(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined
): string | undefined {
  const desired = properties['MasterUserPassword'];
  if (desired === undefined || desired === null) return undefined;
  const changedProperties = context?.changedProperties;
  if (changedProperties !== undefined) {
    return changedProperties.has('MasterUserPassword') ? (desired as string) : undefined;
  }
  const recorded = previousProperties['MasterUserPassword'];
  const unchanged =
    typeof desired === 'string' &&
    typeof recorded === 'string' &&
    recorded === desired &&
    dynamicReferenceTokens(recorded).length === 0 &&
    recorded !== SECRET_MASK;
  return unchanged ? undefined : (desired as string);
}

export const DOCDB_DEFAULT_PORT = 27017;

export const DOCDB_DEFAULT_STORAGE_TYPE = 'standard';

/**
 * Sent on every update declaring `true`, as CloudFormation does; never on rollback or `drift
 * --revert`.
 */
export function rotateMasterUserPassword(
  properties: Record<string, unknown>,
  context: UpdateContext | undefined
): boolean {
  if (context?.replayingState === true || context?.desiredFromAwsReadback === true) return false;
  return coerceCfnBoolean(properties['RotateMasterUserPassword']) === true;
}

export function kmsKeyText(key: string): string {
  return key.replace(/^arn:[^:]*:kms:[^:]*:[^:]*:/, '').replace(/^key\//, '');
}

export function sameKmsKey(a: string, b: string | undefined): boolean {
  return b !== undefined && kmsKeyText(a) === kmsKeyText(b);
}

export function declaredChange(
  desired: string | boolean | undefined,
  recorded: unknown,
  live: unknown
): boolean {
  return desired != null && String(desired) !== String(recorded ?? live);
}

/**
 * CloudFormation keeps these on removal. Neptune RESETS a removed log export: don't copy its
 * handling.
 */
export const DOCDB_CLUSTER_KEPT_ON_REMOVAL = [
  'DeletionProtection',
  'BackupRetentionPeriod',
  'VpcSecurityGroupIds',
  'EngineVersion',
  'PreferredBackupWindow',
  'PreferredMaintenanceWindow',
  'DBClusterParameterGroupName',
  'CopyTagsToSnapshot',
  'EnableCloudwatchLogsExports',
  'StorageType',
  'ServerlessV2ScalingConfiguration',
  'MasterUserSecretKmsKeyId',
] as const;

export const DOCDB_CLUSTER_UNMEASURED_ON_REMOVAL = [
  'NetworkType',
  'ManageMasterUserPassword',
] as const;

export const DOCDB_INSTANCE_KEPT_ON_REMOVAL = [
  'PreferredMaintenanceWindow',
  'CACertificateIdentifier',
  'EnablePerformanceInsights',
] as const;

/** Credential keys stay out: resending a key while the password stays managed is refused. */
export const CLUSTER_MODIFY_UNSETTLED_KEYS = [
  'CopyTagsToSnapshot',
  'EnableCloudwatchLogsExports',
  'NetworkType',
  'ServerlessV2ScalingConfiguration',
  'StorageType',
] as const;

export const INSTANCE_MODIFY_UNSETTLED_KEYS = [
  'CACertificateIdentifier',
  'EnablePerformanceInsights',
] as const;

export const SETTLE_MAX_WAIT_MS = 300_000;

export const STORAGE_SETTLE_MAX_WAIT_MS = 1_800_000;

export const DEADLINE_MARGIN_MS = 30_000;

export function keptOnRemovalWarning(
  keys: readonly string[],
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined,
  logicalId: string,
  resourceType: string,
  measured = true
): string | undefined {
  const removedProperties = context?.removedProperties;
  const removedSet =
    removedProperties ?? new Set(removedTemplateKeys(previousProperties, properties));
  const removed = keys.filter((key) => removedSet.has(key));
  if (removed.length === 0) return undefined;
  const one = removed.length === 1;
  const names = `${one ? 'property' : 'properties'} ${removed.join(', ')}`;
  const modify = resourceType === 'AWS::DocDB::DBInstance' ? 'ModifyDBInstance' : 'ModifyDBCluster';
  return context?.replayingState
    ? safeMsg`${logicalId} (${resourceType}): ${names} ${one ? 'is' : 'are'} absent from the state being restored; ${modify} keeps a setting it is not sent, so the rollback leaves any value the failed deploy applied in place.`
    : safeMsg`${logicalId} (${resourceType}): ${names} ${one ? 'was' : 'were'} removed from the template; cdkd leaves the current AWS ${one ? 'value' : 'values'} in place${measured ? ', as CloudFormation does' : ''}. Declare ${one ? 'it' : 'them'} to change ${one ? 'it' : 'them'}.`;
}

export const SECURITY_GROUP_CHANGE_MEMBER_STATUSES: ReadonlySet<string> = new Set(['modifying']);

export const PORT_CHANGE_MEMBER_STATUSES: ReadonlySet<string> = new Set(['modifying', 'rebooting']);

export function numberOrUndefined(value: unknown): number | undefined {
  return value == null ? undefined : Number(value);
}

export function docdbGlobalClusterId(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

export type GlobalClusterUpdate =
  | { kind: 'none' }
  | { kind: 'keep' }
  | { kind: 'detach'; globalClusterId: string };

export function withRecordedGlobalCluster(
  bag: Record<string, unknown>,
  previousProperties: Record<string, unknown>
): Record<string, unknown> {
  const { GlobalClusterIdentifier: _dropped, ...rest } = bag;
  const previous = previousProperties['GlobalClusterIdentifier'];
  return previous === undefined ? rest : { ...rest, GlobalClusterIdentifier: previous };
}

export function readableGlobalClusterId(value: unknown): boolean {
  return value == null || typeof value === 'string';
}

export const DETACH_MAX_WAIT_MS = 1_800_000;

export const GLOBAL_CLUSTER_BUSY_MAX_WAIT_MS = 600_000;

export const TRANSIENT_DETACH_FAULTS: ReadonlySet<string> = new Set([
  'InvalidDBClusterStateFault',
  'InvalidGlobalClusterStateFault',
  'ThrottlingException',
  'Throttling',
  'RequestLimitExceeded',
]);

export function awsErrorName(error: unknown): string {
  return (error as { name?: string } | undefined)?.name ?? '';
}

/**
 * Delete must rethrow this before the not-found arm: AWS text about the global cluster can read
 * "not found".
 */
export class GlobalClusterDetachError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GlobalClusterDetachError';
  }
}

/**
 * AWS refuses any `EngineVersion`, even unchanged, without a healthy primary instance; rollback
 * never sends it (no downgrade).
 */
export function docdbEngineVersionToSend(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined
): string | undefined {
  if (context?.replayingState === true) return undefined;
  const desired = properties['EngineVersion'];
  if (desired == null) return undefined;
  const previous = previousProperties['EngineVersion'];
  return previous != null && String(previous) === String(desired) ? undefined : (desired as string);
}

export function clusterPortToSend(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>
): number | undefined {
  if (properties['Port'] != null) return Number(properties['Port']);
  if (previousProperties['Port'] == null) return undefined;
  return Number(previousProperties['Port']) === DOCDB_DEFAULT_PORT ? undefined : DOCDB_DEFAULT_PORT;
}

export function clusterAttributes(
  cluster:
    | {
        Endpoint?: string | undefined;
        Port?: number | undefined;
        ReaderEndpoint?: string | undefined;
        DBClusterArn?: string | undefined;
        DbClusterResourceId?: string | undefined;
        ServerlessV2PlatformVersion?: string | undefined;
      }
    | undefined
): Record<string, unknown> {
  return definedAttributes({
    Endpoint: cluster?.Endpoint,
    Port: stringifyIfAssigned(cluster?.Port),
    PortAsString: stringifyIfAssigned(cluster?.Port),
    ReadEndpoint: cluster?.ReaderEndpoint,
    'Endpoint.Address': cluster?.Endpoint,
    'Endpoint.Port': stringifyIfAssigned(cluster?.Port),
    'ReadEndpoint.Address': cluster?.ReaderEndpoint,
    Arn: cluster?.DBClusterArn,
    ClusterResourceId: cluster?.DbClusterResourceId,
    ServerlessV2PlatformVersion: cluster?.ServerlessV2PlatformVersion,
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

export type DocDBClusterRestore =
  | { kind: 'snapshot'; snapshotIdentifier: string }
  | {
      kind: 'point-in-time';
      sourceDBClusterIdentifier: string;
      restoreToTime: Date | undefined;
    };

export const ZONED_TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:z|[+-]\d{2}:?\d{2})$/i;

// cfn-verdict: docdb-restore-shape (dated in scripts/cfn-verdicts.ts, #8006)
/**
 * CloudFormation picks the restore call by identifier alone. Refusals apply on state replay too:
 * falling through would make an EMPTY cluster.
 */
export function readDocDBClusterRestore(
  properties: Record<string, unknown>,
  resourceType: string,
  logicalId: string
): DocDBClusterRestore | undefined {
  const refuse = (reason: string): never => {
    throw markNonRetryable(
      new ProvisioningError(
        safeMsg`DocDB DBCluster ${logicalId}: ${reason}, as CloudFormation requires; nothing was changed.`,
        resourceType,
        logicalId
      )
    );
  };
  const identifier = (key: string): string | undefined => {
    const value = properties[key];
    if (value == null) return undefined;
    return typeof value === 'string' ? value || undefined : refuse(`${key} must be a string`);
  };
  const snapshotIdentifier = identifier('SnapshotIdentifier');
  const sourceDBClusterIdentifier = identifier('SourceDBClusterIdentifier');
  if (snapshotIdentifier !== undefined && sourceDBClusterIdentifier !== undefined) {
    return refuse('SnapshotIdentifier and SourceDBClusterIdentifier cannot both be set');
  }
  if (sourceDBClusterIdentifier === undefined) {
    return snapshotIdentifier === undefined ? undefined : { kind: 'snapshot', snapshotIdentifier };
  }
  const declaredTime = properties['RestoreToTime'];
  let restoreToTime: Date | undefined;
  if (declaredTime != null && declaredTime !== '') {
    restoreToTime =
      typeof declaredTime === 'string' && ZONED_TIMESTAMP.test(declaredTime)
        ? new Date(declaredTime)
        : undefined;
    if (restoreToTime === undefined || Number.isNaN(restoreToTime.getTime())) {
      return refuse(
        'RestoreToTime must be a timestamp with a time zone, such as 2026-01-01T00:00:00Z'
      );
    }
  }
  const declaredLatest = properties['UseLatestRestorableTime'];
  const latest = declaredLatest == null ? false : coerceCfnBoolean(declaredLatest);
  if (latest === undefined) return refuse('UseLatestRestorableTime must be a boolean');
  if (restoreToTime !== undefined && latest) {
    return refuse('RestoreToTime and UseLatestRestorableTime: true cannot both be set');
  }
  if (restoreToTime === undefined && !latest) {
    return refuse(
      'a SourceDBClusterIdentifier restore needs RestoreToTime or UseLatestRestorableTime: true'
    );
  }
  const restoreType = properties['RestoreType'];
  if (restoreType != null && typeof restoreType !== 'string') {
    return refuse('RestoreType must be a string');
  }
  return { kind: 'point-in-time', sourceDBClusterIdentifier, restoreToTime };
}

export function unusedRestoreKeys(
  properties: Record<string, unknown>,
  restore: DocDBClusterRestore | undefined
): string[] {
  const keys =
    restore?.kind === 'point-in-time'
      ? ['GlobalClusterIdentifier', 'AvailabilityZones']
      : [
          'RestoreType',
          'RestoreToTime',
          'UseLatestRestorableTime',
          ...(restore === undefined ? [] : ['GlobalClusterIdentifier']),
        ];
  return keys.filter(
    (key) => properties[key] != null && properties[key] !== '' && properties[key] !== false
  );
}

export const CLUSTER_AVAILABLE_MAX_WAIT_MS = 1_800_000;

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

export type ClusterModifyMembers = Omit<ModifyDBClusterCommandInput, 'DBClusterIdentifier'>;

export interface DocDBRestoreFollowUp {
  parity: ClusterModifyMembers | undefined;
  declared: ClusterModifyMembers[];
}

/**
 * Restore calls don't apply these; a follow-up ModifyDBCluster sends them, including declared
 * values CloudFormation drops.
 */
export function docdbRestoreFollowUp(
  properties: Record<string, unknown>,
  restore: DocDBClusterRestore,
  password: string | undefined,
  managedPassword: boolean | undefined
): DocDBRestoreFollowUp {
  const nonEmpty = (members: ClusterModifyMembers): ClusterModifyMembers | undefined =>
    Object.values(members).some((value) => value !== undefined) ? members : undefined;
  const retention = numberOrUndefined(properties['BackupRetentionPeriod']);
  const windows: ClusterModifyMembers = {
    PreferredBackupWindow: properties['PreferredBackupWindow'] as string | undefined,
    PreferredMaintenanceWindow: properties['PreferredMaintenanceWindow'] as string | undefined,
  };
  const snapshot = restore.kind === 'snapshot';
  return {
    parity: nonEmpty({
      DBClusterParameterGroupName: properties['DBClusterParameterGroupName'] as string | undefined,
      ...(snapshot && { BackupRetentionPeriod: retention, ...windows }),
    }),
    declared: [
      ...(snapshot ? [] : [nonEmpty({ BackupRetentionPeriod: retention }), nonEmpty(windows)]),
      nonEmpty({ MasterUserPassword: password }),
      nonEmpty({
        ManageMasterUserPassword: managedPassword === true ? true : undefined,
        MasterUserSecretKmsKeyId:
          managedPassword === true
            ? (properties['MasterUserSecretKmsKeyId'] as string | undefined)
            : undefined,
      }),
    ].filter((group): group is ClusterModifyMembers => group !== undefined),
  };
}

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

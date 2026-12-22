import { isDeepStrictEqual } from 'node:util';
import {
  type CloudwatchLogsExportConfiguration,
  type DBInstance,
  type PendingCloudwatchLogsExports,
  type ModifyDBInstanceCommandInput,
  type ProcessorFeature,
} from '@aws-sdk/client-rds';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import type { UpdateContext } from '../../../types/resource.js';
import { declaredPerformanceInsightsKmsKeyId } from './performance-insights-key.js';

export function numberOrUndefined(value: unknown): number | undefined {
  return value == null ? undefined : Number(value);
}

const STORAGE_MEMBERS: ReadonlySet<string> = new Set([
  'AllocatedStorage',
  'Iops',
  'StorageType',
  'StorageThroughput',
]);

/**
 * A removal is never sent (RDS keeps the value). When supplied, changedProperties overrides the
 * comparison: records hold secrets as token or ***.
 */
export function instanceValueChanged(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  key: string,
  context: UpdateContext | undefined
): boolean {
  const desired = properties[key];
  if (desired == null) return false;
  const previous = previousProperties[key];
  if (previous == null) return true;
  const differs =
    typeof desired === 'object' || typeof previous === 'object'
      ? !isDeepStrictEqual(desired, previous)
      : String(desired as string | number | boolean) !==
        String(previous as string | number | boolean);
  // Never re-send unchanged storage, even on reput: RDS refuses a shrink below autoscaled size and
  // storage changes block the next for hours.
  if (STORAGE_MEMBERS.has(key) && !differs) return false;
  if (context?.changedProperties !== undefined) return context.changedProperties.has(key);
  return differs;
}

function sizeOrZero(value: unknown): number {
  const size = Number(value);
  return value != null && Number.isFinite(size) ? size : 0;
}

function isProvisionedIoStorage(properties: Record<string, unknown>): boolean {
  const storageType = properties['StorageType'];
  if (typeof storageType === 'string' && storageType !== '') {
    return ['io1', 'io2', 'gp3'].includes(storageType.toLowerCase());
  }
  return properties['Iops'] != null;
}

/**
 * Send only what the template changed, plus coupled members (IOPS storage, Performance Insights);
 * a removal sends nothing, except MaxAllocatedStorage.
 */
export async function instanceModifyBackfillMembers(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  liveAllocatedStorage: () => Promise<number | undefined>,
  logicalId: string,
  context: UpdateContext | undefined
): Promise<Partial<ModifyDBInstanceCommandInput>> {
  const changed = (key: string): boolean =>
    instanceValueChanged(properties, previousProperties, key, context);
  const desiredAllocated = numberOrUndefined(properties['AllocatedStorage']);
  const members: Partial<ModifyDBInstanceCommandInput> = {};

  if (changed('BackupRetentionPeriod')) {
    members.BackupRetentionPeriod = Number(properties['BackupRetentionPeriod']);
  }
  for (const key of [
    'PreferredBackupWindow',
    'PreferredMaintenanceWindow',
    'StorageType',
    'OptionGroupName',
    'CACertificateIdentifier',
  ] as const) {
    if (changed(key)) members[key] = properties[key] as string;
  }
  for (const key of ['NetworkType', 'LicenseModel'] as const) {
    if (changed(key)) members[key] = properties[key] as string;
  }
  if (changed('DatabaseInsightsMode')) {
    members.DatabaseInsightsMode = properties[
      'DatabaseInsightsMode'
    ] as ModifyDBInstanceCommandInput['DatabaseInsightsMode'];
  }
  for (const key of [
    'MultiAZ',
    'AutoMinorVersionUpgrade',
    'CopyTagsToSnapshot',
    'DedicatedLogVolume',
  ] as const) {
    if (changed(key)) members[key] = properties[key] as boolean;
  }
  if (changed('StorageThroughput')) {
    members.StorageThroughput = Number(properties['StorageThroughput']);
  }
  if (changed('PromotionTier')) members.PromotionTier = Number(properties['PromotionTier']);
  if (changed('CACertificateIdentifier') && properties['CertificateRotationRestart'] != null) {
    members.CertificateRotationRestart = properties['CertificateRotationRestart'] as boolean;
  }

  if (changed('MaxAllocatedStorage')) {
    members.MaxAllocatedStorage = Number(properties['MaxAllocatedStorage']);
  } else if (
    properties['MaxAllocatedStorage'] == null &&
    previousProperties['MaxAllocatedStorage'] != null
  ) {
    const live = await liveAllocatedStorage();
    if (live === undefined) {
      throw new Error(
        safeMsg`DBInstance ${logicalId}: MaxAllocatedStorage was removed from the template, which turns storage autoscaling off by setting it to the allocated storage, but DescribeDBInstances did not report the allocated storage`
      );
    }
    // RDS refuses a maximum below the allocated storage, including one this update raises.
    members.MaxAllocatedStorage = Math.max(live, sizeOrZero(desiredAllocated));
  }

  // Rollback replay cannot shrink storage: off provisioned IOPS send no AllocatedStorage or Iops;
  // on it, the largest of live, previous and declared sizes.
  const rollback = context?.replayingState === true;
  // Send EngineVersion only when changed: after an auto minor upgrade, RDS refuses the old one as
  // a downgrade. Never on rollback replay.
  if (changed('EngineVersion') && !rollback) {
    members.EngineVersion = String(properties['EngineVersion'] as string | number);
  }
  // On a rollback that reverts EngineVersion, omit the group too: RDS refuses the old engine
  // family's group on the running version.
  if (changed('DBParameterGroupName') && !(rollback && changed('EngineVersion'))) {
    members.DBParameterGroupName = properties['DBParameterGroupName'] as string;
  }
  if (
    changed('AllowMajorVersionUpgrade') ||
    (members.EngineVersion !== undefined && properties['AllowMajorVersionUpgrade'] != null)
  ) {
    members.AllowMajorVersionUpgrade = properties['AllowMajorVersionUpgrade'] as boolean;
  }
  if (changed('AllocatedStorage') && !rollback) members.AllocatedStorage = desiredAllocated;
  if (isProvisionedIoStorage(properties)) {
    if (
      changed('AllocatedStorage') ||
      changed('Iops') ||
      changed('StorageThroughput') ||
      changed('StorageType')
    ) {
      if (members.AllocatedStorage === undefined) {
        const live = await liveAllocatedStorage();
        const larger = Math.max(
          sizeOrZero(live),
          sizeOrZero(desiredAllocated),
          rollback ? sizeOrZero(previousProperties['AllocatedStorage']) : 0
        );
        if (larger > 0) members.AllocatedStorage = larger;
      }
      if (properties['Iops'] != null) members.Iops = Number(properties['Iops']);
    }
  } else if (changed('Iops') && !rollback) {
    members.Iops = Number(properties['Iops']);
  }

  const enableChanged = changed('EnablePerformanceInsights');
  const keyChanged = changed('PerformanceInsightsKMSKeyId');
  const enableDesired = properties['EnablePerformanceInsights'] as boolean | undefined;
  const keyDesired = declaredPerformanceInsightsKmsKeyId(properties);
  if (enableChanged || keyChanged) {
    members.EnablePerformanceInsights = enableDesired;
    if (keyChanged || String(enableDesired) === 'true') {
      members.PerformanceInsightsKMSKeyId = keyDesired;
    }
  }
  if (changed('PerformanceInsightsRetentionPeriod')) {
    members.PerformanceInsightsRetentionPeriod = Number(
      properties['PerformanceInsightsRetentionPeriod']
    );
    members.EnablePerformanceInsights = enableDesired;
    members.PerformanceInsightsKMSKeyId = keyDesired;
  }

  return Object.fromEntries(
    Object.entries(members).filter(([, value]) => value !== undefined)
  ) as Partial<ModifyDBInstanceCommandInput>;
}

export function instanceParameterGroupPendingReboot(instance: DBInstance | undefined): boolean {
  return (instance?.DBParameterGroups ?? []).some(
    (group) => group.ParameterApplyStatus === 'pending-reboot'
  );
}

export function instanceParameterGroupApplying(instance: DBInstance | undefined): boolean {
  return (instance?.DBParameterGroups ?? []).some(
    (group) => group.ParameterApplyStatus === 'applying'
  );
}

/**
 * Right after ModifyDBInstance, RDS can read `available` with the change still pending; rebooting
 * then is refused or races it.
 */
function instanceHasPendingChanges(instance: DBInstance, caRotationRestarts: boolean): boolean {
  const pending = instance.PendingModifiedValues;
  if (pending === undefined) return false;
  return (
    pending.DBInstanceClass !== undefined ||
    pending.AllocatedStorage !== undefined ||
    pending.AutomationMode !== undefined ||
    pending.BackupRetentionPeriod !== undefined ||
    pending.DBInstanceIdentifier !== undefined ||
    pending.DBSubnetGroupName !== undefined ||
    pending.Engine !== undefined ||
    pending.EngineVersion !== undefined ||
    pending.IAMDatabaseAuthenticationEnabled !== undefined ||
    pending.Iops !== undefined ||
    pending.LicenseModel !== undefined ||
    pending.MasterUserPassword !== undefined ||
    pending.MultiAZ !== undefined ||
    pending.PendingCloudwatchLogsExports !== undefined ||
    pending.Port !== undefined ||
    (pending.ProcessorFeatures ?? []).length > 0 ||
    pending.ResumeFullAutomationModeTime !== undefined ||
    pending.StorageThroughput !== undefined ||
    pending.StorageType !== undefined ||
    (caRotationRestarts && pending.CACertificateIdentifier !== undefined)
  );
}

/**
 * Pass false after a replica/restore create: waiting for `available` stops create-first
 * replacement deleting a source still being read.
 */
export function parameterGroupSettledStatuses(
  acceptStorageOptimization: boolean
): ReadonlySet<string> {
  return acceptStorageOptimization && process.env['CDKD_FULL_WAIT'] !== 'true'
    ? new Set(['available', 'storage-optimization'])
    : new Set(['available']);
}

/**
 * A read before RDS starts the change must not count, so the sent group must be listed (RDS
 * lower-cases names).
 */
export function instanceParameterGroupSettled(
  instance: DBInstance,
  sentGroup: string | undefined,
  caRotationRestarts: boolean,
  settled: ReadonlySet<string>
): boolean {
  if (!settled.has(instance.DBInstanceStatus ?? '')) return false;
  if (instanceHasPendingChanges(instance, caRotationRestarts)) return false;
  const groups = instance.DBParameterGroups ?? [];
  if (groups.some((group) => group.ParameterApplyStatus === 'applying')) return false;
  if (sentGroup === undefined || groups.length === 0) return true;
  return groups.some(
    (group) => group.DBParameterGroupName?.toLowerCase() === sentGroup.toLowerCase()
  );
}

export function instanceRebootApplied(instance: DBInstance, settled: ReadonlySet<string>): boolean {
  return (
    settled.has(instance.DBInstanceStatus ?? '') &&
    (instance.DBParameterGroups ?? []).every((group) => group.ParameterApplyStatus === 'in-sync') &&
    (instance.OptionGroupMemberships ?? []).every((group) => group.Status === 'in-sync')
  );
}

function logExportsList(value: unknown): string[] | undefined | 'malformed' {
  if (value == null) return undefined;
  if (!Array.isArray(value) || !value.every((type) => typeof type === 'string')) {
    return 'malformed';
  }
  return [...new Set(value as string[])];
}

/** Never read a malformed list as empty: that would DISABLE every log type the record holds. */
export function desiredLogExports(
  properties: Record<string, unknown>,
  resourceType: string,
  logicalId: string,
  physicalId?: string
): string[] | undefined {
  const desired = logExportsList(properties['EnableCloudwatchLogsExports']);
  if (desired !== 'malformed') return desired;
  throw markNonRetryable(
    new ProvisioningError(
      `${resourceType} ${logicalId}: EnableCloudwatchLogsExports must be a list of log type names`,
      resourceType,
      logicalId,
      physicalId
    )
  );
}

export function logExportsDelta(
  desired: readonly string[] | undefined,
  previousValue: unknown
): CloudwatchLogsExportConfiguration | undefined {
  const previous = logExportsList(previousValue);
  const had = previous === undefined || previous === 'malformed' ? [] : previous;
  const want = desired ?? [];
  const enable = want.filter((type) => !had.includes(type));
  const disable = had.filter((type) => !want.includes(type));
  if (enable.length === 0 && disable.length === 0) return undefined;
  return {
    ...(enable.length > 0 && { EnableLogTypes: enable }),
    ...(disable.length > 0 && { DisableLogTypes: disable }),
  };
}

export function liveLogExports(
  enabled: readonly string[] | undefined,
  pending: PendingCloudwatchLogsExports | undefined
): string[] {
  const disabled = pending?.LogTypesToDisable ?? [];
  const out = (enabled ?? []).filter((type) => !disabled.includes(type));
  for (const type of pending?.LogTypesToEnable ?? []) {
    if (!out.includes(type)) out.push(type);
  }
  return out;
}

export function logExportsApplied(
  config: CloudwatchLogsExportConfiguration,
  enabled: readonly string[] | undefined,
  pending: PendingCloudwatchLogsExports | undefined
): boolean {
  if ((pending?.LogTypesToEnable?.length ?? 0) > 0) return false;
  if ((pending?.LogTypesToDisable?.length ?? 0) > 0) return false;
  const live = enabled ?? [];
  return (
    (config.EnableLogTypes ?? []).every((type) => live.includes(type)) &&
    !(config.DisableLogTypes ?? []).some((type) => live.includes(type))
  );
}

export function instanceAvailabilityZoneKept(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>
): boolean {
  const desired = properties['AvailabilityZone'];
  if (desired === previousProperties['AvailabilityZone']) return true;
  return (desired == null || desired === '') && String(properties['MultiAZ']) === 'true';
}

export function withPreviousAvailabilityZone(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>
): Record<string, unknown> {
  const { AvailabilityZone: _desired, ...rest } = properties;
  const previous = previousProperties['AvailabilityZone'];
  return previous === undefined ? rest : { ...rest, AvailabilityZone: previous };
}

function processorFeatureList(value: unknown): ProcessorFeature[] | undefined | 'malformed' {
  if (value == null) return undefined;
  if (!Array.isArray(value)) return 'malformed';
  const out: ProcessorFeature[] = [];
  for (const item of value as unknown[]) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return 'malformed';
    const feature: ProcessorFeature = {};
    for (const key of ['Name', 'Value'] as const) {
      const member = (item as Record<string, unknown>)[key];
      if (member == null) continue;
      if (typeof member !== 'string' && typeof member !== 'number') return 'malformed';
      feature[key] = String(member);
    }
    out.push(feature);
  }
  return out;
}

function useDefaultProcessorFeaturesOf(value: unknown): boolean | undefined | 'malformed' {
  if (value == null) return undefined;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string' && ['true', 'false'].includes(value.toLowerCase())) {
    return value.toLowerCase() === 'true';
  }
  return 'malformed';
}

type DesiredProcessorFeatures = {
  features: ProcessorFeature[] | undefined;
  useDefault: boolean | undefined;
};

function processorFeaturesRefusalText(
  features: unknown,
  resourceType: string,
  logicalId: string
): string {
  return features === 'malformed'
    ? `${resourceType} ${logicalId}: ProcessorFeatures must be a list of { Name, Value } objects`
    : `${resourceType} ${logicalId}: UseDefaultProcessorFeatures must be true or false`;
}

export function desiredProcessorFeatures(
  properties: Record<string, unknown>,
  resourceType: string,
  logicalId: string
): DesiredProcessorFeatures {
  const features = processorFeatureList(properties['ProcessorFeatures']);
  const useDefault = useDefaultProcessorFeaturesOf(properties['UseDefaultProcessorFeatures']);
  if (features !== 'malformed' && useDefault !== 'malformed') return { features, useDefault };
  throw markNonRetryable(
    new ProvisioningError(
      processorFeaturesRefusalText(features, resourceType, logicalId),
      resourceType,
      logicalId
    )
  );
}

function sameProcessorValue<T>(
  read: (value: unknown) => T,
  desired: unknown,
  previous: unknown
): boolean {
  const a = read(desired);
  const b = read(previous);
  return a === 'malformed' && b === 'malformed'
    ? isDeepStrictEqual(desired, previous)
    : isDeepStrictEqual(a, b);
}

/** A removed ProcessorFeatures sends nothing (instance keeps them), as CloudFormation does. */
export function instanceProcessorFeatureMembers(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  resourceType: string,
  logicalId: string,
  physicalId: string
): Pick<ModifyDBInstanceCommandInput, 'ProcessorFeatures' | 'UseDefaultProcessorFeatures'> {
  if (
    sameProcessorValue(
      processorFeatureList,
      properties['ProcessorFeatures'],
      previousProperties['ProcessorFeatures']
    ) &&
    sameProcessorValue(
      useDefaultProcessorFeaturesOf,
      properties['UseDefaultProcessorFeatures'],
      previousProperties['UseDefaultProcessorFeatures']
    )
  ) {
    return {};
  }
  const features = processorFeatureList(properties['ProcessorFeatures']);
  const useDefault = useDefaultProcessorFeaturesOf(properties['UseDefaultProcessorFeatures']);
  if (features === 'malformed' || useDefault === 'malformed') {
    throw markNonRetryable(
      new ProvisioningError(
        processorFeaturesRefusalText(features, resourceType, logicalId),
        resourceType,
        logicalId,
        physicalId
      )
    );
  }
  return {
    ...(features !== undefined && { ProcessorFeatures: features }),
    ...(useDefault !== undefined && { UseDefaultProcessorFeatures: useDefault }),
  };
}

function sameFeatureValue(a: string | undefined, b: string | undefined): boolean {
  if (a === b) return true;
  return (
    a !== undefined &&
    b !== undefined &&
    a.trim() !== '' &&
    b.trim() !== '' &&
    Number(a) === Number(b)
  );
}

/** RDS may apply a UseDefaultProcessorFeatures-only change with no restart at all. */
const FLAG_ONLY_QUIET_READS = 3;

/**
 * `storage-optimization` counts as settled: a storage change holds it for hours while the instance
 * serves.
 */
const PROCESSOR_SETTLED_STATUSES: ReadonlySet<string> = new Set([
  'available',
  'storage-optimization',
]);

function processorChangeUnderWay(instance: DBInstance): boolean {
  return (
    !PROCESSOR_SETTLED_STATUSES.has(instance.DBInstanceStatus ?? '') ||
    (instance.PendingModifiedValues?.ProcessorFeatures ?? []).length > 0
  );
}

/**
 * A flag-only change needs to be seen under way or several quiet reads; the predicate is stateful,
 * so use one per wait.
 */
export function processorFeaturesSettled(
  sent: ProcessorFeature[] | undefined,
  modified: DBInstance | undefined
): (instance: DBInstance) => boolean {
  let changeSeen = modified !== undefined && processorChangeUnderWay(modified);
  let quietReads = 0;
  return (instance) => {
    if (processorChangeUnderWay(instance)) {
      changeSeen = true;
      return false;
    }
    if (sent !== undefined) {
      const live = instance.ProcessorFeatures ?? [];
      return sent.every((feature) =>
        live.some(
          (item) => item.Name === feature.Name && sameFeatureValue(item.Value, feature.Value)
        )
      );
    }
    if (changeSeen) return true;
    quietReads += 1;
    return quietReads >= FLAG_ONLY_QUIET_READS;
  };
}

export function liveProcessorFeatures(instance: DBInstance): ProcessorFeature[] | undefined {
  const pending = instance.PendingModifiedValues?.ProcessorFeatures ?? [];
  if (pending.length === 0) return instance.ProcessorFeatures;
  const out = (instance.ProcessorFeatures ?? []).map(
    (feature) => pending.find((item) => item.Name === feature.Name) ?? feature
  );
  for (const item of pending) {
    if (!out.some((feature) => feature.Name === item.Name)) out.push(item);
  }
  return out;
}

export function engineLifecycleSupportOf(bag: Record<string, unknown>): string | undefined {
  const value = bag['EngineLifecycleSupport'];
  return value == null || value === '' ? undefined : String(value as string);
}

export const ENGINE_LIFECYCLE_SUPPORT_DEFAULT = 'open-source-rds-extended-support';

export type EngineLifecycleSupportAction =
  | { readonly kind: 'unchanged' }
  | { readonly kind: 'send' | 'reset'; readonly value: string };

/**
 * Sent although CloudFormation's update handler does not. Only a template removal, not a revert or
 * replay, resets to the default, enabling Extended Support.
 */
export function engineLifecycleSupportAction(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined,
  kind: 'DB cluster' | 'DB instance'
): EngineLifecycleSupportAction {
  const desired = engineLifecycleSupportOf(properties);
  if (desired === engineLifecycleSupportOf(previousProperties)) return { kind: 'unchanged' };
  // The cluster's setting governs its members, so a member never sends this.
  if (kind === 'DB instance' && properties['DBClusterIdentifier'] != null) {
    return { kind: 'unchanged' };
  }
  if (desired !== undefined) return { kind: 'send', value: desired };
  if (context?.desiredFromAwsReadback === true) return { kind: 'unchanged' };
  if (context?.replayingState === true) {
    const observed = context.restoredObservedProperties?.['EngineLifecycleSupport'];
    return typeof observed === 'string' &&
      /^open-source-rds-extended-support(-disabled)?$/.test(observed)
      ? { kind: 'send', value: observed }
      : { kind: 'unchanged' };
  }
  return { kind: 'reset', value: ENGINE_LIFECYCLE_SUPPORT_DEFAULT };
}

export function engineLifecycleSupportResetWarning(
  resourceType: string,
  logicalId: string,
  physicalId: string,
  kind: 'DB cluster' | 'DB instance'
): string {
  return (
    `${resourceType} ${logicalId}: EngineLifecycleSupport is no longer declared, so this update ` +
    `sets ${kind} ${physicalId} to AWS's default, ${ENGINE_LIFECYCLE_SUPPORT_DEFAULT}. This ` +
    `enables RDS Extended Support, which is billed once the engine version is past the end of ` +
    `its standard support. To keep it off, declare EngineLifecycleSupport: ` +
    `open-source-rds-extended-support-disabled.`
  );
}

export interface BackupReplication {
  readonly region: string | undefined;
  readonly kmsKeyId: string | undefined;
  readonly retention: number | undefined;
}

const BACKUP_REPLICATION_KEYS = [
  'AutomaticBackupReplicationRegion',
  'AutomaticBackupReplicationKmsKeyId',
  'AutomaticBackupReplicationRetentionPeriod',
] as const;

const MALFORMED: unique symbol = Symbol('malformed');

function optionalString(value: unknown): string | undefined | typeof MALFORMED {
  if (value == null || value === '') return undefined;
  return typeof value === 'string' ? value : MALFORMED;
}

function optionalWholeNumber(value: unknown): number | undefined | typeof MALFORMED {
  if (value == null || value === '') return undefined;
  const parsed =
    typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN;
  return Number.isInteger(parsed) ? parsed : MALFORMED;
}

export function backupReplicationOf(bag: Record<string, unknown>): BackupReplication | 'malformed' {
  const region = optionalString(bag['AutomaticBackupReplicationRegion']);
  const kmsKeyId = optionalString(bag['AutomaticBackupReplicationKmsKeyId']);
  const retention = optionalWholeNumber(bag['AutomaticBackupReplicationRetentionPeriod']);
  if (region === MALFORMED || kmsKeyId === MALFORMED || retention === MALFORMED) {
    return 'malformed';
  }
  return { region, kmsKeyId, retention };
}

function backupRetentionPeriodOf(bag: Record<string, unknown>): number | undefined {
  const value = optionalWholeNumber(bag['BackupRetentionPeriod']);
  return value === MALFORMED ? undefined : value;
}

export interface BackupReplicationPlan {
  readonly stop: boolean;
  readonly start: (BackupReplication & { readonly region: string }) | undefined;
}

export function backupReplicationPlan(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  resourceType: string,
  logicalId: string,
  physicalId: string | undefined,
  stateBorne: boolean,
  warn: (message: string) => void
): BackupReplicationPlan {
  const none: BackupReplicationPlan = { stop: false, start: undefined };
  const keys = [...BACKUP_REPLICATION_KEYS, 'BackupRetentionPeriod'];
  const desired = backupReplicationOf(properties);
  const previous = backupReplicationOf(previousProperties);
  if (desired === 'malformed') {
    if (keys.every((key) => isDeepStrictEqual(properties[key], previousProperties[key]))) {
      return none;
    }
    throw markNonRetryable(
      new ProvisioningError(
        `${resourceType} ${logicalId}: AutomaticBackupReplicationRegion and AutomaticBackupReplicationKmsKeyId must be strings, and AutomaticBackupReplicationRetentionPeriod a whole number`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }
  const misuse =
    desired.region === undefined
      ? desired.kmsKeyId !== undefined
        ? 'You must specify the AutomaticBackupReplicationRegion parameter when setting the AutomaticBackupReplicationKmsKeyId parameter'
        : desired.retention !== undefined
          ? 'You must specify the AutomaticBackupReplicationRegion parameter when setting the AutomaticBackupReplicationRetentionPeriod parameter'
          : undefined
      : backupRetentionPeriodOf(properties) === 0
        ? 'AutomaticBackupReplicationRegion cannot be specified when BackupRetentionPeriod is 0'
        : undefined;
  // cfn-verdict: rds-instance-backup-replication-misuse (dated in scripts/cfn-verdicts.ts, #8006)
  if (misuse !== undefined) {
    const message = `${resourceType} ${logicalId}: ${misuse} (as CloudFormation refuses it)`;
    if (!stateBorne) {
      throw markNonRetryable(new ProvisioningError(message, resourceType, logicalId, physicalId));
    }
    warn(`${message}; the restored properties declare it, so it is applied as declared`);
  }
  const start = desired.region === undefined ? undefined : { ...desired, region: desired.region };
  if (previous === 'malformed') return { stop: true, start };
  if (previous.region === undefined) return { stop: false, start };
  if (desired.region === undefined) return { stop: true, start: undefined };
  const retentionInherited =
    desired.retention === undefined &&
    backupRetentionPeriodOf(properties) !== undefined &&
    backupRetentionPeriodOf(properties) !== backupRetentionPeriodOf(previousProperties);
  const changed =
    retentionInherited ||
    desired.region !== previous.region ||
    desired.kmsKeyId !== previous.kmsKeyId ||
    desired.retention !== previous.retention;
  return changed ? { stop: true, start } : none;
}

export function liveBackupReplicationRegions(instance: DBInstance): string[] {
  const regions: string[] = [];
  for (const replication of instance.DBInstanceAutomatedBackupsReplications ?? []) {
    const region = replication.DBInstanceAutomatedBackupsArn?.split(':')[3];
    if (region !== undefined && region !== '' && !regions.includes(region)) regions.push(region);
  }
  return regions;
}

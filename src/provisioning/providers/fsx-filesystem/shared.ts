import { coerceCfnBoolean } from '../../config-shape.js';
import type { FileSystem } from '@aws-sdk/client-fsx';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { isTransientReadFailureByName } from '../../status-read-again.js';

export const DEFAULT_MAX_WAIT_MS = 60 * 60 * 1000;
export const DEFAULT_POLL_INTERVAL_MS = 15_000;

export const FILE_SYSTEM_ID_PATTERN = /^fs-[0-9a-f]+$/;

export const FILE_SYSTEM_NOT_LIVE_LIFECYCLES: ReadonlySet<string> = new Set(['DELETING', 'FAILED']);

const LUSTRE_MUTABLE_SUBPROPS = new Set<string>([
  'WeeklyMaintenanceStartTime',
  'DailyAutomaticBackupStartTime',
  'AutomaticBackupRetentionDays',
  'AutoImportPolicy',
  'DataCompressionType',
  'PerUnitStorageThroughput',
  'MetadataConfiguration',
  'ThroughputCapacity',
  'DataReadCacheConfiguration',
  'LogConfiguration',
]);

/**
 * No FSx API changes ActiveDirectoryId or PreferredSubnetId, although CFn documents them as "No
 * interruption".
 */
const WINDOWS_MUTABLE_SUBPROPS = new Set<string>([
  'WeeklyMaintenanceStartTime',
  'DailyAutomaticBackupStartTime',
  'AutomaticBackupRetentionDays',
  'ThroughputCapacity',
  'SelfManagedActiveDirectoryConfiguration',
  'AuditLogConfiguration',
  'DiskIopsConfiguration',
  'FsrmConfiguration',
]);

const ONTAP_MUTABLE_SUBPROPS = new Set<string>([
  'AutomaticBackupRetentionDays',
  'DailyAutomaticBackupStartTime',
  'FsxAdminPassword',
  'WeeklyMaintenanceStartTime',
  'DiskIopsConfiguration',
  'ThroughputCapacity',
  'ThroughputCapacityPerHAPair',
  'HAPairs',
  'RouteTableIds',
  'EndpointIpv6AddressRange',
]);

/** RootVolumeConfiguration is excluded: only UpdateVolume changes it, not UpdateFileSystem. */
const OPENZFS_MUTABLE_SUBPROPS = new Set<string>([
  'AutomaticBackupRetentionDays',
  'CopyTagsToBackups',
  'CopyTagsToVolumes',
  'DailyAutomaticBackupStartTime',
  'ThroughputCapacity',
  'WeeklyMaintenanceStartTime',
  'DiskIopsConfiguration',
  'RouteTableIds',
  'ReadCacheConfiguration',
  'EndpointIpv6AddressRange',
]);

export const VARIANT_CONFIG_KEY: Record<string, string> = {
  LUSTRE: 'LustreConfiguration',
  WINDOWS: 'WindowsConfiguration',
  ONTAP: 'OntapConfiguration',
  OPENZFS: 'OpenZFSConfiguration',
};

export interface VariantFieldContext {
  resourceType: string;
  logicalId: string;
  configKey: string;
}

export const VARIANT_MUTABLE_SUBPROPS: Record<string, ReadonlySet<string>> = {
  LustreConfiguration: LUSTRE_MUTABLE_SUBPROPS,
  WindowsConfiguration: WINDOWS_MUTABLE_SUBPROPS,
  OntapConfiguration: ONTAP_MUTABLE_SUBPROPS,
  OpenZFSConfiguration: OPENZFS_MUTABLE_SUBPROPS,
};

/**
 * Never set `undefined`: this snapshot becomes the drift baseline, where such a key is compared
 * forever.
 */
export const putIfDefined = (
  target: Record<string, unknown>,
  key: string,
  value: unknown
): void => {
  if (value !== undefined) target[key] = value;
};

export const routeTableDelta = (
  next: unknown,
  prev: unknown
): { add?: string[]; remove?: string[] } => {
  if (!Array.isArray(next) || next.some((id) => typeof id !== 'string' || !id)) {
    throw new Error(
      'RouteTableIds must be a list of route table IDs. Use [] to clear managed associations.'
    );
  }
  const nextIds = new Set<string>(next);
  const prevIds = new Set<string>(Array.isArray(prev) ? prev : []);
  const add = [...nextIds].filter((id) => !prevIds.has(id));
  const remove = [...prevIds].filter((id) => !nextIds.has(id));
  return {
    ...(add.length > 0 && { add }),
    ...(remove.length > 0 && { remove }),
  };
};

/** A *_FAILED read of an alias never seen in transition may be stale from before this action. */
export const STALE_FAILED_READS = 3;

/** Storage and IOPS optimizations are not waited for: they can run for hours after the update. */
const ALIAS_NON_BLOCKING_ACTIONS: ReadonlySet<string> = new Set([
  'STORAGE_OPTIMIZATION',
  'IOPS_OPTIMIZATION',
]);
export const runningAliasBlockingActions = (fs: FileSystem): string[] =>
  (fs.AdministrativeActions ?? [])
    .filter(
      (a) =>
        (a.Status === 'PENDING' || a.Status === 'IN_PROGRESS') &&
        !ALIAS_NON_BLOCKING_ACTIONS.has(a.AdministrativeActionType ?? '')
    )
    .map((a) => a.AdministrativeActionType ?? 'unknown');

export const isAdministrativeActionInProgress = (error: unknown): error is Error =>
  error instanceof Error &&
  error.name === 'BadRequest' &&
  /in progress/i.test(describeAwsFailure(error).detail);

export const isTransientFsxError = (error: unknown): boolean =>
  isTransientReadFailureByName(error) ||
  (error instanceof Error && error.name === 'ServiceLimitExceeded');

/** FSx stores alias names lowercased, so compare and send them lowercased. */
export const aliasDelta = (next: unknown, prev: unknown): { add: string[]; remove: string[] } => {
  const names = (value: unknown): Set<string> =>
    new Set(
      (Array.isArray(value) ? value : [])
        .filter((v): v is string => typeof v === 'string')
        .map((v) => v.toLowerCase())
    );
  const nextNames = names(next);
  const prevNames = names(prev);
  return {
    add: [...nextNames].filter((n) => !prevNames.has(n)),
    remove: [...prevNames].filter((n) => !nextNames.has(n)),
  };
};

export const TOP_LEVEL_IMMUTABLE_PROPS = [
  'FileSystemType',
  'SubnetIds',
  'SecurityGroupIds',
  'KmsKeyId',
  'BackupId',
] as const;

export const TOP_LEVEL_LEFT_IN_PLACE_PROPS = [
  'StorageCapacity',
  'StorageType',
  'FileSystemTypeVersion',
  'NetworkType',
] as const;

/**
 * Add a name only if a CloudFormation A/B shows its removal is kept; one measured on a narrower
 * shape goes in CFN_KEEPS_ON_REMOVAL_FOR_SHAPE.
 */
const CFN_KEEPS_ON_REMOVAL: ReadonlySet<string> = new Set([
  'LustreConfiguration.AutoImportPolicy',
  'LustreConfiguration.AutomaticBackupRetentionDays',
  'LustreConfiguration.DailyAutomaticBackupStartTime',
  'LustreConfiguration.DataCompressionType',
  'LustreConfiguration.MetadataConfiguration',
  'LustreConfiguration.PerUnitStorageThroughput',
  'LustreConfiguration.WeeklyMaintenanceStartTime',
  'OpenZFSConfiguration.AutomaticBackupRetentionDays',
  'OpenZFSConfiguration.CopyTagsToBackups',
  'OpenZFSConfiguration.CopyTagsToVolumes',
  'OpenZFSConfiguration.DailyAutomaticBackupStartTime',
  'OpenZFSConfiguration.DiskIopsConfiguration',
  'OpenZFSConfiguration.WeeklyMaintenanceStartTime',
]);

/** A Map because the key is template-borne: `constructor` / `__proto__` must miss. */
const CFN_KEEPS_TOP_LEVEL_ON_REMOVAL: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['LUSTRE', new Set(['FileSystemTypeVersion', 'StorageCapacity', 'StorageType'])],
  ['OPENZFS', new Set(['NetworkType', 'StorageCapacity', 'StorageType'])],
]);

interface RemovalClaimShape {
  fileSystemType: unknown;
  storageTypes: readonly unknown[];
  deploymentTypes: readonly unknown[];
  desiredNetworkType: unknown;
  desiredEndpointIpv6AddressRange: unknown;
}

const isOpenZfsMultiAz1 = (shape: RemovalClaimShape): boolean =>
  shape.fileSystemType === 'OPENZFS' &&
  shape.deploymentTypes.every((deploymentType) => deploymentType === 'MULTI_AZ_1');

const keepsStorageType = (shape: RemovalClaimShape): boolean =>
  JSON.stringify(shape.storageTypes[0]) === JSON.stringify(shape.storageTypes[1]);

const isLustreIntelligentTieringSoleRemoval = (
  shape: RemovalClaimShape,
  removed: readonly string[]
): boolean =>
  removed.length === 1 &&
  shape.fileSystemType === 'LUSTRE' &&
  shape.deploymentTypes.every((deploymentType) => deploymentType === 'PERSISTENT_2') &&
  shape.storageTypes.every((storageType) => storageType === 'INTELLIGENT_TIERING');

/**
 * Each predicate covers only the shape measured on CloudFormation; do not widen it without
 * measuring.
 */
const CFN_KEEPS_ON_REMOVAL_FOR_SHAPE: ReadonlyMap<
  string,
  (shape: RemovalClaimShape, removed: readonly string[]) => boolean
> = new Map([
  [
    'OntapConfiguration.RouteTableIds',
    (shape, removed) =>
      removed.length === 1 &&
      shape.fileSystemType === 'ONTAP' &&
      shape.deploymentTypes.every((type) => type === 'MULTI_AZ_1'),
  ],
  [
    'OpenZFSConfiguration.RouteTableIds',
    (shape, removed) => removed.length === 1 && isOpenZfsMultiAz1(shape),
  ],
  [
    'OpenZFSConfiguration.ThroughputCapacity',
    (shape: RemovalClaimShape, removed: readonly string[]) =>
      removed.length === 1 &&
      isOpenZfsMultiAz1(shape) &&
      keepsStorageType(shape) &&
      shape.desiredNetworkType !== 'DUAL',
  ],
  [
    'OpenZFSConfiguration.ReadCacheConfiguration',
    (shape: RemovalClaimShape, removed: readonly string[]) =>
      removed.length === 1 &&
      isOpenZfsMultiAz1(shape) &&
      shape.storageTypes.every((storageType) => storageType === 'INTELLIGENT_TIERING') &&
      shape.desiredNetworkType !== 'DUAL',
  ],
  [
    'OpenZFSConfiguration.EndpointIpv6AddressRange',
    (shape: RemovalClaimShape, removed: readonly string[]) =>
      isOpenZfsMultiAz1(shape) &&
      keepsStorageType(shape) &&
      !shape.storageTypes.includes('INTELLIGENT_TIERING') &&
      removed.includes('NetworkType'),
  ],
  ['LustreConfiguration.DataReadCacheConfiguration', isLustreIntelligentTieringSoleRemoval],
  ['LustreConfiguration.ThroughputCapacity', isLustreIntelligentTieringSoleRemoval],
]);

/**
 * CloudFormation refuses removing NetworkType on OpenZFS MULTI_AZ_1 while EndpointIpv6AddressRange
 * stays declared.
 */
const cfnRefusesRemoval = (name: string, shape: RemovalClaimShape): boolean =>
  name === 'NetworkType' &&
  isOpenZfsMultiAz1(shape) &&
  shape.desiredEndpointIpv6AddressRange !== undefined;

const cfnKeepsOnRemoval = (
  name: string,
  shape: RemovalClaimShape,
  removed: readonly string[]
): boolean => {
  const narrow = CFN_KEEPS_ON_REMOVAL_FOR_SHAPE.get(name);
  if (narrow) return narrow(shape, removed);
  return (
    !cfnRefusesRemoval(name, shape) &&
    !shape.storageTypes.includes('INTELLIGENT_TIERING') &&
    (CFN_KEEPS_ON_REMOVAL.has(name) ||
      (typeof shape.fileSystemType === 'string' &&
        CFN_KEEPS_TOP_LEVEL_ON_REMOVAL.get(shape.fileSystemType)?.has(name) === true))
  );
};

export const leftInPlaceWarning = (
  logicalId: string,
  names: readonly string[],
  caller: 'deploy' | 'rollback',
  shape: RemovalClaimShape
): string => {
  const one = names.length === 1;
  const subject = one ? 'property' : 'properties';
  const verb = one ? 'is' : 'are';
  if (caller === 'rollback') {
    return safeMsg`${logicalId} (AWS::FSx::FileSystem): ${subject} ${names.join(', ')} ${verb} absent from the state being restored; UpdateFileSystem keeps a setting it is not sent, so the rollback leaves the value the failed deploy applied in place.`;
  }
  return names.every((name) => cfnKeepsOnRemoval(name, shape, names))
    ? safeMsg`${logicalId} (AWS::FSx::FileSystem): ${subject} ${names.join(', ')} ${verb} no longer declared and ${one ? 'keeps its' : 'keep their'} current AWS value, as CloudFormation leaves ${one ? 'it' : 'them'}; UpdateFileSystem keeps a setting it is not sent. Declare the intended value explicitly to change it.`
    : safeMsg`${logicalId} (AWS::FSx::FileSystem): ${subject} ${names.join(', ')} ${verb} no longer declared; UpdateFileSystem keeps a setting it is not sent and cdkd sends no reset, so the current AWS value stays in place. Declare the intended value explicitly to change it.`;
};

/** FSx reads the destination back as a log-stream ARN; a declared log-group ARN may end in `:*`. */
export const toLogGroupArn = (destination: string | undefined): string | undefined =>
  destination?.replace(/:log-stream:.*$/, '').replace(/:\*$/, '');

export const toNumber = (v: unknown): number | undefined =>
  v === undefined ? undefined : Number(v);

export const toBoolean = (v: unknown): boolean | undefined => {
  if (v === undefined) return undefined;
  if (typeof v === 'string') return coerceCfnBoolean(v) === true;
  return Boolean(v);
};

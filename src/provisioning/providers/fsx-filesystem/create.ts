import type { FSxFileSystemProvider } from '../fsx-filesystem-provider.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import {
  CreateFileSystemCommand,
  CreateFileSystemFromBackupCommand,
  DeleteFileSystemCommand,
  type CreateFileSystemLustreConfiguration,
  type CreateFileSystemWindowsConfiguration,
  type CreateFileSystemOntapConfiguration,
  type CreateFileSystemOpenZFSConfiguration,
  type LustreLogCreateConfiguration,
  type FileSystem,
  type FileSystemType,
  type StorageType,
  type NetworkType,
  type LustreReadCacheSizingMode,
} from '@aws-sdk/client-fsx';
import { safeMsg } from '../../../utils/display-safe.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { refuseMalformedDesiredTags, type CfnTagEntry } from '../../tag-list.js';
import {
  earliestDefined,
  noteTokenCreated,
  reserveStackCreateToken,
} from '../create-token-ledger.js';
import { sendTokenCreate } from '../create-token-send.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource, retractCreatedResource } from '../../created-resource-sink.js';
import { earliestOwnCreationTime, serverClockReading, withServerClock } from '../server-clock.js';
import { withPasteableAwsProfile } from '../../../utils/pasteable-aws-profile.js';
import type { ResourceCreateResult, CreateContext } from '../../../types/resource.js';
import { VARIANT_CONFIG_KEY, toNumber, toBoolean } from './shared.js';
import { continueAfterDeadline } from '../../../deployment/resource-deadline.js';
import { withoutRefusedEmptyLists } from '../../refused-empty-lists.js';

export interface FSxCreatePreflight {
  tags: CfnTagEntry[];
  backupId: string | undefined;
  fileSystemType: string | undefined;
}

/** Must make no AWS call: a replacement runs this before deleting the old file system. */
export function createPreflight(
  this: FSxFileSystemProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  _context?: CreateContext
): FSxCreatePreflight {
  const tags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);
  if (resourceType !== 'AWS::FSx::FileSystem') {
    throw new ProvisioningError(
      `Unsupported resource type: ${resourceType}`,
      resourceType,
      logicalId
    );
  }

  const backupId = properties['BackupId'] as string | undefined;
  const fileSystemType = properties['FileSystemType'] as string | undefined;

  // `Object.hasOwn`, not `in`: `constructor` or `toString` would pass.
  if (
    backupId === undefined &&
    !(fileSystemType !== undefined && Object.hasOwn(VARIANT_CONFIG_KEY, fileSystemType))
  ) {
    throw new ProvisioningError(
      `AWS::FSx::FileSystem: FileSystemType '${fileSystemType ?? '(unset)'}' is not supported by cdkd — expected one of ${Object.keys(VARIANT_CONFIG_KEY).join(' / ')}.`,
      resourceType,
      logicalId
    );
  }
  return { tags, backupId, fileSystemType };
}

export async function create(
  this: FSxFileSystemProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  const { tags, backupId, fileSystemType } = createPreflight.call(
    this,
    logicalId,
    resourceType,
    properties,
    context
  );

  this.logger.debug(`Creating FSx FileSystem ${logicalId}`);

  // Token must be retry-stable, stack-scoped and hash only createOnly inputs, so a replacement
  // gets a new one.
  const reservation = await reserveStackCreateToken({
    logicalId,
    resourceType,
    immutableInputs: [
      properties['FileSystemType'],
      properties['SubnetIds'],
      properties['SecurityGroupIds'],
      properties['KmsKeyId'],
      properties['BackupId'],
    ],
    maxLength: 63,
  });
  const clientRequestToken = reservation.value;

  const common = {
    ClientRequestToken: clientRequestToken,
    SubnetIds: properties['SubnetIds'] as string[],
    SecurityGroupIds: properties['SecurityGroupIds'] as string[] | undefined,
    KmsKeyId: properties['KmsKeyId'] as string | undefined,
    StorageType: properties['StorageType'] as StorageType | undefined,
    StorageCapacity: toNumber(properties['StorageCapacity']),
    FileSystemTypeVersion: properties['FileSystemTypeVersion'] as string | undefined,
    NetworkType: properties['NetworkType'] as NetworkType | undefined,
    LustreConfiguration: this.toCreateLustreConfiguration(
      properties['LustreConfiguration'] as Record<string, unknown> | undefined
    ),
    WindowsConfiguration: this.toCreateWindowsConfiguration(
      properties['WindowsConfiguration'] as Record<string, unknown> | undefined
    ),
    OntapConfiguration: this.toCreateOntapConfiguration(
      properties['OntapConfiguration'] as Record<string, unknown> | undefined
    ),
    OpenZFSConfiguration: this.toCreateOpenZFSConfiguration(
      properties['OpenZFSConfiguration'] as Record<string, unknown> | undefined
    ),
    Tags:
      withoutRefusedEmptyLists('AWS::FSx::FileSystem', properties, 'create')['Tags'] != null
        ? tags.map((t) => ({ Key: t.Key, Value: t.Value }))
        : undefined,
  };

  let fileSystemId: string | undefined;
  const firstSentAt =
    earliestDefined(
      this.createTokenFirstSentAt.get(clientRequestToken),
      reservation.earlierFirstSentAt
    ) ?? Date.now();
  this.createTokenFirstSentAt.set(clientRequestToken, firstSentAt);

  try {
    let created: FileSystem | undefined;
    let createCommand: object;
    if (backupId !== undefined) {
      const command = withServerClock(
        new CreateFileSystemFromBackupCommand({ ...common, BackupId: backupId })
      );
      createCommand = command;
      const response = await sendTokenCreate(clientRequestToken, () =>
        this.getClient().send(command)
      );
      created = response.FileSystem;
    } else {
      const command = withServerClock(
        new CreateFileSystemCommand({
          ...common,
          FileSystemType: fileSystemType as FileSystemType,
        })
      );
      createCommand = command;
      const response = await sendTokenCreate(clientRequestToken, () =>
        this.getClient().send(command)
      );
      created = response.FileSystem;
    }

    const returnedId = created?.FileSystemId;
    if (!returnedId) {
      throw new ProvisioningError(
        `FSx CreateFileSystem for ${logicalId} returned no FileSystemId`,
        resourceType,
        logicalId
      );
    }
    // Take only a file system created after our first send (AWS clock): cleanup and rollback would
    // delete an older one.
    const createdAt = created?.CreationTime?.getTime();
    if (
      createdAt === undefined ||
      createdAt < earliestOwnCreationTime(firstSentAt, serverClockReading(createCommand))
    ) {
      const inspect = withPasteableAwsProfile('aws fsx describe-file-systems');
      throw markNonRetryable(
        new ProvisioningError(
          safeMsg`FSx answered the create of ${logicalId} with file system ${returnedId}, which ${
            createdAt === undefined ? 'carries no creation time' : 'predates this create'
          }: the create token cdkd derives for this stack's file system is held by it, and it is NOT recorded in cdkd state. It is not one this deploy, or an interrupted earlier deploy of this stack, made: it was created under this token by an earlier cdkd version, or a completed deploy recorded it and cdkd later let go of it, and it may hold data, so cdkd neither records nor deletes it. Inspect it with: ${inspect} --file-system-ids ${returnedId} -- then import it into this stack, or delete it once you are sure its data is not needed, and deploy again.`,
          resourceType,
          logicalId
        )
      );
    }
    fileSystemId = returnedId;
    noteTokenCreated(clientRequestToken, resourceType, returnedId);
    reportCreatedResource(logicalId, resourceType, returnedId);

    const fs = await this.waitForFileSystemAvailable(
      fileSystemId,
      logicalId,
      resourceType,
      context?.maskSecrets
    );

    this.logger.debug(`Successfully created FSx FileSystem ${logicalId}: ${fileSystemId}`);
    this.createTokenFirstSentAt.delete(clientRequestToken);

    return {
      physicalId: fileSystemId,
      attributes: this.buildAttributes(fs),
    };
  } catch (error) {
    // `fileSystemId` is set only after the creation-time check, so this cleanup never deletes an
    // older file system.
    let survivorId: string | undefined;
    if (fileSystemId !== undefined) {
      try {
        const fileSystemIdNow = fileSystemId;
        await continueAfterDeadline(async () => {
          await this.getClient().send(
            new DeleteFileSystemCommand({ FileSystemId: fileSystemIdNow })
          );
          retractCreatedResource(logicalId, resourceType, fileSystemIdNow);
          this.createTokenFirstSentAt.delete(clientRequestToken);
          this.logger.warn(`Rolled back partially-created FSx FileSystem ${fileSystemIdNow}`);
        });
      } catch (cleanupError) {
        survivorId = fileSystemId;
        const cleanupHead = `Failed to roll back partially-created FSx FileSystem ${fileSystemId}: `;
        this.logger.warn(
          `${cleanupHead}${this.cleanupFailureText(cleanupHead, cleanupError, context?.maskSecrets)} — outside a rollback's re-create, the failed deploy's rollback journal records it for ${proseQuoted(cdkdRemedy('cdkd rollback', '--revert-failed'), '`')}; otherwise delete it yourself to stop billing`
        );
      }
    }
    if (error instanceof ProvisioningError) {
      if (survivorId !== undefined) {
        markCreatedBeforeFailure(error, logicalId, resourceType, survivorId);
      }
      throw error;
    }
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapCaughtError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create FSx FileSystem ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
    if (survivorId !== undefined) {
      markCreatedBeforeFailure(thrown, logicalId, resourceType, survivorId);
    }
    throw thrown;
  }
}

export function toCreateLustreConfiguration(
  this: FSxFileSystemProvider,
  config: Record<string, unknown> | undefined
): CreateFileSystemLustreConfiguration | undefined {
  if (!config) return undefined;
  const metadata = config['MetadataConfiguration'] as Record<string, unknown> | undefined;
  const readCache = config['DataReadCacheConfiguration'] as Record<string, unknown> | undefined;
  const out: CreateFileSystemLustreConfiguration = {
    WeeklyMaintenanceStartTime: config['WeeklyMaintenanceStartTime'] as string | undefined,
    ImportPath: config['ImportPath'] as string | undefined,
    ExportPath: config['ExportPath'] as string | undefined,
    ImportedFileChunkSize: toNumber(config['ImportedFileChunkSize']),
    DeploymentType: config[
      'DeploymentType'
    ] as CreateFileSystemLustreConfiguration['DeploymentType'],
    AutoImportPolicy: config[
      'AutoImportPolicy'
    ] as CreateFileSystemLustreConfiguration['AutoImportPolicy'],
    PerUnitStorageThroughput: toNumber(config['PerUnitStorageThroughput']),
    DailyAutomaticBackupStartTime: config['DailyAutomaticBackupStartTime'] as string | undefined,
    AutomaticBackupRetentionDays: toNumber(config['AutomaticBackupRetentionDays']),
    CopyTagsToBackups: toBoolean(config['CopyTagsToBackups']),
    DriveCacheType: config[
      'DriveCacheType'
    ] as CreateFileSystemLustreConfiguration['DriveCacheType'],
    DataCompressionType: config[
      'DataCompressionType'
    ] as CreateFileSystemLustreConfiguration['DataCompressionType'],
    EfaEnabled: toBoolean(config['EfaEnabled']),
    ThroughputCapacity: toNumber(config['ThroughputCapacity']),
    MetadataConfiguration: metadata
      ? {
          Mode: metadata['Mode'] as 'AUTOMATIC' | 'USER_PROVISIONED' | undefined,
          Iops: toNumber(metadata['Iops']),
        }
      : undefined,
    DataReadCacheConfiguration: readCache
      ? {
          SizingMode: readCache['SizingMode'] as LustreReadCacheSizingMode,
          SizeGiB: toNumber(readCache['SizeGiB']),
        }
      : undefined,
    LogConfiguration: this.toLustreLogConfiguration(
      config['LogConfiguration'] as Record<string, unknown> | undefined
    ),
  };
  return out;
}

export function toLustreLogConfiguration(
  this: FSxFileSystemProvider,
  config: Record<string, unknown> | undefined
): LustreLogCreateConfiguration | undefined {
  if (!config) return undefined;
  return {
    Level: config['Level'] as LustreLogCreateConfiguration['Level'],
    Destination: config['Destination'] as string | undefined,
  };
}

export function toCreateWindowsConfiguration(
  this: FSxFileSystemProvider,
  config: Record<string, unknown> | undefined
): CreateFileSystemWindowsConfiguration | undefined {
  if (!config) return undefined;
  return {
    ActiveDirectoryId: config['ActiveDirectoryId'] as string | undefined,
    SelfManagedActiveDirectoryConfiguration: this.toSelfManagedAdConfiguration(
      config['SelfManagedActiveDirectoryConfiguration'] as Record<string, unknown> | undefined
    ),
    DeploymentType: config[
      'DeploymentType'
    ] as CreateFileSystemWindowsConfiguration['DeploymentType'],
    PreferredSubnetId: config['PreferredSubnetId'] as string | undefined,
    ThroughputCapacity: toNumber(config['ThroughputCapacity']) as number,
    WeeklyMaintenanceStartTime: config['WeeklyMaintenanceStartTime'] as string | undefined,
    DailyAutomaticBackupStartTime: config['DailyAutomaticBackupStartTime'] as string | undefined,
    AutomaticBackupRetentionDays: toNumber(config['AutomaticBackupRetentionDays']),
    CopyTagsToBackups: toBoolean(config['CopyTagsToBackups']),
    Aliases: config['Aliases'] as string[] | undefined,
    AuditLogConfiguration: this.toWindowsAuditLogConfiguration(
      config['AuditLogConfiguration'] as Record<string, unknown> | undefined
    ),
    DiskIopsConfiguration: this.toDiskIopsConfiguration(
      config['DiskIopsConfiguration'] as Record<string, unknown> | undefined
    ),
    FsrmConfiguration: this.toWindowsFsrmConfiguration(
      config['FsrmConfiguration'] as Record<string, unknown> | undefined
    ),
  };
}

export function toCreateOntapConfiguration(
  this: FSxFileSystemProvider,
  config: Record<string, unknown> | undefined
): CreateFileSystemOntapConfiguration | undefined {
  if (!config) return undefined;
  return {
    AutomaticBackupRetentionDays: toNumber(config['AutomaticBackupRetentionDays']),
    DailyAutomaticBackupStartTime: config['DailyAutomaticBackupStartTime'] as string | undefined,
    DeploymentType: config[
      'DeploymentType'
    ] as CreateFileSystemOntapConfiguration['DeploymentType'],
    EndpointIpAddressRange: config['EndpointIpAddressRange'] as string | undefined,
    FsxAdminPassword: config['FsxAdminPassword'] as string | undefined,
    DiskIopsConfiguration: this.toDiskIopsConfiguration(
      config['DiskIopsConfiguration'] as Record<string, unknown> | undefined
    ),
    PreferredSubnetId: config['PreferredSubnetId'] as string | undefined,
    RouteTableIds: config['RouteTableIds'] as string[] | undefined,
    ThroughputCapacity: toNumber(config['ThroughputCapacity']),
    WeeklyMaintenanceStartTime: config['WeeklyMaintenanceStartTime'] as string | undefined,
    HAPairs: toNumber(config['HAPairs']),
    ThroughputCapacityPerHAPair: toNumber(config['ThroughputCapacityPerHAPair']),
    EndpointIpv6AddressRange: config['EndpointIpv6AddressRange'] as string | undefined,
  };
}

export function toCreateOpenZFSConfiguration(
  this: FSxFileSystemProvider,
  config: Record<string, unknown> | undefined
): CreateFileSystemOpenZFSConfiguration | undefined {
  if (!config) return undefined;
  return {
    AutomaticBackupRetentionDays: toNumber(config['AutomaticBackupRetentionDays']),
    CopyTagsToBackups: toBoolean(config['CopyTagsToBackups']),
    CopyTagsToVolumes: toBoolean(config['CopyTagsToVolumes']),
    DailyAutomaticBackupStartTime: config['DailyAutomaticBackupStartTime'] as string | undefined,
    DeploymentType: config[
      'DeploymentType'
    ] as CreateFileSystemOpenZFSConfiguration['DeploymentType'],
    ThroughputCapacity: toNumber(config['ThroughputCapacity']) as number,
    WeeklyMaintenanceStartTime: config['WeeklyMaintenanceStartTime'] as string | undefined,
    DiskIopsConfiguration: this.toDiskIopsConfiguration(
      config['DiskIopsConfiguration'] as Record<string, unknown> | undefined
    ),
    RootVolumeConfiguration: this.toOpenZFSRootVolumeConfiguration(
      config['RootVolumeConfiguration'] as Record<string, unknown> | undefined
    ),
    PreferredSubnetId: config['PreferredSubnetId'] as string | undefined,
    EndpointIpAddressRange: config['EndpointIpAddressRange'] as string | undefined,
    EndpointIpv6AddressRange: config['EndpointIpv6AddressRange'] as string | undefined,
    RouteTableIds: config['RouteTableIds'] as string[] | undefined,
    ReadCacheConfiguration: this.toOpenZFSReadCacheConfiguration(
      config['ReadCacheConfiguration'] as Record<string, unknown> | undefined
    ),
  };
}

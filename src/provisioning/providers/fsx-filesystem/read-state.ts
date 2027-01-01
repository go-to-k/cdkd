import type { FSxFileSystemProvider } from '../fsx-filesystem-provider.js';
import {
  DescribeFileSystemsCommand,
  FileSystemNotFound,
  type DiskIopsConfiguration,
  type LustreFileSystemConfiguration,
  type WindowsFileSystemConfiguration,
  type OntapFileSystemConfiguration,
  type OpenZFSFileSystemConfiguration,
  type FileSystem,
} from '@aws-sdk/client-fsx';
import { normalizeAwsTagsToCfn } from '../../import-helpers.js';
import { RESOURCE_NOT_FOUND, type ResourceNotFound } from '../../../types/resource.js';
import type { ResourceImportInput, ResourceImportResult } from '../../../types/resource.js';
import { VARIANT_CONFIG_KEY, putIfDefined, toLogGroupArn } from './shared.js';
import { declaredRootVolumeConfiguration, withRootVolumeBaseline } from './root-volume.js';

export function buildAttributes(
  this: FSxFileSystemProvider,
  fs: FileSystem
): Record<string, unknown> {
  const attributes: Record<string, unknown> = {};
  if (fs.ResourceARN !== undefined) attributes['ResourceARN'] = fs.ResourceARN;
  if (fs.DNSName !== undefined) attributes['DNSName'] = fs.DNSName;
  if (fs.LustreConfiguration?.MountName !== undefined) {
    attributes['LustreMountName'] = fs.LustreConfiguration.MountName;
  }
  if (fs.OpenZFSConfiguration?.RootVolumeId !== undefined) {
    attributes['RootVolumeId'] = fs.OpenZFSConfiguration.RootVolumeId;
  }
  const interclusterIps = fs.OntapConfiguration?.Endpoints?.Intercluster?.IpAddresses;
  if (interclusterIps !== undefined) {
    attributes['OntapInterclusterIpAddresses'] = [...interclusterIps];
  }
  if (fs.FileSystemId !== undefined) attributes['FileSystemId'] = fs.FileSystemId;
  return attributes;
}

export async function getAttribute(
  this: FSxFileSystemProvider,
  physicalId: string,
  _resourceType: string,
  attributeName: string
): Promise<unknown> {
  if (attributeName === 'Id' || attributeName === 'FileSystemId') return physicalId;

  const response = await this.getClient().send(
    new DescribeFileSystemsCommand({ FileSystemIds: [physicalId] })
  );
  const fs = response.FileSystems?.[0];
  if (!fs) return undefined;

  switch (attributeName) {
    case 'ResourceARN':
      return fs.ResourceARN;
    case 'DNSName':
      return fs.DNSName;
    case 'LustreMountName':
      return fs.LustreConfiguration?.MountName;
    case 'RootVolumeId':
      return fs.OpenZFSConfiguration?.RootVolumeId;
    case 'OntapInterclusterIpAddresses':
      return fs.OntapConfiguration?.Endpoints?.Intercluster?.IpAddresses;
    default:
      return undefined;
  }
}

export function readLustreConfiguration(
  this: FSxFileSystemProvider,
  lustre: LustreFileSystemConfiguration
): Record<string, unknown> {
  const config: Record<string, unknown> = {};
  putIfDefined(config, 'WeeklyMaintenanceStartTime', lustre.WeeklyMaintenanceStartTime);
  putIfDefined(config, 'DeploymentType', lustre.DeploymentType);
  putIfDefined(config, 'PerUnitStorageThroughput', lustre.PerUnitStorageThroughput);
  putIfDefined(config, 'DailyAutomaticBackupStartTime', lustre.DailyAutomaticBackupStartTime);
  putIfDefined(config, 'AutomaticBackupRetentionDays', lustre.AutomaticBackupRetentionDays);
  putIfDefined(config, 'CopyTagsToBackups', lustre.CopyTagsToBackups);
  putIfDefined(config, 'DriveCacheType', lustre.DriveCacheType);
  putIfDefined(config, 'DataCompressionType', lustre.DataCompressionType);
  putIfDefined(config, 'EfaEnabled', lustre.EfaEnabled);
  putIfDefined(config, 'ThroughputCapacity', lustre.ThroughputCapacity);

  if (lustre.MetadataConfiguration) {
    const metadata: Record<string, unknown> = {};
    putIfDefined(metadata, 'Mode', lustre.MetadataConfiguration.Mode);
    putIfDefined(metadata, 'Iops', lustre.MetadataConfiguration.Iops);
    if (Object.keys(metadata).length > 0) config['MetadataConfiguration'] = metadata;
  }
  if (lustre.DataReadCacheConfiguration) {
    const readCache: Record<string, unknown> = {};
    putIfDefined(readCache, 'SizingMode', lustre.DataReadCacheConfiguration.SizingMode);
    putIfDefined(readCache, 'SizeGiB', lustre.DataReadCacheConfiguration.SizeGiB);
    if (Object.keys(readCache).length > 0) config['DataReadCacheConfiguration'] = readCache;
  }
  if (lustre.LogConfiguration) {
    const log: Record<string, unknown> = {};
    putIfDefined(log, 'Level', lustre.LogConfiguration.Level);
    putIfDefined(log, 'Destination', toLogGroupArn(lustre.LogConfiguration.Destination));
    if (Object.keys(log).length > 0) config['LogConfiguration'] = log;
  }
  const dataRepo = lustre.DataRepositoryConfiguration;
  if (dataRepo) {
    putIfDefined(config, 'ImportPath', dataRepo.ImportPath);
    putIfDefined(config, 'ExportPath', dataRepo.ExportPath);
    putIfDefined(config, 'AutoImportPolicy', dataRepo.AutoImportPolicy);
    putIfDefined(config, 'ImportedFileChunkSize', dataRepo.ImportedFileChunkSize);
  }
  return config;
}

export function readWindowsConfiguration(
  this: FSxFileSystemProvider,
  windows: WindowsFileSystemConfiguration
): Record<string, unknown> {
  const config: Record<string, unknown> = {};
  putIfDefined(config, 'ActiveDirectoryId', windows.ActiveDirectoryId);
  putIfDefined(config, 'DeploymentType', windows.DeploymentType);
  putIfDefined(config, 'PreferredSubnetId', windows.PreferredSubnetId);
  putIfDefined(config, 'ThroughputCapacity', windows.ThroughputCapacity);
  putIfDefined(config, 'WeeklyMaintenanceStartTime', windows.WeeklyMaintenanceStartTime);
  putIfDefined(config, 'DailyAutomaticBackupStartTime', windows.DailyAutomaticBackupStartTime);
  putIfDefined(config, 'AutomaticBackupRetentionDays', windows.AutomaticBackupRetentionDays);
  putIfDefined(config, 'CopyTagsToBackups', windows.CopyTagsToBackups);

  if (windows.Aliases !== undefined) {
    config['Aliases'] = windows.Aliases.filter(
      (alias) => alias.Lifecycle !== 'CREATE_FAILED' && alias.Lifecycle !== 'DELETING'
    )
      .map((alias) => alias.Name)
      .filter((name): name is string => name !== undefined);
  }

  if (windows.SelfManagedActiveDirectoryConfiguration) {
    const ad = windows.SelfManagedActiveDirectoryConfiguration;
    const adConfig: Record<string, unknown> = {};
    putIfDefined(adConfig, 'DomainName', ad.DomainName);
    putIfDefined(
      adConfig,
      'OrganizationalUnitDistinguishedName',
      ad.OrganizationalUnitDistinguishedName
    );
    putIfDefined(adConfig, 'FileSystemAdministratorsGroup', ad.FileSystemAdministratorsGroup);
    putIfDefined(adConfig, 'UserName', ad.UserName);
    putIfDefined(adConfig, 'DnsIps', ad.DnsIps ? [...ad.DnsIps] : undefined);
    putIfDefined(adConfig, 'DomainJoinServiceAccountSecret', ad.DomainJoinServiceAccountSecret);
    if (Object.keys(adConfig).length > 0) {
      config['SelfManagedActiveDirectoryConfiguration'] = adConfig;
    }
  }

  if (windows.AuditLogConfiguration) {
    const audit: Record<string, unknown> = {};
    putIfDefined(
      audit,
      'FileAccessAuditLogLevel',
      windows.AuditLogConfiguration.FileAccessAuditLogLevel
    );
    putIfDefined(
      audit,
      'FileShareAccessAuditLogLevel',
      windows.AuditLogConfiguration.FileShareAccessAuditLogLevel
    );
    putIfDefined(audit, 'AuditLogDestination', windows.AuditLogConfiguration.AuditLogDestination);
    if (Object.keys(audit).length > 0) config['AuditLogConfiguration'] = audit;
  }

  const diskIops = this.readDiskIopsConfiguration(windows.DiskIopsConfiguration);
  if (diskIops) config['DiskIopsConfiguration'] = diskIops;

  if (windows.FsrmConfiguration) {
    const fsrm: Record<string, unknown> = {};
    putIfDefined(fsrm, 'FsrmServiceEnabled', windows.FsrmConfiguration.FsrmServiceEnabled);
    putIfDefined(fsrm, 'EventLogDestination', windows.FsrmConfiguration.EventLogDestination);
    if (Object.keys(fsrm).length > 0) config['FsrmConfiguration'] = fsrm;
  }

  return config;
}

// Only multi-AZ variants have route associations. Keep a known empty list for rollback.
function readRoutes(config: OntapFileSystemConfiguration | OpenZFSFileSystemConfiguration) {
  if (config.RouteTableIds) return [...config.RouteTableIds];
  return config.DeploymentType?.startsWith('MULTI_AZ_') ? [] : undefined;
}

export function readOntapConfiguration(
  this: FSxFileSystemProvider,
  ontap: OntapFileSystemConfiguration
): Record<string, unknown> {
  const config: Record<string, unknown> = {};
  putIfDefined(config, 'DeploymentType', ontap.DeploymentType);
  putIfDefined(config, 'AutomaticBackupRetentionDays', ontap.AutomaticBackupRetentionDays);
  putIfDefined(config, 'DailyAutomaticBackupStartTime', ontap.DailyAutomaticBackupStartTime);
  putIfDefined(config, 'WeeklyMaintenanceStartTime', ontap.WeeklyMaintenanceStartTime);
  putIfDefined(config, 'EndpointIpAddressRange', ontap.EndpointIpAddressRange);
  putIfDefined(config, 'PreferredSubnetId', ontap.PreferredSubnetId);
  putIfDefined(config, 'ThroughputCapacity', ontap.ThroughputCapacity);
  putIfDefined(config, 'ThroughputCapacityPerHAPair', ontap.ThroughputCapacityPerHAPair);
  putIfDefined(config, 'HAPairs', ontap.HAPairs);
  putIfDefined(config, 'RouteTableIds', readRoutes(ontap));
  putIfDefined(config, 'EndpointIpv6AddressRange', ontap.EndpointIpv6AddressRange);

  const diskIops = this.readDiskIopsConfiguration(ontap.DiskIopsConfiguration);
  if (diskIops) config['DiskIopsConfiguration'] = diskIops;

  return config;
}

export function readOpenZFSConfiguration(
  this: FSxFileSystemProvider,
  openzfs: OpenZFSFileSystemConfiguration
): Record<string, unknown> {
  const config: Record<string, unknown> = {};
  putIfDefined(config, 'DeploymentType', openzfs.DeploymentType);
  putIfDefined(config, 'AutomaticBackupRetentionDays', openzfs.AutomaticBackupRetentionDays);
  putIfDefined(config, 'CopyTagsToBackups', openzfs.CopyTagsToBackups);
  putIfDefined(config, 'CopyTagsToVolumes', openzfs.CopyTagsToVolumes);
  putIfDefined(config, 'DailyAutomaticBackupStartTime', openzfs.DailyAutomaticBackupStartTime);
  putIfDefined(config, 'WeeklyMaintenanceStartTime', openzfs.WeeklyMaintenanceStartTime);
  putIfDefined(config, 'ThroughputCapacity', openzfs.ThroughputCapacity);
  putIfDefined(config, 'PreferredSubnetId', openzfs.PreferredSubnetId);
  putIfDefined(config, 'EndpointIpAddressRange', openzfs.EndpointIpAddressRange);
  putIfDefined(config, 'RouteTableIds', readRoutes(openzfs));
  putIfDefined(config, 'EndpointIpv6AddressRange', openzfs.EndpointIpv6AddressRange);

  const diskIops = this.readDiskIopsConfiguration(openzfs.DiskIopsConfiguration);
  if (diskIops) config['DiskIopsConfiguration'] = diskIops;

  if (openzfs.ReadCacheConfiguration) {
    const readCache: Record<string, unknown> = {};
    putIfDefined(readCache, 'SizingMode', openzfs.ReadCacheConfiguration.SizingMode);
    putIfDefined(readCache, 'SizeGiB', openzfs.ReadCacheConfiguration.SizeGiB);
    if (Object.keys(readCache).length > 0) config['ReadCacheConfiguration'] = readCache;
  }

  return config;
}

export function readDiskIopsConfiguration(
  this: FSxFileSystemProvider,
  diskIops: DiskIopsConfiguration | undefined
): Record<string, unknown> | undefined {
  if (!diskIops) return undefined;
  const out: Record<string, unknown> = {};
  putIfDefined(out, 'Mode', diskIops.Mode);
  putIfDefined(out, 'Iops', diskIops.Iops);
  return Object.keys(out).length > 0 ? out : undefined;
}

/** AWS reports a DISABLED LogConfiguration when logging was never set, and FSx lowercases aliases. */
export function canonicalizeDriftProperties(
  this: FSxFileSystemProvider,
  resourceType: string,
  properties: Record<string, unknown>
): Record<string, unknown> {
  if (resourceType !== 'AWS::FSx::FileSystem') return properties;
  const lustre = properties['LustreConfiguration'];
  if (typeof lustre !== 'object' || lustre === null || Array.isArray(lustre)) {
    return this.canonicalizeWindowsAliases(properties);
  }
  const log = (lustre as Record<string, unknown>)['LogConfiguration'];
  if (
    typeof log !== 'object' ||
    log === null ||
    Array.isArray(log) ||
    JSON.stringify(log) !== JSON.stringify({ Level: 'DISABLED' })
  ) {
    return this.canonicalizeWindowsAliases(properties);
  }
  const { LogConfiguration: _disabled, ...rest } = lustre as Record<string, unknown>;
  return this.canonicalizeWindowsAliases({ ...properties, LustreConfiguration: rest });
}

export function canonicalizeWindowsAliases(
  this: FSxFileSystemProvider,
  properties: Record<string, unknown>
): Record<string, unknown> {
  const windows = properties['WindowsConfiguration'];
  if (typeof windows !== 'object' || windows === null || Array.isArray(windows)) return properties;
  const aliases = (windows as Record<string, unknown>)['Aliases'];
  if (
    !Array.isArray(aliases) ||
    aliases.every((a) => typeof a !== 'string' || a === a.toLowerCase())
  ) {
    return properties;
  }
  return {
    ...properties,
    WindowsConfiguration: {
      ...(windows as Record<string, unknown>),
      Aliases: aliases.map((a) => (typeof a === 'string' ? a.toLowerCase() : a)),
    },
  };
}

export function canonicalizeDriftPair(
  this: FSxFileSystemProvider,
  resourceType: string,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  properties?: Record<string, unknown>
): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
  return Promise.resolve({
    baseline: withRootVolumeBaseline(resourceType, baseline, aws, properties),
    aws,
  });
}

export function getDriftUnknownPaths(this: FSxFileSystemProvider, resourceType: string): string[] {
  if (resourceType !== 'AWS::FSx::FileSystem') return [];
  return [
    'SecurityGroupIds',
    'BackupId',
    'WindowsConfiguration.SelfManagedActiveDirectoryConfiguration.Password',
    'OntapConfiguration.FsxAdminPassword',
    'OpenZFSConfiguration.Options',
  ];
}

/**
 * DnsIps is deliberately not unordered: resolver lists may be preference-ordered, and sorting
 * would hide drift.
 */
export function getDriftUnorderedPaths(
  this: FSxFileSystemProvider,
  resourceType: string
): string[] {
  if (resourceType !== 'AWS::FSx::FileSystem') return [];
  return [
    'WindowsConfiguration.Aliases',
    'OpenZFSConfiguration.RootVolumeConfiguration.NfsExports.ClientConfigurations[]',
    'OpenZFSConfiguration.RootVolumeConfiguration.UserAndGroupQuotas',
  ];
}

export async function readCurrentState(
  this: FSxFileSystemProvider,
  physicalId: string,
  _logicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  if (resourceType !== 'AWS::FSx::FileSystem') return undefined;

  let fs: FileSystem | undefined;
  let listed: readonly FileSystem[] | undefined;
  try {
    const resp = await this.getClient().send(
      new DescribeFileSystemsCommand({ FileSystemIds: [physicalId] })
    );
    listed = resp.FileSystems;
    fs = resp.FileSystems?.[0];
  } catch (err) {
    if (err instanceof FileSystemNotFound) return RESOURCE_NOT_FOUND;
    throw err;
  }
  if (!fs) return listed?.length === 0 ? RESOURCE_NOT_FOUND : undefined;

  const result: Record<string, unknown> = {};

  putIfDefined(result, 'FileSystemType', fs.FileSystemType);
  putIfDefined(result, 'SubnetIds', fs.SubnetIds ? [...fs.SubnetIds] : undefined);
  putIfDefined(result, 'KmsKeyId', fs.KmsKeyId);

  // Always emit mutable properties, else a console-side add is never compared.
  result['StorageCapacity'] = fs.StorageCapacity ?? 0;
  result['StorageType'] = fs.StorageType ?? 'SSD';
  result['FileSystemTypeVersion'] = fs.FileSystemTypeVersion ?? '';
  result['NetworkType'] = fs.NetworkType ?? 'IPV4';
  result['Tags'] = normalizeAwsTagsToCfn(fs.Tags);

  // Emit only the block matching FileSystemType: `{}` for the others makes `drift --revert` send
  // an invalid shape.
  const variantKey = fs.FileSystemType ? VARIANT_CONFIG_KEY[fs.FileSystemType] : undefined;
  switch (variantKey) {
    case 'LustreConfiguration':
      result[variantKey] = this.readLustreConfiguration(fs.LustreConfiguration ?? {});
      break;
    case 'WindowsConfiguration':
      result[variantKey] = this.readWindowsConfiguration(fs.WindowsConfiguration ?? {});
      break;
    case 'OntapConfiguration':
      result[variantKey] = this.readOntapConfiguration(fs.OntapConfiguration ?? {});
      break;
    case 'OpenZFSConfiguration': {
      const openzfs = this.readOpenZFSConfiguration(fs.OpenZFSConfiguration ?? {});
      const declared = declaredRootVolumeConfiguration(properties);
      const rootVolumeId = fs.OpenZFSConfiguration?.RootVolumeId;
      if (declared !== undefined && Object.keys(declared).length === 0) {
        openzfs['RootVolumeConfiguration'] = {};
      } else if (declared !== undefined && rootVolumeId !== undefined) {
        const root = await this.readOpenZFSRootVolumeConfiguration(rootVolumeId, declared);
        if (root !== undefined) openzfs['RootVolumeConfiguration'] = root;
      }
      result[variantKey] = openzfs;
      break;
    }
    default:
      this.logger.warn(
        `FSx FileSystem ${physicalId} has FileSystemType '${fs.FileSystemType ?? '(unset)'}', which cdkd does not recognize (expected one of ${Object.keys(
          VARIANT_CONFIG_KEY
        ).join(
          ' / '
        )}). Its variant configuration is NOT included in the drift snapshot, so drift in that block cannot be detected. Please report this at https://github.com/go-to-k/cdkd/issues`
      );
      break;
  }

  return result;
}

export async function importImpl(
  this: FSxFileSystemProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  if (input.resourceType !== 'AWS::FSx::FileSystem') return null;

  if (input.knownPhysicalId) {
    try {
      const resp = await this.getClient().send(
        new DescribeFileSystemsCommand({ FileSystemIds: [input.knownPhysicalId] })
      );
      const fs = resp.FileSystems?.[0];
      return fs?.FileSystemId
        ? { physicalId: fs.FileSystemId, attributes: this.buildAttributes(fs) }
        : null;
    } catch (err) {
      if (err instanceof FileSystemNotFound) return null;
      throw err;
    }
  }

  // No `aws:cdk:path` tag walk: AWS rejects `aws:`-prefixed tag writes, so the tag never exists.
  return null;
}

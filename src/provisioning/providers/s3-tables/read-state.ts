import type { S3TablesProvider } from '../s3-tables-provider.js';
import {
  GetNamespaceCommand,
  GetTableBucketCommand,
  GetTableCommand,
  GetTableBucketEncryptionCommand,
  GetTableBucketLoggingCommand,
  GetTableBucketMaintenanceConfigurationCommand,
  GetTableBucketMetricsConfigurationCommand,
  GetTableBucketReplicationCommand,
  GetTableBucketStorageClassCommand,
  GetTableMaintenanceConfigurationCommand,
  GetTableStorageClassCommand,
  NotFoundException,
  type GetTableMaintenanceConfigurationCommandOutput,
} from '@aws-sdk/client-s3tables';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { compositeIdFormatMessage } from '../../composite-id.js';
import { type ResourceNotFound, RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import {
  S3_TABLES_TABLE_ID_FORMAT,
  type TablePartsResolution,
  parseTableCompositeId,
  tableIdentityFromGetTable,
  type CfnObject,
  defined,
  cfnBucketStatus,
} from './shared.js';

export async function readCurrentState(
  this: S3TablesProvider,
  physicalId: string,
  logicalId: string,
  resourceType: string
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  switch (resourceType) {
    case 'AWS::S3Tables::TableBucket':
      return this.readTableBucketCurrentState(physicalId);
    case 'AWS::S3Tables::Namespace':
      return this.readNamespaceCurrentState(physicalId);
    case 'AWS::S3Tables::Table':
      return this.readTableCurrentState(physicalId);
    default:
      this.logger.debug(
        `readCurrentState: unsupported resource type ${resourceType} for ${logicalId}`
      );
      return undefined;
  }
}

export async function readTableBucketCurrentState(
  this: S3TablesProvider,
  physicalId: string
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  let bucket;
  try {
    const resp = await this.getClient().send(
      new GetTableBucketCommand({ tableBucketARN: physicalId })
    );
    bucket = resp;
  } catch (err) {
    if (err instanceof NotFoundException) return RESOURCE_NOT_FOUND;
    throw err;
  }

  const result: Record<string, unknown> = {};
  if (bucket.name !== undefined) result['TableBucketName'] = bucket.name;
  result['Tags'] = await this.readTagsBestEffort(physicalId);
  Object.assign(result, await this.readTableBucketConfigs(physicalId));
  return result;
}

/**
 * Emit each key at its AWS default when unset, except replication and logging: they have no "off"
 * value, so emit only while configured.
 */
export async function readTableBucketConfigs(
  this: S3TablesProvider,
  tableBucketARN: string,
  strict = false
): Promise<CfnObject> {
  const client = this.getClient();
  const out: CfnObject = {};
  await this.readConfig(
    out,
    'EncryptionConfiguration',
    async () => {
      const resp = await client.send(new GetTableBucketEncryptionCommand({ tableBucketARN }));
      const e = resp.encryptionConfiguration;
      return defined({ SSEAlgorithm: e?.sseAlgorithm ?? 'AES256', KMSKeyArn: e?.kmsKeyArn });
    },
    { SSEAlgorithm: 'AES256' },
    strict
  );
  await this.readConfig(
    out,
    'StorageClassConfiguration',
    async () => {
      const resp = await client.send(new GetTableBucketStorageClassCommand({ tableBucketARN }));
      return { StorageClass: resp.storageClassConfiguration?.storageClass ?? 'STANDARD' };
    },
    { StorageClass: 'STANDARD' },
    strict
  );
  await this.readConfig(
    out,
    'MetricsConfiguration',
    async () => {
      await client.send(new GetTableBucketMetricsConfigurationCommand({ tableBucketARN }));
      return { Status: 'Enabled' };
    },
    { Status: 'Disabled' },
    strict
  );
  await this.readConfig(
    out,
    'UnreferencedFileRemoval',
    async () => {
      const resp = await client.send(
        new GetTableBucketMaintenanceConfigurationCommand({ tableBucketARN })
      );
      const value = resp.configuration?.icebergUnreferencedFileRemoval;
      const settings = value?.settings?.icebergUnreferencedFileRemoval;
      return defined({
        Status: cfnBucketStatus(value?.status) ?? 'Enabled',
        UnreferencedDays: settings?.unreferencedDays,
        NoncurrentDays: settings?.nonCurrentDays,
      });
    },
    { Status: 'Enabled' },
    strict
  );
  await this.readConfig(
    out,
    'ReplicationConfiguration',
    async () => {
      const resp = await client.send(new GetTableBucketReplicationCommand({ tableBucketARN }));
      const c = resp.configuration;
      if (c === undefined) return undefined;
      return defined({
        Role: c.role,
        Rules: (c.rules ?? []).map((rule) => ({
          Destinations: (rule.destinations ?? []).map((d) =>
            defined({
              DestinationTableBucketARN: d.destinationTableBucketARN,
              Metrics: d.metrics === undefined ? undefined : defined({ Status: d.metrics.status }),
            })
          ),
        })),
      });
    },
    'absent',
    strict
  );
  await this.readConfig(
    out,
    'LoggingConfiguration',
    async () => {
      const resp = await client.send(new GetTableBucketLoggingCommand({ tableBucketARN }));
      const l = resp.tableBucketLoggingStatus?.loggingEnabled;
      if (l === undefined) return undefined;
      const partitioned = l.targetObjectKeyFormat?.partitionedPrefix;
      return defined({
        TargetBucket: l.targetBucket,
        TargetPrefix: l.targetPrefix,
        TargetObjectKeyFormat:
          l.targetObjectKeyFormat &&
          defined({
            PartitionedPrefix:
              partitioned && defined({ PartitionDateSource: partitioned.partitionDateSource }),
          }),
      });
    },
    'absent',
    strict
  );
  return out;
}

export async function readConfig(
  this: S3TablesProvider,
  out: CfnObject,
  key: string,
  read: () => Promise<CfnObject | undefined>,
  notFound: CfnObject | 'absent',
  _strict = false
): Promise<void> {
  try {
    const value = await read();
    if (value !== undefined) out[key] = value;
  } catch (err) {
    if (err instanceof NotFoundException) {
      if (notFound !== 'absent') out[key] = notFound;
      return;
    }
    throw err;
  }
}

export async function readNamespaceCurrentState(
  this: S3TablesProvider,
  physicalId: string
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const [tableBucketARN, namespaceName] = physicalId.split('|');
  if (!tableBucketARN || !namespaceName) return undefined;

  try {
    await this.getClient().send(
      new GetNamespaceCommand({ tableBucketARN, namespace: namespaceName })
    );
  } catch (err) {
    if (err instanceof NotFoundException) return RESOURCE_NOT_FOUND;
    throw err;
  }

  // Emit `Namespace` as a string, as CDK writes it, to match the template-shaped state.
  return {
    TableBucketARN: tableBucketARN,
    Namespace: namespaceName,
  };
}

/** Accepts cdkd's composite id or a bare TableARN (imported or Cloud-Control-routed rows). */
export async function resolveTableParts(
  this: S3TablesProvider,
  physicalId: string
): Promise<TablePartsResolution> {
  const composite = parseTableCompositeId(physicalId);
  if (composite) return composite;
  const parts = physicalId.split('|');
  if (parts.length > 3) {
    const [tableBucketARN, namespace, name] = parts;
    if (tableBucketARN && namespace && name) return { tableBucketARN, namespace, name };
  }
  if (physicalId.includes('|') || !physicalId.startsWith('arn:')) return 'unparseable';

  try {
    const resp = await this.getClient().send(new GetTableCommand({ tableArn: physicalId }));
    if (!resp.tableARN) return 'unparseable';
    return tableIdentityFromGetTable(resp.tableARN, resp.namespace, resp.name) ?? 'unparseable';
  } catch (err) {
    if (err instanceof NotFoundException) return 'not-found';
    throw err;
  }
}

export async function readTableCurrentState(
  this: S3TablesProvider,
  physicalId: string
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const resolved: TablePartsResolution = await this.resolveTableParts(physicalId);
  if (resolved === 'not-found') return RESOURCE_NOT_FOUND;
  if (resolved === 'unparseable') return undefined;
  const { tableBucketARN, namespace, name } = resolved;

  let resp;
  try {
    resp = await this.getClient().send(
      new GetTableCommand({
        tableBucketARN,
        namespace,
        name,
      })
    );
  } catch (err) {
    if (err instanceof NotFoundException) return RESOURCE_NOT_FOUND;
    throw err;
  }

  // Emit both `TableName` and `Name`: state may use either spelling.
  const tableNameValue = resp.name ?? name;
  const result: Record<string, unknown> = {
    TableBucketARN: tableBucketARN,
    Namespace: namespace,
    Name: tableNameValue,
    TableName: tableNameValue,
  };
  if (resp.format !== undefined) {
    result['OpenTableFormat'] = resp.format;
    result['Format'] = resp.format;
  }
  result['Tags'] = resp.tableARN ? await this.readTagsBestEffort(resp.tableARN) : [];

  // A table keeps the storage class its bucket had at creation, so fill in no default.
  const client = this.getClient();
  const storageClass: CfnObject = {};
  const [maintenance] = await Promise.all([
    this.readTableMaintenance(physicalId, { tableBucketARN, namespace, name }),
    this.readConfig(
      storageClass,
      'StorageClassConfiguration',
      async () => {
        const resp = await client.send(
          new GetTableStorageClassCommand({ tableBucketARN, namespace, name })
        );
        const value = resp.storageClassConfiguration?.storageClass;
        return value === undefined ? undefined : { StorageClass: value };
      },
      'absent'
    ),
  ]);
  Object.assign(result, maintenance, storageClass);
  return result;
}

export function withTableStorageClassBaseline(
  resourceType: string,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  properties: Record<string, unknown> | undefined
): Record<string, unknown> {
  const key = 'StorageClassConfiguration';
  if (resourceType !== 'AWS::S3Tables::Table') return baseline;
  if (baseline[key] !== undefined && baseline[key] !== null) return baseline;
  if (aws[key] === undefined || aws[key] === null) return baseline;
  const declared = properties?.[key];
  if (!isPlainStorageClass(declared)) return baseline;
  return { ...baseline, [key]: structuredClone(declared) };
}

export function canonicalizeDriftPair(
  this: S3TablesProvider,
  resourceType: string,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  properties?: Record<string, unknown>
): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
  return Promise.resolve({
    baseline: withTableStorageClassBaseline(resourceType, baseline, aws, properties),
    aws,
  });
}

function isPlainStorageClass(value: unknown): value is { StorageClass: string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as Record<string, unknown>)['StorageClass'] === 'string'
  );
}

export async function readTableMaintenance(
  this: S3TablesProvider,
  _physicalId: string,
  table: { tableBucketARN: string; namespace: string; name: string },
  _strict = false
): Promise<CfnObject> {
  const result: CfnObject = {};
  let maintenance: GetTableMaintenanceConfigurationCommandOutput['configuration'];
  let maintenanceRead = true;
  try {
    maintenance = (await this.getClient().send(new GetTableMaintenanceConfigurationCommand(table)))
      .configuration;
  } catch (err) {
    maintenanceRead = err instanceof NotFoundException;
    if (!maintenanceRead) throw err;
  }
  if (maintenanceRead) {
    const compaction = maintenance?.icebergCompaction;
    const compactionSettings =
      compaction?.settings && 'icebergCompaction' in compaction.settings
        ? compaction.settings.icebergCompaction
        : undefined;
    result['Compaction'] = defined({
      Status: compaction?.status ?? 'enabled',
      TargetFileSizeMB: compactionSettings?.targetFileSizeMB,
    });
    const snapshots = maintenance?.icebergSnapshotManagement;
    const snapshotSettings =
      snapshots?.settings && 'icebergSnapshotManagement' in snapshots.settings
        ? snapshots.settings.icebergSnapshotManagement
        : undefined;
    result['SnapshotManagement'] = defined({
      Status: snapshots?.status ?? 'enabled',
      MinSnapshotsToKeep: snapshotSettings?.minSnapshotsToKeep,
      MaxSnapshotAgeHours: snapshotSettings?.maxSnapshotAgeHours,
    });
  }
  return result;
}

export async function readUnsettled(
  this: S3TablesProvider,
  physicalId: string,
  logicalId: string,
  resourceType: string,
  names: ReadonlySet<string>
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  let live: CfnObject;
  if (resourceType === 'AWS::S3Tables::TableBucket') {
    // Configuration Gets answer NotFound for both unset and gone bucket, so check existence first.
    try {
      await this.getClient().send(new GetTableBucketCommand({ tableBucketARN: physicalId }));
    } catch (err) {
      if (err instanceof NotFoundException) return RESOURCE_NOT_FOUND;
      throw err;
    }
    live = await this.readTableBucketConfigs(physicalId, true);
  } else if (resourceType === 'AWS::S3Tables::Table') {
    const table = await this.resolveTableParts(physicalId);
    if (table === 'not-found') return RESOURCE_NOT_FOUND;
    if (table === 'unparseable') {
      throw new ProvisioningError(
        compositeIdFormatMessage(S3_TABLES_TABLE_ID_FORMAT, logicalId, physicalId),
        resourceType,
        logicalId,
        physicalId
      );
    }
    if ((await this.lookupTableArn(table.tableBucketARN, table.namespace, table.name)) === null) {
      return RESOURCE_NOT_FOUND;
    }
    live = await this.readTableMaintenance(physicalId, table, true);
  } else {
    return undefined;
  }
  return Object.fromEntries(Object.entries(live).filter(([key]) => names.has(key)));
}

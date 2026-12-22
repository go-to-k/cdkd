import type { S3TablesProvider } from '../s3-tables-provider.js';
import {
  CreateTableBucketCommand,
  type S3TablesClient,
  DeleteTableBucketCommand,
  DeleteNamespaceCommand,
  DeleteTableCommand,
  GetTableBucketCommand,
  ListNamespacesCommand,
  ListTablesCommand,
  DeleteTableBucketMetricsConfigurationCommand,
  DeleteTableBucketReplicationCommand,
  PutTableBucketEncryptionCommand,
  PutTableBucketLoggingCommand,
  PutTableBucketMaintenanceConfigurationCommand,
  PutTableBucketMetricsConfigurationCommand,
  PutTableBucketReplicationCommand,
  PutTableBucketStorageClassCommand,
  PutTableMaintenanceConfigurationCommand,
  NotFoundException,
} from '@aws-sdk/client-s3tables';
import { isDeepStrictEqual } from 'node:util';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource } from '../../created-resource-sink.js';
import { markNotGone } from '../../not-gone.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { assertRegionMatch, holderRefusalMask, type DeleteContext } from '../../region-check.js';
import { compositeIdFormatMessage } from '../../composite-id.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import type { ResourceCreateResult, CreateContext } from '../../../types/resource.js';
import { safeMsg } from '../../../utils/display-safe.js';
import {
  S3_TABLES_TABLE_ID_FORMAT,
  type CfnObject,
  desiredObject,
  recordedObject,
  refuseNonIntegers,
  sdkEncryption,
  sdkStorageClass,
  sdkReplication,
  sdkLogging,
  refuseMalformedLogging,
  sdkUnreferencedFileRemoval,
  metricsEnabled,
  type TableMaintenanceWrite,
  TABLE_MAINTENANCE,
} from './shared.js';
import { deadlineSleep, throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';

export function createTableBucketPreflight(
  this: S3TablesProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  _context?: CreateContext
) {
  const desiredTags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);

  const tableBucketName = properties['TableBucketName'] as string | undefined;
  if (!tableBucketName) {
    throw new ProvisioningError(
      `TableBucketName is required for S3 Table Bucket ${logicalId}`,
      resourceType,
      logicalId
    );
  }

  const tags = this.tagListToSdkMap(desiredTags);

  const encryption = desiredObject(properties, 'EncryptionConfiguration', resourceType, logicalId);
  const storageClass = desiredObject(
    properties,
    'StorageClassConfiguration',
    resourceType,
    logicalId
  );
  const metrics = desiredObject(properties, 'MetricsConfiguration', resourceType, logicalId);
  const metricsOn = metricsEnabled(metrics, resourceType, logicalId);
  const unreferenced = desiredObject(
    properties,
    'UnreferencedFileRemoval',
    resourceType,
    logicalId
  );
  const replication = desiredObject(
    properties,
    'ReplicationConfiguration',
    resourceType,
    logicalId
  );
  const logging = desiredObject(properties, 'LoggingConfiguration', resourceType, logicalId);
  if (logging !== undefined) refuseMalformedLogging(logging, resourceType, logicalId);
  const unreferencedValue =
    unreferenced &&
    refuseNonIntegers(
      () => sdkUnreferencedFileRemoval(unreferenced),
      'UnreferencedFileRemoval',
      resourceType,
      logicalId
    );
  return {
    tableBucketName,
    tags,
    encryption,
    storageClass,
    metricsOn,
    replication,
    logging,
    unreferencedValue,
  };
}

export async function createTableBucket(
  this: S3TablesProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating S3 Table Bucket ${logicalId}`);
  const {
    tableBucketName,
    tags,
    encryption,
    storageClass,
    metricsOn,
    replication,
    logging,
    unreferencedValue,
  } = createTableBucketPreflight.call(this, logicalId, resourceType, properties, context);

  let createdArn: string | undefined;
  try {
    const result = await this.getCreateClient().send(
      new CreateTableBucketCommand({
        name: tableBucketName,
        ...(encryption !== undefined && { encryptionConfiguration: sdkEncryption(encryption) }),
        ...(storageClass !== undefined && {
          storageClassConfiguration: sdkStorageClass(storageClass),
        }),
        ...(tags !== undefined && { tags }),
      })
    );

    const tableBucketARN = result.arn!;
    createdArn = tableBucketARN;
    reportCreatedResource(logicalId, resourceType, tableBucketARN);

    if (metricsOn) {
      await this.getClient().send(
        new PutTableBucketMetricsConfigurationCommand({ tableBucketARN })
      );
    }
    if (unreferencedValue !== undefined) {
      await this.getClient().send(
        new PutTableBucketMaintenanceConfigurationCommand({
          tableBucketARN,
          type: 'icebergUnreferencedFileRemoval',
          value: unreferencedValue,
        })
      );
    }
    if (replication !== undefined) {
      await this.getClient().send(
        new PutTableBucketReplicationCommand({
          tableBucketARN,
          configuration: sdkReplication(replication),
        })
      );
    }
    if (logging !== undefined) {
      await this.getClient().send(
        new PutTableBucketLoggingCommand({
          tableBucketARN,
          tableBucketLoggingStatus: sdkLogging(logging),
        })
      );
    }

    this.logger.debug(`Successfully created S3 Table Bucket ${logicalId}: ${tableBucketARN}`);

    return {
      physicalId: tableBucketARN,
      attributes: {
        TableBucketARN: tableBucketARN,
      },
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapCaughtError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create S3 Table Bucket ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
    if (createdArn !== undefined) {
      markCreatedBeforeFailure(thrown, logicalId, resourceType, createdArn);
    }
    throw thrown;
  }
}

/**
 * Removal resets only keys with no declarable "off"; others keep the AWS value. Call
 * `markUnsettled` before each write.
 */
export async function applyTableBucketConfigUpdate(
  this: S3TablesProvider,
  logicalId: string,
  tableBucketARN: string,
  resourceType: string,
  properties: CfnObject,
  previousProperties: CfnObject,
  markUnsettled: (key: string) => void
): Promise<void> {
  const changed = (key: string): [CfnObject | undefined, boolean] => {
    const next = desiredObject(properties, key, resourceType, logicalId, tableBucketARN);
    return [next, !isDeepStrictEqual(next, recordedObject(previousProperties, key))];
  };
  const client = this.getClient();

  const [encryption, encryptionChanged] = changed('EncryptionConfiguration');
  if (encryptionChanged) {
    if (encryption !== undefined) {
      markUnsettled('EncryptionConfiguration');
      await client.send(
        new PutTableBucketEncryptionCommand({
          tableBucketARN,
          encryptionConfiguration: sdkEncryption(encryption),
        })
      );
    } else {
      this.warnRemovalKept(logicalId, 'EncryptionConfiguration');
    }
  }

  const [storageClass, storageClassChanged] = changed('StorageClassConfiguration');
  if (storageClassChanged) {
    if (storageClass !== undefined) {
      markUnsettled('StorageClassConfiguration');
      await client.send(
        new PutTableBucketStorageClassCommand({
          tableBucketARN,
          storageClassConfiguration: sdkStorageClass(storageClass),
        })
      );
    } else {
      this.warnRemovalKept(logicalId, 'StorageClassConfiguration');
    }
  }

  const metricsOn = metricsEnabled(
    desiredObject(properties, 'MetricsConfiguration', resourceType, logicalId, tableBucketARN),
    resourceType,
    logicalId
  );
  const metricsWasOn =
    recordedObject(previousProperties, 'MetricsConfiguration')?.['Status'] === 'Enabled';
  if (metricsOn && !metricsWasOn) {
    markUnsettled('MetricsConfiguration');
    await client.send(new PutTableBucketMetricsConfigurationCommand({ tableBucketARN }));
  } else if (!metricsOn && metricsWasOn) {
    markUnsettled('MetricsConfiguration');
    await this.deleteBucketConfig(
      tableBucketARN,
      new DeleteTableBucketMetricsConfigurationCommand({ tableBucketARN })
    );
  }

  const [unreferenced, unreferencedChanged] = changed('UnreferencedFileRemoval');
  if (unreferencedChanged) {
    if (unreferenced !== undefined) {
      markUnsettled('UnreferencedFileRemoval');
      await client.send(
        new PutTableBucketMaintenanceConfigurationCommand({
          tableBucketARN,
          type: 'icebergUnreferencedFileRemoval',
          value: sdkUnreferencedFileRemoval(unreferenced),
        })
      );
    } else {
      this.warnRemovalKept(logicalId, 'UnreferencedFileRemoval');
    }
  }

  const [replication, replicationChanged] = changed('ReplicationConfiguration');
  if (replicationChanged) {
    if (replication !== undefined) {
      markUnsettled('ReplicationConfiguration');
      await client.send(
        new PutTableBucketReplicationCommand({
          tableBucketARN,
          configuration: sdkReplication(replication),
        })
      );
    } else {
      markUnsettled('ReplicationConfiguration');
      await this.deleteBucketConfig(
        tableBucketARN,
        new DeleteTableBucketReplicationCommand({ tableBucketARN })
      );
    }
  }

  const [logging, loggingChanged] = changed('LoggingConfiguration');
  if (loggingChanged) {
    markUnsettled('LoggingConfiguration');
    await client.send(
      new PutTableBucketLoggingCommand({
        tableBucketARN,
        tableBucketLoggingStatus: logging !== undefined ? sdkLogging(logging) : {},
      })
    );
  }
}

export async function applyTableMaintenanceUpdate(
  this: S3TablesProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: CfnObject,
  previousProperties: CfnObject,
  markUnsettled: (key: string) => void
): Promise<void> {
  const writes: (TableMaintenanceWrite & { key: string })[] = [];
  for (const [key, type, toSdk] of TABLE_MAINTENANCE) {
    const next = desiredObject(properties, key, resourceType, logicalId, physicalId);
    if (isDeepStrictEqual(next, recordedObject(previousProperties, key))) continue;
    if (next === undefined) this.warnRemovalKept(logicalId, key);
    else writes.push({ key, type, value: toSdk(next) });
  }
  if (writes.length === 0) return;
  const table = await this.resolveTableParts(physicalId);
  if (table === 'not-found' || table === 'unparseable') {
    throw new ProvisioningError(
      table === 'not-found'
        ? safeMsg`S3 Tables Table '${physicalId}' no longer exists (state is out of sync); ` +
            `refusing to record a maintenance configuration that was not applied`
        : compositeIdFormatMessage(S3_TABLES_TABLE_ID_FORMAT, logicalId, physicalId),
      resourceType,
      logicalId,
      physicalId
    );
  }
  for (const { key, type, value } of writes) {
    markUnsettled(key);
    throwIfDeadlineExpired();
    await this.getClient().send(
      new PutTableMaintenanceConfigurationCommand({ ...table, type, value })
    );
  }
}

export function warnRemovalKept(this: S3TablesProvider, logicalId: string, key: string): void {
  this.logger.warn(
    safeMsg`${logicalId}: ${key} was removed from the template; cdkd leaves its current AWS value in ` +
      `place. Declare the value you want (e.g. its default) to change it.`
  );
}

/**
 * NotFound means unset or bucket gone: accept it only after GetTableBucket shows the bucket
 * exists.
 */
export async function deleteBucketConfig(
  this: S3TablesProvider,
  tableBucketARN: string,
  command: DeleteTableBucketMetricsConfigurationCommand | DeleteTableBucketReplicationCommand
): Promise<void> {
  try {
    await this.getClient().send(command as DeleteTableBucketReplicationCommand);
  } catch (error) {
    if (!(error instanceof NotFoundException)) throw error;
    await this.getClient().send(new GetTableBucketCommand({ tableBucketARN }));
  }
}

export async function deleteTableBucket(
  this: S3TablesProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting S3 Table Bucket ${logicalId}: ${physicalId}`);

  // CloudFormation parity: never empty a bucket unless `forceDataDelete`; its contents were
  // created outside the stack.
  const allowEmpty = context?.forceDataDelete === true;

  if (allowEmpty) {
    try {
      await this.emptyTableBucket(physicalId);
    } catch (error) {
      return failTableBucketDelete.call(this, logicalId, physicalId, resourceType, error, context);
    }
  }
  for (let attempt = 1; ; attempt++) {
    throwIfDeadlineExpired();
    try {
      await this.getClient().send(
        new DeleteTableBucketCommand({
          tableBucketARN: physicalId,
        })
      );
      this.logger.debug(`Successfully deleted S3 Table Bucket ${logicalId}`);
      return;
    } catch (error) {
      if (error instanceof NotFoundException || allowEmpty || attempt > 1) {
        return failTableBucketDelete.call(
          this,
          logicalId,
          physicalId,
          resourceType,
          error,
          context
        );
      }
      const held = await settledTableBucketContents.call(this, physicalId).catch((listError) => {
        this.logger.debug(
          safeMsg`Could not list S3 Table Bucket ${logicalId} after its delete failed: ${listError instanceof Error ? listError.name : typeof listError}`
        );
        return undefined;
      });
      if (held === 'empty') continue;
      if (held !== undefined) {
        const mask = holderRefusalMask(context, context?.maskSecrets ?? ((text: string) => text));
        throw markNonRetryable(
          new ProvisioningError(
            mask(
              `Failed to delete S3 Table Bucket ${logicalId}: table bucket ${physicalId} is not ` +
                `empty: it holds ${describeTableBucketContents(held)}. This operation did not ` +
                `delete them: they were created outside the stack, or retained by a ` +
                `DeletionPolicy. Matching CloudFormation, cdkd does not delete them. Delete them ` +
                `first (aws s3tables delete-table, then aws s3tables delete-namespace) and retry ` +
                `the operation; a replacement deletes them only under --force-stateful-recreation.`
            ),
            resourceType,
            logicalId,
            physicalId,
            error instanceof Error ? error : undefined
          )
        );
      }
      return failTableBucketDelete.call(this, logicalId, physicalId, resourceType, error, context);
    }
  }
}

async function failTableBucketDelete(
  this: S3TablesProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  error: unknown,
  context?: DeleteContext
): Promise<void> {
  if (error instanceof NotFoundException) {
    const clientRegion = await this.getClient().config.region();
    assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
    this.logger.debug(`S3 Table Bucket ${physicalId} does not exist, skipping deletion`);
    return;
  }
  const cause = error instanceof Error ? error : undefined;
  const thrown = this.wrapCaughtError(
    context?.maskSecrets,
    error,
    (text) =>
      new ProvisioningError(
        `Failed to delete S3 Table Bucket ${logicalId}: ${text}`,
        resourceType,
        logicalId,
        physicalId,
        cause
      )
  );
  // Delete classifiers read `NotFound` text as "already deleted"; only the typed not-found above
  // means gone.
  throw error instanceof Error && error.name.includes('NotFound') ? markNotGone(thrown) : thrown;
}

const HELD_NAME_LIMIT = 5;

interface TableBucketContents {
  namespaces: string[];
  tables: string[];
  truncated: boolean;
}

/**
 * DeleteTable/DeleteNamespace return before listings update, so refuse only once the listing stays
 * unchanged for the stable window or the poll cap is reached.
 */
const HELD_POLL_MS = 2000;
const HELD_STABLE_POLLS = 5;
const HELD_MAX_POLLS = 30;

async function listTableBucketContents(
  this: S3TablesProvider,
  tableBucketARN: string
): Promise<TableBucketContents> {
  const namespaces = await this.getClient().send(new ListNamespacesCommand({ tableBucketARN }));
  const namespaceNames = (namespaces.namespaces ?? [])
    .map((ns) => ns.namespace?.[0])
    .filter((name): name is string => !!name);
  const tables = await this.getClient().send(new ListTablesCommand({ tableBucketARN }));
  const tableNames = (tables.tables ?? [])
    .filter((table) => !!table.name)
    .map((table) => `${table.namespace?.[0] ?? '?'}.${table.name}`);
  return {
    namespaces: namespaceNames.slice(0, HELD_NAME_LIMIT),
    tables: tableNames.slice(0, HELD_NAME_LIMIT),
    truncated:
      namespaceNames.length > HELD_NAME_LIMIT ||
      tableNames.length > HELD_NAME_LIMIT ||
      !!namespaces.continuationToken ||
      !!tables.continuationToken,
  };
}

async function settledTableBucketContents(
  this: S3TablesProvider,
  tableBucketARN: string
): Promise<TableBucketContents | 'empty'> {
  const isEmpty = (held: TableBucketContents) =>
    held.namespaces.length === 0 && held.tables.length === 0;
  const key = (held: TableBucketContents) =>
    JSON.stringify([held.namespaces, held.tables, held.truncated]);
  let held = await listTableBucketContents.call(this, tableBucketARN);
  if (isEmpty(held)) return 'empty';
  let unchanged = 0;
  for (let poll = 0; poll < HELD_MAX_POLLS && unchanged < HELD_STABLE_POLLS; poll++) {
    await deadlineSleep(HELD_POLL_MS);
    const next = await listTableBucketContents.call(this, tableBucketARN);
    if (isEmpty(next)) return 'empty';
    unchanged = key(next) === key(held) ? unchanged + 1 : 0;
    held = next;
  }
  return held;
}

function describeTableBucketContents(held: TableBucketContents): string {
  const parts: string[] = [];
  if (held.tables.length > 0) parts.push(`table(s) ${held.tables.join(', ')}`);
  if (held.namespaces.length > 0) parts.push(`namespace(s) ${held.namespaces.join(', ')}`);
  return `${parts.join('; ')}${held.truncated ? ', and more' : ''}`;
}

export async function emptyTableBucket(
  this: { getClient(): S3TablesClient; readonly logger: { debug(message: string): void } },
  tableBucketARN: string
): Promise<void> {
  this.logger.debug(`Emptying table bucket ${tableBucketARN}`);

  let namespaceContinuationToken: string | undefined;
  do {
    throwIfDeadlineExpired();
    const namespacesResult = await this.getClient().send(
      new ListNamespacesCommand({
        tableBucketARN,
        continuationToken: namespaceContinuationToken,
      })
    );

    for (const ns of namespacesResult.namespaces ?? []) {
      throwIfDeadlineExpired();
      const namespaceName = ns.namespace?.[0];
      if (!namespaceName) continue;

      let tableContinuationToken: string | undefined;
      do {
        const tablesResult = await this.getClient().send(
          new ListTablesCommand({
            tableBucketARN,
            namespace: namespaceName,
            continuationToken: tableContinuationToken,
          })
        );

        for (const table of tablesResult.tables ?? []) {
          throwIfDeadlineExpired();
          if (!table.name) continue;
          this.logger.debug(
            `Deleting table ${namespaceName}/${table.name} from bucket ${tableBucketARN}`
          );
          try {
            await this.getClient().send(
              new DeleteTableCommand({
                tableBucketARN,
                namespace: namespaceName,
                name: table.name,
              })
            );
          } catch (error) {
            if (!(error instanceof NotFoundException)) {
              throw error;
            }
          }
        }

        tableContinuationToken = tablesResult.continuationToken;
      } while (tableContinuationToken);

      this.logger.debug(`Deleting namespace ${namespaceName} from bucket ${tableBucketARN}`);
      try {
        throwIfDeadlineExpired();
        await this.getClient().send(
          new DeleteNamespaceCommand({
            tableBucketARN,
            namespace: namespaceName,
          })
        );
      } catch (error) {
        if (!(error instanceof NotFoundException)) {
          throw error;
        }
      }
    }

    namespaceContinuationToken = namespacesResult.continuationToken;
  } while (namespaceContinuationToken);
}

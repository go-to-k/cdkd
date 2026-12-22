import { confirmRecordedIdentity } from '../../recorded-identity-read.js';
import { RecordedIdentityError } from '../../recorded-identity.js';
import type { S3TablesProvider } from '../s3-tables-provider.js';
import { halfTimeoutWaitCapMs } from '../../resource-timeout-registry.js';
import { definedAttributes } from '../../attribute-map.js';
import {
  CreateTableCommand,
  DeleteTableCommand,
  GetTableCommand,
  RenameTableCommand,
  PutTableMaintenanceConfigurationCommand,
  ListTablesCommand,
  NotFoundException,
} from '@aws-sdk/client-s3tables';
import { waitForGoneAfterDelete } from '../../delete-gone-wait.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource } from '../../created-resource-sink.js';
import { markNotGone } from '../../not-gone.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { compositeIdFormatMessage, packCompositeId } from '../../composite-id.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import type { ResourceCreateResult, CreateContext } from '../../../types/resource.js';
import { safeMsg } from '../../../utils/display-safe.js';
import {
  S3_TABLES_TABLE_ID_FORMAT,
  type TablePartsResolution,
  desiredObject,
  refuseNonIntegers,
  sdkStorageClass,
  sdkIcebergMetadata,
  type TableMaintenanceWrite,
  TABLE_MAINTENANCE,
} from './shared.js';
import { throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';

export function createTablePreflight(
  this: S3TablesProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
) {
  const desiredTags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);

  const tableBucketARN = properties['TableBucketARN'] as string | undefined;
  if (!tableBucketARN) {
    throw new ProvisioningError(
      `TableBucketARN is required for S3 Tables Table ${logicalId}`,
      resourceType,
      logicalId
    );
  }

  const namespace = properties['Namespace'] as string | undefined;
  if (!namespace) {
    throw new ProvisioningError(
      `Namespace is required for S3 Tables Table ${logicalId}`,
      resourceType,
      logicalId
    );
  }

  const name =
    (properties['TableName'] as string | undefined) ?? (properties['Name'] as string | undefined);
  if (!name) {
    throw new ProvisioningError(
      `TableName is required for S3 Tables Table ${logicalId}`,
      resourceType,
      logicalId
    );
  }

  const format =
    (properties['OpenTableFormat'] as string | undefined) ??
    (properties['Format'] as string | undefined);
  if (!format) {
    throw new ProvisioningError(
      `OpenTableFormat is required for S3 Tables Table ${logicalId}`,
      resourceType,
      logicalId
    );
  }

  const tags = this.tagListToSdkMap(desiredTags);

  const icebergCfn = desiredObject(properties, 'IcebergMetadata', resourceType, logicalId);
  const iceberg =
    icebergCfn &&
    refuseNonIntegers(
      () => sdkIcebergMetadata(icebergCfn),
      'IcebergMetadata',
      resourceType,
      logicalId
    );
  const storageClass = desiredObject(
    properties,
    'StorageClassConfiguration',
    resourceType,
    logicalId
  );
  const maintenance: TableMaintenanceWrite[] = [];
  for (const [key, type, toSdk] of TABLE_MAINTENANCE) {
    const value = desiredObject(properties, key, resourceType, logicalId);
    if (value !== undefined) {
      maintenance.push({
        type,
        value: refuseNonIntegers(() => toSdk(value), key, resourceType, logicalId),
      });
    }
  }

  const physicalId = packCompositeId(
    resourceType,
    logicalId,
    [
      { name: 'tableBucketARN', value: tableBucketARN },
      { name: 'namespace', value: namespace },
      { name: 'name', value: name },
    ],
    {
      maskSecrets: context?.maskSecrets,
      ...(context?.replayingState === true && {
        onRefusal: (message: string) => this.logger.warn(message),
      }),
    }
  );

  return {
    tableBucketARN,
    namespace,
    name,
    format,
    tags,
    iceberg,
    storageClass,
    maintenance,
    physicalId,
  };
}

export async function createTable(
  this: S3TablesProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating S3 Tables Table ${logicalId}`);
  const {
    tableBucketARN,
    namespace,
    name,
    format,
    tags,
    iceberg,
    storageClass,
    maintenance,
    physicalId,
  } = createTablePreflight.call(this, logicalId, resourceType, properties, context);

  let tableCreated = false;
  try {
    const response = await this.getCreateClient().send(
      new CreateTableCommand({
        tableBucketARN,
        namespace,
        name,
        format: format as 'ICEBERG',
        ...(iceberg !== undefined && { metadata: { iceberg } }),
        ...(storageClass !== undefined && {
          storageClassConfiguration: sdkStorageClass(storageClass),
        }),
        ...(tags !== undefined && { tags }),
      })
    );
    tableCreated = true;
    reportCreatedResource(logicalId, resourceType, physicalId);

    // CreateTable has no maintenance member, so maintenance needs its own calls after the create.
    for (const write of maintenance) {
      throwIfDeadlineExpired();
      await this.getClient().send(
        new PutTableMaintenanceConfigurationCommand({ tableBucketARN, namespace, name, ...write })
      );
    }

    if (!response.tableARN) {
      throw new ProvisioningError(
        `CreateTable did not return a tableARN for ${logicalId} (${physicalId}) — refusing to record an empty TableARN attribute`,
        resourceType,
        logicalId,
        physicalId
      );
    }
    const tableARN = response.tableARN;

    this.logger.debug(`Successfully created S3 Tables Table ${logicalId}: ${physicalId}`);

    let described:
      | { warehouseLocation?: string | undefined; versionToken?: string | undefined }
      | undefined;
    try {
      described = await this.getClient().send(new GetTableCommand({ tableArn: tableARN }));
    } catch (readError) {
      described = undefined;
      const errorClass = (readError as { name?: string } | undefined)?.name ?? 'Error';
      this.logger.debug(
        safeMsg`GetTable after creating S3 Tables Table ${logicalId} failed (${errorClass}); WarehouseLocation is left to a later re-read`
      );
    }
    return {
      physicalId,
      attributes: definedAttributes({
        TableARN: tableARN,
        WarehouseLocation: described?.warehouseLocation,
        VersionToken: described?.versionToken ?? response.versionToken,
      }),
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapCaughtError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create S3 Tables Table ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
    if (tableCreated) markCreatedBeforeFailure(thrown, logicalId, resourceType, physicalId);
    throw thrown;
  }
}

export async function deleteTable(
  this: S3TablesProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting S3 Tables Table ${logicalId}: ${physicalId}`);

  let resolved: TablePartsResolution;
  try {
    resolved = await this.resolveTableParts(physicalId);
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to resolve S3 Tables Table ${logicalId} (${physicalId}): ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
  if (resolved === 'not-found') {
    const clientRegion = await this.getClient().config.region();
    assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
    this.logger.debug(`S3 Tables Table ${physicalId} does not exist, skipping deletion`);
    return;
  }
  if (resolved === 'unparseable') {
    throw new ProvisioningError(
      compositeIdFormatMessage(S3_TABLES_TABLE_ID_FORMAT, logicalId, physicalId),
      resourceType,
      logicalId,
      physicalId
    );
  }

  const { tableBucketARN, namespace, name } = resolved;

  try {
    // A bare ARN id names this very table already.
    if (physicalId.includes('|')) {
      await confirmRecordedIdentity({
        label: 'S3 Tables table',
        permission: 's3tables:GetTable',
        resourceType,
        logicalId,
        physicalId,
        context,
        read: () => this.getClient().send(new GetTableCommand({ tableBucketARN, namespace, name })),
        identityOf: (live) => live.tableARN,
      });
    }
    await this.getClient().send(
      new DeleteTableCommand({
        tableBucketARN,
        namespace,
        name,
      })
    );
  } catch (error) {
    if (error instanceof RecordedIdentityError) throw error;
    if (error instanceof NotFoundException) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`S3 Tables Table ${physicalId} does not exist, skipping deletion`);
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapCaughtError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete S3 Tables Table ${logicalId}: ${text}`,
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
  // Wait until ListTables drops the table: the bucket delete that follows refuses a bucket still
  // listing one.
  await waitForGoneAfterDelete({
    what: safeMsg`S3 Tables Table ${physicalId}`,
    resourceType,
    describe: () => tableStillListed.call(this, tableBucketARN, namespace, name),
    consequence:
      "Its table bucket's delete may be refused as not empty while the table is still listed; run the destroy again once it is gone.",
    logger: this.logger,
    pollIntervalMs: S3_TABLES_CHILD_GONE_POLL_MS,
    maxWaitMs: halfTimeoutWaitCapMs(resourceType, S3_TABLES_CHILD_GONE_MAX_WAIT_MS),
  });
  this.logger.debug(`Successfully deleted S3 Tables Table ${logicalId}`);
}

export const S3_TABLES_CHILD_GONE_POLL_MS = 2000;
export const S3_TABLES_CHILD_GONE_MAX_WAIT_MS = 120_000;

async function tableStillListed(
  this: S3TablesProvider,
  tableBucketARN: string,
  namespace: string,
  name: string
): Promise<string | undefined> {
  let continuationToken: string | undefined;
  try {
    do {
      const page = await this.getClient().send(
        new ListTablesCommand({ tableBucketARN, namespace, prefix: name, continuationToken })
      );
      if ((page.tables ?? []).some((table) => table.name === name)) return 'listed';
      continuationToken = page.continuationToken;
    } while (continuationToken);
  } catch (error) {
    if (error instanceof NotFoundException) return undefined;
    throw error;
  }
  return undefined;
}

/**
 * Compare with the physical id, not previous properties: a record may carry a new name whose
 * rename was silently dropped.
 */
export async function planTableRename(
  this: S3TablesProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  mask: ((text: string) => string) | undefined
): Promise<
  | {
      command: RenameTableCommand;
      physicalId: string;
      target: { tableBucketARN: string; namespace: string; name: string };
    }
  | undefined
> {
  const desiredString = (key: string, value: unknown): string | undefined => {
    if (value === undefined) return undefined;
    if (typeof value === 'string' && value.length > 0) return value;
    throw new ProvisioningError(
      safeMsg`${key} for S3 Tables Table ${logicalId} must be a non-empty string; refusing the update`,
      resourceType,
      logicalId,
      physicalId
    );
  };
  const desiredNamespace = desiredString('Namespace', properties['Namespace']);
  const desiredName = desiredString('TableName', properties['TableName'] ?? properties['Name']);
  if (desiredNamespace === undefined && desiredName === undefined) return undefined;

  const current = await this.resolveTableParts(physicalId);
  if (current === 'not-found' || current === 'unparseable') {
    throw new ProvisioningError(
      current === 'not-found'
        ? safeMsg`S3 Tables Table '${physicalId}' no longer exists (state is out of sync); ` +
            `refusing to record a rename that did not happen`
        : compositeIdFormatMessage(S3_TABLES_TABLE_ID_FORMAT, logicalId, physicalId),
      resourceType,
      logicalId,
      physicalId
    );
  }
  const newNamespace = desiredNamespace ?? current.namespace;
  const newName = desiredName ?? current.name;
  if (newNamespace === current.namespace && newName === current.name) return undefined;

  const newPhysicalId = physicalId.includes('|')
    ? packCompositeId(
        resourceType,
        logicalId,
        [
          { name: 'tableBucketARN', value: current.tableBucketARN },
          { name: 'namespace', value: newNamespace },
          { name: 'name', value: newName },
        ],
        { maskSecrets: mask }
      )
    : physicalId;
  return {
    physicalId: newPhysicalId,
    target: { tableBucketARN: current.tableBucketARN, namespace: newNamespace, name: newName },
    command: new RenameTableCommand({
      tableBucketARN: current.tableBucketARN,
      namespace: current.namespace,
      name: current.name,
      ...(newNamespace !== current.namespace && { newNamespaceName: newNamespace }),
      ...(newName !== current.name && { newName }),
    }),
  };
}

/**
 * Treat NotFound as already renamed only if the table at the target name has the recorded
 * `TableARN`.
 */
export async function renameAlreadyApplied(
  this: S3TablesProvider,
  target: { tableBucketARN: string; namespace: string; name: string },
  recordedAttributes: Readonly<Record<string, unknown>> | undefined
): Promise<boolean> {
  const recordedArn = recordedAttributes?.['TableARN'];
  if (typeof recordedArn !== 'string' || recordedArn.length === 0) return false;
  try {
    const liveArn = await this.lookupTableArn(target.tableBucketARN, target.namespace, target.name);
    return liveArn === recordedArn;
  } catch (lookupError) {
    this.logger.debug(
      safeMsg`Could not check whether the rename of ${target.name} was already applied: ${describeAwsFailure(lookupError).summary}`
    );
    return false;
  }
}

export async function lookupTableArn(
  this: S3TablesProvider,
  tableBucketARN: string,
  namespace: string,
  name: string
): Promise<string | null> {
  try {
    const resp = await this.getClient().send(
      new GetTableCommand({ tableBucketARN, namespace, name })
    );
    return resp.tableARN ?? null;
  } catch (err) {
    if (err instanceof NotFoundException) return null;
    throw err;
  }
}

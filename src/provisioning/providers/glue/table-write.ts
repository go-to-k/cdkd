import {
  CreateTableCommand,
  UpdateTableCommand,
  DeleteTableCommand,
  EntityNotFoundException,
  ConcurrentModificationException,
  type TableInput,
  type OpenTableFormatInput,
  type StorageDescriptor,
  type ViewUpdateAction,
} from '@aws-sdk/client-glue';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { compositeIdSkipResult } from '../../composite-id.js';
import { createMaskedLogSinks, type MaskedLogSinks } from '../../masked-retry-logger.js';
import type {
  CreateContext,
  ResourceCreateResult,
  ResourceDeleteResult,
  ResourceUpdateResult,
  UpdateContext,
} from '../../../types/resource.js';
import { markNotGone } from '../../not-gone.js';
import {
  redactedDeleteAddressFields,
  redactedDeleteAddressSkip,
} from '../../redacted-delete-address.js';
import type { GlueProvider } from '../glue-provider.js';
import {
  glueOperationSinks,
  secretNamePairs,
  describeUnresolvedName,
  previousNamePairs,
  refuseNestedRename,
  refuseCatalogMove,
  updateCatalogId,
} from './names.js';
import {
  asRecord,
  enforceIcebergTableInputAbsent,
  findIcebergTableInputKey,
  icebergTableInputRefusalMessage,
  withoutFinalPeriod,
} from './shared.js';
import {
  decodeTableId,
  tableIdDecodeFailure,
  deleteCatalogId,
  describeCatalog,
  logCatalogScopedDeleteSkip,
} from './ids-catalog.js';
import { parameterKeySet } from './job.js';
import { isValidatedViewWithoutSpark, viewRevertPlan } from './view-definition.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { generatedNameFor } from '../../resource-name.js';

function createTableSinks(
  provider: GlueProvider,
  properties: Record<string, unknown>,
  context?: CreateContext
): MaskedLogSinks {
  return glueOperationSinks(
    provider.logger,
    context?.maskSecrets,
    secretNamePairs([
      properties['DatabaseName'],
      asRecord(properties['TableInput'])?.['Name'],
      properties['Name'],
      properties['CatalogId'],
    ])
  );
}

export function createTablePreflight(
  this: GlueProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
) {
  const log = createTableSinks(this, properties, context);
  const databaseName = properties['DatabaseName'] as string | undefined;
  if (!databaseName) {
    throw new ProvisioningError(
      `DatabaseName is required for Glue Table ${logicalId}`,
      resourceType,
      logicalId
    );
  }

  const tableInput = properties['TableInput'] as Record<string, unknown> | undefined;
  if (!tableInput) {
    throw new ProvisioningError(
      `TableInput is required for Glue Table ${logicalId}`,
      resourceType,
      logicalId
    );
  }

  const tableName =
    (tableInput['Name'] as string | undefined) ??
    (properties['Name'] as string | undefined) ??
    generatedNameFor('AWS::Glue::Table', logicalId);
  if (!tableName) {
    throw new ProvisioningError(
      `TableInput.Name must not be empty for Glue Table ${logicalId}; omit it to have cdkd generate a name`,
      resourceType,
      logicalId
    );
  }

  const catalogId = properties['CatalogId'] as string | undefined;

  enforceIcebergTableInputAbsent(logicalId, resourceType, properties, {
    warn: log.warn,
    replayingState: context?.replayingState === true,
  });

  // Top-level sibling of TableInput. A state replay forwards IcebergTableInput verbatim on
  // purpose, to restore the old table.
  const openTableFormatInput = properties['OpenTableFormatInput'] as
    | Record<string, unknown>
    | undefined;

  // Names may contain `|`, so never split or reject on it; non-string names would record an id no
  // reader can place.
  for (const [field, value] of [
    ['DatabaseName', databaseName],
    ['TableInput.Name', tableName],
  ] as const) {
    if (typeof value !== 'string') {
      throw new ProvisioningError(
        `Glue Table ${logicalId}: ${field} must be a string, got ` +
          `${describeUnresolvedName(value, log.mask)}. Set it to the ${field === 'DatabaseName' ? 'database' : 'table'} name.`,
        resourceType,
        logicalId
      );
    }
  }
  const physicalId = `${databaseName}|${tableName}`;
  return {
    databaseName,
    tableInput,
    tableName,
    catalogId,
    openTableFormatInput,
    physicalId,
  };
}

export async function createTable(
  this: GlueProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  const log = createTableSinks(this, properties, context);
  const { value: v } = log;
  log.debug(`Creating Glue Table ${logicalId}`);

  const { databaseName, tableInput, tableName, catalogId, openTableFormatInput, physicalId } =
    createTablePreflight.call(this, logicalId, resourceType, properties, context);

  try {
    await this.getCreateClient().send(
      new CreateTableCommand({
        CatalogId: catalogId,
        DatabaseName: databaseName,
        TableInput: this.buildTableInput(tableInput, tableName),
        ...(openTableFormatInput !== undefined && {
          OpenTableFormatInput: openTableFormatInput as OpenTableFormatInput,
        }),
      })
    );

    log.debug(`Successfully created Glue Table ${logicalId}: ${v(databaseName)}|${v(tableName)}`);

    return {
      physicalId,
      attributes: {},
    };
  } catch (error) {
    // AlreadyExistsException must be relayed like any failure so the engine's collision classifier
    // sees it.
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create Glue Table ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
  }
}

export async function updateTable(
  this: GlueProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  const decoded = decodeTableId(physicalId, previousProperties, properties);
  const log = glueOperationSinks(
    this.logger,
    context?.maskSecrets,
    decoded
      ? [
          ...previousNamePairs(decoded.databaseName, [previousProperties?.['DatabaseName']]),
          ...previousNamePairs(decoded.tableName, [
            asRecord(previousProperties?.['TableInput'])?.['Name'],
            previousProperties?.['Name'],
          ]),
        ]
      : previousNamePairs(physicalId, [
          previousProperties?.['DatabaseName'],
          asRecord(previousProperties?.['TableInput'])?.['Name'],
          previousProperties?.['Name'],
        ])
  );
  const { value: v } = log;
  // Mask each half raw: only that catches a secret shorter than the masker's substring floor.
  const shownId = decoded ? `${v(decoded.databaseName)}|${v(decoded.tableName)}` : v(physicalId);
  log.debug(`Updating Glue Table ${logicalId}: ${shownId}`);

  if (!decoded) {
    throw new ProvisioningError(
      tableIdDecodeFailure(logicalId, physicalId, [previousProperties, properties], {
        mask: log.mask,
      }),
      resourceType,
      logicalId,
      physicalId
    );
  }
  const { databaseName, tableName } = decoded;

  const tableInput = properties['TableInput'] as Record<string, unknown> | undefined;
  if (!tableInput) {
    throw new ProvisioningError(
      `TableInput is required for Glue Table update ${logicalId}`,
      resourceType,
      logicalId,
      physicalId
    );
  }

  // Must run before the pre-read, or the recorded table's VersionId rides an UpdateTable aimed at
  // another table.
  refuseNestedRename({
    resourceType,
    logicalId,
    field: 'TableInput.Name',
    noun: 'table',
    recordedName: tableName,
    desiredName: tableInput['Name'],
    foldCase: true,
    consequence: (desired) =>
      `UpdateTable addresses the table by TableInput.Name, so it would write to the table ` +
      `named '${desired}' in database '${v(databaseName)}' (possibly one cdkd ` +
      `does not manage) while the state record kept '${v(tableName)}'`,
    stateful: true,
    mask: log.mask,
  });
  await refuseCatalogMove({
    resourceType,
    logicalId,
    noun: 'table',
    entityName: `${v(databaseName)}.${v(tableName)}`,
    recorded: previousProperties?.['CatalogId'],
    desired: properties['CatalogId'],
    stateful: true,
    callerAccountId: this.callerAccountId,
    warn: log.warn,
    debug: log.debug,
    mask: log.mask,
  });

  const catalogId = updateCatalogId(properties['CatalogId']);

  // Only warn on update: state can carry this key, so refusing would block updates and rollbacks.
  // It is never sent here.
  const updateIcebergKey = findIcebergTableInputKey(properties);
  if (updateIcebergKey !== undefined) {
    log.warn(icebergTableInputRefusalMessage(logicalId, updateIcebergKey, 'update'));
  }

  // Keep the view refusal and the live read outside the try: its catch would re-label their typed
  // ProvisioningError. Build and merge stay inside.
  const viewPlan =
    context?.desiredFromAwsReadback === true
      ? viewRevertPlan(tableInput, previousProperties?.['TableInput'])
      : undefined;
  if (viewPlan?.kind === 'refuse') {
    throw markNonRetryable(
      new ProvisioningError(
        `Glue Table ${logicalId}: drift --revert not sent: ${viewPlan.why}`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }

  const live = await this.readLiveTableState(
    logicalId,
    resourceType,
    physicalId,
    databaseName,
    tableName,
    catalogId,
    log.mask
  );

  try {
    const builtTableInput = this.buildTableInput(tableInput, tableName);
    this.preserveAwsManagedParameters(
      builtTableInput,
      tableInput['Parameters'],
      (previousProperties?.['TableInput'] as Record<string, unknown> | undefined)?.['Parameters'],
      live.parameters
    );
    if (viewPlan?.kind === 'keep-live-view') {
      // UpdateTable keeps the view and storage descriptor when neither is sent.
      delete builtTableInput.ViewDefinition;
      delete builtTableInput.StorageDescriptor;
    } else if (!isValidatedViewWithoutSpark(builtTableInput.ViewDefinition)) {
      // AWS refuses a StorageDescriptor on a validated view without SPARK, so none is carried from
      // live.
      this.preserveAwsManagedStorageDescriptor(
        builtTableInput,
        tableInput,
        previousProperties?.['TableInput'],
        live.storageDescriptor
      );
    }

    await this.getClient().send(
      new UpdateTableCommand({
        ...(catalogId !== undefined && { CatalogId: catalogId }),
        DatabaseName: databaseName,
        TableInput: builtTableInput,
        // VersionId makes a concurrent write fail the update instead of being clobbered.
        ...(live.versionId !== undefined && { VersionId: live.versionId }),
        ...tableUpdateRequestFlags(builtTableInput),
      })
    );

    log.debug(`Successfully updated Glue Table ${logicalId}`);

    return {
      physicalId,
      wasReplaced: false,
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    let hint = '';
    if (error instanceof ConcurrentModificationException) {
      hint +=
        `. Another writer changed the table between cdkd's pre-update read and its ` +
        `UpdateTable call.`;
      hint +=
        live.versionId !== undefined
          ? ` cdkd sent the version it read (${live.versionId}) as a precondition and AWS ` +
            `rejected the write, rather than let it put back the AWS-managed Parameters and ` +
            `StorageDescriptor members read a moment earlier — which for an Apache Iceberg ` +
            `table would have pinned it to an older metadata_location (an effective snapshot ` +
            `rollback).`
          : ` AWS returned no VersionId on the pre-update read, so cdkd could not attach a ` +
            `precondition; AWS rejected the write on its own.`;
      hint += ` Re-run the deploy to pick up the current values.`;
    }
    throw this.wrapMaskedError(
      log.mask,
      error,
      (detail) =>
        new ProvisioningError(
          `Failed to update Glue Table ${logicalId}: ${hint ? withoutFinalPeriod(detail) : detail}${hint}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export async function deleteTable(
  this: GlueProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void | ResourceDeleteResult> {
  const log = createMaskedLogSinks(this.logger, context?.maskSecrets);
  // Mask each part as a value so one below the substring floor is caught.
  const shownId = physicalId
    .split('|')
    .map((part) => log.value(part))
    .join('|');
  log.debug(`Deleting Glue Table ${logicalId}: ${shownId}`);

  // DatabaseName only disambiguates the id, never substitutes for it: that could delete a table
  // cdkd never created.
  const decoded = decodeTableId(physicalId, properties);
  if (!decoded) {
    this.logger.warn(
      tableIdDecodeFailure(logicalId, physicalId, [properties], {
        skipping: true,
        context,
        mask: log.mask,
      })
    );
    // A bare return would count this table as deleted.
    return compositeIdSkipResult();
  }
  const { databaseName, tableName } = decoded;

  // Omitting CatalogId targets the default catalog; a redacted one must skip, since NotFound reads
  // as already deleted.
  const redactedSkip = redactedDeleteAddressSkip(
    this.logger,
    logicalId,
    resourceType,
    redactedDeleteAddressFields({ CatalogId: properties?.['CatalogId'] }),
    context
  );
  if (redactedSkip) return redactedSkip;
  const target = deleteCatalogId(properties);
  if (target.declaredButUnusable) {
    this.logger.debug(
      `Glue Table ${logicalId}: CatalogId is not a usable value (likely an unresolved ` +
        `intrinsic), so DeleteTable targets ${describeCatalog(target.catalogId)}.`
    );
  }

  try {
    await this.getClient().send(
      new DeleteTableCommand({
        ...(target.catalogId !== undefined && { CatalogId: target.catalogId }),
        DatabaseName: databaseName,
        Name: tableName,
      })
    );
    this.logger.debug(`Successfully deleted Glue Table ${logicalId}`);
  } catch (error) {
    if (error instanceof EntityNotFoundException) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      logCatalogScopedDeleteSkip(log, target, 'Table', logicalId, shownId);
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapMaskedError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete Glue Table ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
    // Delete classifiers read `NotFound` as already deleted; only the typed not-found above means
    // gone.
    throw error instanceof Error && error.name.includes('NotFound') ? markNotGone(thrown) : thrown;
  }
}

/** AWS refuses an UpdateTable carrying a ViewDefinition without ViewUpdateAction. */
export const VIEW_UPDATE_ACTION: ViewUpdateAction = 'ADD_OR_REPLACE';

export function tableUpdateRequestFlags(built: TableInput): {
  ViewUpdateAction?: ViewUpdateAction;
} {
  return built.ViewDefinition !== undefined ? { ViewUpdateAction: VIEW_UPDATE_ACTION } : {};
}

/**
 * AWS refuses these pairs in one write, but GetTable returns both because it derives one from the
 * other.
 */
export const STORAGE_DESCRIPTOR_EXCLUSIVE_MEMBERS: ReadonlyArray<{
  derived: keyof StorageDescriptor;
  source: keyof StorageDescriptor;
}> = [{ derived: 'Columns', source: 'SchemaReference' }];

function dropCollidingCarriedMembers(
  sdOut: Record<string, unknown>,
  carried: ReadonlySet<string>,
  previousKeys: ReadonlySet<string>
): void {
  for (const { derived, source } of STORAGE_DESCRIPTOR_EXCLUSIVE_MEMBERS) {
    if (sdOut[derived] === undefined) continue;
    const sourceSent = sdOut[source] !== undefined;
    if (carried.has(derived) && (sourceSent || previousKeys.has(source))) {
      delete sdOut[derived];
    } else if (sourceSent && carried.has(source)) {
      delete sdOut[source];
    }
  }
}

/**
 * UpdateTable/UpdateDatabase replace wholesale: preserve live keys in neither template side
 * (AWS-authored), not user-removed ones.
 */
export function preserveAwsManagedParameters(
  this: GlueProvider,
  built: { Parameters?: Record<string, string> | undefined },
  desiredParameters: unknown,
  previousParameters: unknown,
  liveParameters: Record<string, string> | undefined
): void {
  if (!liveParameters || Object.keys(liveParameters).length === 0) return;

  const desiredKeys = parameterKeySet(desiredParameters);
  const previousKeys = parameterKeySet(previousParameters);

  const awsAuthored: Record<string, string> = {};
  for (const [key, value] of Object.entries(liveParameters)) {
    if (desiredKeys.has(key) || previousKeys.has(key)) continue;
    awsAuthored[key] = value;
  }
  if (Object.keys(awsAuthored).length === 0) return;

  built.Parameters = { ...awsAuthored, ...(built.Parameters ?? {}) };
}

/**
 * Crawlers and Iceberg author SD members that full replace wipes: carry forward only those in
 * neither template side.
 */
export function preserveAwsManagedStorageDescriptor(
  this: GlueProvider,
  built: TableInput,
  desiredTableInput: Record<string, unknown>,
  previousTableInput: unknown,
  liveSd: StorageDescriptor | undefined
): void {
  if (!liveSd || Object.keys(liveSd).length === 0) return;

  const desiredSdRaw = desiredTableInput['StorageDescriptor'];
  const previousSdRaw = asRecord(previousTableInput)?.['StorageDescriptor'];

  // Test `undefined`, not empty keys: a declared `StorageDescriptor: {}` takes the per-member
  // path.
  if (desiredSdRaw === undefined && previousSdRaw === undefined) {
    const whole: Record<string, unknown> = { ...(liveSd as Record<string, unknown>) };
    dropCollidingCarriedMembers(whole, new Set(Object.keys(whole)), new Set());
    built.StorageDescriptor = whole as StorageDescriptor;
    return;
  }

  const desiredKeys = parameterKeySet(desiredSdRaw);
  const previousKeys = parameterKeySet(previousSdRaw);
  const sdOut: Record<string, unknown> = {
    ...((built.StorageDescriptor as Record<string, unknown> | undefined) ?? {}),
  };

  const carried = new Set<string>();
  for (const [member, liveValue] of Object.entries(liveSd as Record<string, unknown>)) {
    if (liveValue === undefined) continue;
    if (desiredKeys.has(member) || previousKeys.has(member)) continue;
    sdOut[member] = liveValue;
    carried.add(member);
  }
  dropCollidingCarriedMembers(sdOut, carried, previousKeys);

  // Either side declaring the bag triggers per-key merge, so removing the whole bag keeps
  // AWS-authored keys.
  const desiredSd = asRecord(desiredSdRaw);
  const previousSd = asRecord(previousSdRaw);
  if (desiredKeys.has('Parameters') || previousKeys.has('Parameters')) {
    this.preserveAwsManagedParameters(
      sdOut as { Parameters?: Record<string, string> | undefined },
      desiredSd?.['Parameters'],
      previousSd?.['Parameters'],
      liveSd.Parameters
    );
  }
  // SerdeInfo is gated on desired only: resurrecting a partial one with just crawler Parameters is
  // incoherent.
  if (desiredKeys.has('SerdeInfo') && liveSd.SerdeInfo) {
    const desiredSerde = asRecord(desiredSd?.['SerdeInfo']);
    const previousSerde = asRecord(previousSd?.['SerdeInfo']);
    const desiredSerdeKeys = parameterKeySet(desiredSerde);
    const previousSerdeKeys = parameterKeySet(previousSerde);
    const serdeOut: Record<string, unknown> = {
      ...((sdOut['SerdeInfo'] as Record<string, unknown> | undefined) ?? {}),
    };
    for (const [member, liveValue] of Object.entries(liveSd.SerdeInfo as Record<string, unknown>)) {
      if (liveValue === undefined) continue;
      if (desiredSerdeKeys.has(member) || previousSerdeKeys.has(member)) continue;
      serdeOut[member] = liveValue;
    }
    if (desiredSerdeKeys.has('Parameters') || previousSerdeKeys.has('Parameters')) {
      this.preserveAwsManagedParameters(
        serdeOut as { Parameters?: Record<string, string> | undefined },
        desiredSerde?.['Parameters'],
        previousSerde?.['Parameters'],
        liveSd.SerdeInfo.Parameters
      );
    }
    if (Object.keys(serdeOut).length > 0) {
      sdOut['SerdeInfo'] = serdeOut;
    }
  }

  if (Object.keys(sdOut).length > 0) {
    built.StorageDescriptor = sdOut as StorageDescriptor;
  }
}

export const tableWriteMethods = {
  createTable,
  updateTable,
  deleteTable,
  preserveAwsManagedParameters,
  preserveAwsManagedStorageDescriptor,
};

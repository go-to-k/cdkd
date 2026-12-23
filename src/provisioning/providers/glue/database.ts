import {
  CreateDatabaseCommand,
  UpdateDatabaseCommand,
  DeleteDatabaseCommand,
  GetDatabaseCommand,
  EntityNotFoundException,
  type DatabaseInput,
  type DatabaseIdentifier,
  type FederatedDatabase,
  type PrincipalPermissions,
  type DataLakePrincipal,
  type Permission,
} from '@aws-sdk/client-glue';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import {
  createMaskedLogSinks,
  type MaskedLogSinks,
  type MaskerFn,
} from '../../masked-retry-logger.js';
import {
  replayWarn,
  requireConfigArray,
  requireConfigObject,
  type ConfigArrayOptions,
} from '../../config-shape.js';
import {
  type CreateContext,
  type ResourceCreateResult,
  type ResourceDeleteResult,
  type ResourceUpdateResult,
  type ResourceImportInput,
  type ResourceImportResult,
  type UpdateContext,
  type ResourceNotFound,
  RESOURCE_NOT_FOUND,
} from '../../../types/resource.js';
import { markNotGone } from '../../not-gone.js';
import { generatedNameFor } from '../../resource-name.js';
import {
  redactedDeleteAddressFields,
  redactedDeleteAddressSkip,
} from '../../redacted-delete-address.js';
import type { GlueProvider } from '../glue-provider.js';
import {
  glueOperationSinks,
  secretNamePairs,
  previousNamePairs,
  refuseNestedRename,
  refuseCatalogMove,
  updateCatalogId,
} from './names.js';
import {
  asRecord,
  preUpdateReadFailureMessage,
  isSendableLeaf,
  emptyBlockMessage,
  TARGET_DATABASE_MEMBERS,
  FEDERATED_DATABASE_MEMBERS,
} from './shared.js';
import {
  deleteCatalogId,
  describeCatalog,
  logCatalogScopedDeleteSkip,
  importableString,
  catalogIdForApi,
} from './ids-catalog.js';
import { stringifyParameterValues } from './job.js';
import { createTablePreflight } from './table-write.js';

function createDatabaseSinks(
  provider: GlueProvider,
  properties: Record<string, unknown>,
  context?: CreateContext
): MaskedLogSinks {
  return glueOperationSinks(
    provider.logger,
    context?.maskSecrets,
    secretNamePairs([
      asRecord(properties['DatabaseInput'])?.['Name'],
      properties['DatabaseName'],
      properties['CatalogId'],
    ])
  );
}

function wrapCreateDatabaseError(
  provider: GlueProvider,
  mask: MaskerFn,
  error: unknown,
  resourceType: string,
  logicalId: string
): ProvisioningError {
  const cause = error instanceof Error ? error : undefined;
  return provider.wrapMaskedError(
    mask,
    error,
    (text) =>
      new ProvisioningError(
        `Failed to create Glue Database ${logicalId}: ${text}`,
        resourceType,
        logicalId,
        undefined,
        cause
      )
  );
}

export function createDatabasePreflight(
  this: GlueProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): { databaseName: string; catalogId: string | undefined; input: DatabaseInput } {
  const databaseInput = properties['DatabaseInput'] as Record<string, unknown> | undefined;
  if (!databaseInput) {
    throw new ProvisioningError(
      `DatabaseInput is required for Glue Database ${logicalId}`,
      resourceType,
      logicalId
    );
  }

  const databaseName =
    (databaseInput['Name'] as string | undefined) ??
    (properties['DatabaseName'] as string | undefined) ??
    generatedNameFor('AWS::Glue::Database', logicalId);
  if (!databaseName) {
    throw new ProvisioningError(
      `DatabaseInput.Name must not be empty for Glue Database ${logicalId}; omit it to have cdkd generate a name`,
      resourceType,
      logicalId
    );
  }

  const catalogId = properties['CatalogId'] as string | undefined;

  const log = createDatabaseSinks(this, properties, context);
  let input: DatabaseInput;
  try {
    input = this.buildDatabaseInput(databaseInput, databaseName, {
      ...replayWarn(log, context),
    });
  } catch (error) {
    throw wrapCreateDatabaseError(this, log.mask, error, resourceType, logicalId);
  }
  return { databaseName, catalogId, input };
}

export async function createDatabase(
  this: GlueProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  const log = createDatabaseSinks(this, properties, context);
  const { value: v } = log;
  log.debug(`Creating Glue Database ${logicalId}`);

  const { databaseName, catalogId, input } = createDatabasePreflight.call(
    this,
    logicalId,
    resourceType,
    properties,
    context
  );

  try {
    await this.getCreateClient().send(
      new CreateDatabaseCommand({
        CatalogId: catalogId,
        DatabaseInput: input,
      })
    );

    log.debug(`Successfully created Glue Database ${logicalId}: ${v(databaseName)}`);

    return {
      physicalId: databaseName,
      attributes: {},
    };
  } catch (error) {
    throw wrapCreateDatabaseError(this, log.mask, error, resourceType, logicalId);
  }
}

export async function updateDatabase(
  this: GlueProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  const log = glueOperationSinks(
    this.logger,
    context?.maskSecrets,
    previousNamePairs(physicalId, [
      asRecord(previousProperties?.['DatabaseInput'])?.['Name'],
      previousProperties?.['DatabaseName'],
    ])
  );
  const { value: v } = log;
  log.debug(`Updating Glue Database ${logicalId}: ${v(physicalId)}`);

  const databaseInput = properties['DatabaseInput'] as Record<string, unknown> | undefined;
  if (!databaseInput) {
    throw new ProvisioningError(
      `DatabaseInput is required for Glue Database update ${logicalId}`,
      resourceType,
      logicalId,
      physicalId
    );
  }

  // No declared name keeps the recorded one; CloudFormation's handler fails there.
  // cfn-verdict: glue-database-no-name-update (dated in scripts/cfn-verdicts.ts, #8006)
  refuseNestedRename({
    resourceType,
    logicalId,
    field: 'DatabaseInput.Name',
    noun: 'database',
    recordedName: physicalId,
    desiredName: databaseInput['Name'],
    foldCase: true,
    consequence: () =>
      `UpdateDatabase would address '${v(physicalId)}' with a different name inside its ` +
      `definition, and the state record would keep '${v(physicalId)}' whatever AWS did with it`,
    stateful: true,
    mask: log.mask,
  });
  await refuseCatalogMove({
    resourceType,
    logicalId,
    noun: 'database',
    entityName: physicalId,
    recorded: previousProperties?.['CatalogId'],
    desired: properties['CatalogId'],
    stateful: true,
    callerAccountId: this.callerAccountId,
    warn: log.warn,
    debug: log.debug,
    mask: log.mask,
  });

  const catalogId = updateCatalogId(properties['CatalogId']);

  const previousDatabaseInput = asRecord(previousProperties?.['DatabaseInput']);

  // UpdateDatabase replaces DatabaseInput whole: refuse a malformed template block; state-borne
  // input only warns.
  const stateBorneDesired =
    context?.replayingState === true || context?.desiredFromAwsReadback === true;
  let builtDatabaseInput: DatabaseInput;
  try {
    builtDatabaseInput = this.buildDatabaseInput(databaseInput, physicalId, {
      ...(stateBorneDesired && {
        onUnusable: log.warn,
      }),
      previousDatabaseInput,
    });
  } catch (error) {
    throw new ProvisioningError(
      `${v(describeAwsFailure(error).detail)}. Nothing was applied to ` +
        `Glue Database ${logicalId}; fix the template value`,
      resourceType,
      logicalId,
      physicalId,
      error instanceof Error ? error : undefined
    );
  }

  // Read outside the `try`, so its typed ProvisioningError is not re-labelled.
  const liveParameters = await this.readLiveDatabaseParameters(
    logicalId,
    resourceType,
    physicalId,
    catalogId,
    log.mask
  );

  try {
    this.preserveAwsManagedParameters(
      builtDatabaseInput,
      databaseInput['Parameters'],
      previousDatabaseInput?.['Parameters'],
      liveParameters
    );

    await this.getClient().send(
      new UpdateDatabaseCommand({
        ...(catalogId !== undefined && { CatalogId: catalogId }),
        Name: physicalId,
        DatabaseInput: builtDatabaseInput,
      })
    );

    log.debug(`Successfully updated Glue Database ${logicalId}`);

    return {
      physicalId,
      wasReplaced: false,
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update Glue Database ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export async function deleteDatabase(
  this: GlueProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void | ResourceDeleteResult> {
  const log = createMaskedLogSinks(this.logger, context?.maskSecrets);
  log.debug(`Deleting Glue Database ${logicalId}: ${log.value(physicalId)}`);

  // A redacted CatalogId names no catalog, and NotFound below would read as "already deleted".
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
      `Glue Database ${logicalId}: CatalogId is not a usable value (likely an unresolved ` +
        `intrinsic), so DeleteDatabase targets ${describeCatalog(target.catalogId)}.`
    );
  }

  try {
    await this.getClient().send(
      new DeleteDatabaseCommand({
        Name: physicalId,
        ...(target.catalogId !== undefined && { CatalogId: target.catalogId }),
      })
    );
    this.logger.debug(`Successfully deleted Glue Database ${logicalId}`);
  } catch (error) {
    if (error instanceof EntityNotFoundException) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      logCatalogScopedDeleteSkip(log, target, 'Database', logicalId, log.value(physicalId));
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapMaskedError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete Glue Database ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
    // Only the typed not-found means gone; other errors naming NotFound must not read as "already
    // deleted".
    throw error instanceof Error && error.name.includes('NotFound') ? markNotGone(thrown) : thrown;
  }
}

export async function readLiveDatabaseParameters(
  this: GlueProvider,
  logicalId: string,
  resourceType: string,
  physicalId: string,
  catalogId: string | undefined,
  mask: MaskerFn
): Promise<Record<string, string> | undefined> {
  try {
    const resp = await this.getClient().send(
      new GetDatabaseCommand({
        ...(catalogId !== undefined && { CatalogId: catalogId }),
        Name: physicalId,
      })
    );
    return resp.Database?.Parameters;
  } catch (error) {
    if (error instanceof EntityNotFoundException) return undefined;
    throw this.wrapMaskedError(
      mask,
      error,
      (detail) =>
        new ProvisioningError(
          preUpdateReadFailureMessage('Database', 'glue:GetDatabase', logicalId, detail),
          resourceType,
          logicalId,
          physicalId,
          error instanceof Error ? error : undefined
        )
    );
  }
}

/**
 * Optional fields use `!== undefined` so empty values reach AWS and `drift --revert` can clear
 * them.
 */
export function buildDatabaseInput(
  this: GlueProvider,
  databaseInput: Record<string, unknown>,
  fallbackName: string,
  options?: {
    onUnusable?: ((message: string) => void) | undefined;
    previousDatabaseInput?: Record<string, unknown> | undefined;
  }
): DatabaseInput {
  // Omit the `onUnusable` key entirely to throw: the guards branch on its presence.
  const guardOptions = options?.onUnusable ? { onUnusable: options.onUnusable } : undefined;
  const previous = options?.previousDatabaseInput;
  /**
   * `{}` or an unresolved `{Ref}` passes the shape guard, so test for sendable members, not just
   * shape.
   */
  const pickBlockSource = (
    desiredRaw: unknown,
    previousRaw: unknown,
    path: string,
    block: string,
    members: readonly string[]
  ): Record<string, unknown> | undefined => {
    // Every present member must be sendable: dropping one (e.g. CatalogId) silently retargets a
    // resource link.
    const namesSendable = (bag: Record<string, unknown> | undefined): boolean => {
      if (bag === undefined) return false;
      const present = members.filter((m) => bag[m] !== undefined);
      return present.length > 0 && present.every((m) => isSendableLeaf(bag[m]));
    };
    const desired = guardOptions
      ? requireConfigObject(desiredRaw, path, guardOptions)
      : requireConfigObject(desiredRaw, path);
    if (namesSendable(desired)) return desired;
    if (desired !== undefined) {
      const message = emptyBlockMessage(block);
      if (options?.onUnusable) options.onUnusable(message);
      else throw new Error(message);
    }
    const retained = asRecord(previousRaw);
    return namesSendable(retained) ? retained : undefined;
  };
  const result: DatabaseInput = {
    Name: (databaseInput['Name'] as string | undefined) ?? fallbackName,
  };

  if (databaseInput['Description'] !== undefined) {
    result.Description = databaseInput['Description'] as string;
  }
  if (databaseInput['LocationUri'] !== undefined) {
    result.LocationUri = databaseInput['LocationUri'] as string;
  }
  if (databaseInput['Parameters'] !== undefined) {
    result.Parameters = stringifyParameterValues(databaseInput['Parameters']);
  }

  if (databaseInput['TargetDatabase'] !== undefined) {
    const target = pickBlockSource(
      databaseInput['TargetDatabase'],
      previous?.['TargetDatabase'],
      'AWS::Glue::Database DatabaseInput.TargetDatabase',
      'TargetDatabase',
      TARGET_DATABASE_MEMBERS
    );
    if (target !== undefined) {
      const targetDatabase: DatabaseIdentifier = {};
      if (isSendableLeaf(target['CatalogId'])) {
        targetDatabase.CatalogId = String(target['CatalogId']);
      }
      if (isSendableLeaf(target['DatabaseName'])) {
        targetDatabase.DatabaseName = String(target['DatabaseName']);
      }
      if (isSendableLeaf(target['Region'])) {
        targetDatabase.Region = String(target['Region']);
      }
      result.TargetDatabase = targetDatabase;
    }
  }

  if (databaseInput['FederatedDatabase'] !== undefined) {
    const federated = pickBlockSource(
      databaseInput['FederatedDatabase'],
      previous?.['FederatedDatabase'],
      'AWS::Glue::Database DatabaseInput.FederatedDatabase',
      'FederatedDatabase',
      FEDERATED_DATABASE_MEMBERS
    );
    if (federated !== undefined) {
      const federatedDatabase: FederatedDatabase = {};
      if (isSendableLeaf(federated['ConnectionName'])) {
        federatedDatabase.ConnectionName = String(federated['ConnectionName']);
      }
      if (isSendableLeaf(federated['Identifier'])) {
        federatedDatabase.Identifier = String(federated['Identifier']);
      }
      result.FederatedDatabase = federatedDatabase;
    }
  }

  if (databaseInput['CreateTableDefaultPermissions'] !== undefined) {
    const permissions =
      this.usableDefaultPermissions(databaseInput['CreateTableDefaultPermissions'], guardOptions) ??
      this.usableDefaultPermissions(previous?.['CreateTableDefaultPermissions'], {
        onUnusable: () => undefined,
      });
    if (permissions !== undefined) {
      result.CreateTableDefaultPermissions = permissions.map((entry) => {
        const permission: PrincipalPermissions = {};
        if (entry['Permissions'] !== undefined) {
          permission.Permissions = entry['Permissions'] as Permission[];
        }
        const declaredPrincipal = asRecord(entry['Principal']);
        if (declaredPrincipal !== undefined) {
          const principal: DataLakePrincipal = {};
          if (isSendableLeaf(declaredPrincipal['DataLakePrincipalIdentifier'])) {
            principal.DataLakePrincipalIdentifier = String(
              declaredPrincipal['DataLakePrincipalIdentifier']
            );
          }
          permission.Principal = principal;
        }
        return permission;
      });
    }
  }

  return result;
}

/** All-or-nothing: dropping one bad entry would silently narrow the Lake Formation grants. */
export function usableDefaultPermissions(
  this: GlueProvider,
  value: unknown,
  guardOptions?: ConfigArrayOptions
): Array<Record<string, unknown>> | undefined {
  if (value === undefined) return undefined;
  const path = 'AWS::Glue::Database DatabaseInput.CreateTableDefaultPermissions';
  const entries = guardOptions
    ? requireConfigArray(value, path, guardOptions)
    : requireConfigArray(value, path);
  if (entries === undefined) return undefined;

  for (const entry of entries) {
    const record = asRecord(entry);
    const principal = asRecord(record?.['Principal']);
    const usable =
      record !== undefined &&
      (entry['Permissions'] !== undefined || entry['Principal'] !== undefined) &&
      (entry['Permissions'] === undefined || Array.isArray(entry['Permissions'])) &&
      (entry['Principal'] === undefined ||
        (principal !== undefined && isSendableLeaf(principal['DataLakePrincipalIdentifier'])));
    if (usable) continue;
    const detail = `${path} carries an entry cdkd cannot read (each entry must be an object naming Permissions as a list and/or Principal as an object whose DataLakePrincipalIdentifier is a string or a number)`;
    if (guardOptions?.onUnusable) {
      guardOptions.onUnusable(
        `${detail}. Leaving the whole block unapplied rather than sending a NARROWED grant list. ` +
          `On an UPDATE that is a RESET: UpdateDatabase replaces DatabaseInput wholesale, so ` +
          `unless a usable previous list is retained the database falls back to the account default ` +
          `(IAM_ALLOWED_PRINCIPALS / ALL) until a readable list restores the declared grants`
      );
      return undefined;
    }
    throw new Error(detail);
  }
  return entries;
}

export async function readDatabase(
  this: GlueProvider,
  physicalId: string,
  catalogId?: string
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  let db;
  try {
    const resp = await this.getClient().send(
      new GetDatabaseCommand({
        ...(catalogId !== undefined && { CatalogId: catalogId }),
        Name: physicalId,
      })
    );
    db = resp.Database;
  } catch (err) {
    if (err instanceof EntityNotFoundException) return RESOURCE_NOT_FOUND;
    throw err;
  }
  if (!db) return undefined;

  const dbInput: Record<string, unknown> = {};
  if (db.Name !== undefined) dbInput['Name'] = db.Name;
  dbInput['Description'] = db.Description ?? '';
  if (db.LocationUri !== undefined) dbInput['LocationUri'] = db.LocationUri;
  dbInput['Parameters'] = db.Parameters ?? {};
  // Emit these only when present: AWS reports a default CreateTableDefaultPermissions on some
  // databases that declare none, so a placeholder would be wrong.
  if (db.TargetDatabase !== undefined) {
    dbInput['TargetDatabase'] = { ...db.TargetDatabase };
  }
  if (db.FederatedDatabase !== undefined) {
    dbInput['FederatedDatabase'] = { ...db.FederatedDatabase };
  }
  if (db.CreateTableDefaultPermissions !== undefined) {
    dbInput['CreateTableDefaultPermissions'] = db.CreateTableDefaultPermissions.map((entry) => ({
      ...entry,
    }));
  }
  const result: Record<string, unknown> = { DatabaseInput: dbInput };
  if (db.Name !== undefined) result['DatabaseName'] = db.Name;
  return result;
}

export async function importDatabase(
  this: GlueProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  const explicitName =
    input.knownPhysicalId ??
    importableString(
      (input.properties['DatabaseInput'] as Record<string, unknown> | undefined)?.['Name']
    );
  const catalogId = catalogIdForApi(input.properties['CatalogId']);

  if (explicitName) {
    try {
      await this.getClient().send(
        new GetDatabaseCommand({ Name: explicitName, ...(catalogId && { CatalogId: catalogId }) })
      );
      return { physicalId: explicitName, attributes: {} };
    } catch (err) {
      if (err instanceof EntityNotFoundException) return null;
      throw err;
    }
  }

  // No `aws:cdk:path` tag walk: AWS rejects `aws:` tag writes, so that tag never exists.
  return null;
}

export function glueRefuseCreate(
  this: GlueProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): void {
  switch (resourceType) {
    case 'AWS::Glue::Database':
      createDatabasePreflight.call(this, logicalId, resourceType, properties, context);
      return;
    case 'AWS::Glue::Table':
      createTablePreflight.call(this, logicalId, resourceType, properties, context);
      return;
  }
}

export const databaseMethods = {
  refuseCreate: glueRefuseCreate,
  createDatabase,
  updateDatabase,
  deleteDatabase,
  readLiveDatabaseParameters,
  buildDatabaseInput,
  usableDefaultPermissions,
  readDatabase,
  importDatabase,
};

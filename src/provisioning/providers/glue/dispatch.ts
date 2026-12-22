import { GlueClient } from '@aws-sdk/client-glue';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import type { MaskerFn } from '../../masked-retry-logger.js';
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
import type { GlueProvider } from '../glue-provider.js';
import { wrapGlueError, newGlueClients, withRecordedCatalogId } from './names.js';
import { catalogIdForApi, notFoundInCatalog } from './ids-catalog.js';
import { asRecord } from './shared.js';

export function glueWrapMaskedError(
  this: GlueProvider,
  mask: MaskerFn,
  error: unknown,
  build: (maskedText: string) => ProvisioningError
): ProvisioningError {
  return wrapGlueError(mask, (message) => this.logger.debug(message), error, build);
}

export function glueGetClient(this: GlueProvider): GlueClient {
  if (!this.client) {
    ({ client: this.client, createClient: this.createClient } = newGlueClients(
      this.providerRegion
    ));
  }
  return this.client;
}

export function glueGetCreateClient(this: GlueProvider): GlueClient {
  this.getClient();
  return this.createClient as GlueClient;
}

export async function glueCreate(
  this: GlueProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  switch (resourceType) {
    case 'AWS::Glue::Database':
      return this.createDatabase(logicalId, resourceType, properties, context);
    case 'AWS::Glue::Table':
      return this.createTable(logicalId, resourceType, properties, context);
    default:
      throw new ProvisioningError(
        `Unsupported resource type: ${resourceType}`,
        resourceType,
        logicalId
      );
  }
}

export async function glueUpdate(
  this: GlueProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  switch (resourceType) {
    case 'AWS::Glue::Database':
      return this.updateDatabase(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        context
      );
    case 'AWS::Glue::Table':
      return this.updateTable(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        context
      );
    default:
      throw new ProvisioningError(
        `Unsupported resource type: ${resourceType}`,
        resourceType,
        logicalId,
        physicalId
      );
  }
}

export async function glueDelete(
  this: GlueProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void | ResourceDeleteResult> {
  // The physical id is a name: check the region before any call, or a same-named resource could be
  // deleted.
  assertRegionMatch(
    context?.expectedRegion ? await this.getClient().config.region() : undefined,
    context?.expectedRegion,
    resourceType,
    logicalId,
    physicalId,
    'pre-delete'
  );
  switch (resourceType) {
    case 'AWS::Glue::Database':
      return this.deleteDatabase(logicalId, physicalId, resourceType, properties, context);
    case 'AWS::Glue::Table':
      return this.deleteTable(logicalId, physicalId, resourceType, properties, context);
    default:
      throw new ProvisioningError(
        `Unsupported resource type: ${resourceType}`,
        resourceType,
        logicalId,
        physicalId
      );
  }
}

export async function glueReadCurrentState(
  this: GlueProvider,
  physicalId: string,
  _logicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const catalogId = catalogIdForApi(properties?.['CatalogId']);
  let snapshot: Record<string, unknown> | ResourceNotFound | undefined;
  switch (resourceType) {
    case 'AWS::Glue::Database':
      snapshot = await this.readDatabase(physicalId, catalogId);
      break;
    case 'AWS::Glue::Table':
      snapshot = await this.readTable(physicalId, catalogId, properties);
      break;
    default:
      return undefined;
  }
  if (snapshot === RESOURCE_NOT_FOUND) return notFoundInCatalog(properties);
  return snapshot && withRecordedCatalogId(snapshot, properties);
}

/** GetTable never echoes OpenTableFormatInput, so comparing it would report false drift. */
export function glueGetDriftUnknownPaths(
  this: GlueProvider,
  resourceType: string,
  properties?: Record<string, unknown>
): string[] {
  if (resourceType === 'AWS::Glue::Table') {
    return ['OpenTableFormatInput'];
  }
  if (resourceType === 'AWS::Glue::Database') {
    // AWS always fills a default CreateTableDefaultPermissions: compare it only when the template
    // declares it.
    const declared = asRecord(properties?.['DatabaseInput']);
    if (declared?.['CreateTableDefaultPermissions'] === undefined) {
      return ['DatabaseInput.CreateTableDefaultPermissions'];
    }
  }
  return [];
}

export async function glueImport(
  this: GlueProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  switch (input.resourceType) {
    case 'AWS::Glue::Database':
      return this.importDatabase(input);
    case 'AWS::Glue::Table':
      return this.importTable(input);
    default:
      return null;
  }
}

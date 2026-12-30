import type { DocDBProvider } from '../docdb-provider.js';
import { isDeepStrictEqual } from 'node:util';
import { DocDBClient } from '@aws-sdk/client-docdb';
import { markIfMisreadAsGone } from '../../already-deleted-message.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { coerceCfnBoolean } from '../../config-shape.js';
import { type DeleteContext } from '../../region-check.js';
import type {
  CreateContext,
  ResourceCreateResult,
  ResourceUpdateResult,
  UpdateContext,
  ResourceIdentityVerdict,
  ResourceNotFound,
} from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import { withoutServerErrorRetries } from '../ambiguous-create.js';
import { wrapDocDBFailure } from '../docdb-shared.js';
import { isDbIdentifier } from './shared.js';
import { clusterCreatePreflight } from './cluster-create.js';
import { instanceCreatePreflight } from './instance.js';
import { deadlineSleep } from '../../../deployment/resource-deadline.js';

export function getClient(this: DocDBProvider): DocDBClient {
  if (!this.docdbClient) {
    // Built together with the create client so both capture the same active identity.
    this.docdbClient = new DocDBClient({
      ...ambientClientDefaults(),
      ...(this.providerRegion ? { region: this.providerRegion } : {}),
    });
    this.createClient = withoutServerErrorRetries(
      new DocDBClient({
        ...ambientClientDefaults(),
        ...(this.providerRegion ? { region: this.providerRegion } : {}),
      })
    );
  }
  return this.docdbClient;
}

/**
 * No SDK retry on 5xx: with no idempotency token, replaying a successful create surfaces as
 * "already exists".
 */
export function getCreateClient(this: DocDBProvider): DocDBClient {
  this.getClient();
  return this.createClient as DocDBClient;
}

export function refuseCreate(
  this: DocDBProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): void {
  if (resourceType === 'AWS::DocDB::DBCluster') {
    clusterCreatePreflight.call(this, logicalId, resourceType, properties, context);
  } else if (resourceType === 'AWS::DocDB::DBInstance') {
    instanceCreatePreflight.call(this, logicalId, resourceType, properties, context);
  }
}

export async function create(
  this: DocDBProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  const mask = context?.maskSecrets;
  switch (resourceType) {
    case 'AWS::DocDB::DBCluster':
      return this.createDBCluster(
        logicalId,
        resourceType,
        properties,
        mask,
        context?.replayingState === true
      );
    case 'AWS::DocDB::DBInstance':
      return this.createDBInstance(
        logicalId,
        resourceType,
        properties,
        mask,
        context?.replayingState === true
      );
    default:
      throw new ProvisioningError(
        `Unsupported resource type: ${resourceType}`,
        resourceType,
        logicalId
      );
  }
}

export async function update(
  this: DocDBProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  switch (resourceType) {
    case 'AWS::DocDB::DBCluster':
      return this.updateDBCluster(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        context
      );
    case 'AWS::DocDB::DBInstance':
      return this.updateDBInstance(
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

export async function deleteImpl(
  this: DocDBProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void> {
  switch (resourceType) {
    case 'AWS::DocDB::DBCluster':
      return this.deleteDBCluster(logicalId, physicalId, resourceType, properties, context);
    case 'AWS::DocDB::DBInstance':
      return this.deleteDBInstance(logicalId, physicalId, resourceType, context);
    default:
      throw new ProvisioningError(
        `Unsupported resource type: ${resourceType}`,
        resourceType,
        logicalId,
        physicalId
      );
  }
}

/** A method so `gen-update-wrap-coverage` sees the catch that throws it as a wrap. */
export function wrapCaughtError(
  this: DocDBProvider,
  mask: ((text: string) => string) | undefined,
  error: unknown,
  build: (text: string) => ProvisioningError
): ProvisioningError {
  return wrapDocDBFailure(this.logger, mask, error, build);
}

/** Callers handle the resource being gone first, so no "not found" left in the text is proof of it. */
export function wrapDeleteError(
  this: DocDBProvider,
  mask: ((text: string) => string) | undefined,
  error: unknown,
  build: (text: string) => ProvisioningError
): ProvisioningError {
  return markIfMisreadAsGone(this.wrapCaughtError(mask, error, build), error);
}

export function markChangedUnsettled(
  this: DocDBProvider,
  keys: readonly string[],
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined
): void {
  for (const key of keys) {
    if (properties[key] != null && !isDeepStrictEqual(properties[key], previousProperties[key])) {
      context?.markUnsettled?.(key);
    }
  }
}

export function refuseBlock(
  this: DocDBProvider,
  logicalId: string,
  resourceType: string,
  physicalId: string | undefined,
  text: string
): never {
  throw markNonRetryable(
    new ProvisioningError(
      safeMsg`${resourceType === 'AWS::DocDB::DBInstance' ? 'DocDB DBInstance' : 'DocDB DBCluster'} ${logicalId}: ${text}; nothing was changed.`,
      resourceType,
      logicalId,
      physicalId
    )
  );
}

export function readBooleanProperty(
  this: DocDBProvider,
  key: 'ManageMasterUserPassword' | 'EnablePerformanceInsights',
  properties: Record<string, unknown>,
  resourceType: string,
  logicalId: string,
  origin: { stateBorne: boolean; physicalId?: string }
): boolean | undefined {
  const value = properties[key];
  if (value == null) return undefined;
  const flag = coerceCfnBoolean(value);
  if (flag !== undefined) return flag;
  if (!origin.stateBorne) {
    this.refuseBlock(logicalId, resourceType, origin.physicalId, `${key} must be a boolean`);
  }
  this.logger.warn(
    safeMsg`${logicalId} (${resourceType}): the recorded ${key} is unusable, so it is not sent.`
  );
  return undefined;
}

/**
 * If the template drops the managed flag, never send `false` for it: that deletes the AWS secret.
 * Leaving needs an explicit `false` in the template.
 */
export function passwordBesideManaged(
  this: DocDBProvider,
  managed: boolean | undefined,
  removedFromManaged: boolean,
  password: string | undefined,
  resourceType: string,
  logicalId: string,
  origin: { stateBorne: boolean; physicalId?: string }
): string | undefined {
  if ((managed !== true && !removedFromManaged) || password == null) return password;
  if (!origin.stateBorne) {
    this.refuseBlock(
      logicalId,
      resourceType,
      origin.physicalId,
      removedFromManaged
        ? 'MasterUserPassword cannot change while AWS manages the password; declare ManageMasterUserPassword: false beside it to leave managed mode'
        : 'MasterUserPassword cannot be set while ManageMasterUserPassword is true, because AWS manages that password'
    );
  }
  this.logger.warn(
    removedFromManaged
      ? safeMsg`${logicalId} (${resourceType}): the recorded MasterUserPassword is not sent: the cluster stays managed, because the recorded ManageMasterUserPassword is absent.`
      : safeMsg`${logicalId} (${resourceType}): the recorded MasterUserPassword is not sent, because ManageMasterUserPassword is true.`
  );
  return undefined;
}

/**
 * DB identifiers are case-insensitive and shared with RDS and Neptune; reading another engine's
 * resource must throw.
 */
export async function isSameResource(
  this: DocDBProvider,
  journaledPhysicalId: string,
  record: { physicalId: string },
  resourceType: string,
  context: { expectedRegion: string }
): Promise<ResourceIdentityVerdict> {
  if (resourceType !== 'AWS::DocDB::DBCluster' && resourceType !== 'AWS::DocDB::DBInstance') {
    return 'unknown';
  }
  if (!isDbIdentifier(journaledPhysicalId) || !isDbIdentifier(record.physicalId)) {
    return 'unknown';
  }
  if (journaledPhysicalId.toLowerCase() === record.physicalId.toLowerCase()) return 'same';
  const clientRegion = await this.getClient().config.region();
  if (clientRegion !== context.expectedRegion) return 'unknown';
  const recordResourceId = await this.readDbResourceIdIfExists(resourceType, record.physicalId);
  if (recordResourceId === undefined) return 'unknown';
  const journaledResourceId = await this.readDbResourceIdIfExists(
    resourceType,
    journaledPhysicalId
  );
  if (journaledResourceId === undefined) return 'different';
  return journaledResourceId === recordResourceId ? 'same' : 'different';
}

export function recreatedCopyIdentity(
  this: DocDBProvider,
  physicalId: string,
  resourceType: string,
  context: { expectedRegion: string }
): Promise<string | ResourceNotFound | undefined> {
  if (resourceType !== 'AWS::DocDB::DBInstance') return Promise.resolve(undefined);
  return resourceIdentity.call(this, physicalId, resourceType, context);
}

export async function resourceIdentity(
  this: DocDBProvider,
  physicalId: string,
  resourceType: string,
  context: { expectedRegion: string }
): Promise<string | ResourceNotFound | undefined> {
  if (resourceType !== 'AWS::DocDB::DBCluster' && resourceType !== 'AWS::DocDB::DBInstance') {
    return undefined;
  }
  if (!isDbIdentifier(physicalId)) return undefined;
  const clientRegion = await this.getClient().config.region();
  if (clientRegion !== context.expectedRegion) return undefined;
  const live = await this.readDbResourceIdIfExists(resourceType, physicalId);
  return live === undefined ? RESOURCE_NOT_FOUND : live;
}

/**
 * `undefined` only when AWS reports it gone; another engine or any other failure throws, never
 * reads as "gone".
 */
export async function readDbResourceIdIfExists(
  this: DocDBProvider,
  resourceType: 'AWS::DocDB::DBCluster' | 'AWS::DocDB::DBInstance',
  identifier: string
): Promise<string | undefined> {
  const isCluster = resourceType === 'AWS::DocDB::DBCluster';
  let found:
    | {
        identifier: string | undefined;
        engine: string | undefined;
        resourceId: string | undefined;
      }
    | undefined;
  try {
    if (isCluster) {
      const cluster = await this.describeDBCluster(identifier);
      found = cluster && {
        identifier: cluster.DBClusterIdentifier,
        engine: cluster.Engine,
        resourceId: cluster.DbClusterResourceId,
      };
    } else {
      const instance = await this.describeDBInstance(identifier);
      found = instance && {
        identifier: instance.DBInstanceIdentifier,
        engine: instance.Engine,
        resourceId: instance.DbiResourceId,
      };
    }
  } catch (error) {
    const notFound = isCluster ? 'DBClusterNotFoundFault' : 'DBInstanceNotFoundFault';
    if ((error as { name?: unknown } | null)?.name === notFound) return undefined;
    throw error;
  }
  if (found === undefined) return undefined;
  const api = isCluster ? 'DescribeDBClusters' : 'DescribeDBInstances';
  if (found.identifier?.toLowerCase() !== identifier.toLowerCase()) {
    throw new Error(`${api} answered for another identifier`);
  }
  if (found.engine !== 'docdb') {
    throw new Error(`${api} answered with a resource of another engine`);
  }
  if (typeof found.resourceId !== 'string' || found.resourceId === '') {
    throw new Error(`${api} returned no resource id`);
  }
  return found.resourceId;
}

export function sleep(this: DocDBProvider, ms: number): Promise<void> {
  return deadlineSleep(ms);
}

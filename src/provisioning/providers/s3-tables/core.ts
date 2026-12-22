import type { S3TablesProvider } from '../s3-tables-provider.js';
import { S3TablesClient, NotFoundException } from '@aws-sdk/client-s3tables';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { markRedactedCause, relayedNameCollision } from '../../../deployment/retryable-errors.js';
import { CdkdError, ProvisioningError } from '../../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import type {
  ResourceCreateResult,
  ResourceUpdateResult,
  UpdateContext,
  CreateContext,
} from '../../../types/resource.js';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import { withoutServerErrorRetries } from '../ambiguous-create.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { isDriftRevert, revertReplacementRefusal } from '../../revert-no-replace.js';
import {
  desiredObject,
  recordedObject,
  refuseNonIntegers,
  UPDATABLE_CONFIG_KEYS,
  metricsEnabled,
  INTEGER_BEARING_CONFIGS,
  refuseMalformedLogging,
} from './shared.js';
import { createTableBucketPreflight } from './table-bucket.js';
import { createNamespacePreflight } from './namespace.js';
import { createTablePreflight } from './table.js';

/**
 * AWS error text stays out of the persisted message (it can name role ARNs). `build` runs twice:
 * keep it side-effect free, with `error` as `cause`.
 */
export function wrapCaughtError(
  this: S3TablesProvider,
  mask: ((text: string) => string) | undefined,
  error: unknown,
  build: (text: string) => ProvisioningError
): ProvisioningError {
  const failure = describeAwsFailure(error);
  if (!(error instanceof Error) || !failure.redacted) return build(failure.detail);
  const m = mask ?? ((text: string) => text);
  this.logger.debug(m(build(m(failure.detail)).message));
  return markRedactedCause(build(`${m(failure.summary)}${relayedNameCollision(failure.detail)}`));
}

export function getClient(this: S3TablesProvider): S3TablesClient {
  if (!this.client) {
    this.client = new S3TablesClient({
      ...ambientClientDefaults(),
      ...(this.providerRegion ? { region: this.providerRegion } : {}),
    });
    this.createClient = withoutServerErrorRetries(
      new S3TablesClient({
        ...ambientClientDefaults(),
        ...(this.providerRegion ? { region: this.providerRegion } : {}),
      })
    );
  }
  return this.client;
}

/**
 * No SDK 5xx retry: these creates have no idempotency token, so a replay collides with its own
 * resource. getClient() builds this client too.
 */
export function getCreateClient(this: S3TablesProvider): S3TablesClient {
  this.getClient();
  return this.createClient as S3TablesClient;
}

export async function create(
  this: S3TablesProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  switch (resourceType) {
    case 'AWS::S3Tables::TableBucket':
      return this.createTableBucket(logicalId, resourceType, properties, context);
    case 'AWS::S3Tables::Namespace':
      return this.createNamespace(logicalId, resourceType, properties, context);
    case 'AWS::S3Tables::Table':
      return this.createTable(logicalId, resourceType, properties, context);
    default:
      throw new ProvisioningError(
        `Unsupported resource type: ${resourceType}`,
        resourceType,
        logicalId
      );
  }
}

export function refuseCreate(
  this: S3TablesProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): void {
  switch (resourceType) {
    case 'AWS::S3Tables::TableBucket':
      createTableBucketPreflight.call(this, logicalId, resourceType, properties, context);
      return;
    case 'AWS::S3Tables::Namespace':
      createNamespacePreflight.call(this, logicalId, resourceType, properties, context);
      return;
    case 'AWS::S3Tables::Table':
      createTablePreflight.call(this, logicalId, resourceType, properties, context);
      return;
  }
}

export async function update(
  this: S3TablesProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  assertRegionMatch(
    context?.expectedRegion ? await this.getClient().config.region() : undefined,
    context?.expectedRegion,
    resourceType,
    logicalId,
    physicalId,
    'pre-update'
  );
  if (resourceType === 'AWS::S3Tables::Table' || resourceType === 'AWS::S3Tables::TableBucket') {
    refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
  }
  for (const key of UPDATABLE_CONFIG_KEYS[resourceType] ?? []) {
    desiredObject(properties, key, resourceType, logicalId, physicalId);
  }
  for (const [key, convert] of INTEGER_BEARING_CONFIGS[resourceType] ?? []) {
    const value = desiredObject(properties, key, resourceType, logicalId, physicalId);
    if (value !== undefined) {
      refuseNonIntegers(() => convert(value), key, resourceType, logicalId, physicalId);
    }
  }
  if (resourceType === 'AWS::S3Tables::TableBucket') {
    metricsEnabled(
      recordedObject(properties, 'MetricsConfiguration'),
      resourceType,
      logicalId,
      physicalId
    );
    const logging = recordedObject(properties, 'LoggingConfiguration');
    if (logging !== undefined) {
      refuseMalformedLogging(logging, resourceType, logicalId, physicalId);
    }
  }
  if (
    resourceType === 'AWS::S3Tables::Table' &&
    isDriftRevert(context) &&
    tableStorageClassDiffers(properties, previousProperties)
  ) {
    throw revertReplacementRefusal(
      resourceType,
      logicalId,
      'its create-only property StorageClassConfiguration drifted'
    );
  }
  try {
    return await this.applyUpdate(
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      context?.maskSecrets,
      context?.recordedAttributes,
      (key) => context?.markUnsettled?.(key)
    );
  } catch (error) {
    if (error instanceof CdkdError) throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update S3 Tables resource ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

function tableStorageClassDiffers(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>
): boolean {
  const desired = recordedObject(properties, 'StorageClassConfiguration')?.['StorageClass'];
  const previous = recordedObject(previousProperties, 'StorageClassConfiguration')?.[
    'StorageClass'
  ];
  return typeof desired === 'string' && typeof previous === 'string' && desired !== previous;
}

export async function applyUpdate(
  this: S3TablesProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  mask: ((text: string) => string) | undefined,
  recordedAttributes: Readonly<Record<string, unknown>> | undefined,
  markUnsettled: (key: string) => void
): Promise<ResourceUpdateResult> {
  if (resourceType === 'AWS::S3Tables::Table') {
    const rename = await this.planTableRename(
      logicalId,
      physicalId,
      resourceType,
      properties,
      mask
    );
    // Rename LAST: a failure before it leaves the record naming the table AWS still has.
    await this.applyTableTagsDiff(
      logicalId,
      physicalId,
      resourceType,
      previousProperties['Tags'],
      properties['Tags'],
      mask
    );
    await this.applyTableMaintenanceUpdate(
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      markUnsettled
    );
    if (rename === undefined) return { physicalId, wasReplaced: false };
    try {
      await this.getClient().send(rename.command);
    } catch (error) {
      if (
        !(error instanceof NotFoundException) ||
        !(await this.renameAlreadyApplied(rename.target, recordedAttributes))
      ) {
        throw error;
      }
    }
    this.logger.debug(
      safeMsg`Renamed S3 Tables Table ${logicalId}: ${physicalId} -> ${rename.physicalId}`
    );
    return { physicalId: rename.physicalId, wasReplaced: false };
  } else if (resourceType === 'AWS::S3Tables::TableBucket') {
    await this.applyTableBucketTagsDiff(
      logicalId,
      physicalId,
      resourceType,
      previousProperties['Tags'],
      properties['Tags'],
      mask
    );
    await this.applyTableBucketConfigUpdate(
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      markUnsettled
    );
  } else {
    this.logger.debug(`Update is no-op for ${resourceType} ${logicalId}`);
  }
  return { physicalId, wasReplaced: false };
}

export async function deleteImpl(
  this: S3TablesProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  _properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void> {
  assertRegionMatch(
    context?.expectedRegion ? await this.getClient().config.region() : undefined,
    context?.expectedRegion,
    resourceType,
    logicalId,
    physicalId,
    'pre-delete'
  );
  switch (resourceType) {
    case 'AWS::S3Tables::TableBucket':
      return this.deleteTableBucket(logicalId, physicalId, resourceType, context);
    case 'AWS::S3Tables::Namespace':
      return this.deleteNamespace(logicalId, physicalId, resourceType, context);
    case 'AWS::S3Tables::Table':
      return this.deleteTable(logicalId, physicalId, resourceType, context);
    default:
      throw new ProvisioningError(
        `Unsupported resource type: ${resourceType}`,
        resourceType,
        logicalId,
        physicalId
      );
  }
}

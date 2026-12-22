import {
  CreateBucketCommand,
  PutBucketEncryptionCommand,
  DeleteBucketEncryptionCommand,
  PutBucketLifecycleConfigurationCommand,
  DeleteBucketLifecycleCommand,
  PutBucketMetricsConfigurationCommand,
  DeleteBucketMetricsConfigurationCommand,
  PutBucketInventoryConfigurationCommand,
  DeleteBucketInventoryConfigurationCommand,
  type DataRedundancy,
  type Tag,
} from '@aws-sdk/client-s3';
import { replayWarn, requireConfigString } from '../../config-shape.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { generatedNameFor } from '../../resource-name.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import type { ResourceCreateResult, CreateContext } from '../../../types/resource.js';
import { markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import type { S3DirectoryBucketProvider } from '../s3-directory-bucket-provider.js';
import {
  sameJson,
  encryptionToSdk,
  lifecycleToSdk,
  recordedItems,
  desiredConfigurations,
  configurationRefuser,
} from './configurations.js';
import type { Refuse, DesiredConfigurations } from './configurations.js';
import { throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';

export function createPreflight(
  this: S3DirectoryBucketProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): { desiredTags: Tag[]; configs: DesiredConfigurations; dataRedundancy: string } {
  const desiredTags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);
  const configs = desiredConfigurations(
    properties,
    configurationRefuser(resourceType, logicalId),
    replayWarn(this.logger, context).onUnusable
  );

  // A state-record replay cannot be fixed from the template, so it warns instead of refusing.
  const dataRedundancy = requireConfigString(
    properties['DataRedundancy'],
    'SingleAvailabilityZone',
    'AWS::S3Express::DirectoryBucket DataRedundancy',
    replayWarn(this.logger, context)
  );
  return { desiredTags, configs, dataRedundancy };
}

export async function create(
  this: S3DirectoryBucketProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating S3 Express Directory Bucket ${logicalId}`);
  const { desiredTags, configs, dataRedundancy } = createPreflight.call(
    this,
    logicalId,
    resourceType,
    properties,
    context
  );
  const cfnLocationName = properties['LocationName'] as string | undefined;
  const azName = cfnLocationName?.replace(/--x-s3$/, '') || 'us-east-1a';

  const azId = await this.getAzId(azName);

  let bucketName = properties['BucketName'] as string | undefined;
  if (!bucketName) {
    bucketName = generatedNameFor('AWS::S3Express::DirectoryBucket', logicalId, {
      zoneId: azId,
    });
  }

  const tags: Tag[] = desiredTags;
  const includeTags = tags.length > 0;

  let bucketCreated = false;
  try {
    // Resolve attributes (STS lookup) before CreateBucket, so it cannot fail after the bucket
    // exists and leave it unrecorded.
    const attributes = await this.buildAttributes(bucketName);

    await (
      await this.getCreateClient()
    ).send(
      new CreateBucketCommand({
        Bucket: bucketName,
        CreateBucketConfiguration: {
          Bucket: {
            Type: 'Directory',
            DataRedundancy: dataRedundancy as DataRedundancy,
          },
          Location: {
            Name: azId,
            Type: dataRedundancy === 'SingleLocalZone' ? 'LocalZone' : 'AvailabilityZone',
          },
          ...(includeTags ? { Tags: tags } : {}),
        },
      })
    );
    bucketCreated = true;
    this.logger.debug(`Created S3 Express Directory Bucket: ${bucketName}`);

    await this.applyConfigurations(bucketName, configs, properties, {}, true);

    return {
      physicalId: bucketName,
      attributes,
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapCaughtError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create S3 Express Directory Bucket ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          bucketName,
          cause
        )
    );
    if (bucketCreated) markCreatedBeforeFailure(thrown, logicalId, resourceType, bucketName);
    throw thrown;
  }
}

export async function applyConfigurations(
  this: S3DirectoryBucketProvider,
  bucketName: string,
  desired: DesiredConfigurations,
  desiredRaw: Record<string, unknown>,
  previousRaw: Record<string, unknown>,
  creating: boolean,
  // Call before each write, so a later failure leaves the written keys unsettled.
  markUnsettled: (key: string) => void = () => {}
): Promise<void> {
  const changed = (desiredValue: unknown, previousValue: unknown): boolean =>
    creating || !sameJson(desiredValue, previousValue);
  const holds = (value: unknown, toSdk: (v: unknown, refuse: Refuse) => unknown): boolean => {
    try {
      return (
        toSdk(value, () => {
          throw new Error('malformed');
        }) !== undefined
      );
    } catch {
      return true;
    }
  };

  if (changed(desiredRaw['BucketEncryption'], previousRaw['BucketEncryption'])) {
    if (desired.encryption) {
      markUnsettled('BucketEncryption');
      await this.s3Client.send(
        new PutBucketEncryptionCommand({
          Bucket: bucketName,
          ServerSideEncryptionConfiguration: desired.encryption,
        })
      );
    } else if (!creating && holds(previousRaw['BucketEncryption'], encryptionToSdk)) {
      markUnsettled('BucketEncryption');
      await this.s3Client.send(new DeleteBucketEncryptionCommand({ Bucket: bucketName }));
      this.logger.debug('Sent DeleteBucketEncryption: the default encryption is back to SSE-S3');
    }
  }

  if (changed(desiredRaw['LifecycleConfiguration'], previousRaw['LifecycleConfiguration'])) {
    if (desired.lifecycle) {
      markUnsettled('LifecycleConfiguration');
      await this.s3Client.send(
        new PutBucketLifecycleConfigurationCommand({
          Bucket: bucketName,
          LifecycleConfiguration: desired.lifecycle,
        })
      );
    } else if (!creating && holds(previousRaw['LifecycleConfiguration'], lifecycleToSdk)) {
      markUnsettled('LifecycleConfiguration');
      await this.s3Client.send(new DeleteBucketLifecycleCommand({ Bucket: bucketName }));
      this.logger.debug('Sent DeleteBucketLifecycle: every lifecycle rule is removed');
    }
  }

  const desiredMetrics = recordedItems(desiredRaw['MetricsConfigurations']);
  const previousMetrics = creating
    ? new Map<string, unknown>()
    : recordedItems(previousRaw['MetricsConfigurations']);
  for (const [id, config] of desired.metrics) {
    throwIfDeadlineExpired();
    if (previousMetrics.has(id) && sameJson(previousMetrics.get(id), desiredMetrics.get(id))) {
      continue;
    }
    markUnsettled('MetricsConfigurations');
    throwIfDeadlineExpired();
    await this.s3Client.send(
      new PutBucketMetricsConfigurationCommand({
        Bucket: bucketName,
        Id: id,
        MetricsConfiguration: config,
      })
    );
  }
  for (const id of previousMetrics.keys()) {
    if (desired.metrics.has(id)) continue;
    markUnsettled('MetricsConfigurations');
    throwIfDeadlineExpired();
    await this.deleteItemIdempotently(
      new DeleteBucketMetricsConfigurationCommand({ Bucket: bucketName, Id: id })
    );
  }

  const desiredInventory = recordedItems(desiredRaw['InventoryConfigurations']);
  const previousInventory = creating
    ? new Map<string, unknown>()
    : recordedItems(previousRaw['InventoryConfigurations']);
  for (const [id, config] of desired.inventory) {
    throwIfDeadlineExpired();
    if (
      previousInventory.has(id) &&
      sameJson(previousInventory.get(id), desiredInventory.get(id))
    ) {
      continue;
    }
    markUnsettled('InventoryConfigurations');
    throwIfDeadlineExpired();
    await this.s3Client.send(
      new PutBucketInventoryConfigurationCommand({
        Bucket: bucketName,
        Id: id,
        InventoryConfiguration: config,
      })
    );
  }
  for (const id of previousInventory.keys()) {
    if (desired.inventory.has(id)) continue;
    markUnsettled('InventoryConfigurations');
    throwIfDeadlineExpired();
    await this.deleteItemIdempotently(
      new DeleteBucketInventoryConfigurationCommand({ Bucket: bucketName, Id: id })
    );
  }
}

/**
 * An already-gone item counts as deleted: a retried update() re-sends Deletes with the same
 * `previousProperties`.
 */
export async function deleteItemIdempotently(
  this: S3DirectoryBucketProvider,
  command: DeleteBucketMetricsConfigurationCommand | DeleteBucketInventoryConfigurationCommand
): Promise<void> {
  try {
    if (command instanceof DeleteBucketMetricsConfigurationCommand) {
      await this.s3Client.send(command);
    } else {
      await this.s3Client.send(command);
    }
  } catch (error) {
    if (error instanceof Error && error.name === 'NoSuchConfiguration') {
      this.logger.debug('A configuration this update deletes is already gone');
      return;
    }
    throw error;
  }
}

import {
  HeadBucketCommand,
  GetBucketEncryptionCommand,
  GetBucketLifecycleConfigurationCommand,
  ListBucketMetricsConfigurationsCommand,
  ListBucketInventoryConfigurationsCommand,
} from '@aws-sdk/client-s3';
import { ListTagsForResourceCommand } from '@aws-sdk/client-s3-control';
import { normalizeAwsTagsToCfn, resolveExplicitPhysicalId } from '../../import-helpers.js';
import type {
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
} from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import type { S3DirectoryBucketProvider } from '../s3-directory-bucket-provider.js';
import {
  encryptionFromSdk,
  lifecycleFromSdk,
  metricsFromSdk,
  inventoryFromSdk,
  CONFIGURATION_READ_ACTIONS,
} from './configurations.js';

/** A failed read must throw: an omitted key reads as removed to `cdkd drift`. */
export async function readState(
  this: S3DirectoryBucketProvider,
  physicalId: string
): Promise<Record<string, unknown> | ResourceNotFound> {
  let locationType: string | undefined;
  try {
    const head = await this.s3Client.send(new HeadBucketCommand({ Bucket: physicalId }));
    locationType = head?.BucketLocationType;
  } catch (err) {
    const e = err as { name?: string };
    if (e.name === 'NotFound' || e.name === 'NoSuchBucket' || e.name === 'BucketNotFound') {
      return RESOURCE_NOT_FOUND;
    }
    throw err;
  }

  const result: Record<string, unknown> = {
    BucketName: physicalId,
  };

  if (physicalId.endsWith('--x-s3')) {
    result['DataRedundancy'] =
      locationType === 'LocalZone' ? 'SingleLocalZone' : 'SingleAvailabilityZone';
  }

  result['Tags'] = await this.readTags(physicalId);

  const reads: Array<[string, () => Promise<unknown>]> = [
    ['BucketEncryption', () => this.readEncryption(physicalId)],
    ['LifecycleConfiguration', () => this.readLifecycle(physicalId)],
    ['MetricsConfigurations', () => this.readMetrics(physicalId)],
    ['InventoryConfigurations', () => this.readInventory(physicalId)],
  ];
  const values = await Promise.all(
    reads.map(([key, read]) =>
      read().catch((error: unknown) => {
        const name = (error as { name?: unknown } | undefined)?.name;
        if (name === 'AccessDenied' || name === 'AccessDeniedException') {
          // Must be a plain Error: unsettled convergence passes a ProvisioningError through
          // without adding its context.
          throw new Error(
            `Reading ${key} of an S3 Express directory bucket needs ` +
              `${CONFIGURATION_READ_ACTIONS[key]}: grant it to read the bucket back`,
            { cause: error }
          );
        }
        throw error;
      })
    )
  );
  values.forEach((value, i) => {
    result[reads[i]![0]] = value;
  });

  return result;
}

export async function readEncryption(
  this: S3DirectoryBucketProvider,
  bucket: string
): Promise<Record<string, unknown>> {
  try {
    const resp = await this.s3Client.send(new GetBucketEncryptionCommand({ Bucket: bucket }));
    return encryptionFromSdk(resp.ServerSideEncryptionConfiguration?.Rules ?? []);
  } catch (err) {
    if ((err as { name?: string }).name === 'ServerSideEncryptionConfigurationNotFoundError') {
      return { ServerSideEncryptionConfiguration: [] };
    }
    throw err;
  }
}

export async function readLifecycle(
  this: S3DirectoryBucketProvider,
  bucket: string
): Promise<Record<string, unknown>> {
  try {
    const resp = await this.s3Client.send(
      new GetBucketLifecycleConfigurationCommand({ Bucket: bucket })
    );
    return lifecycleFromSdk(resp.Rules ?? []);
  } catch (err) {
    if ((err as { name?: string }).name === 'NoSuchLifecycleConfiguration') {
      return { Rules: [] };
    }
    throw err;
  }
}

export async function readMetrics(
  this: S3DirectoryBucketProvider,
  bucket: string
): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  let token: string | undefined;
  do {
    const resp = await this.s3Client.send(
      new ListBucketMetricsConfigurationsCommand({ Bucket: bucket, ContinuationToken: token })
    );
    for (const item of resp.MetricsConfigurationList ?? []) out.push(metricsFromSdk(item));
    token = resp.IsTruncated ? resp.NextContinuationToken : undefined;
  } while (token);
  return out;
}

export async function readInventory(
  this: S3DirectoryBucketProvider,
  bucket: string
): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  let token: string | undefined;
  do {
    const resp = await this.s3Client.send(
      new ListBucketInventoryConfigurationsCommand({ Bucket: bucket, ContinuationToken: token })
    );
    for (const item of resp.InventoryConfigurationList ?? []) out.push(inventoryFromSdk(item));
    token = resp.IsTruncated ? resp.NextContinuationToken : undefined;
  } while (token);
  return out;
}

export async function readTags(
  this: S3DirectoryBucketProvider,
  bucketName: string
): Promise<Array<{ Key: string; Value: string }>> {
  const accountId = await this.getAccountId();
  const resourceArn = await this.buildBucketArn(bucketName, accountId);
  const resp = await this.getS3ControlClient().send(
    new ListTagsForResourceCommand({ AccountId: accountId, ResourceArn: resourceArn })
  );
  return normalizeAwsTagsToCfn(resp.Tags);
}

export async function importImpl(
  this: S3DirectoryBucketProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  const explicit = resolveExplicitPhysicalId(input, 'BucketName');
  if (explicit) {
    try {
      const { BucketArn } = await this.s3Client.send(new HeadBucketCommand({ Bucket: explicit }));
      return {
        physicalId: explicit,
        attributes: BucketArn ? { Arn: BucketArn } : await this.buildAttributes(explicit),
      };
    } catch (err) {
      const e = err as { name?: string };
      if (e.name === 'NotFound' || e.name === 'NoSuchBucket') return null;
      throw err;
    }
  }

  // No tag walk: AWS rejects `aws:`-prefixed tag writes, so `aws:cdk:path` never exists on a
  // resource.
  return null;
}

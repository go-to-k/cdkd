import {
  DeleteBucketCommand,
  ListObjectsV2Command,
  DeleteObjectsCommand,
} from '@aws-sdk/client-s3';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { LISTING_ENCODING_TYPE, decodeListingKey } from '../../../utils/s3-listing-keys.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { S3_AUTO_DELETE_OBJECTS_TAG, hasCdkAutoDeleteTag } from '../../data-delete-intent.js';
import { renderDisableCommand } from '../../replacement-protection-advice.js';
import { maskerOrIdentity, type MaskerFn } from '../../masked-retry-logger.js';
import { markNotGone } from '../../not-gone.js';
import { displayIdent, displaySafe } from '../../../utils/display-safe.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import type { S3DirectoryBucketProvider } from '../s3-directory-bucket-provider.js';
import { throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';

/**
 * This text is persisted. Omit the command for a secret, empty, `/`-containing or
 * sanitizer-altered name: it could leak or empty another bucket.
 */
function notEmptyRefusalMessage(bucketName: string, maskSecrets: MaskerFn | undefined): string {
  const mask = maskerOrIdentity(maskSecrets);
  const secretDerived = mask(bucketName) !== bucketName;
  const nameable =
    bucketName !== '' &&
    !bucketName.includes('/') &&
    displaySafe(bucketName, { asciiOnly: true }) === bucketName;
  // Mask the bare name: the masker's whole-value match catches secrets below its substring floor.
  const command =
    nameable && !secretDerived
      ? renderDisableCommand({
          before: 'aws s3 rm',
          identifier: `s3://${bucketName}`,
          after: '--recursive',
        })
      : '';
  const remedy = command
    ? `Delete all objects first (e.g. ${command}) and destroy again.`
    : secretDerived
      ? 'Delete all objects first, via the console, and destroy again: the bucket name is ' +
        'derived from a secret, so cdkd does not print it.'
      : 'Delete all objects first, via the console, and destroy again: the bucket name cdkd ' +
        'recorded cannot be reproduced safely on a command line, so any command shown here could ' +
        'act on a different bucket or run part of the name as shell.';
  return mask(
    `bucket ${displayIdent(mask(bucketName))} is not empty. Matching CloudFormation, cdkd does not ` +
      `delete a non-empty directory bucket without an explicit opt-in. ${remedy}`
  );
}

export async function deleteImpl(
  this: S3DirectoryBucketProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void> {
  const mask = maskerOrIdentity(context?.maskSecrets);
  this.logger.debug(mask(`Deleting S3 Express Directory Bucket ${logicalId}: ${mask(physicalId)}`));
  assertRegionMatch(
    context?.expectedRegion ? await this.s3Client.config.region() : undefined,
    context?.expectedRegion,
    resourceType,
    logicalId,
    physicalId,
    'pre-delete'
  );

  const allowAutoEmpty =
    context?.forceDataDelete === true ||
    hasCdkAutoDeleteTag(properties, S3_AUTO_DELETE_OBJECTS_TAG);

  try {
    await this.deleteBucketWithEmptyRetry(
      logicalId,
      physicalId,
      allowAutoEmpty,
      context?.maskSecrets
    );
  } catch (error) {
    if (
      error instanceof Error &&
      (error.name === 'NoSuchBucket' || error.name === 'BucketNotFound')
    ) {
      const clientRegion = await this.s3Client.config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(mask(`Bucket ${mask(physicalId)} does not exist, skipping deletion`));
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapCaughtError(
      mask,
      error,
      (text) =>
        new ProvisioningError(
          mask(`Failed to delete S3 Express Directory Bucket ${logicalId}: ${text}`),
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
}

export async function deleteBucketWithEmptyRetry(
  this: S3DirectoryBucketProvider,
  logicalId: string,
  bucketName: string,
  allowAutoEmpty: boolean,
  maskSecrets: MaskerFn | undefined
): Promise<void> {
  const mask = maskerOrIdentity(maskSecrets);
  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    throwIfDeadlineExpired();
    try {
      await this.s3Client.send(new DeleteBucketCommand({ Bucket: bucketName }));
      this.logger.debug(`Successfully deleted S3 Express Directory Bucket ${logicalId}`);
      return;
    } catch (error) {
      // Use `.detail`, not `.summary`: the substring test below matches AWS's own wording.
      const msg = describeAwsFailure(error).detail;
      if (msg.includes('not empty') || msg.includes('BucketNotEmpty')) {
        if (!allowAutoEmpty) {
          throw markNonRetryable(new Error(notEmptyRefusalMessage(bucketName, maskSecrets)));
        }
        this.logger.info(
          mask(
            `Directory bucket ${mask(bucketName)} not empty (attempt ${attempt}/${maxAttempts}), emptying (auto-delete opt-in present)...`
          )
        );
        throwIfDeadlineExpired();
        await this.emptyBucket(bucketName, mask);
        continue;
      }
      throw error;
    }
  }
  throwIfDeadlineExpired();
  await this.s3Client.send(new DeleteBucketCommand({ Bucket: bucketName }));
  this.logger.debug(`Successfully deleted S3 Express Directory Bucket ${logicalId}`);
}

export async function emptyBucket(
  this: S3DirectoryBucketProvider,
  bucketName: string,
  mask: MaskerFn
): Promise<void> {
  let continuationToken: string | undefined;

  do {
    const listResponse = await this.s3Client.send(
      new ListObjectsV2Command({
        // Without this encoding, a CR in a key becomes an LF.
        EncodingType: LISTING_ENCODING_TYPE,
        Bucket: bucketName,
        MaxKeys: 1000,
        ContinuationToken: continuationToken,
      })
    );

    const objects = listResponse.Contents;
    if (objects && objects.length > 0) {
      throwIfDeadlineExpired();
      await this.s3Client.send(
        new DeleteObjectsCommand({
          Bucket: bucketName,
          Delete: {
            Objects: objects.map((obj) => ({ Key: decodeListingKey(obj.Key) })),
            Quiet: true,
          },
        })
      );
      this.logger.debug(mask(`Deleted ${objects.length} objects from bucket ${mask(bucketName)}`));
    }

    continuationToken = listResponse.IsTruncated ? listResponse.NextContinuationToken : undefined;
  } while (continuationToken);
}

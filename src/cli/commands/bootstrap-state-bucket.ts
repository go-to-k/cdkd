import {
  CreateBucketCommand,
  PutBucketPolicyCommand,
  PutBucketVersioningCommand,
  type BucketLocationConstraint,
  type S3Client,
} from '@aws-sdk/client-s3';

import { getLogger } from '../../utils/logger.js';
import { buildDenyExternalAccessPolicy } from '../../utils/deny-external-access-policy.js';
import {
  applyCustomResourceResponseExpiration,
  customResourceResponseExpirationWarning,
  CUSTOM_RESOURCE_RESPONSE_EXPIRATION_DAYS,
  CUSTOM_RESOURCE_RESPONSE_LIFECYCLE_RULE_ID,
} from '../../state/state-bucket-lifecycle.js';
import { CUSTOM_RESOURCE_RESPONSE_PREFIX } from '../../state/state-prefix.js';
import { safeMsg } from '../../utils/display-safe.js';
import {
  applyBucketDefaultEncryption,
  describeKmsDefault,
  readBucketKmsDefaultEncryption,
  type KmsDefaultEncryption,
} from '../../utils/bucket-default-encryption.js';
import { CdkdError } from '../../utils/error-handler.js';

/**
 * The state-bucket half of `cdkd bootstrap`, shared with the `--aws-emulator`
 * auto-bootstrap of `cdkd deploy` / `cdkd import` (go-to-k/cdkd#6186) so both
 * create and configure the bucket the same way.
 *
 * `report` receives the progress lines (`cdkd bootstrap` prints them at info;
 * the auto-bootstrap prints one summary line of its own and these at debug).
 * Warnings always go to the logger's warn.
 */
export interface StateBucketSetupArgs {
  /** The client that creates and configures the bucket. */
  s3: S3Client;
  bucketName: string;
  accountId: string;
  /** The region the bucket is created in (its `LocationConstraint`). */
  region: string;
  report: (message: string) => void;
}

/** What the encryption step of {@link configureStateBucket} needs beyond the bucket. */
export interface StateBucketEncryptionArgs {
  /** cdkd created the bucket in this run (no default of the user's to keep). */
  created: boolean;
  /** `--state-kms-key-id`, resolved to the key ARN (go-to-k/cdkd#8829). */
  kmsKeyArn?: string;
}

/** `CreateBucket`, with the `LocationConstraint` every region but us-east-1 needs. */
export async function createStateBucket(args: StateBucketSetupArgs): Promise<void> {
  const { s3, bucketName, region, report } = args;
  report(`Creating S3 bucket: ${bucketName} in region ${region}`);

  const createBucketParams: {
    Bucket: string;
    CreateBucketConfiguration?: {
      LocationConstraint: BucketLocationConstraint;
    };
  } = {
    Bucket: bucketName,
  };

  // For regions other than us-east-1, LocationConstraint is required
  if (region !== 'us-east-1') {
    createBucketParams.CreateBucketConfiguration = {
      LocationConstraint: region as BucketLocationConstraint,
    };
  }

  await s3.send(new CreateBucketCommand(createBucketParams));
  report(`✓ Created S3 bucket: ${bucketName}`);
}

/**
 * The state bucket's default encryption (go-to-k/cdkd#8828, #8829): the
 * `--state-kms-key-id` key when given, and otherwise nothing -- a new bucket
 * keeps S3's SSE-S3 default and an existing bucket's default is never written
 * over unless asked, so `--force` cannot turn a KMS default back into SSE-S3.
 *
 * An explicit key on an existing DSSE-KMS bucket keeps DSSE-KMS (only the key
 * changes); the current default is read for that, and an unreadable one is
 * refused rather than risk the downgrade.
 */
export async function applyStateBucketEncryption(
  args: StateBucketSetupArgs & StateBucketEncryptionArgs
): Promise<void> {
  const { s3, bucketName, accountId, report, created, kmsKeyArn } = args;
  getLogger().debug('Setting bucket encryption...');
  let kms: KmsDefaultEncryption | undefined;
  if (kmsKeyArn !== undefined) {
    kms = { algorithm: 'aws:kms', keyId: kmsKeyArn };
    // Read even a bucket this run created: in us-east-1 CreateBucket also
    // answers 200 for one a concurrent run already set up (with DSSE-KMS, say).
    const current = await readBucketKmsDefaultEncryption(s3, bucketName, accountId);
    if (current.kind === 'unread') {
      throw new CdkdError(
        safeMsg`Could not read the default encryption of ${bucketName} (${current.reason}), ` +
          'so --state-kms-key-id was not applied: without it cdkd cannot tell whether the bucket ' +
          'uses DSSE-KMS, which the key change must keep. Grant s3:GetEncryptionConfiguration ' +
          'on the bucket and re-run.',
        'STATE_BUCKET_ENCRYPTION_UNREAD'
      );
    }
    if (current.kind === 'kms' && current.kms.algorithm === 'aws:kms:dsse') {
      kms = { algorithm: 'aws:kms:dsse', keyId: kmsKeyArn };
    } else if (current.kind === 'kms' && current.kms.bucketKeyEnabled === false) {
      // A Bucket Key changes the encryption context from the object ARN to
      // the bucket ARN; a key policy conditioned on the former must keep it off.
      kms = { ...kms, bucketKeyEnabled: false };
    }
  }
  const outcome = await applyBucketDefaultEncryption({
    s3,
    bucket: bucketName,
    expectedBucketOwner: accountId,
    created,
    ...(kms !== undefined && { kms }),
  });
  switch (outcome.kind) {
    case 'kms-applied':
      report(safeMsg`✓ Enabled bucket encryption (${describeKmsDefault(outcome.kms)})`);
      break;
    case 's3-default':
      report('✓ Bucket encryption: SSE-S3 (the S3 default)');
      break;
    case 'unchanged':
      report(
        "✓ Left the bucket's default encryption unchanged (pass --state-kms-key-id to set a KMS key)"
      );
      break;
  }
}

/**
 * Versioning, default encryption, the deny-external-access policy and the
 * custom-resource response lifecycle rule.
 */
export async function configureStateBucket(
  args: StateBucketSetupArgs & StateBucketEncryptionArgs
): Promise<void> {
  const { s3, bucketName, accountId, report } = args;
  const logger = getLogger();

  // On an existing bucket (--force) the encryption step goes first, so
  // --state-kms-key-id on an unreadable bucket refuses before any other change.
  // On a bucket this run created it goes last, so a refusal there leaves the
  // bucket versioned and account-only rather than half set up.
  if (!args.created) await applyStateBucketEncryption(args);

  // Enable versioning
  logger.debug('Enabling bucket versioning...');
  await s3.send(
    new PutBucketVersioningCommand({
      Bucket: bucketName,
      ExpectedBucketOwner: accountId,
      VersioningConfiguration: {
        Status: 'Enabled',
      },
    })
  );
  report('✓ Enabled bucket versioning');

  // Set bucket policy to deny external access.
  //
  // The partition comes from the CLIENT that writes the policy, never from
  // the caller's `region` value. That value can fall back to a HARDCODED
  // `us-east-1`, while a region-less client lets the SDK chain resolve it —
  // which reads `~/.aws/config`'s profile region and `AWS_DEFAULT_REGION`.
  // So a GovCloud / China user with `region = us-gov-west-1` in their profile
  // and no `AWS_REGION` would get partition `aws` -> an inert deny on an
  // `aws-us-gov` bucket: issue #1794's exact failure mode. The client is
  // authoritative either way: on the existing-bucket path it is the client
  // region-corrected FOR this bucket, and on the first-time path it is the
  // client that CREATED the bucket — so the bucket is in its partition by
  // construction.
  logger.debug('Setting bucket policy...');
  const bucketPolicy = buildDenyExternalAccessPolicy(
    bucketName,
    accountId,
    await s3.config.region()
  );

  await s3.send(
    new PutBucketPolicyCommand({
      Bucket: bucketName,
      ExpectedBucketOwner: accountId,
      Policy: JSON.stringify(bucketPolicy),
    })
  );
  report('✓ Set bucket policy (deny external access)');

  // Issue #2353: expire custom-resource response objects after one day.
  // A read-merge-write that keeps every existing lifecycle rule, and a
  // warning rather than a failure when it cannot run: a bootstrap that
  // used to succeed without the lifecycle permissions still succeeds.
  // Buckets bootstrapped before this get the rule from their first
  // custom-resource deploy instead (`CustomResourceProvider`).
  logger.debug('Setting custom-resource response lifecycle rule...');
  const lifecycle = await applyCustomResourceResponseExpiration(s3, bucketName, {
    expectedBucketOwner: accountId,
  });
  if (lifecycle.status === 'failed' || lifecycle.status === 'refused') {
    logger.warn(customResourceResponseExpirationWarning(bucketName, lifecycle));
  } else if (lifecycle.status === 'added') {
    report(
      safeMsg`✓ Set lifecycle rule (expire ${CUSTOM_RESOURCE_RESPONSE_PREFIX}/ responses after ${CUSTOM_RESOURCE_RESPONSE_EXPIRATION_DAYS} day)`
    );
  } else {
    report(
      safeMsg`✓ Lifecycle rule ${CUSTOM_RESOURCE_RESPONSE_LIFECYCLE_RULE_ID} already present (left unchanged)`
    );
  }

  if (args.created) await applyStateBucketEncryption(args);
}

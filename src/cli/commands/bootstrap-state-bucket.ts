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

export interface StateBucketSetupArgs {
  s3: S3Client;
  bucketName: string;
  accountId: string;
  region: string;
  report: (message: string) => void;
}

export interface StateBucketEncryptionArgs {
  created: boolean;
  kmsKeyArn?: string;
}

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

  if (region !== 'us-east-1') {
    createBucketParams.CreateBucketConfiguration = {
      LocationConstraint: region as BucketLocationConstraint,
    };
  }

  await s3.send(new CreateBucketCommand(createBucketParams));
  report(`✓ Created S3 bucket: ${bucketName}`);
}

export async function applyStateBucketEncryption(
  args: StateBucketSetupArgs & StateBucketEncryptionArgs
): Promise<void> {
  const { s3, bucketName, accountId, report, created, kmsKeyArn } = args;
  getLogger().debug('Setting bucket encryption...');
  let kms: KmsDefaultEncryption | undefined;
  if (kmsKeyArn !== undefined) {
    kms = { algorithm: 'aws:kms', keyId: kmsKeyArn };
    // Read even a just-created bucket: in us-east-1 CreateBucket returns 200 for one a concurrent
    // run already set up.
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
      // A Bucket Key changes the KMS encryption context to the bucket ARN; key policies on object
      // ARNs need it off.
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

export async function configureStateBucket(
  args: StateBucketSetupArgs & StateBucketEncryptionArgs
): Promise<void> {
  const { s3, bucketName, accountId, report } = args;
  const logger = getLogger();

  // Existing bucket: encrypt first so a refusal changes nothing. New bucket: encrypt last so it is
  // already locked down.
  if (!args.created) await applyStateBucketEncryption(args);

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

  // Partition must come from the client's region, not `region`, which may default to us-east-1 and
  // yield an inert deny.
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

  // Lifecycle failure only warns, so bootstrap still succeeds without lifecycle permissions.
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

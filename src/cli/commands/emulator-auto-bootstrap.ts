import { HeadBucketCommand, type S3Client } from '@aws-sdk/client-s3';
import { GetCallerIdentityCommand, type STSClient } from '@aws-sdk/client-sts';

import { awsEndpointOverrideActive } from '../../utils/aws-client-defaults.js';
import { getLogger } from '../../utils/logger.js';
import { safeMsg } from '../../utils/display-safe.js';
import { CdkdError } from '../../utils/error-handler.js';
import { cdkdRemedy } from '../../utils/pasteable-command.js';
import { getDefaultStateBucketName, resolveStateBucketWithSource } from '../config-loader.js';
import { configureStateBucket, createStateBucket } from './bootstrap-state-bucket.js';
import { stateBucketTagWarning, writeStateBucketOwnershipTag } from './state-bucket-ownership.js';

export async function ensureAwsEmulatorStateBucket(args: {
  cliBucket: string | undefined;
  region: string;
  s3: S3Client;
  sts: STSClient;
}): Promise<string | undefined> {
  if (!awsEndpointOverrideActive()) return undefined;
  const logger = getLogger();

  const identity = await args.sts.send(new GetCallerIdentityCommand({}));
  const accountId = identity.Account!;
  const bucketName =
    resolveStateBucketWithSource(args.cliBucket)?.bucket ?? getDefaultStateBucketName(accountId);

  try {
    await args.s3.send(new HeadBucketCommand({ Bucket: bucketName }));
    return undefined;
  } catch (error) {
    const name = (error as { name?: string }).name;
    if (name !== 'NotFound' && name !== 'NoSuchBucket') return undefined;
  }

  const setup = {
    s3: args.s3,
    bucketName,
    accountId,
    region: args.region,
    report: (message: string) => logger.debug(message),
  };
  try {
    let created = false;
    try {
      await createStateBucket(setup);
      created = true;
      const tagged = await writeStateBucketOwnershipTag(args.s3, bucketName, accountId);
      if (!tagged.ok) logger.debug(stateBucketTagWarning(bucketName, tagged.reason));
    } catch (error) {
      const code = (error as { name?: string }).name;
      if (code !== 'BucketAlreadyOwnedByYou' && code !== 'BucketAlreadyExists') throw error;
    }
    await configureStateBucket({ ...setup, created });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new CdkdError(
      safeMsg`AWS Emulator auto-bootstrap of state bucket ${bucketName} failed: ${msg}. ` +
        `Retry with: ${cdkdRemedy('cdkd bootstrap', '--force')}`,
      'AWS_EMULATOR_BOOTSTRAP_FAILED',
      error instanceof Error ? error : undefined
    );
  }
  logger.info(
    safeMsg`AWS Emulator had no cdkd bootstrap; bootstrapped it (state bucket ${bucketName}).`
  );
  return bucketName;
}

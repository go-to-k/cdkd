import {
  S3Client,
  HeadBucketCommand,
  CreateBucketCommand,
  PutBucketPolicyCommand,
  PutPublicAccessBlockCommand,
  type BucketLocationConstraint,
} from '@aws-sdk/client-s3';
import {
  ECRClient,
  DescribeRepositoriesCommand,
  CreateRepositoryCommand,
  PutImageTagMutabilityCommand,
} from '@aws-sdk/client-ecr';
import { safeMsg } from '../../utils/display-safe.js';
import { getLogger } from '../../utils/logger.js';
import { CdkdError, normalizeAwsError } from '../../utils/error-handler.js';
import type { S3StateBackend } from '../../state/s3-state-backend.js';
import { buildDenyExternalAccessPolicy } from '../../utils/deny-external-access-policy.js';
import {
  applyKeyedBucketEncryption,
  describeKmsDefault,
  type BucketEncryptionOutcome,
} from '../../utils/bucket-default-encryption.js';
import { cdkdRemedy, pasteableCommand, proseQuoted } from '../../utils/pasteable-command.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import {
  ASSET_STORAGE_OWNERSHIP_TAG_KEY,
  ASSET_STORAGE_OWNERSHIP_TAG_VALUE,
  ASSET_SUPPORT_VERSION,
  getCdkdAssetBucketName,
  getCdkdContainerRepoName,
} from './names.js';
import {
  adoptionBasis,
  isAccessDeniedName,
  readBucketOwnershipTag,
  readRepoOwnershipTag,
  readRepoOwnershipTagByArn,
  recordsOwnershipTag,
  refuseCdkBootstrapName,
  refuseUnownableMarker,
  writeBucketOwnershipTag,
  writeRepoOwnershipTag,
  type AdoptionBasis,
  type CloudFormationFactory,
  type TagWrite,
} from './ownership.js';
import { isCrossRegionRedirect, assertAssetBucketRegion } from './bucket-region.js';
import {
  getBootstrapMarkerKey,
  type BootstrapMarker,
  quotedIfPlain,
  shownName,
  droppedMarkerNames,
  bucketNameSubject,
  markerSubject,
  parseBootstrapMarker,
} from './marker.js';
import {
  applyAbortIncompleteMultipartUpload,
  abortIncompleteMultipartWarning,
  ABORT_INCOMPLETE_MULTIPART_DAYS,
} from './lifecycle.js';

export interface EnsureAssetStorageOptions {
  s3Client: S3Client;
  ecrClient: ECRClient;
  stateBackend: S3StateBackend;
  accountId: string;
  region: string;
  force: boolean;
  /** Custom name must not conflict with the existing marker's; auto-create never passes one. */
  assetBucketName?: string;
  containerRepoName?: string;
  /** `--bootstrap-kms-key-id`, resolved to the key ARN; never passed by auto-create. */
  kms?: { keyArn: string; stateBucketName: string };
  /** `--adopt-existing-asset-storage`: take an existing bucket / repo cdkd cannot prove it owns. */
  adoptExisting?: boolean;
  /** The asset bucket may never be the state bucket; auto-create's default names cannot be. */
  stateBucketName?: string;
  /** Asked only when the region's marker names CDK-shaped storage. */
  cloudFormation?: CloudFormationFactory;
}

export function assetKeyOnStateBucketError(bucket: string): CdkdError {
  return new CdkdError(
    safeMsg`The asset bucket ${bucket} is also the state bucket, so --bootstrap-kms-key-id ` +
      "would change the state bucket's encryption. Use --state-kms-key-id for the state bucket, " +
      'or give the asset storage its own bucket.',
    'INVALID_OPTIONS'
  );
}

export function effectiveAssetBucketName(
  requested: string | undefined,
  marker: Pick<BootstrapMarker, 'assetBucket'> | null,
  accountId: string,
  region: string
): string {
  return requested ?? marker?.assetBucket ?? getCdkdAssetBucketName(accountId, region);
}

/**
 * The marker is written last, after both resources exist. Never adopt a bucket this account does
 * not own, nor an existing bucket / repo cdkd cannot prove it owns (ownership.ts `adoptionBasis`).
 */
export async function ensureAssetStorage(
  options: EnsureAssetStorageOptions
): Promise<{ assetBucket: string; containerRepo: string }> {
  const logger = getLogger();
  const { s3Client, ecrClient, stateBackend, accountId, region, force } = options;

  // Uses raw `region` to match the marker write below; fold both together or neither.
  const markerKey = getBootstrapMarkerKey(region);
  let existingMarker: BootstrapMarker | null = null;
  let malformedBody: string | undefined;
  const existingBody = await stateBackend.getRawObject(markerKey);
  if (existingBody !== null) {
    try {
      existingMarker = parseBootstrapMarker(existingBody, markerKey);
    } catch (error) {
      if (error instanceof CdkdError && error.code === 'UNSUPPORTED_BOOTSTRAP_MARKER_VERSION') {
        // A newer-version marker must not be overwritten.
        throw error;
      }
      malformedBody = existingBody;
    }
  }

  if (existingMarker) {
    const conflicts: string[] = [];
    if (options.assetBucketName && options.assetBucketName !== existingMarker.assetBucket) {
      conflicts.push(
        `asset bucket ${quotedIfPlain(existingMarker.assetBucket, 'with a name that is not a plain identifier')} (requested ${quotedIfPlain(options.assetBucketName, 'a name that is not a plain identifier')})`
      );
    }
    if (options.containerRepoName && options.containerRepoName !== existingMarker.containerRepo) {
      conflicts.push(
        `container repo ${quotedIfPlain(existingMarker.containerRepo, 'with a name that is not a plain identifier')} (requested ${quotedIfPlain(options.containerRepoName, 'a name that is not a plain identifier')})`
      );
    }
    if (conflicts.length > 0) {
      throw new CdkdError(
        `Region ${quotedIfPlain(region, 'that is not a plain identifier')} is already bootstrapped with ${conflicts.join(' and ')}. ` +
          `Changing asset storage names would strand the existing storage and every ` +
          `published asset in it — tear the region's asset storage down first, then ` +
          `re-run bootstrap with the new names.` +
          `\nTear it down with: ${
            pasteableCommand('cdkd bootstrap', [
              { literal: '--destroy' },
              { flag: '--region', value: region, hole: 'region' },
            ]).command
          }`,
        'ASSET_STORAGE_NAME_CONFLICT'
      );
    }
  }

  const assetBucket = effectiveAssetBucketName(
    options.assetBucketName,
    existingMarker,
    accountId,
    region
  );
  // The caller's own check read the marker earlier; a concurrent bootstrap may have rewritten it.
  if (options.kms !== undefined && assetBucket === options.kms.stateBucketName) {
    throw assetKeyOnStateBucketError(assetBucket);
  }
  const containerRepo =
    options.containerRepoName ??
    existingMarker?.containerRepo ??
    getCdkdContainerRepoName(accountId, region);
  if (existingMarker) {
    // The names equal the marker's here (the conflict check above), so a CDK-shaped one is
    // storage an earlier cdkd recorded: refused only when CloudFormation owns it.
    await refuseUnownableMarker({
      marker: existingMarker,
      markerKey,
      stateBucket: options.stateBucketName ?? '',
      command: 'cdkd bootstrap',
      s3: s3Client,
      accountId,
      cloudFormation:
        options.cloudFormation ??
        (() => {
          // Fail closed: without a client, CloudFormation ownership cannot be ruled out.
          throw new CdkdError(
            'Cannot check whether a CloudFormation stack owns the CDK-shaped asset storage the ' +
              'bootstrap marker names (no CloudFormation client).',
            'ASSET_STORAGE_OWNERSHIP_UNREAD'
          );
        }),
    });
  } else {
    // A new name of CDK shape is refused outright, before the storage is touched.
    refuseCdkBootstrapName(
      'bucket',
      assetBucket,
      options.assetBucketName !== undefined ? '--asset-bucket' : 'The asset bucket name'
    );
    refuseCdkBootstrapName(
      'repo',
      containerRepo,
      options.containerRepoName !== undefined ? '--container-repo' : 'The repository name'
    );
  }
  if (options.stateBucketName !== undefined && assetBucket === options.stateBucketName) {
    throw new CdkdError(
      safeMsg`The asset bucket ${assetBucket} is also the state bucket. Refusing: ${proseQuoted(cdkdRemedy('cdkd gc'))} and ` +
        `${proseQuoted(cdkdRemedy('cdkd bootstrap', '--destroy'))} delete asset-bucket contents and would delete state. Give ` +
        'the asset storage its own bucket.',
      'INVALID_OPTIONS'
    );
  }
  if (malformedBody !== undefined) {
    logger.warn(
      `${markerSubject(markerKey)} is malformed — rewriting it as part of this bootstrap.` +
        droppedMarkerNames(malformedBody, assetBucket, containerRepo)
    );
  }
  const adopt = options.adoptExisting === true;
  const bucketBasisFor = (): Promise<AdoptionBasis> =>
    adoptionBasis({
      kind: 'bucket',
      name: assetBucket,
      isDefaultName: assetBucket === getCdkdAssetBucketName(accountId, region),
      markerNamesIt: existingMarker !== null,
      markerClaimsTag: existingMarker?.assetBucketTagged === true,
      adopt,
      readTag: () => readBucketOwnershipTag(s3Client, assetBucket, accountId),
    });
  const repoBasisFor = (arn: string | undefined): Promise<AdoptionBasis> =>
    adoptionBasis({
      kind: 'repo',
      name: containerRepo,
      isDefaultName: containerRepo === getCdkdContainerRepoName(accountId, region),
      markerNamesIt: existingMarker !== null,
      markerClaimsTag: existingMarker?.containerRepoTagged === true,
      adopt,
      readTag: () =>
        arn !== undefined
          ? readRepoOwnershipTagByArn(ecrClient, arn)
          : readRepoOwnershipTag(ecrClient, containerRepo),
    });

  let bucketExists = false;
  try {
    await s3Client.send(
      new HeadBucketCommand({ Bucket: assetBucket, ExpectedBucketOwner: accountId })
    );
    bucketExists = true;
    logger.info(`Asset bucket ${shownName(assetBucket)} already exists`);
  } catch (error) {
    const err = error as { name?: string; $metadata?: { httpStatusCode?: number } };
    if (err.name === 'NotFound' || err.name === 'NoSuchBucket') {
      // Will create below.
    } else if (err.$metadata?.httpStatusCode === 403) {
      throw new CdkdError(
        `${bucketNameSubject(assetBucket)} is already taken by a bucket this account ` +
          `does not own (or access is denied). Refusing to adopt it — resolve the ` +
          `naming conflict before re-running 'cdkd bootstrap'.`,
        'ASSET_STORAGE_FOREIGN_BUCKET',
        error as Error
      );
    } else if (isCrossRegionRedirect(error)) {
      await assertAssetBucketRegion(s3Client, assetBucket, region, accountId, error as Error);
      throw normalizeAwsError(error, { bucket: assetBucket, operation: 'HeadBucket' });
    } else {
      throw normalizeAwsError(error, { bucket: assetBucket, operation: 'HeadBucket' });
    }
  }

  // Both refusals come before any write, so a refused repo leaves the bucket untouched.
  let repoExists = false;
  let repoArn: string | undefined;
  try {
    const described = await ecrClient.send(
      new DescribeRepositoriesCommand({ repositoryNames: [containerRepo] })
    );
    repoExists = true;
    repoArn = described?.repositories?.[0]?.repositoryArn;
    logger.info(`Container-asset repository ${shownName(containerRepo)} already exists`);
  } catch (error) {
    const err = error as { name?: string };
    if (err.name !== 'RepositoryNotFoundException') {
      throw error;
    }
  }
  let bucketBasis: AdoptionBasis = bucketExists ? await bucketBasisFor() : 'created';
  let repoBasis: AdoptionBasis = repoExists ? await repoBasisFor(repoArn) : 'created';

  let bucketCreated = false;
  if (!bucketExists) {
    logger.info(`Creating asset bucket: ${shownName(assetBucket)} in region ${region}`);
    try {
      await s3Client.send(
        new CreateBucketCommand({
          Bucket: assetBucket,
          ...(region !== 'us-east-1' && {
            CreateBucketConfiguration: {
              LocationConstraint: region as BucketLocationConstraint,
            },
          }),
        })
      );
      bucketCreated = true;
      logger.info(`✓ Created asset bucket: ${shownName(assetBucket)}`);
    } catch (error) {
      const err = error as { name?: string };
      if (err.name === 'BucketAlreadyOwnedByYou') {
        // Same-region re-create returns 409 everywhere but us-east-1; a 409 can also mean our
        // bucket in another region, so check the region.
        await assertAssetBucketRegion(s3Client, assetBucket, region, accountId, error as Error);
        bucketBasis = await bucketBasisFor();
        logger.info(`Asset bucket ${shownName(assetBucket)} already exists`);
      } else if (err.name === 'BucketAlreadyExists') {
        throw new CdkdError(
          `${bucketNameSubject(assetBucket)} is already taken by another AWS account. ` +
            `Refusing to adopt it — resolve the naming conflict before re-running ` +
            `'cdkd bootstrap'.`,
          'ASSET_STORAGE_FOREIGN_BUCKET',
          error as Error
        );
      } else {
        throw normalizeAwsError(error, { bucket: assetBucket, operation: 'CreateBucket' });
      }
    }
  }

  // No default-encryption write on an existing bucket without the flag: --force must not turn a
  // user's KMS default into SSE-S3.
  const applyEncryption = (): Promise<BucketEncryptionOutcome> =>
    applyKeyedBucketEncryption({
      s3: s3Client,
      bucket: assetBucket,
      expectedBucketOwner: accountId,
      created: bucketCreated,
      ...(options.kms !== undefined && { kmsKeyArn: options.kms.keyArn }),
      flag: '--bootstrap-kms-key-id',
      unreadCode: 'ASSET_BUCKET_ENCRYPTION_UNREAD',
    });
  if (!bucketExists || force) {
    // An existing bucket refuses an unreadable default before any other change; a created one is
    // hardened first, so a refusal leaves it account-only.
    let encryption = bucketCreated ? undefined : await applyEncryption();
    await s3Client.send(
      new PutPublicAccessBlockCommand({
        Bucket: assetBucket,
        ExpectedBucketOwner: accountId,
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        },
      })
    );
    await s3Client.send(
      new PutBucketPolicyCommand({
        Bucket: assetBucket,
        ExpectedBucketOwner: accountId,
        // Take the partition from the client, not `region`: they can differ when --region is
        // absent.
        Policy: JSON.stringify(
          buildDenyExternalAccessPolicy(assetBucket, accountId, await s3Client.config.region())
        ),
      })
    );
    encryption ??= await applyEncryption();
    logger.info(
      safeMsg`✓ Configured asset bucket (${encryptionLabel(encryption)}, public access block, deny external access)`
    );
  } else if (options.kms !== undefined) {
    const encryption = await applyEncryption();
    logger.info(safeMsg`✓ Asset bucket encryption: ${encryptionLabel(encryption)}`);
  }

  const bucketTagWrite =
    bucketBasis === 'tagged'
      ? undefined
      : await writeBucketOwnershipTag(s3Client, assetBucket, accountId);
  if (bucketTagWrite?.ok === false) {
    logger.warn(
      safeMsg`${ownershipTagWarning(`asset bucket ${shownName(assetBucket)}`, bucketTagWrite.reason)}`
    );
  }

  // Warn on failure: bootstrap without lifecycle permissions must still succeed.
  const lifecycle = await applyAbortIncompleteMultipartUpload(s3Client, assetBucket, {
    expectedBucketOwner: accountId,
  });
  if (lifecycle.status === 'failed') {
    logger.warn(abortIncompleteMultipartWarning(assetBucket, lifecycle));
  } else if (lifecycle.status === 'added') {
    logger.info(
      safeMsg`✓ Set asset bucket lifecycle rule (abort incomplete multipart uploads after ${ABORT_INCOMPLETE_MULTIPART_DAYS} day)`
    );
  }

  let repoTagWrite: TagWrite | undefined;
  if (!repoExists) {
    logger.info(`Creating container-asset ECR repository: ${shownName(containerRepo)}`);
    try {
      const created = await createRepository(ecrClient, containerRepo);
      repoArn = created.arn;
      // An untagged retry means tagging was denied; a TagResource would be denied the same way.
      repoTagWrite = created.tagged
        ? { ok: true }
        : { ok: false, reason: 'ecr:TagResource was denied at create' };
      logger.info(`✓ Created container-asset ECR repository: ${shownName(containerRepo)}`);
    } catch (error) {
      const err = error as { name?: string };
      if (err.name === 'RepositoryAlreadyExistsException') {
        repoBasis = await repoBasisFor(undefined);
        logger.info(`Container-asset repository ${shownName(containerRepo)} already exists`);
      } else {
        throw error;
      }
    }
  } else if (force) {
    await ecrClient.send(
      new PutImageTagMutabilityCommand({
        repositoryName: containerRepo,
        imageTagMutability: 'IMMUTABLE',
      })
    );
    logger.info('✓ Configured container-asset repository (immutable tags)');
  }
  if (repoBasis !== 'tagged' && repoTagWrite === undefined) {
    repoArn ??= await describeRepositoryArn(ecrClient, containerRepo);
    repoTagWrite =
      repoArn === undefined
        ? { ok: false, reason: 'ECR returned no repository ARN' }
        : await writeRepoOwnershipTag(ecrClient, repoArn);
  }
  if (repoTagWrite?.ok === false) {
    logger.warn(
      safeMsg`${ownershipTagWarning(`container-asset repository ${shownName(containerRepo)}`, repoTagWrite.reason)}`
    );
  }

  const marker: BootstrapMarker = {
    assetBucket,
    containerRepo,
    assetSupportVersion: ASSET_SUPPORT_VERSION,
    createdAt: new Date().toISOString(),
    ...(recordsOwnershipTag(
      bucketBasis,
      existingMarker?.assetBucketTagged === true,
      bucketTagWrite
    ) && { assetBucketTagged: true }),
    ...(recordsOwnershipTag(
      repoBasis,
      existingMarker?.containerRepoTagged === true,
      repoTagWrite
    ) && { containerRepoTagged: true }),
  };
  await stateBackend.putRawObject(markerKey, JSON.stringify(marker, null, 2));
  logger.info(`✓ Wrote bootstrap marker (${markerKey})`);

  return { assetBucket, containerRepo };
}

/** Tags at create; a role without ecr:TagResource still gets the repository, untagged. */
async function createRepository(
  ecrClient: ECRClient,
  repositoryName: string
): Promise<{ arn: string | undefined; tagged: boolean }> {
  const create = (tagged: boolean) =>
    ecrClient.send(
      new CreateRepositoryCommand({
        repositoryName,
        imageTagMutability: 'IMMUTABLE',
        ...(tagged && {
          tags: [
            { Key: ASSET_STORAGE_OWNERSHIP_TAG_KEY, Value: ASSET_STORAGE_OWNERSHIP_TAG_VALUE },
          ],
        }),
      })
    );
  try {
    const out = await create(true);
    return { arn: out?.repository?.repositoryArn, tagged: true };
  } catch (error) {
    if (!isAccessDeniedName(error)) throw error;
    getLogger().debug(
      safeMsg`CreateRepository with tags was denied (${describeAwsFailure(error).detail}); retrying without tags`
    );
    const out = await create(false);
    return { arn: out?.repository?.repositoryArn, tagged: false };
  }
}

async function describeRepositoryArn(
  ecrClient: ECRClient,
  repositoryName: string
): Promise<string | undefined> {
  try {
    const out = await ecrClient.send(
      new DescribeRepositoriesCommand({ repositoryNames: [repositoryName] })
    );
    return out?.repositories?.[0]?.repositoryArn;
  } catch {
    return undefined;
  }
}

function ownershipTagWarning(subject: string, reason: string): string {
  return (
    `Could not tag the ${subject} with ${ASSET_STORAGE_OWNERSHIP_TAG_KEY}=` +
    `${ASSET_STORAGE_OWNERSHIP_TAG_VALUE} (${reason}). The bootstrap marker stays the record that ` +
    `cdkd owns it; re-run ${proseQuoted(cdkdRemedy('cdkd bootstrap'))} with tagging permissions to add the tag.`
  );
}

function encryptionLabel(outcome: BucketEncryptionOutcome): string {
  switch (outcome.kind) {
    case 'kms-applied':
      return describeKmsDefault(outcome.kms);
    case 's3-default':
      return 'SSE-S3 encryption';
    case 'unchanged':
      return 'default encryption left unchanged';
  }
}

import { Command } from 'commander';
import {
  CopyObjectCommand,
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectsCommand,
  HeadBucketCommand,
  ListObjectVersionsCommand,
  ListObjectsV2Command,
  PutBucketPolicyCommand,
  PutBucketVersioningCommand,
  S3Client,
  type BucketLocationConstraint,
  type _Object,
} from '@aws-sdk/client-s3';
import { GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { commonOptions, statePrefixOption } from '../options.js';
import { getLogger } from '../../utils/logger.js';
import { cdkdRemedy, pasteableCommand, proseQuoted } from '../../utils/pasteable-command.js';
import { confirmOrRefuse } from './confirm-prompt.js';
import { CdkdError, withErrorHandling } from '../../utils/error-handler.js';
import { setAwsClients, AwsClients } from '../../utils/aws-clients.js';
import { applyRoleArnIfSet } from '../../utils/role-arn.js';
import {
  exportInferredRegionForSdk,
  foldRegionOption,
  legacyStateBucketFallbackRegion,
  resolveEffectiveRegion,
} from '../region-options.js';
import { resolveBucketRegion } from '../../utils/aws-region-resolver.js';
import { getDefaultStateBucketName, getLegacyStateBucketName } from '../config-loader.js';
import { expectedOwnerParam } from '../../utils/expected-bucket-owner.js';
import { buildDenyExternalAccessPolicy } from '../../utils/deny-external-access-policy.js';
import {
  applyBucketDefaultEncryption,
  describeKmsDefault,
  readBucketKmsDefaultEncryption,
  type BucketKmsDefaultRead,
  type KmsDefaultEncryption,
} from '../../utils/bucket-default-encryption.js';
import { safeMsg } from '../../utils/display-safe.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { LISTING_ENCODING_TYPE, decodeListingKey } from '../../utils/s3-listing-keys.js';
import { s3ClientDefaults } from '../../utils/s3-client-defaults.js';
import {
  INCLUDE_FOREIGN_OBJECTS_FLAG,
  assertStateBucketHoldsOnlyCdkdObjects,
  stateBucketTagWarning,
  writeStateBucketOwnershipTag,
} from './state-bucket-ownership.js';

interface MigrateOptions {
  region?: string;
  profile?: string;
  roleArn?: string;
  legacyBucket?: string;
  newBucket?: string;
  dryRun: boolean;
  yes: boolean;
  removeLegacy: boolean;
  includeForeignObjects?: boolean;
  statePrefix?: string;
  verbose: boolean;
}

type Logger = ReturnType<typeof getLogger>;

/**
 * Refuses while any lock.json exists; a failed copy keeps the destination; source is deleted only
 * with `--remove-legacy` after a count check.
 */
async function stateMigrateCommand(options: MigrateOptions): Promise<void> {
  const logger = getLogger();
  if (options.verbose) logger.setLevel('debug');
  if (options.includeForeignObjects === true && !options.removeLegacy) {
    throw new CdkdError(
      `${INCLUDE_FOREIGN_OBJECTS_FLAG} requires --remove-legacy: it widens what deleting the ` +
        'source bucket deletes.',
      'INVALID_OPTIONS'
    );
  }

  // Fold `--region` once here so no raw spelling reaches an SDK client, ARN or state key.
  foldRegionOption(options);
  await applyRoleArnIfSet({ roleArn: options.roleArn, region: options.region });

  const effectiveRegion = await resolveEffectiveRegion(options);
  exportInferredRegionForSdk(effectiveRegion);
  const region = effectiveRegion.region;

  const awsClients = new AwsClients({
    region,
    ...(options.profile && { profile: options.profile }),
  });
  setAwsClients(awsClients);

  try {
    const identity = await awsClients.sts.send(new GetCallerIdentityCommand({}));
    const accountId = identity.Account;
    if (!accountId) {
      throw new Error('STS GetCallerIdentity returned no Account id.');
    }

    const newBucket = options.newBucket ?? getDefaultStateBucketName(accountId);

    const probeRegion = 'us-east-1';
    const probe = new S3Client({
      ...ambientClientDefaults(),
      ...s3ClientDefaults(),
      region: probeRegion,
    });
    let legacyBucket: string;
    let sourceRegionLabel = region;
    let sourceExists: boolean;
    try {
      legacyBucket = options.legacyBucket ?? getLegacyStateBucketName(accountId, region);
      const sourceProbe = await probeBucket(probe, legacyBucket);
      sourceExists = sourceProbe !== 'missing';
      // Must pick the same legacy bucket as `resolveStateBucketWithDefault`, or other commands
      // read a different one.
      const fallbackRegion = legacyStateBucketFallbackRegion(effectiveRegion);
      if (options.legacyBucket === undefined && fallbackRegion !== undefined) {
        const fallbackBucket = getLegacyStateBucketName(accountId, fallbackRegion);
        const fallbackProbe =
          fallbackBucket === newBucket ? 'missing' : await probeBucket(probe, fallbackBucket);
        if (
          fallbackProbe !== 'missing' &&
          (!sourceExists ||
            (!(sourceProbe === 'ok' && fallbackProbe === 'access-denied') &&
              (await bucketHasState(probe, fallbackBucket))))
        ) {
          legacyBucket = fallbackBucket;
          sourceRegionLabel = fallbackRegion;
          sourceExists = true;
        }
      }
    } finally {
      probe.destroy();
    }

    if (legacyBucket === newBucket) {
      logger.warn(
        `Source and destination resolve to the same bucket (${legacyBucket}); nothing to do.`
      );
      return;
    }

    logger.info('Migrating state bucket:');
    logger.info(`  source:      ${legacyBucket} (resolved for --region ${sourceRegionLabel})`);
    logger.info(`  destination: ${newBucket}`);

    if (!sourceExists) {
      throw new Error(
        `Source bucket '${legacyBucket}' does not exist. ` +
          `Nothing to migrate. (Tip: run ${proseQuoted(cdkdRemedy('cdkd state info'), '`')} to confirm which bucket cdkd is reading from.)`
      );
    }

    const legacyRegion = await resolveBucketRegion(legacyBucket);
    logger.info(`  source bucket actual region: ${legacyRegion}`);

    const legacyS3 = new S3Client({
      ...ambientClientDefaults(),
      ...s3ClientDefaults(),
      region: legacyRegion,
    });

    try {
      await assertNoActiveLocks(legacyS3, legacyBucket);

      const sourceObjects = await listAllObjects(legacyS3, legacyBucket);
      logger.info(`  source object count: ${sourceObjects.length}`);

      // Before the dry-run report, the prompt and any copy: emptying deletes every version.
      const checkSourcePage = options.removeLegacy
        ? await assertStateBucketHoldsOnlyCdkdObjects({
            s3: legacyS3,
            bucket: legacyBucket,
            accountId,
            action: '--remove-legacy',
            remedy:
              'Run without --remove-legacy (every current object is still copied), then delete ' +
              'the source bucket yourself once you have kept what you need.',
            ...(options.includeForeignObjects === true && { includeForeign: true }),
            ...(options.statePrefix !== undefined && { statePrefix: options.statePrefix }),
          })
        : undefined;

      if (sourceObjects.length === 0) {
        logger.info('Source bucket is empty — no objects to copy.');
      }

      // The dry-run bail must precede the prompt: `confirmOrRefuse` throws on non-TTY.
      if (options.dryRun) {
        if (options.removeLegacy) {
          logger.info(
            `--remove-legacy: '${legacyBucket}' would then be emptied ` +
              `(every object version and delete marker) and deleted.`
          );
        }
        logger.info('--dry-run: no changes will be made. Stopping here.');
        return;
      }

      if (!options.yes) {
        const action = options.removeLegacy
          ? 'and DELETE the source bucket'
          : '(source bucket will be kept)';
        const ok = await confirmPrompt(
          `Copy ${sourceObjects.length} object(s) from ${legacyBucket} to ${newBucket} ${action}?`
        );
        if (!ok) {
          logger.info('Migration cancelled.');
          return;
        }
      }

      const { s3: newS3, copyEncryption } = await ensureDestinationBucket(
        newBucket,
        legacyRegion,
        accountId,
        logger,
        { s3: legacyS3, bucket: legacyBucket }
      );

      try {
        let copied = 0;
        for (const obj of sourceObjects) {
          const objKey = decodeListingKey(obj.Key);
          if (!objKey) continue;
          await newS3.send(
            new CopyObjectCommand({
              Bucket: newBucket,
              Key: objKey,
              ...(await expectedOwnerParam(newS3)),
              ExpectedSourceBucketOwner: accountId,
              CopySource: encodeURIComponent(`${legacyBucket}/${objKey}`),
              // Set encryption on every copy so a destination default changed after the check
              // cannot downgrade it.
              ...copyEncryption,
            })
          );
          copied++;
          logger.debug(`  copied ${objKey}`);
        }
        logger.info(`✓ Copied ${copied} object(s) to ${newBucket}`);

        // Not strict equality: the destination may hold objects from an earlier partial run.
        const destObjects = await listAllObjects(newS3, newBucket);
        if (destObjects.length < sourceObjects.length) {
          throw new Error(
            `Migration verification failed: source has ${sourceObjects.length} object(s), ` +
              `destination has ${destObjects.length}. Aborting before any source-bucket cleanup.`
          );
        }
        logger.info('✓ Object count verified at destination');

        if (options.removeLegacy) {
          logger.info(`Emptying source bucket ${legacyBucket} (all versions + delete markers)...`);
          await emptyBucketAllVersions(legacyS3, legacyBucket, checkSourcePage);
          logger.info(`Deleting source bucket ${legacyBucket}...`);
          await legacyS3.send(
            new DeleteBucketCommand({
              Bucket: legacyBucket,
              ...(await expectedOwnerParam(legacyS3)),
            })
          );
          logger.info(`✓ Deleted source bucket: ${legacyBucket}`);
        } else {
          logger.info(
            `Source bucket ${legacyBucket} kept. Pass --remove-legacy on a future run to delete it.`
          );
        }

        logger.info(`✓ Migration complete: from ${legacyBucket} to ${newBucket}`);
      } finally {
        newS3.destroy();
      }
    } finally {
      legacyS3.destroy();
    }
  } finally {
    awsClients.destroy();
  }
}

async function bucketExists(s3: S3Client, bucketName: string): Promise<boolean> {
  return (await probeBucket(s3, bucketName)) !== 'missing';
}

async function probeBucket(
  s3: S3Client,
  bucketName: string
): Promise<'ok' | 'access-denied' | 'missing'> {
  try {
    await s3.send(new HeadBucketCommand({ Bucket: bucketName, ...(await expectedOwnerParam(s3)) }));
    return 'ok';
  } catch (error) {
    const err = error as {
      name?: string;
      $metadata?: { httpStatusCode?: number };
    };
    const status = err.$metadata?.httpStatusCode;
    if (err.name === 'NotFound' || err.name === 'NoSuchBucket' || status === 404) {
      return 'missing';
    }
    if (status === 301) return 'ok';
    if (status === 403) return 'access-denied';
    throw error;
  }
}

/**
 * An error answers `true`, so the caller keeps the bucket the old default read; must match
 * `config-loader.ts`.
 */
async function bucketHasState(s3: S3Client, bucket: string): Promise<boolean> {
  try {
    const resp = await s3.send(
      new ListObjectsV2Command({
        EncodingType: LISTING_ENCODING_TYPE,
        // Any object, not only `cdkd/`: records may sit under a custom `--state-prefix`.
        Bucket: bucket,
        MaxKeys: 1,
        ...(await expectedOwnerParam(s3)),
      })
    );
    return (resp.KeyCount ?? resp.Contents?.length ?? 0) > 0;
  } catch {
    return true;
  }
}

async function listAllObjects(s3: S3Client, bucket: string): Promise<_Object[]> {
  const all: _Object[] = [];
  let continuationToken: string | undefined;
  do {
    const resp = await s3.send(
      new ListObjectsV2Command({
        EncodingType: LISTING_ENCODING_TYPE,
        Bucket: bucket,
        ...(await expectedOwnerParam(s3)),
        ...(continuationToken && { ContinuationToken: continuationToken }),
      })
    );
    if (resp.Contents) all.push(...resp.Contents);
    continuationToken = resp.NextContinuationToken;
  } while (continuationToken);
  return all;
}

type CopyEncryption = {
  ServerSideEncryption?: 'aws:kms' | 'aws:kms:dsse';
  SSEKMSKeyId?: string;
  BucketKeyEnabled?: boolean;
};

function copyEncryptionFor(kms: KmsDefaultEncryption): CopyEncryption {
  return {
    ServerSideEncryption: kms.algorithm,
    ...(kms.keyId !== undefined && { SSEKMSKeyId: kms.keyId }),
    ...(kms.algorithm === 'aws:kms' && { BucketKeyEnabled: kms.bucketKeyEnabled ?? true }),
  };
}

function keyIdTail(keyId: string | undefined): string | undefined {
  return keyId?.slice(keyId.lastIndexOf('/') + 1);
}

/**
 * AWS managed `aws/s3` is detected by missing key id or alias only; its key id/ARN is not
 * recognised (needs kms:DescribeKey).
 */
function isAwsManagedS3Key(kms: KmsDefaultEncryption): boolean {
  return kms.keyId === undefined || /(^|:)alias\/aws\/s3$/.test(kms.keyId);
}

/**
 * A different customer key is fine; `aws/s3` replacing one, or SSE-KMS replacing DSSE-KMS, is
 * weaker.
 */
function weakerDestinationEncryption(
  source: KmsDefaultEncryption,
  destination: BucketKmsDefaultRead
): string | undefined {
  if (destination.kind === 'unread') return safeMsg`could not be read (${destination.reason})`;
  if (destination.kind !== 'kms') return 'does not use a KMS key';
  if (!isAwsManagedS3Key(source) && isAwsManagedS3Key(destination.kms)) {
    return 'uses the AWS managed aws/s3 key instead of a customer managed one';
  }
  if (source.algorithm === 'aws:kms:dsse' && destination.kms.algorithm !== 'aws:kms:dsse') {
    return 'uses SSE-KMS instead of DSSE-KMS (set DSSE-KMS as its default encryption)';
  }
  return undefined;
}

async function assertNoActiveLocks(s3: S3Client, bucket: string): Promise<void> {
  const all = await listAllObjects(s3, bucket);
  const locks = all
    .map((o) => decodeListingKey(o.Key))
    .filter((k): k is string => typeof k === 'string' && k.endsWith('/lock.json'));
  if (locks.length > 0) {
    const sample = locks.slice(0, 3).join(', ');
    const more = locks.length > 3 ? ` (+${locks.length - 3} more)` : '';
    throw new Error(
      `Refusing to migrate: ${locks.length} active lock file(s) found in '${bucket}': ${sample}${more}. ` +
        `Wait for in-flight cdkd operations to complete, or run ${pasteableCommand('cdkd force-unlock', [{ hole: 'stack' }]).command} if a lock is stale.`
    );
  }
}

async function ensureDestinationBucket(
  bucketName: string,
  region: string,
  accountId: string,
  logger: Logger,
  source: { s3: S3Client; bucket: string }
): Promise<{ s3: S3Client; copyEncryption: CopyEncryption }> {
  // Read the source encryption first and refuse if unknown: KMS-protected state must not land in
  // an SSE-S3 bucket.
  const sourceEncryption = await readBucketKmsDefaultEncryption(
    source.s3,
    source.bucket,
    (await expectedOwnerParam(source.s3)).ExpectedBucketOwner
  );
  if (sourceEncryption.kind === 'unread') {
    throw new CdkdError(
      safeMsg`Could not read the default encryption of ${source.bucket} (${sourceEncryption.reason}), ` +
        'so the migration was not started: a source encrypted with a KMS key would be copied ' +
        'into a bucket without it. Grant s3:GetEncryptionConfiguration on the source bucket and re-run.',
      'STATE_MIGRATE_ENCRYPTION'
    );
  }

  const probe = new S3Client({ ...ambientClientDefaults(), ...s3ClientDefaults(), region });
  let exists: boolean;
  try {
    exists = await bucketExists(probe, bucketName);
  } finally {
    probe.destroy();
  }

  if (exists) {
    logger.info(`Destination bucket ${bucketName} already exists; reusing it.`);
    const actual = await resolveBucketRegion(bucketName);
    if (actual !== region) {
      logger.warn(
        `Destination bucket lives in ${actual}, but source is in ${region}. ` +
          `Cross-region copy is supported but slower; objects will be replicated to ${actual}.`
      );
    }
    let destinationKms: KmsDefaultEncryption | undefined;
    const existing = new S3Client({
      ...ambientClientDefaults(),
      ...s3ClientDefaults(),
      region: actual,
    });
    if (sourceEncryption.kind === 'kms') {
      const destination = await readBucketKmsDefaultEncryption(
        existing,
        bucketName,
        (await expectedOwnerParam(existing)).ExpectedBucketOwner
      );
      const weaker = weakerDestinationEncryption(sourceEncryption.kms, destination);
      if (destination.kind === 'kms') destinationKms = destination.kms;
      if (weaker !== undefined) {
        existing.destroy();
        throw new CdkdError(
          safeMsg`${source.bucket} encrypts with ${describeKmsDefault(sourceEncryption.kms)}, but the ` +
            safeMsg`existing destination ${bucketName} ` +
            weaker +
            ", so nothing was copied. Set the destination's default encryption to a KMS key " +
            "(bootstrap's --state-kms-key-id option with a customer managed key and --state-bucket naming " +
            'that bucket, or the S3 default-encryption setting for the AWS managed aws/s3 key) and re-run.',
          'STATE_MIGRATE_ENCRYPTION'
        );
      }
      if (
        destination.kind === 'kms' &&
        keyIdTail(destination.kms.keyId) !== keyIdTail(sourceEncryption.kms.keyId)
      ) {
        logger.info(
          safeMsg`Note: ${bucketName} encrypts with ${describeKmsDefault(destination.kms)}, ` +
            safeMsg`not the source's ${describeKmsDefault(sourceEncryption.kms)}; the copies take the destination's key.`
        );
      }
    }
    return {
      s3: existing,
      copyEncryption:
        sourceEncryption.kind === 'kms' && destinationKms !== undefined
          ? copyEncryptionFor(destinationKms)
          : {},
    };
  }

  logger.info(`Creating destination bucket ${bucketName} in ${region}...`);
  const s3 = new S3Client({ ...ambientClientDefaults(), ...s3ClientDefaults(), region });

  const createParams: {
    Bucket: string;
    CreateBucketConfiguration?: { LocationConstraint: BucketLocationConstraint };
  } = { Bucket: bucketName };
  // us-east-1 rejects an explicit LocationConstraint.
  if (region !== 'us-east-1') {
    createParams.CreateBucketConfiguration = {
      LocationConstraint: region as BucketLocationConstraint,
    };
  }
  await s3.send(new CreateBucketCommand(createParams));
  logger.info(`✓ Created destination bucket: ${bucketName}`);
  const tagged = await writeStateBucketOwnershipTag(s3, bucketName, accountId);
  if (!tagged.ok) logger.warn(safeMsg`${stateBucketTagWarning(bucketName, tagged.reason)}`);

  await s3.send(
    new PutBucketVersioningCommand({
      Bucket: bucketName,
      ...(await expectedOwnerParam(s3)),
      VersioningConfiguration: { Status: 'Enabled' },
    })
  );
  await s3.send(
    new PutBucketPolicyCommand({
      Bucket: bucketName,
      ...(await expectedOwnerParam(s3)),
      Policy: JSON.stringify(
        buildDenyExternalAccessPolicy(bucketName, accountId, await s3.config.region())
      ),
    })
  );
  // Encrypt after versioning and policy, so a refusal leaves a hardened empty bucket a re-run can
  // reuse.
  const destinationOwner = (await expectedOwnerParam(s3)).ExpectedBucketOwner;
  // us-east-1 CreateBucket returns 200 for an owned bucket: read its default first and never
  // overwrite a KMS one.
  let copyKms: KmsDefaultEncryption | undefined;
  if (sourceEncryption.kind === 'kms') {
    const current = await readBucketKmsDefaultEncryption(s3, bucketName, destinationOwner);
    if (current.kind === 'kms') {
      const weaker = weakerDestinationEncryption(sourceEncryption.kms, current);
      if (weaker !== undefined) {
        s3.destroy();
        throw new CdkdError(
          safeMsg`${source.bucket} encrypts with ${describeKmsDefault(sourceEncryption.kms)}, but ` +
            safeMsg`${bucketName}, set up concurrently, ${weaker}, so nothing was copied.`,
          'STATE_MIGRATE_ENCRYPTION'
        );
      }
      copyKms = current.kms;
    } else if (current.kind === 'unread') {
      s3.destroy();
      throw new CdkdError(
        safeMsg`Created ${bucketName}, but could not read its default encryption ` +
          safeMsg`(${current.reason}), so nothing was copied. Grant s3:GetEncryptionConfiguration ` +
          "on it, set its default encryption to the source's KMS key, and re-run.",
        'STATE_MIGRATE_ENCRYPTION'
      );
    } else {
      await applyBucketDefaultEncryption({
        s3,
        bucket: bucketName,
        ...(destinationOwner !== undefined && { expectedBucketOwner: destinationOwner }),
        created: true,
        kms: sourceEncryption.kms,
      });
      copyKms = sourceEncryption.kms;
      logger.info(
        safeMsg`✓ Carried the source's ${describeKmsDefault(sourceEncryption.kms)} encryption`
      );
    }
  }
  logger.info('✓ Applied versioning, encryption, and account-only access policy');
  return {
    s3,
    copyEncryption: copyKms !== undefined ? copyEncryptionFor(copyKms) : {},
  };
}

async function emptyBucketAllVersions(
  s3: S3Client,
  bucket: string,
  /** Throws to stop before a page holding a version this run must not delete. */
  checkPage?: (versionKeys: readonly string[]) => void
): Promise<void> {
  let keyMarker: string | undefined;
  let versionIdMarker: string | undefined;
  do {
    const resp = await s3.send(
      new ListObjectVersionsCommand({
        EncodingType: LISTING_ENCODING_TYPE,
        Bucket: bucket,
        ...(await expectedOwnerParam(s3)),
        ...(keyMarker && { KeyMarker: keyMarker }),
        ...(versionIdMarker && { VersionIdMarker: versionIdMarker }),
      })
    );

    const ids: { Key: string; VersionId: string }[] = [];
    for (const v of resp.Versions ?? []) {
      const vKey = decodeListingKey(v.Key);
      if (vKey && v.VersionId) ids.push({ Key: vKey, VersionId: v.VersionId });
    }
    checkPage?.(ids.map((id) => id.Key));
    for (const dm of resp.DeleteMarkers ?? []) {
      const dmKey = decodeListingKey(dm.Key);
      if (dmKey && dm.VersionId) ids.push({ Key: dmKey, VersionId: dm.VersionId });
    }

    // DeleteObjects takes at most 1000 entries.
    for (let i = 0; i < ids.length; i += 1000) {
      const batch = ids.slice(i, i + 1000);
      await s3.send(
        new DeleteObjectsCommand({
          Bucket: bucket,
          ...(await expectedOwnerParam(s3)),
          Delete: {
            Objects: batch,
            Quiet: true,
          },
        })
      );
    }

    // `NextKeyMarker` is URL-encoded and must be decoded; `NextVersionIdMarker` is not.
    keyMarker = decodeListingKey(resp.NextKeyMarker);
    versionIdMarker = resp.NextVersionIdMarker;
  } while (keyMarker || versionIdMarker);
}

export async function confirmPrompt(prompt: string): Promise<boolean> {
  return confirmOrRefuse(prompt, {
    refusal:
      'The cdkd state migrate confirmation prompt cannot run in a non-interactive ' +
      'environment. Pass -y / --yes to confirm the migration, or run the command ' +
      'from a real terminal.',
  });
}

export function createStateMigrateCommand(): Command {
  const cmd = new Command('migrate')
    .description(
      'Migrate state from the legacy region-suffixed bucket (cdkd-state-{account}-{region}) ' +
        'to the new region-free default (cdkd-state-{account}). Source bucket is kept by default; ' +
        'pass --remove-legacy to delete it after a successful migration.'
    )
    .option(
      '--region <region>',
      'Region of the legacy bucket to migrate. Defaults to AWS_REGION, AWS_DEFAULT_REGION, ' +
        "then the profile's region (the us-east-1 legacy bucket instead when that region has " +
        'none, or when the us-east-1 one holds state), else us-east-1. ' +
        'Run once per region for multi-region setups.'
    )
    .option(
      '--legacy-bucket <name>',
      'Override the legacy (source) bucket name (default: derived from STS account + --region).'
    )
    .option(
      '--new-bucket <name>',
      'Override the new (destination) bucket name (default: cdkd-state-{accountId}).'
    )
    .option('--dry-run', 'Show planned actions without making changes', false)
    .option(
      '--remove-legacy',
      'Delete the source bucket after successful migration. Default: keep it.',
      false
    )
    .option(
      INCLUDE_FOREIGN_OBJECTS_FLAG,
      'With --remove-legacy: also delete objects in the source bucket that cdkd did not write ' +
        '(the copy includes their current versions). Without it such a source is refused',
      false
    )
    .addOption(
      statePrefixOption(
        'The state prefix your stacks use (default cdkd). --remove-legacy counts region-less ' +
          'legacy state files under it as cdkd’s'
      )
    )
    .action(withErrorHandling(stateMigrateCommand));

  commonOptions.forEach((o) => cmd.addOption(o));
  return cmd;
}

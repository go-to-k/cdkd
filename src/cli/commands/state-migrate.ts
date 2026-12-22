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
import { commonOptions } from '../options.js';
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

interface MigrateOptions {
  region?: string;
  profile?: string;
  roleArn?: string;
  legacyBucket?: string;
  newBucket?: string;
  dryRun: boolean;
  yes: boolean;
  removeLegacy: boolean;
  verbose: boolean;
}

type Logger = ReturnType<typeof getLogger>;

/**
 * Move state from the legacy region-suffixed default bucket
 * (`cdkd-state-{accountId}-{region}`) to the new region-free default
 * (`cdkd-state-{accountId}`).
 *
 * Per-region: callers point at one legacy bucket via `--region`. Multi-region
 * users invoke the command once per region, each time copying into the same
 * destination bucket — when the destination already exists, subsequent runs
 * just copy more objects in.
 *
 * Failure model:
 * - Refuses to start if any `**\/lock.json` exists in the source bucket
 *   (an in-flight `cdkd deploy` / `destroy` would race with the copy).
 * - On copy failure, the destination bucket is kept as-is (re-running resumes
 *   from where it left off — `CopyObject` is idempotent for object keys).
 * - Source bucket is only deleted with `--remove-legacy` AND only after a
 *   post-copy object-count verification passes.
 */
async function stateMigrateCommand(options: MigrateOptions): Promise<void> {
  const logger = getLogger();
  if (options.verbose) logger.setLevel('debug');

  // Resolve --role-arn / CDKD_ROLE_ARN before any AWS call.
  // Issue #2065 - fold `--region` ONCE, at the boundary, so no raw spelling
  // reaches an SDK client, an ARN segment or a state key. Rationale (and why
  // this is per-command rather than per-consumer) in `src/cli/region-options.ts`.
  foldRegionOption(options);
  await applyRoleArnIfSet({ roleArn: options.roleArn, region: options.region });

  // go-to-k/cdkd#2100: the profile's region when none is named, not a
  // `us-east-1` literal. The legacy SOURCE name is built from it, with the old
  // default's name as a second candidate below.
  const effectiveRegion = await resolveEffectiveRegion(options);
  exportInferredRegionForSdk(effectiveRegion);
  const region = effectiveRegion.region;

  // SDK clients constructed from the user's profile/region. The bucket-region
  // S3 clients below are constructed independently to pin to each bucket's
  // actual region (legacy and destination may differ).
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

    // Probe source existence with a region-agnostic client. 301/403 both mean
    // "exists somewhere" — we resolve the actual region next.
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
      // A bare run whose region came from the profile: the legacy bucket a
      // user created under the old us-east-1 default is the one to migrate
      // when the profile region's own legacy name does not exist, or exists
      // while the old default's holds state — the same choice
      // `resolveStateBucketWithDefault` makes, so this migrates the bucket
      // every other bare command reads.
      const fallbackRegion = legacyStateBucketFallbackRegion(effectiveRegion);
      if (options.legacyBucket === undefined && fallbackRegion !== undefined) {
        const fallbackBucket = getLegacyStateBucketName(accountId, fallbackRegion);
        const fallbackProbe =
          fallbackBucket === newBucket ? 'missing' : await probeBucket(probe, fallbackBucket);
        // `resolveStateBucketWithDefault`'s tie-break, clause for clause: a
        // cleanly answering profile-region bucket is kept over a 403 one.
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

      if (sourceObjects.length === 0) {
        logger.info('Source bucket is empty — no objects to copy.');
      }

      // Issue #2538: the dry-run bail comes BEFORE the prompt, not after.
      // Asking a user to confirm a copy that will never run is backwards, and
      // `confirmOrRefuse` throws NON_INTERACTIVE_CONFIRM on a non-TTY — which
      // made `--dry-run` alone exit 1 in CI, the one place a preview is most
      // useful. Everything the preview reports (both bucket names, the source
      // bucket's real region, the object count) has already been printed by
      // this point, so returning here loses nothing. Matches
      // `state refresh-observed`, whose prompt is likewise skipped under
      // `--dry-run`.
      if (options.dryRun) {
        // `--remove-legacy` is named NOWHERE above — the only place it
        // surfaced was the prompt string this bail now precedes, so without
        // this line the preview of the single destructive flag would say
        // nothing about it.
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
          // go-to-k/cdkd#3313: the copy SOURCE and DEST are both this key.
          const objKey = decodeListingKey(obj.Key);
          if (!objKey) continue;
          await newS3.send(
            new CopyObjectCommand({
              Bucket: newBucket,
              Key: objKey,
              ...(await expectedOwnerParam(newS3)),
              ExpectedSourceBucketOwner: accountId,
              // CopySource needs encoding for slashes inside the key path.
              CopySource: encodeURIComponent(`${legacyBucket}/${objKey}`),
              // Pinned on every copy, so a destination default changed after
              // the check cannot downgrade them (go-to-k/cdkd#8828).
              ...copyEncryption,
            })
          );
          copied++;
          logger.debug(`  copied ${objKey}`);
        }
        logger.info(`✓ Copied ${copied} object(s) to ${newBucket}`);

        // Sanity: destination must contain at least the source count. Strict
        // equality would fail when the destination already had objects from a
        // previous partial migration (we treat extra objects as fine).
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
          await emptyBucketAllVersions(legacyS3, legacyBucket);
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

/** {@link bucketExists}, keeping a 403 apart from a clean answer. */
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
    // 301 (cross-region) and 403 (no permission to head) both prove existence.
    if (status === 301) return 'ok';
    if (status === 403) return 'access-denied';
    throw error;
  }
}

/**
 * Whether a legacy bucket holds any object at all. An error answers
 * `true`, like `config-loader.ts`'s twin: the caller then keeps the bucket the
 * old default read, which is the pre-#2100 answer.
 */
async function bucketHasState(s3: S3Client, bucket: string): Promise<boolean> {
  try {
    const resp = await s3.send(
      new ListObjectsV2Command({
        // go-to-k/cdkd#3313: asked on every listing; no key is read here.
        EncodingType: LISTING_ENCODING_TYPE,
        // Any object, not only `cdkd/`: a legacy bucket is cdkd's alone, and
        // its records may sit under a custom `--state-prefix`.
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
        // go-to-k/cdkd#3313: a CR in a key becomes an LF without this.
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

/** The CopyObject members that write `kms` into each copy. */
function copyEncryptionFor(kms: KmsDefaultEncryption): CopyEncryption {
  return {
    ServerSideEncryption: kms.algorithm,
    ...(kms.keyId !== undefined && { SSEKMSKeyId: kms.keyId }),
    ...(kms.algorithm === 'aws:kms' && { BucketKeyEnabled: kms.bucketKeyEnabled ?? true }),
  };
}

/** A key id, key ARN or alias ARN reduced to its last segment, for comparison. */
function keyIdTail(keyId: string | undefined): string | undefined {
  return keyId?.slice(keyId.lastIndexOf('/') + 1);
}

/**
 * The AWS managed `aws/s3` key: no key id, or its alias spelled out. The key's
 * own id or ARN is not recognised without kms:DescribeKey (accepted residual).
 */
function isAwsManagedS3Key(kms: KmsDefaultEncryption): boolean {
  return kms.keyId === undefined || /(^|:)alias\/aws\/s3$/.test(kms.keyId);
}

/**
 * Why an existing destination would protect the copied state less than the
 * KMS-encrypted source does (go-to-k/cdkd#8828), or `undefined` when it does
 * not. A different customer managed key is the operator's choice; the AWS
 * managed `aws/s3` key in place of a customer one admits every reader of the
 * bucket, and SSE-KMS in place of DSSE-KMS drops the second layer.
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

/**
 * Refuse to migrate while any stack has an active lock — `**\/lock.json` is the
 * exclusive-lock marker `LockManager` writes during deploy/destroy. Migrating
 * mid-flight would race the in-progress write.
 */
async function assertNoActiveLocks(s3: S3Client, bucket: string): Promise<void> {
  const all = await listAllObjects(s3, bucket);
  const locks = all
    .map((o) => decodeListingKey(o.Key)) // go-to-k/cdkd#3313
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
  /** The legacy bucket, whose KMS default encryption a new bucket inherits (go-to-k/cdkd#8828). */
  source: { s3: S3Client; bucket: string }
): Promise<{ s3: S3Client; copyEncryption: CopyEncryption }> {
  // go-to-k/cdkd#8828: the copy inherits the DESTINATION's default encryption,
  // so state the source kept under a KMS key must not land in an SSE-S3
  // bucket. Read the source first and refuse, before anything is created or
  // copied, when that cannot be established.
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

  // Probe: if the destination already exists, reuse it (idempotent re-run).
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

  // Create the destination in the same region as the source for parity.
  logger.info(`Creating destination bucket ${bucketName} in ${region}...`);
  const s3 = new S3Client({ ...ambientClientDefaults(), ...s3ClientDefaults(), region });

  const createParams: {
    Bucket: string;
    CreateBucketConfiguration?: { LocationConstraint: BucketLocationConstraint };
  } = { Bucket: bucketName };
  // S3 quirk: us-east-1 is implicit; passing LocationConstraint=us-east-1 fails.
  if (region !== 'us-east-1') {
    createParams.CreateBucketConfiguration = {
      LocationConstraint: region as BucketLocationConstraint,
    };
  }
  await s3.send(new CreateBucketCommand(createParams));
  logger.info(`✓ Created destination bucket: ${bucketName}`);

  // Apply the same hardening defaults as `cdkd bootstrap`.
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
      // Derived from the client that creates the bucket, matching the rule the
      // other two call sites follow (issue #1794 review). Here the two are the
      // same value by construction — `s3` is `new S3Client({ region })` and
      // this arm runs only after the `CreateBucket` above — but reading it off
      // the client keeps ONE rule for where a bucket's partition comes from,
      // rather than a per-site judgement about whether the local `region`
      // variable happens to be authoritative.
      Policy: JSON.stringify(
        buildDenyExternalAccessPolicy(bucketName, accountId, await s3.config.region())
      ),
    })
  );
  // The encryption step comes after the versioning and the policy, so a
  // refusal leaves a hardened, empty bucket that a re-run reuses.
  const destinationOwner = (await expectedOwnerParam(s3)).ExpectedBucketOwner;
  // In us-east-1 CreateBucket also answers 200 for a bucket the account
  // already owns, so a concurrent creator may have set a default already:
  // read it before writing the source's, and never write over a KMS one.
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

/**
 * Empty a versioned bucket — every prior version and delete-marker — so that
 * `DeleteBucket` succeeds. Required because the state buckets bootstrap with
 * versioning enabled.
 */
async function emptyBucketAllVersions(s3: S3Client, bucket: string): Promise<void> {
  let keyMarker: string | undefined;
  let versionIdMarker: string | undefined;
  do {
    const resp = await s3.send(
      new ListObjectVersionsCommand({
        // go-to-k/cdkd#3313: a CR in a key becomes an LF without this.
        EncodingType: LISTING_ENCODING_TYPE,
        Bucket: bucket,
        ...(await expectedOwnerParam(s3)),
        ...(keyMarker && { KeyMarker: keyMarker }),
        ...(versionIdMarker && { VersionIdMarker: versionIdMarker }),
      })
    );

    const ids: { Key: string; VersionId: string }[] = [];
    for (const v of resp.Versions ?? []) {
      const vKey = decodeListingKey(v.Key); // go-to-k/cdkd#3313
      if (vKey && v.VersionId) ids.push({ Key: vKey, VersionId: v.VersionId });
    }
    for (const dm of resp.DeleteMarkers ?? []) {
      // Decoded like its `Versions` sibling above (go-to-k/cdkd#3313).
      const dmKey = decodeListingKey(dm.Key);
      if (dmKey && dm.VersionId) ids.push({ Key: dmKey, VersionId: dm.VersionId });
    }

    // DeleteObjects is capped at 1000 entries per call.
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

    // `NextKeyMarker` is ENCODED and the next request sends the RAW value, so it
    // is decoded; `NextVersionIdMarker` is not encoded and goes back verbatim
    // (go-to-k/cdkd#3313).
    keyMarker = decodeListingKey(resp.NextKeyMarker);
    versionIdMarker = resp.NextVersionIdMarker;
  } while (keyMarker || versionIdMarker);
}

/**
 * `cdkd state migrate`'s confirmation prompt. Its only call site is inside the
 * `if (!options.yes)` block above, which is what keeps `confirmOrRefuse`'s
 * non-interactive refusal (issue #2275) from firing on a `--yes` run — and it
 * sits BELOW the `--dry-run` bail (issue #2538), so a preview never reaches it
 * either. Together those are the two ways not to be asked, matching
 * `state refresh-observed`, whose prompt condition spells both:
 * `!options.yes && !options.dryRun`.
 *
 * Exported for unit testing — internal to the command flow otherwise.
 */
export async function confirmPrompt(prompt: string): Promise<boolean> {
  return confirmOrRefuse(prompt, {
    refusal:
      'The cdkd state migrate confirmation prompt cannot run in a non-interactive ' +
      'environment. Pass -y / --yes to confirm the migration, or run the command ' +
      'from a real terminal.',
  });
}

/**
 * Create the `cdkd state migrate` subcommand.
 *
 * Migrates from the legacy region-suffixed default bucket
 * (`cdkd-state-{accountId}-{region}`) to the region-free default
 * (`cdkd-state-{accountId}`). Per-region: each invocation handles one source
 * region. The destination bucket is created on the first run and reused on
 * subsequent runs.
 */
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
    .action(withErrorHandling(stateMigrateCommand));

  commonOptions.forEach((o) => cmd.addOption(o));
  return cmd;
}

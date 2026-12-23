/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return */
import { markNameTaken } from '../../name-taken.js';
import { cdkdRemedy, pasteableCommand, proseQuoted } from '../../../utils/pasteable-command.js';
import {
  type Bucket,
  GetBucketLocationCommand,
  ListBucketsCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import {
  type BucketRegionProbe,
  OWN_LEFTOVER_IDENTITY_TIMEOUT_MS,
  type UnverifiedIdentityCause,
  bucketLocationToRegion,
  carriesBucketRegionHeader,
  holdOwnLeftoverBucket,
  isNoSuchBucketError,
  probeFailedCause,
  regionFromErrorHeader,
  tokenDate,
} from './create-identity.js';
import type { DeleteContext } from '../../region-check.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import type { ResourceNotFound } from '../../../types/resource.js';
import { S3BucketProvider } from '../s3-bucket-provider.js';
import { canonicalizeRegion } from '../../../utils/aws-partition.js';
import { clientDefaultsFor } from '../../../utils/ambient-client-defaults.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { displaySafe, safeMsg } from '../../../utils/display-safe.js';
import { markNameCollision, markNonRetryable } from '../../../deployment/retryable-errors.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import {
  s3BucketArn,
  s3BucketDomainName,
  s3BucketDualStackDomainName,
  s3BucketRegionalDomainName,
  s3BucketWebsiteUrl,
} from '../../../utils/s3-endpoints.js';
import { s3ClientDefaults } from '../../../utils/s3-client-defaults.js';
import { stateOrphanRecordRemedy } from '../../state-orphan-remedy.js';
import { withoutServerErrorRetries } from '../ambiguous-create.js';
import { withGuardReadRetry } from '../../../deployment/guard-read-retry.js';

/**
 * CreateBucket has no idempotency token: an SDK 5xx replay hides that this call made the bucket.
 * Same region and credentials.
 */
export function getCreateClient(this: S3BucketProvider): Promise<S3Client> {
  const holder = this.createClientHolder;
  holder.client ??= this.s3Client.config.region().then(
    (region) =>
      withoutServerErrorRetries(
        new S3Client({
          ...clientDefaultsFor(this.credentialConfig),
          ...s3ClientDefaults(),
          region,
        })
      ),
    (error: unknown) => {
      holder.client = undefined;
      throw error;
    }
  );
  return holder.client;
}

/**
 * Never adopt after an ambiguous create: the bucket may not be ours. Non-retryable; avoid `does
 * not exist` (reads transient).
 */
export function refuseAmbiguousCreateAdopt(
  this: S3BucketProvider,
  logicalId: string,
  resourceType: string,
  bucketName: string,
  region: string,
  via: { cause: Error } | { preflight: 'region' | 'indeterminate' },
  explicitName: boolean
): never {
  const aws = pasteableAwsCommand(this.shownMask);
  const regionArg = region ? aws` --region ${region}` : aws``;
  const owned = aws`aws s3api list-buckets --prefix ${bucketName}`.render();
  // A bucket holding only non-current versions or delete markers is not empty.
  const versions =
    aws`aws s3api list-object-versions --bucket ${bucketName} --max-items 10${regionArg}`.render();
  const deletion = aws`aws s3api delete-bucket --bucket ${bucketName}${regionArg}`.render();
  const presence =
    'preflight' in via && via.preflight === 'indeterminate'
      ? 'a bucket of that name may exist (cdkd could not read its location)'
      : 'the bucket now exists';
  throw markNonRetryable(
    new ProvisioningError(
      `Refusing to adopt S3 bucket ${this.shown(bucketName)} for ${displaySafe(logicalId)} ` +
        `(${resourceType}): an earlier attempt of this create ended without a definite ` +
        `answer (a server error or a lost response) after it may have created the bucket, ` +
        `and ${presence}, so cdkd cannot tell whether this deploy or someone else ` +
        `created it. Check whether this account owns it: ${owned} (it lists only this ` +
        `account's buckets; its CreationDate is a hint, not proof, since some bucket changes ` +
        `update it), and whether it holds any object or object version: ${versions}. If it ` +
        `is listed there, its CreationDate matches the failed attempt, it is empty, and ` +
        `nobody else on your team uses this name, it is this deploy's orphan: delete it ` +
        `with ${deletion} (S3 refuses with BucketNotEmpty if anything is left in it) and ` +
        `re-run the deploy. ` +
        (explicitName
          ? `If it is a bucket you mean this stack to own, adopt it with ${proseQuoted(cdkdRemedy('cdkd import'), '`')} and ` +
            `re-run: its BucketName is set explicitly, so a re-run alone refuses it.`
          : `If it is a bucket you mean this stack to own, re-run the deploy to adopt it.`),
      resourceType,
      logicalId,
      bucketName,
      'cause' in via ? via.cause : undefined
    )
  );
}

/**
 * No markNonRetryable and keep "already exists": delete-first re-creates retry it. Avoid `does not
 * exist` (reads transient).
 */
export function refuseExplicitNameHeld(
  this: S3BucketProvider,
  logicalId: string,
  resourceType: string,
  bucketName: string,
  via: { cause: Error } | { preflightRegion: string } | { listed: true }
): never {
  const evidence =
    'cause' in via
      ? `S3 answered BucketAlreadyOwnedByYou: a bucket of that name already exists, and ` +
        `this account owns it`
      : 'listed' in via
        ? `a bucket of that name already exists in this account's bucket list (a us-east-1 ` +
          `CreateBucket would answer 200 OK over it and reset its access control lists), so ` +
          `CreateBucket was not sent`
        : `a bucket of that name already exists in ${via.preflightRegion}, where ` +
          `CreateBucket answers 200 OK over a bucket you own and resets its access control ` +
          `lists, so it was not sent`;
  const refusal = markNameCollision(
    new ProvisioningError(
      `Refusing to adopt S3 bucket ${this.shown(bucketName)} for ${displaySafe(logicalId)} ` +
        `(${resourceType}): its BucketName is set explicitly and ${evidence}. S3 does not ` +
        `say who made it, so cdkd cannot tell it from one made outside this stack, and ` +
        `CloudFormation fails the same create. Nothing was applied to it. Choose a bucket ` +
        `name no other bucket holds. If no record of this stack holds that bucket and it is ` +
        `yours (left by an interrupted deploy, or kept by DeletionPolicy: Retain), delete ` +
        `it, or adopt it with ${proseQuoted(cdkdRemedy('cdkd import'), '`')}, and re-run; confirm it is yours first, since ` +
        `adopting a bucket hands it to this stack's \`cdkd destroy\`.`,
      resourceType,
      logicalId,
      bucketName,
      'cause' in via ? via.cause : undefined
    )
  );
  throw refusal;
}

export async function ownsBucketNamed(
  this: S3BucketProvider,
  bucketName: string
): Promise<{ owned: boolean } | { unknown: string }> {
  const listed = await this.listOwnedBucket(bucketName);
  return 'unknown' in listed ? listed : { owned: listed.bucket !== undefined };
}

export async function boundedIdentity(
  this: S3BucketProvider,
  bucketName: string,
  resourceType: string,
  region: string
): Promise<string | ResourceNotFound | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      this.resourceIdentity(bucketName, resourceType, { expectedRegion: region }),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), OWN_LEFTOVER_IDENTITY_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function holdOwnLeftover(
  this: S3BucketProvider,
  logicalId: string,
  resourceType: string,
  bucketName: string
): Promise<void> {
  try {
    const region = canonicalizeRegion(await this.getRegion());
    const identity = await this.boundedIdentity(bucketName, resourceType, region);
    if (typeof identity === 'string') {
      holdOwnLeftoverBucket(logicalId, identity);
      this.logger.debug(
        safeMsg`Recorded the bucket ${this.shown(bucketName)} this failed create of ${displaySafe(logicalId)} leaves (created ${tokenDate(identity)}), for its retry`
      );
    } else {
      this.logger.debug(
        safeMsg`No identity for the bucket ${this.shown(bucketName)} this failed create of ${displaySafe(logicalId)} leaves; a retry will refuse it`
      );
    }
  } catch {
    // No record: the retry refuses, as without one.
  }
}

export async function isOwnLeftoverBucket(
  this: S3BucketProvider,
  leftover: string | undefined,
  bucketName: string,
  resourceType: string,
  region: string
): Promise<boolean> {
  if (leftover === undefined) {
    this.logger.debug(
      safeMsg`Not this create's own bucket: no earlier attempt recorded ${this.shown(bucketName)}`
    );
    return false;
  }
  try {
    const identity = await this.boundedIdentity(bucketName, resourceType, region);
    if (typeof identity === 'string' && identity === leftover) return true;
    this.logger.debug(
      safeMsg`Not this create's own bucket: ${this.shown(bucketName)} reads ` +
        safeMsg`${typeof identity === 'string' ? `created ${tokenDate(identity)}` : 'no identity'}, ` +
        safeMsg`the earlier attempt recorded created ${tokenDate(leftover)}`
    );
    return false;
  } catch {
    return false;
  }
}

export async function listOwnedBucket(
  this: S3BucketProvider,
  bucketName: string
): Promise<{ bucket: Bucket | undefined } | { unknown: string }> {
  try {
    let token: string | undefined;
    for (let page = 0; page < 100; page++) {
      const command = new ListBucketsCommand({
        Prefix: bucketName,
        MaxBuckets: 1000,
        ...(token !== undefined ? { ContinuationToken: token } : {}),
      });
      const out = await withGuardReadRetry(() => this.s3Client.send(command), 'AWS::S3::Bucket');
      const found = (out.Buckets ?? []).find((b) => b.Name === bucketName);
      if (found !== undefined) return { bucket: found };
      token = out.ContinuationToken || undefined;
      if (token === undefined) return { bucket: undefined };
    }
    return { unknown: 'PaginationLimit' };
  } catch (error) {
    // No bucket name in this log: no operation masker may be active here, and the name can be
    // secret-derived.
    this.logger.debug(
      safeMsg`ListBuckets failed while reading this account's bucket list: ` +
        safeMsg`${describeAwsFailure(error).detail}`
    );
    return { unknown: error instanceof Error ? error.name : typeof error };
  }
}

/**
 * `config.region()` rejects, not resolves empty, when no region is set; never let a swallowed
 * error default to us-east-1.
 */
export async function getRegion(this: S3BucketProvider): Promise<string> {
  const region = await this.s3Client.config.region();
  return region || 'us-east-1';
}

export async function buildAttributes(
  this: S3BucketProvider,
  bucketName: string
): Promise<Record<string, unknown>> {
  const region = await this.getRegion();
  return {
    Arn: s3BucketArn(bucketName, region),
    DomainName: s3BucketDomainName(bucketName, region),
    DualStackDomainName: s3BucketDualStackDomainName(bucketName, region),
    RegionalDomainName: s3BucketRegionalDomainName(bucketName, region),
    WebsiteURL: s3BucketWebsiteUrl(bucketName, region),
  };
}

export async function getAttribute(
  this: S3BucketProvider,
  physicalId: string,
  _resourceType: string,
  attributeName: string
): Promise<unknown> {
  if (attributeName.startsWith('MetadataConfiguration.')) {
    return (await this.readMetadataAttributes(physicalId))[attributeName];
  }
  const attrs = await this.buildAttributes(physicalId);
  return attrs[attributeName];
}

/**
 * Use GetBucketLocation, not HeadBucket or resolveBucketRegion: the guard must fail closed. Avoid
 * `does not exist` in errors.
 */
export async function assertExistingBucketRegion(
  this: S3BucketProvider,
  logicalId: string,
  resourceType: string,
  bucketName: string,
  expectedRegion: string,
  createError: Error
): Promise<void> {
  const wantRegion = canonicalizeRegion(expectedRegion);
  const actualRegion = await this.resolveOwnedBucketRegion(bucketName, createError);

  if (actualRegion === wantRegion) return;

  this.refuseForeignRegionAdopt(
    logicalId,
    resourceType,
    bucketName,
    wantRegion,
    actualRegion,
    createError
  );
}

export function refuseForeignRegionAdopt(
  this: S3BucketProvider,
  logicalId: string,
  resourceType: string,
  bucketName: string,
  wantRegion: string,
  actualRegion: string,
  cause?: Error
): never {
  throw markNonRetryable(
    new ProvisioningError(
      `Refusing to adopt existing S3 bucket ${this.shown(bucketName)} for ${displaySafe(logicalId)} ` +
        `(${resourceType}): it is owned by this account but lives in ${actualRegion}, ` +
        `while this stack deploys to ${wantRegion}. S3 bucket names are globally ` +
        `unique, so owning the name (which is what 'BucketAlreadyOwnedByYou' and a ` +
        `successful location lookup each report) never means the bucket is in this ` +
        `region. Adopting it would apply this stack's bucket configuration to a ` +
        `bucket in ${actualRegion}, and would record a physical id that denotes no ` +
        `bucket in ${wantRegion}. Either give this stack a bucket name unique to ` +
        `${wantRegion}, or deploy the stack to ${actualRegion}.`,
      resourceType,
      logicalId,
      bucketName,
      cause
    )
  );
}

/**
 * Reads the region header ungated: safe only for CreateBucket's BucketAlreadyOwnedByYou 409.
 * GetBucketLocation errors propagate.
 */
export async function resolveOwnedBucketRegion(
  this: S3BucketProvider,
  bucketName: string,
  awsError?: Error
): Promise<string> {
  const fromHeader = awsError ? regionFromErrorHeader(awsError) : undefined;
  if (fromHeader) return fromHeader;

  const location = await this.s3Client.send(new GetBucketLocationCommand({ Bucket: bucketName }));
  return bucketLocationToRegion(location.LocationConstraint);
}

/**
 * Not HeadBucket (cross-region 301 yields `Unknown`), nor resolveBucketRegion (its fallback hides
 * failures).
 */
export async function probeBucketRegion(
  this: S3BucketProvider,
  bucketName: string
): Promise<BucketRegionProbe> {
  try {
    const region = await withGuardReadRetry(
      () => this.resolveOwnedBucketRegion(bucketName),
      'AWS::S3::Bucket'
    );
    return { kind: 'region', region };
  } catch (probeError) {
    if (isNoSuchBucketError(probeError)) return { kind: 'absent' };
    // Read the error's region header only for shapes describing the BUCKET, and only after the
    // absence check.
    if (carriesBucketRegionHeader(probeError)) {
      const fromHeader = regionFromErrorHeader(probeError);
      if (fromHeader) return { kind: 'region', region: fromHeader };
    }
    return {
      kind: 'indeterminate',
      reason: describeAwsFailure(probeError).detail,
      errorName: probeError instanceof Error ? probeError.name : typeof probeError,
    };
  }
}

/**
 * `indeterminate` proceeds on purpose: failing closed strands roles lacking s3:GetBucketLocation.
 * A 403 is not `absent`.
 */
export async function assertStateBucketRegion(
  this: S3BucketProvider,
  operation: 'update' | 'delete',
  logicalId: string,
  resourceType: string,
  physicalId: string,
  expectedRegion: string,
  context?: DeleteContext
): Promise<void> {
  const wantRegion = canonicalizeRegion(expectedRegion);
  const probe = await this.probeBucketRegion(physicalId);

  if (probe.kind === 'absent') return;
  if (probe.kind === 'indeterminate') {
    this.logger.debug(
      `GetBucketLocation failed for S3 bucket ${this.shown(physicalId)} (${displaySafe(logicalId)}) before ` +
        `${operation}: ${probe.reason}`
    );
    this.announceUnverifiedBucketIdentity(
      operation,
      logicalId,
      physicalId,
      probeFailedCause(probe.errorName)
    );
    return;
  }
  if (probe.region === wantRegion) return;

  const consequence =
    operation === 'update'
      ? `Applying this stack's bucket configuration would reconfigure a bucket in ` +
        `${probe.region} that this stack does not own the definition of.`
      : `Deleting it would destroy a bucket in ${probe.region} that this stack's ` +
        `region does not contain, and that deletion cannot be undone.`;
  const remedy =
    operation === 'update'
      ? `Confirm which bucket you mean, then either rerun this stack against ` +
        `${probe.region}, or — if the recorded id is stale — drop this bucket's record with ` +
        `${pasteableCommand('cdkd orphan', [{ literal: "'<StackPath>/<Path/To/Bucket>'" }]).command}, which removes only that record (and ` +
        `rewrites the references to it) without touching any AWS resource, then deploy again ` +
        `to create the bucket in this stack's region — first giving it a BucketName unique to ` +
        `that region if the template fixes this one, since S3 names are global.`
      : `Confirm which bucket you mean. If ${displaySafe(physicalId)} is genuinely yours to delete, ` +
        `delete it deliberately in ${probe.region}; if this record is simply stale, drop it ` +
        `without touching any AWS resource (<region> is this stack's region, not the ` +
        `bucket's) with ${stateOrphanRecordRemedy(context, logicalId)}.`;

  throw markNonRetryable(
    markNameTaken(
      new ProvisioningError(
        `Refusing to ${operation} S3 bucket ${this.shown(physicalId)} for ${displaySafe(logicalId)} (${resourceType}): ` +
          `the bucket lives in ${probe.region}, while this stack's state is for ${wantRegion}. ` +
          `S3 bucket names are globally unique, so a state record can name a bucket in another ` +
          `region — records written before the create-path region guard can carry one. ` +
          `${consequence} ${remedy}`,
        resourceType,
        logicalId,
        physicalId
      )
    )
  );
}

/**
 * A delete proceeding unverified is irreversible, so it must warn, not debug (default log level is
 * info).
 */
export function announceUnverifiedBucketIdentity(
  this: S3BucketProvider,
  operation: 'update' | 'delete',
  logicalId: string,
  physicalId: string,
  cause: UnverifiedIdentityCause
): void {
  const message =
    `Could not confirm which bucket ${this.shown(physicalId)} for ${displaySafe(logicalId)} is before ${operation}: ` +
    `${cause.why}, so the cross-region guard did NOT run and cdkd is proceeding on the ` +
    `recorded physical id alone.`;

  if (operation === 'delete') {
    this.logger.warn(
      `${message} If this state record names a bucket in another region, this destroy will ` +
        `delete THAT bucket. ${cause.remedy}`
    );
    return;
  }
  this.logger.debug(`${message} Proceeding.`);
}

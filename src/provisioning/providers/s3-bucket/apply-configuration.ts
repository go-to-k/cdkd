import type { CfnTagEntry } from '../../tag-list.js';
import type { CreateContext } from '../../../types/resource.js';
import {
  type ObjectOwnership,
  PutBucketOwnershipControlsCommand,
  type PutBucketOwnershipControlsCommandInput,
} from '@aws-sdk/client-s3';
import { S3BucketProvider } from '../s3-bucket-provider.js';
import { replayWarn } from '../../config-shape.js';
import { parseVersioning, sendVersioning } from './apply-core.js';
import {
  type ParsedBucketEncryption,
  effectiveBucketEncryption,
  parseBucketEncryption,
  sendBucketEncryption,
} from './apply-lifecycle.js';

/**
 * What {@link applyConfiguration} parsed before its first call
 * (go-to-k/cdkd#7643): `create()`'s pre-flight builds it before
 * `CreateBucket`, so a member the template cannot deploy is refused before a
 * bucket exists. A key is absent when its property is not applied here.
 */
export interface ConfigurationPlan {
  /** The `Status` to send; `null` when the replay downgrade SKIPPED it. */
  versioning?: string | null;
  ownership?: ParsedOwnershipControls;
  encryption?: ParsedBucketEncryption;
}

/**
 * {@link applyConfiguration}'s call-free half, in the order it reaches each
 * member. `update()` passes `skipDiffManaged`, which leaves nothing to parse.
 */
export function parseConfiguration(
  properties: Record<string, unknown>,
  skipDiffManaged: boolean,
  replayOnUnusable: ((message: string) => void) | undefined
): ConfigurationPlan {
  const plan: ConfigurationPlan = {};
  // Versioning
  const versioningConfig = properties['VersioningConfiguration'];
  // `!= null`, not truthiness: a falsy non-object ('' / 0 / false) is
  // MALFORMED and must reach the apply call so create refuses it the same
  // way update does (issue #1471). A truthy check silently skipped it on
  // create only, and a truthy-but-malformed value ('Enabled') then had its
  // missing `Status` defaulted to Suspended. Same rationale as the
  // OwnershipControls / BucketEncryption gates below; nullish rather than
  // strict-undefined to match `diffSubConfig`'s treatment of a desired null.
  if (!skipDiffManaged && versioningConfig != null) {
    plan.versioning = parseVersioning(versioningConfig, replayOnUnusable) ?? null;
  }

  // Ownership Controls (e.g., BucketOwnerPreferred for CloudFront logs)
  const ownershipControls = properties['OwnershipControls'] as
    | { Rules: Array<{ ObjectOwnership: string }> }
    | undefined;
  // Normalized so an empty `Rules: []` (the readCurrentState placeholder, or
  // a condition-pruned template) is treated as not-declared instead of
  // firing a Put that AWS 400s — mirroring the encryption branch below.
  const normalizedOwnership = S3BucketProvider.emptyListConfigToUndefined(
    ownershipControls,
    'Rules'
  );
  // `!== undefined`, not truthiness: a falsy non-object ('' / 0 / false) is
  // MALFORMED and must reach the apply call so create fails the same way
  // update does. A truthy check would silently skip it on create only.
  if (!skipDiffManaged && normalizedOwnership !== undefined) {
    plan.ownership = parseOwnershipControls(normalizedOwnership);
  }

  // Bucket Encryption. Skip empty-rules placeholder (Class 2): AWS
  // rejects `PutBucketEncryption` when the rules array is empty
  // (`ServerSideEncryptionConfiguration must contain at least one
  // Rule`). `readCurrentState` always-emits
  // `BucketEncryption: { ServerSideEncryptionConfiguration: [] }` for
  // buckets without explicit SSE — that placeholder must NOT be pushed
  // back through `update()` on a `cdkd drift --revert` round-trip.
  //
  // Routed through the SAME normalizer the update path uses, so create and
  // update agree on what "empty" means. The previous inline
  // `Array.isArray(...) && length > 0` guard silently SKIPPED a malformed
  // value on create (leaving the bucket unencrypted-by-declaration with no
  // error and nothing for drift to see) while update failed loudly on it.
  const normalizedEncryption = S3BucketProvider.emptyListConfigToUndefined(
    properties['BucketEncryption'] as
      | { ServerSideEncryptionConfiguration: Array<Record<string, unknown>> }
      | undefined,
    'ServerSideEncryptionConfiguration'
  );
  if (!skipDiffManaged && normalizedEncryption !== undefined) {
    plan.encryption = parseBucketEncryption(normalizedEncryption, replayOnUnusable);
  }
  return plan;
}

/**
 * Apply additional bucket configuration after creation.
 *
 * `options.skipDiffManaged` is passed by `update()` for the three
 * sub-configs that moved onto the diff path (`VersioningConfiguration` /
 * `OwnershipControls` / `BucketEncryption`, issue #1466). They stay here for
 * CREATE — where there is no previous side to diff against — but on UPDATE
 * they must go through `applySubConfigDiffs` so a REMOVED property is reset
 * to the CloudFormation default instead of silently surviving. Applying them
 * in both places would double-PUT.
 *
 * `options.parsed` is `create()`'s pre-flight {@link parseConfiguration}
 * (go-to-k/cdkd#7643); without it the members are parsed here.
 */
export async function applyConfiguration(
  this: S3BucketProvider,
  bucketName: string,
  properties: Record<string, unknown>,
  options: {
    skipDiffManaged?: boolean;
    context?: CreateContext;
    parsed?: ConfigurationPlan;
  } & (
    | { skipTags: true }
    // The list `refuseMalformedDesiredTags` returned (go-to-k/cdkd#3994):
    // required whenever tags are applied, so no caller can drop them.
    | { skipTags?: false; desiredTags: CfnTagEntry[] }
  )
): Promise<Map<string, unknown>> {
  const { skipDiffManaged = false, context } = options;
  const skipTags = options.skipTags === true;
  const desiredTags = options.skipTags === true ? [] : options.desiredTags;
  // `effectiveProperties` overrides for anything a replay downgrade SKIPPED
  // (issue #1612). This method only runs the versioning applier on the CREATE
  // path — `update()` passes `skipDiffManaged` and lets `applySubConfigDiffs`
  // own it — so an override recorded here always means a replayed create,
  // which has no previous side to retain: a SKIPPED block's key is DROPPED,
  // and a NARROWED one records what the bucket holds (`BucketEncryption`, #7775).
  const overrides = new Map<string, unknown>();
  // Issue #1605: this method is reached by the reverse-replacement create as
  // well as the template one, and its versioning read is a refusal. Its
  // sibling `applyAllSubConfigsForCreate` took the context for exactly this
  // reason (#1463; both now take `create()`'s pre-flight plan, go-to-k/cdkd#7643);
  // this one did not, so a state record
  // carrying a malformed `VersioningConfiguration` made the old bucket
  // unrestorable.
  const plan =
    options.parsed ??
    parseConfiguration(properties, skipDiffManaged, replayWarn(this.logger, context).onUnusable);

  if (plan.versioning === null) overrides.set('VersioningConfiguration', undefined);
  else if (plan.versioning !== undefined) {
    await sendVersioning.call(this, bucketName, plan.versioning);
  }

  // Tags. Only applied at create time here (`applyTags` is full-replace, no
  // removal). For update, the caller passes `skipTags=true` and uses the
  // diff-aware `applyTagDiff` helper instead. A create whose `CreateBucket`
  // already carried the tags passes `skipTags` too (go-to-k/cdkd#4969).
  if (!skipTags && desiredTags.length > 0) {
    await this.applyTags(bucketName, desiredTags);
  }

  if (plan.ownership !== undefined) {
    await sendOwnershipControls.call(this, bucketName, plan.ownership);
  }

  // Public Access Block Configuration
  const publicAccessBlock = properties['PublicAccessBlockConfiguration'] as
    | Record<string, unknown>
    | undefined;
  if (publicAccessBlock) {
    await this.applyPublicAccessBlockConfiguration(bucketName, publicAccessBlock);
  }

  if (plan.encryption !== undefined) {
    await sendBucketEncryption.call(this, bucketName, plan.encryption);
    // A replayed create left an empty BlockedEncryptionTypes out (#7775):
    // record the block the new bucket holds.
    const kept = await effectiveBucketEncryption(
      properties['BucketEncryption'],
      () => this.readEncryption(bucketName),
      (m) => this.logger.warn(m)
    );
    if (kept !== undefined) overrides.set('BucketEncryption', kept);
  }
  return overrides;
}

/**
 * CFn property: OwnershipControls
 * SDK: PutBucketOwnershipControls
 */
export async function applyOwnershipControls(
  this: S3BucketProvider,
  bucketName: string,
  ownershipControls: { Rules: Array<{ ObjectOwnership: string }> }
): Promise<void> {
  await sendOwnershipControls.call(this, bucketName, parseOwnershipControls(ownershipControls));
}

/**
 * {@link applyOwnershipControls}'s call-free half, which `create()`'s
 * pre-flight also runs before `CreateBucket` (go-to-k/cdkd#7643).
 */
export function parseOwnershipControls(ownershipControls: {
  Rules: Array<{ ObjectOwnership: string }>;
}): ParsedOwnershipControls {
  // A malformed value reaches here by design (the normalizer passes it
  // through rather than reading it as a removal). Name the property instead
  // of letting `.map` throw a bare "Cannot read properties of undefined".
  if (!Array.isArray(ownershipControls?.Rules)) {
    throw new Error(
      `OwnershipControls.Rules must be an array (got ` +
        `${ownershipControls?.Rules === undefined ? 'undefined' : typeof ownershipControls.Rules}` +
        `) — check for an unresolved intrinsic or a mis-nested template value`
    );
  }
  return {
    OwnershipControls: {
      Rules: ownershipControls.Rules.map((r) => ({
        ObjectOwnership: r.ObjectOwnership as ObjectOwnership,
      })),
    },
  };
}

/** {@link parseOwnershipControls}'s result: the Put request minus `Bucket`. */
export type ParsedOwnershipControls = Omit<PutBucketOwnershipControlsCommandInput, 'Bucket'>;

/** {@link applyOwnershipControls}'s send half. */
export async function sendOwnershipControls(
  this: S3BucketProvider,
  bucketName: string,
  parsed: ParsedOwnershipControls
): Promise<void> {
  await this.s3Client.send(
    new PutBucketOwnershipControlsCommand({ Bucket: bucketName, ...parsed })
  );
  this.logger.debug(`Applied ownership controls to bucket ${this.shown(bucketName)}`);
}

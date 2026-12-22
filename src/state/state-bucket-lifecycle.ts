import {
  GetBucketLifecycleConfigurationCommand,
  ListObjectsV2Command,
  PutBucketLifecycleConfigurationCommand,
  type LifecycleRule,
  type S3Client,
  type TransitionDefaultMinimumObjectSize,
} from '@aws-sdk/client-s3';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { expectedOwnerParam } from '../utils/expected-bucket-owner.js';
import { LISTING_ENCODING_TYPE, decodeListingKey } from '../utils/s3-listing-keys.js';
import { displaySafe } from '../utils/display-safe.js';
import { UNRENDERABLE } from './lock-contention-message.js';
import { CUSTOM_RESOURCE_RESPONSE_PREFIX } from './state-prefix.js';

/**
 * Idempotency key: an existing rule with this ID is left as is, even if user-edited, and no PUT is
 * sent.
 */
export const CUSTOM_RESOURCE_RESPONSE_LIFECYCLE_RULE_ID =
  'cdkd-custom-resource-responses-expiration';

/**
 * Must outlast any live response poll (1h async timeout, 2h signed URL); 1 is the S3 lifecycle
 * floor.
 */
export const CUSTOM_RESOURCE_RESPONSE_EXPIRATION_DAYS = 1;

export type CustomResourceResponseExpirationOutcome =
  | { readonly status: 'present' }
  | { readonly status: 'added' }
  | { readonly status: 'failed'; readonly reason: string; readonly accessDenied: boolean }
  | { readonly status: 'refused'; readonly reason: string };

/**
 * Matches `cdkd-<epoch ms>-*` response keys; state under `--state-prefix
 * custom-resource-responses` is spared unless its stack name starts with `cdkd-1`.
 */
export const CUSTOM_RESOURCE_RESPONSE_LIFECYCLE_PREFIX = `${CUSTOM_RESOURCE_RESPONSE_PREFIX}/cdkd-1`;

/** S3 rejects a configuration mixing the rule-level `Prefix` form with the `Filter` form. */
export function buildCustomResourceResponseLifecycleRule(legacyPrefix: boolean): LifecycleRule {
  const prefix = CUSTOM_RESOURCE_RESPONSE_LIFECYCLE_PREFIX;
  return {
    ID: CUSTOM_RESOURCE_RESPONSE_LIFECYCLE_RULE_ID,
    Status: 'Enabled',
    ...(legacyPrefix ? { Prefix: prefix } : { Filter: { Prefix: prefix } }),
    Expiration: { Days: CUSTOM_RESOURCE_RESPONSE_EXPIRATION_DAYS },
    NoncurrentVersionExpiration: { NoncurrentDays: CUSTOM_RESOURCE_RESPONSE_EXPIRATION_DAYS },
  };
}

/**
 * PUT replaces the whole configuration: never write after a failed GET; keep other rules and
 * TransitionDefaultMinimumObjectSize (else reset).
 */
export async function applyCustomResourceResponseExpiration(
  s3: S3Client,
  bucket: string,
  opts: { expectedBucketOwner?: string } = {}
): Promise<CustomResourceResponseExpirationOutcome> {
  const owner = opts.expectedBucketOwner ? { ExpectedBucketOwner: opts.expectedBucketOwner } : {};
  const first = await readLifecycle(s3, bucket, owner);
  if ('failed' in first) return first.failed;
  if (first.rules.some((rule) => rule.ID === CUSTOM_RESOURCE_RESPONSE_LIFECYCLE_RULE_ID)) {
    return { status: 'present' };
  }

  // Response keys contain no further `/`, so any common prefix here is a stack's state or lock.
  let collision: string | undefined;
  try {
    collision = await findStateUnderResponsePrefix(s3, bucket, owner);
  } catch (error) {
    return failedOutcome('ListObjectsV2', error);
  }
  if (collision !== undefined) {
    return {
      status: 'refused',
      reason:
        `${CUSTOM_RESOURCE_RESPONSE_PREFIX}/${displaySafe(collision) || UNRENDERABLE} holds ` +
        `objects other than custom-resource responses (a stack deployed with ` +
        `--state-prefix ${CUSTOM_RESOURCE_RESPONSE_PREFIX}), and the rule would expire them`,
    };
  }

  // Re-read right before the PUT and merge onto that: the slow listing widens the window for
  // losing concurrent edits.
  const latest = await readLifecycle(s3, bucket, owner);
  if ('failed' in latest) return latest.failed;
  if (latest.rules.some((rule) => rule.ID === CUSTOM_RESOURCE_RESPONSE_LIFECYCLE_RULE_ID)) {
    return { status: 'present' };
  }
  const existing = latest.rules;
  const minimumObjectSize = latest.minimumObjectSize;

  const legacyPrefix = existing.some((rule) => rule.Prefix !== undefined);
  try {
    await s3.send(
      new PutBucketLifecycleConfigurationCommand({
        Bucket: bucket,
        ...owner,
        LifecycleConfiguration: {
          Rules: [...existing, buildCustomResourceResponseLifecycleRule(legacyPrefix)],
        },
        ...(minimumObjectSize !== undefined && {
          TransitionDefaultMinimumObjectSize: minimumObjectSize,
        }),
      })
    );
  } catch (error) {
    return failedOutcome('PutBucketLifecycleConfiguration', error);
  }
  return { status: 'added' };
}

async function readLifecycle(
  s3: S3Client,
  bucket: string,
  owner: { ExpectedBucketOwner?: string }
): Promise<
  | {
      rules: LifecycleRule[];
      minimumObjectSize: TransitionDefaultMinimumObjectSize | undefined;
    }
  | { failed: CustomResourceResponseExpirationOutcome }
> {
  try {
    const current = await s3.send(
      new GetBucketLifecycleConfigurationCommand({ Bucket: bucket, ...owner })
    );
    return {
      rules: current.Rules ?? [],
      minimumObjectSize: current.TransitionDefaultMinimumObjectSize,
    };
  } catch (error) {
    if ((error as { name?: unknown } | null)?.name === 'NoSuchLifecycleConfiguration') {
      return { rules: [], minimumObjectSize: undefined };
    }
    return { failed: failedOutcome('GetBucketLifecycleConfiguration', error) };
  }
}

function isAccessDenied(error: unknown): boolean {
  const e = error as { name?: unknown; $metadata?: { httpStatusCode?: unknown } } | null;
  return e?.name === 'AccessDenied' || e?.$metadata?.httpStatusCode === 403;
}

function failedOutcome(
  operation: string,
  error: unknown
): { readonly status: 'failed'; readonly reason: string; readonly accessDenied: boolean } {
  return {
    status: 'failed',
    reason: failureReason(operation, error),
    accessDenied: isAccessDenied(error),
  };
}

/** Must page: response placeholder keys can fill a page ahead of a `cdkd-Stack/` prefix. */
async function findStateUnderResponsePrefix(
  s3: S3Client,
  bucket: string,
  owner: { ExpectedBucketOwner?: string }
): Promise<string | undefined> {
  let token: string | undefined;
  do {
    const page = await s3.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        ...owner,
        Prefix: CUSTOM_RESOURCE_RESPONSE_LIFECYCLE_PREFIX,
        Delimiter: '/',
        EncodingType: LISTING_ENCODING_TYPE,
        ...(token !== undefined && { ContinuationToken: token }),
      })
    );
    const first = decodeListingKey(page.CommonPrefixes?.find((p) => p.Prefix)?.Prefix);
    if (first !== undefined) return first.slice(CUSTOM_RESOURCE_RESPONSE_PREFIX.length + 1);
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token !== undefined);
  return undefined;
}

function failureReason(operation: string, error: unknown): string {
  return `${operation} failed: ${displaySafe(describeAwsFailure(error).detail) || UNRENDERABLE}`;
}

export function customResourceResponseExpirationWarning(
  bucket: string,
  outcome:
    | { readonly status: 'refused'; readonly reason: string }
    | { readonly status: 'failed'; readonly reason: string; readonly accessDenied: boolean }
): string {
  const remedy =
    outcome.status === 'refused'
      ? `To add the rule, move that stack to a different --state-prefix.`
      : outcome.accessDenied
        ? `To add the rule, grant s3:GetLifecycleConfiguration, s3:PutLifecycleConfiguration ` +
          `and s3:ListBucket on the bucket, and check that this account owns it.`
        : `To add the rule, review the bucket's lifecycle configuration against the reason above.`;
  return (
    `Could not add the ${CUSTOM_RESOURCE_RESPONSE_EXPIRATION_DAYS}-day expiration lifecycle rule ` +
    `for ${CUSTOM_RESOURCE_RESPONSE_PREFIX}/ to state bucket ` +
    `${displaySafe(bucket, { asciiOnly: true }) || UNRENDERABLE} (${outcome.reason}). The bucket's ` +
    `lifecycle configuration was left unchanged. Custom-resource response objects left by an ` +
    `interrupted run stay until 'cdkd gc' removes them. ${remedy}`
  );
}

const ensured = new Map<string, Promise<void>>();

export function ensureCustomResourceResponseExpirationOnce(
  s3: S3Client,
  bucket: string,
  log: { warn: (message: string) => void; debug: (message: string) => void }
): Promise<void> {
  const memo = ensured.get(bucket);
  if (memo) return memo;
  const run = (async (): Promise<void> => {
    try {
      const owner = await expectedOwnerParam(s3);
      const outcome = await applyCustomResourceResponseExpiration(s3, bucket, {
        ...(owner.ExpectedBucketOwner && { expectedBucketOwner: owner.ExpectedBucketOwner }),
      });
      if (outcome.status === 'failed' || outcome.status === 'refused') {
        log.warn(customResourceResponseExpirationWarning(bucket, outcome));
      } else if (outcome.status === 'added') {
        log.debug(
          `Added the ${CUSTOM_RESOURCE_RESPONSE_EXPIRATION_DAYS}-day expiration lifecycle rule ` +
            `for ${CUSTOM_RESOURCE_RESPONSE_PREFIX}/ to the state bucket.`
        );
      }
    } catch (error) {
      // This promise must never reject: the apply never throws, but `expectedOwnerParam` is not
      // documented as never throwing.
      log.warn(
        customResourceResponseExpirationWarning(bucket, failedOutcome('lifecycle check', error))
      );
    }
  })();
  ensured.set(bucket, run);
  return run;
}

export function resetCustomResourceResponseExpirationMemo(): void {
  ensured.clear();
}

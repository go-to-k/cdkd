import { S3Client, GetBucketLocationCommand } from '@aws-sdk/client-s3';
import { getLogger } from '../../utils/logger.js';
import { CdkdError } from '../../utils/error-handler.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { pasteableCommand } from '../../utils/pasteable-command.js';
import { plainIdentOr } from '../../utils/display-safe.js';
import { quotedIfPlain, isPlainName, bucketNameSubject } from './marker.js';

/**
 * S3 sends `x-amz-bucket-region` on both a cross-region HeadBucket 301 and the CreateBucket 409
 * BucketAlreadyOwnedByYou.
 */
function readBucketRegionHeader(error: unknown): string | undefined {
  const headers = (error as { $response?: { headers?: Record<string, string> } } | undefined)
    ?.$response?.headers;
  if (!headers) return undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === 'x-amz-bucket-region' && value) return value;
  }
  return undefined;
}

/** GetBucketLocation returns empty for us-east-1 and legacy `EU` for eu-west-1. */
function bucketLocationToRegion(constraint: string | null | undefined): string {
  if (!constraint) return 'us-east-1';
  if (constraint === 'EU') return 'eu-west-1';
  return constraint;
}

export function isCrossRegionRedirect(error: unknown): boolean {
  const status = (error as { $metadata?: { httpStatusCode?: number } } | undefined)?.$metadata
    ?.httpStatusCode;
  // A 301 counts without the region header; the header is required only for 400.
  if (status === 301) return true;
  return status === 400 && readBucketRegionHeader(error) !== undefined;
}

/** Fail closed: do not use resolveBucketRegion, which returns a fallback region on a failed probe. */
export async function assertAssetBucketRegion(
  s3Client: Pick<S3Client, 'send'>,
  bucketName: string,
  expectedRegion: string,
  accountId: string,
  cause: Error
): Promise<void> {
  const want = canonicalizeRegion(expectedRegion);
  // Name a region in prose only if it is a plain identifier: it is untrusted and could run when
  // pasted.
  const wantShown = plainIdentOr(want, 'this deploy region');
  // Keep commands on their own labelled line with quoted holes, never inside prose: pasting could
  // execute interpolated values.
  const bootstrapUnique = pasteableCommand('cdkd bootstrap', [
    { flag: '--region', value: want, hole: 'region' },
    { flag: '--asset-bucket', hole: 'name' },
  ]);
  const remedy =
    `Either bootstrap ${wantShown} with an asset-bucket name unique to it, or run this ` +
    `against the bucket's own region.` +
    `\nBootstrap with: ${bootstrapUnique.command}`;

  let actual: string;
  const fromHeader = readBucketRegionHeader(cause);
  if (fromHeader) {
    actual = canonicalizeRegion(fromHeader);
  } else {
    try {
      const location = await s3Client.send(
        new GetBucketLocationCommand({ Bucket: bucketName, ExpectedBucketOwner: accountId })
      );
      actual = canonicalizeRegion(bucketLocationToRegion(location.LocationConstraint));
    } catch (probeError) {
      // The probe itself can get a cross-region redirect, whose header carries the bucket's
      // region.
      const fromProbe = readBucketRegionHeader(probeError);
      if (fromProbe) {
        actual = canonicalizeRegion(fromProbe);
      } else {
        // The thrown message is persisted, and AWS AccessDenied text names the account, role and
        // session: keep probe detail in debug only.
        const failure = describeAwsFailure(probeError);
        if (failure.redacted) {
          getLogger().debug(
            `GetBucketLocation failed for asset bucket ${quotedIfPlain(bucketName, 'with a name that is not a plain identifier')} while confirming it ` +
              `belongs to ${wantShown}: ${failure.detail}`
          );
        }
        // Do not markRedactedCause: `cause` is the originating error, not the probe error whose
        // text was withheld.
        throw new CdkdError(
          `${isPlainName(bucketName) ? `Asset bucket '${bucketName}'` : 'An asset bucket whose name is not a plain identifier'} is claimed by an existing bucket, but cdkd ` +
            `could not determine which region that bucket is in, so it cannot confirm ` +
            `it belongs to ${wantShown}. Refusing to adopt it. ` +
            `(region probe failed: ${failure.summary}) ` +
            `${remedy}`,
          'ASSET_STORAGE_FOREIGN_REGION_BUCKET',
          cause
        );
      }
    }
  }

  if (actual === want) return;
  const actualShown = plainIdentOr(actual, 'another region');

  throw new CdkdError(
    // Do not say "owned by this account": a cross-region redirect precedes the ExpectedBucketOwner
    // check.
    `${bucketNameSubject(bucketName)} resolves to a bucket in ${actualShown}, ` +
      `while this operation targets ${wantShown}. S3 bucket names are globally unique, and ` +
      `both 'BucketAlreadyOwnedByYou' and a cross-region redirect report ACCOUNT ` +
      `ownership rather than the bucket's region, so cdkd cannot treat it as ` +
      `${wantShown}'s asset bucket. cdkd asset storage is per-region by design: adopting ` +
      `it would publish ${wantShown}'s assets into ${actualShown} and apply ${wantShown}'s bucket ` +
      `configuration there. ${remedy}`,
    'ASSET_STORAGE_FOREIGN_REGION_BUCKET',
    cause
  );
}

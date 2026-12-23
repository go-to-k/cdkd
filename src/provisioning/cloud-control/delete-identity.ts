import type { CloudControlProvider } from '../cloud-control-provider.js';
import { GetBucketLocationCommand } from '@aws-sdk/client-s3';
import { GetResourceCommand } from '@aws-sdk/client-cloudcontrol';
import { markNotGoneOnNeedle } from './poll-failure.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { displaySafe } from '../../utils/display-safe.js';
import { assertRegionMatch, type DeleteContext, type RegionCheckPhase } from '../region-check.js';
import type { IndeterminateGuard } from '../../types/resource.js';
import {
  requiresCcDeleteIdentityCheck,
  CC_DELETE_REGION_IDENTITY_GUARD,
  bucketLocationToRegion,
  isNoSuchBucketError,
  recordedCcDeleteIdentity,
  CC_DELETE_RECORDED_IDENTITY_ATTRIBUTES,
} from './delete-guards.js';
import { markNameTaken } from '../name-taken.js';
import { assertRecordedIdentity } from '../recorded-identity.js';
import { identityText } from '../../deployment/recorded-identity-attributes.js';
import { deniedIdentityReadRefusal } from '../identity-read-denied.js';

/**
 * Single region check for delete/update. No recorded region (undefined/blank) proceeds; a mismatch
 * or unresolvable client region refuses, non-retryably.
 */
export async function assertRecordedRegionAgainstClient(
  this: CloudControlProvider,
  phase: RegionCheckPhase,
  expectedRegion: string | undefined,
  resourceType: string,
  logicalId: string,
  physicalId: string
): Promise<void> {
  // Trim and case-fold both regions: `--region US-EAST-1` and a padded state region are valid
  // input.
  const recordedRegion = canonicalizeRegion(expectedRegion?.trim());
  if (recordedRegion === undefined || recordedRegion === '') return;

  let clientRegion: string | undefined;
  try {
    clientRegion = canonicalizeRegion((await this.cloudControlClient.config.region())?.trim());
  } catch (error) {
    this.logger.debug(
      `Could not resolve the Cloud Control client region before the ${phase} region check ` +
        `for ${logicalId} (${resourceType}): ` +
        `${displaySafe(describeAwsFailure(error).detail)}`
    );
    clientRegion = undefined;
  }

  try {
    assertRegionMatch(clientRegion, recordedRegion, resourceType, logicalId, physicalId, phase);
  } catch (error) {
    throw markNonRetryable(error as Error);
  }
}

/**
 * A same-name re-create between this read and the delete goes uncaught. Never fall back to a
 * by-name delete when the read fails.
 */
export async function assertRecordedIdentityBeforeCcDelete(
  this: CloudControlProvider,
  logicalId: string,
  resourceType: string,
  physicalId: string,
  context: DeleteContext | undefined
): Promise<void> {
  if (recordedCcDeleteIdentity(resourceType, context) === undefined) return;

  const read = async (): Promise<string | undefined | typeof ABSENT> => {
    let raw: string | undefined;
    try {
      const response = await this.cloudControlClient.send(
        new GetResourceCommand({ TypeName: resourceType, Identifier: physicalId })
      );
      raw = response.ResourceDescription?.Properties;
    } catch (error) {
      if ((error as { name?: unknown } | null | undefined)?.name === 'ResourceNotFoundException') {
        return ABSENT;
      }
      const denied = deniedIdentityReadRefusal(error, {
        label: resourceType,
        permission: `cloudformation:GetResource (with the ${resourceType} read handler's permissions)`,
        resourceType,
        logicalId,
        physicalId,
        context,
      });
      if (denied !== undefined) throw denied;
      try {
        // 'READ', not 'DELETE': the delete was never sent, and the message must not say so.
        this.handleError(error, 'READ', resourceType, logicalId, physicalId);
      } catch (wrapped) {
        throw markNotGoneOnNeedle(wrapped);
      }
    }
    const key = CC_DELETE_RECORDED_IDENTITY_ATTRIBUTES.get(resourceType)!;
    try {
      const model: unknown = typeof raw === 'string' ? JSON.parse(raw) : undefined;
      const live =
        model !== null && typeof model === 'object' && !Array.isArray(model)
          ? (model as Record<string, unknown>)[key]
          : undefined;
      return identityText(live);
    } catch {
      return undefined;
    }
  };

  const first = await read();
  if (first === ABSENT) return;
  await assertRecordedIdentity({
    label: resourceType,
    resourceType,
    logicalId,
    physicalId,
    liveId: first,
    // Absent on re-read answers "no id": it proves nothing about the next holder, so the retry's
    // fresh read decides.
    reread: async () => {
      const again = await read();
      return again === ABSENT ? undefined : again;
    },
    context,
  });
}

const ABSENT = Symbol('absent');

/**
 * S3 redirects deletes cross-region, so check the bucket's own region first. Unanswerable probe:
 * warn and proceed. Don't use HeadBucket: its 301 is mishandled.
 */
export async function confirmDeleteTargetIdentity(
  this: CloudControlProvider,
  logicalId: string,
  resourceType: string,
  physicalId: string,
  context?: DeleteContext
): Promise<IndeterminateGuard | undefined> {
  if (!requiresCcDeleteIdentityCheck(resourceType)) return undefined;

  // Not `??`: callers can pass `''` as the region, which must also fall back to the client region.
  const recordedRegion = context?.expectedRegion?.trim();
  let expectedRegion: string | undefined =
    recordedRegion === undefined || recordedRegion === '' ? undefined : recordedRegion;
  let clientRegionError: string | undefined;
  if (expectedRegion === undefined) {
    try {
      const clientRegion = (await this.cloudControlClient.config.region())?.trim();
      expectedRegion = clientRegion === undefined || clientRegion === '' ? undefined : clientRegion;
    } catch (error) {
      const clientRegionFailure = describeAwsFailure(error);
      clientRegionError = clientRegionFailure.summary;
      this.logger.debug(
        `Could not resolve the Cloud Control client region while confirming ${physicalId}: ` +
          `${clientRegionFailure.detail}`
      );
      expectedRegion = undefined;
    }
  }
  if (expectedRegion === undefined) {
    const reason =
      clientRegionError === undefined
        ? `neither the stack state nor the AWS client reports a region`
        : `the stack state records no region and the AWS client's region could not be ` +
          `resolved: ${clientRegionError}`;
    // Strip trailing punctuation: a redacted summary already ends in a period.
    this.logger.warn(
      `Could not confirm that ${resourceType} ${physicalId} (${logicalId}) is the resource ` +
        `this destroy targets: ${reason.replace(/[.\s]+$/, '')}. Proceeding with the delete.`
    );
    return { guard: CC_DELETE_REGION_IDENTITY_GUARD, reason };
  }
  const wantRegion = canonicalizeRegion(expectedRegion);

  let actualRegion: string;
  try {
    // Deliberately no `ExpectedBucketOwner`: a foreign-owned bucket must answer so we refuse, not
    // 403 into warn-and-proceed.
    const location = await getAwsClients().s3.send(
      new GetBucketLocationCommand({ Bucket: physicalId })
    );
    actualRegion = bucketLocationToRegion(location.LocationConstraint);
  } catch (error) {
    if (isNoSuchBucketError(error)) {
      this.logger.debug(
        `Bucket ${physicalId} (${logicalId}) is already absent; leaving the delete to the ` +
          `Cloud Control idempotency path`
      );
      return undefined;
    }
    // Never persist or warn AWS's own message: an AccessDenied carries the caller's account, role
    // and session. Log it at debug only.
    const failure = describeAwsFailure(error);
    this.logger.debug(
      `s3:GetBucketLocation on ${physicalId} (${logicalId}) failed: ${failure.detail}`
    );
    // Strip trailing punctuation: a redacted summary already ends in a period.
    const summarySentence = failure.summary.replace(/[.\s]+$/, '');
    this.logger.warn(
      `Could not confirm which region S3 bucket ${physicalId} (${logicalId}) lives in before ` +
        `deleting it: ${summarySentence}. S3 bucket names are globally unique, so cdkd cannot ` +
        `rule out that this name denotes a bucket in another region. Grant s3:GetBucketLocation ` +
        `on the bucket to enable the check. Proceeding with the delete.`
    );
    return {
      guard: CC_DELETE_REGION_IDENTITY_GUARD,
      reason: `s3:GetBucketLocation on ${physicalId} could not be answered: ${failure.summary}`,
    };
  }

  if (actualRegion === wantRegion) {
    this.logger.debug(
      `Confirmed S3 bucket ${physicalId} (${logicalId}) lives in ${wantRegion} before deleting it`
    );
    return undefined;
  }

  throw markNonRetryable(
    markNameTaken(
      new ProvisioningError(
        `Refusing to delete S3 bucket ${physicalId} for ${logicalId} (${resourceType}): the ` +
          `bucket carrying that name lives in ${actualRegion}, while this destroy targets ` +
          `${wantRegion}. S3 bucket names are globally unique, so a physical id recorded in ` +
          `cdkd state can denote a bucket in a different region. S3 follows the region ` +
          `redirect for a body-bearing operation, so issuing this delete risks destroying the ` +
          `live bucket in ${actualRegion} instead, unrecoverably, rather than reporting the ` +
          `bucket absent. Confirm the physical id recorded in cdkd state ` +
          `(cdkd state show) and correct the record: --region does not change this comparison, ` +
          `which reads the region stored in the state file, so re-running the destroy with a ` +
          `different flag value will not resolve it.`,
        resourceType,
        logicalId,
        physicalId
      )
    )
  );
}

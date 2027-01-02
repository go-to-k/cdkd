import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import type { CloudFrontDistributionProvider } from '../cloudfront-distribution-provider.js';
import {
  CreateDistributionCommand,
  CreateDistributionWithTagsCommand,
  UpdateDistributionCommand,
  GetDistributionCommand,
  GetDistributionConfigCommand,
  ListDistributionsCommand,
  DistributionAlreadyExists,
  type DistributionConfig,
} from '@aws-sdk/client-cloudfront';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { acquireIdempotencyToken } from '../idempotency-token.js';
import { CdkdError, ProvisioningError } from '../../../utils/error-handler.js';
import {
  markNonRetryable,
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../../deployment/retryable-errors.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import { assertRegionMatch } from '../../region-check.js';
import type {
  UpdateContext,
  ResourceCreateResult,
  ResourceUpdateResult,
  CreateContext,
  SecretMasker,
} from '../../../types/resource.js';
import { definedAttributes } from '../../attribute-map.js';
import { refuseMalformedDesiredTags, type CfnTagEntry } from '../../tag-list.js';
import type { KeptMember } from '../../../deployment/kept-members.js';
import { throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';

/**
 * build must pass error as cause and runs twice, so it must be a side-effect-free constructor
 * call.
 */
export function wrapCaughtError(
  this: CloudFrontDistributionProvider,
  mask: SecretMasker | undefined,
  error: unknown,
  build: (text: string) => ProvisioningError
): ProvisioningError {
  const m = maskerOrIdentity(mask);
  const failure = describeAwsFailure(error);
  if (!failure.redacted) return wrapMaskedAwsError(m, error, build);
  this.logger.debug(m(build(m(failure.detail)).message));
  const wrapped = build(`${m(failure.summary)}${relayedNameCollision(failure.detail)}`);
  return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
}

type MadeDistribution = { Id?: string | undefined; DomainName?: string | undefined };

/** Check name too: instanceof fails across duplicate SDK copies. */
const isDistributionAlreadyExists = (error: unknown): boolean =>
  error instanceof DistributionAlreadyExists ||
  (error as { name?: string } | undefined)?.name === 'DistributionAlreadyExists';

const MAX_DISTRIBUTION_PAGES = 100;

/**
 * The distribution this create's own CallerReference made; `undefined` when it is not found or
 * cannot be read. The listing omits the reference, so the configuration of each one with the sent
 * comment is read.
 */
async function madeByCallerReference(
  provider: CloudFrontDistributionProvider,
  callerReference: string,
  comment: string
): Promise<MadeDistribution | undefined> {
  const client = provider.cloudFrontClient;
  try {
    let marker: string | undefined;
    for (let page = 0; page < MAX_DISTRIBUTION_PAGES; page++) {
      throwIfDeadlineExpired();
      const { DistributionList: list } = await client.send(
        new ListDistributionsCommand({ ...(marker !== undefined && { Marker: marker }) })
      );
      for (const { Id, DomainName, Comment } of list?.Items ?? []) {
        if (Id === undefined || (Comment ?? '') !== comment) continue;
        throwIfDeadlineExpired();
        const read = await client
          .send(new GetDistributionConfigCommand({ Id }))
          .catch((error: unknown) => {
            if ((error as { name?: unknown }).name === 'NoSuchDistribution') return undefined;
            throw error;
          });
        if (read?.DistributionConfig?.CallerReference === callerReference) {
          return { Id, DomainName };
        }
      }
      marker = list?.IsTruncated === true ? list.NextMarker : undefined;
      if (marker === undefined) return undefined;
    }
    return undefined;
  } catch (readError) {
    provider.logger.debug(
      safeMsg`Looking for the CloudFront Distribution of an earlier create attempt failed: ${describeAwsFailure(readError).summary}`
    );
    return undefined;
  }
}

/**
 * Must make no AWS call: a destroy-then-create replacement runs this before deleting the old
 * distribution.
 */
export function createPreflight(
  this: CloudFrontDistributionProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  _context?: CreateContext
): CfnTagEntry[] {
  return refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);
}

export async function create(
  this: CloudFrontDistributionProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating CloudFront Distribution ${logicalId}`);
  const desiredTags = createPreflight.call(this, logicalId, resourceType, properties, context);

  const maskSecrets: SecretMasker = context?.maskSecrets ?? ((text) => text);

  // CallerReference must stay stable across retries. Keep markers out of Comment (128 cap).
  const callerReferenceToken = acquireIdempotencyToken({
    scope: 'CreateDistribution',
    logicalId,
    maxLength: 128,
  });

  try {
    const distributionConfig = (properties['DistributionConfig'] as Record<string, unknown>) ?? {};
    const sdkConfig = this.convertToSdkFormat({
      ...distributionConfig,
      CallerReference: callerReferenceToken.value,
    });

    const sdkTags = this.toSdkTags(desiredTags);

    const send = async (): Promise<MadeDistribution> => {
      const response = sdkTags
        ? await this.cloudFrontClient.send(
            new CreateDistributionWithTagsCommand({
              DistributionConfigWithTags: {
                DistributionConfig: sdkConfig as unknown as DistributionConfig,
                Tags: { Items: sdkTags },
              },
            })
          )
        : await this.cloudFrontClient.send(
            new CreateDistributionCommand({
              DistributionConfig: sdkConfig as unknown as DistributionConfig,
            })
          );
      return response.Distribution!;
    };
    const distribution = await send().catch(async (error: unknown) => {
      if (!isDistributionAlreadyExists(error)) throw error;
      const made = await madeByCallerReference(
        this,
        callerReferenceToken.value,
        sdkConfig['Comment'] as string
      );
      if (made === undefined) throw error;
      this.logger.debug(
        safeMsg`CloudFront Distribution ${logicalId} was created by an earlier attempt of this create whose answer was lost: using it`
      );
      return made;
    });
    const distributionId = distribution.Id!;
    const domainName = distribution.DomainName!;

    this.logger.debug(`Created CloudFront Distribution: ${distributionId} (${domainName})`);

    await this.settleDistribution(logicalId, distributionId);

    // Release on success only: releasing after a failure lets the retry create a duplicate
    // distribution.
    callerReferenceToken.release();

    return {
      physicalId: distributionId,
      attributes: {
        Id: distributionId,
        DistributionId: distributionId,
        DomainName: domainName,
      },
    };
  } catch (error) {
    if (isDistributionAlreadyExists(error)) {
      const cause = error instanceof Error ? error : undefined;
      // Keep non-retryable and keep "AlreadyExists" out of the message: collision handlers would
      // delete the live old resource.
      throw markNonRetryable(
        new ProvisioningError(
          maskSecrets(
            `Failed to create CloudFront Distribution ${logicalId}: CloudFront refused the ` +
              `create because this deploy's CallerReference had been used before, which means ` +
              `an EARLIER attempt of this same create succeeded and cdkd never received its ` +
              `response, and cdkd could not find what it made. That distribution is LIVE, is not ` +
              `in cdkd state, and 'cdkd destroy' will not remove it — it bills until you delete it by hand. CloudFront does not ` +
              `return CallerReference from ListDistributions, so find it with ` +
              `'aws cloudfront list-distributions' and match on ` +
              `${this.orphanSearchHint(properties, maskSecrets)}; then disable and delete it ` +
              `(or import it with ${proseQuoted(cdkdRemedy('cdkd import'))}) before re-running. The AWS error is on this ` +
              `error's cause.`
          ),
          resourceType,
          logicalId,
          undefined,
          cause
        )
      );
    }
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create CloudFront Distribution ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
  }
}

/** Mask each raw value before JSON.stringify: the outer mask misses short or escaped secrets. */
export function orphanSearchHint(
  this: CloudFrontDistributionProvider,
  properties: Record<string, unknown>,
  maskSecrets: SecretMasker
): string {
  const config = (properties['DistributionConfig'] as Record<string, unknown>) ?? {};
  const origins = config['Origins'];
  const originItems: unknown[] = Array.isArray(origins)
    ? origins
    : Array.isArray((origins as { Items?: unknown[] } | undefined)?.Items)
      ? ((origins as { Items: unknown[] }).Items ?? [])
      : [];
  const domains = originItems
    .map((origin) => (origin as { DomainName?: unknown } | undefined)?.DomainName)
    .filter((domain): domain is string => typeof domain === 'string' && domain !== '')
    .map((domain) => maskSecrets(domain));
  const comment = typeof config['Comment'] === 'string' ? maskSecrets(config['Comment']) : '';

  const parts: string[] = [];
  if (domains.length > 0) parts.push(`origin domain ${domains.join(' / ')}`);
  if (comment !== '') parts.push(`comment ${JSON.stringify(comment)}`);
  return parts.length > 0
    ? parts.join(' and ')
    : 'its creation time (the orphan is the newest distribution in this account)';
}

const UPDATE_PRECONDITION_ATTEMPTS = 3;

function isPreconditionFailed(error: unknown): boolean {
  return error instanceof Error && error.name === 'PreconditionFailed';
}

/**
 * UpdateDistribution needs the full config: merge over the live one; members removed from the
 * template reset to CFn defaults.
 */
export async function update(
  this: CloudFrontDistributionProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  this.logger.debug(`Updating CloudFront Distribution ${logicalId}: ${physicalId}`);
  assertRegionMatch(
    context?.expectedRegion ? await this.cloudFrontClient.config.region() : undefined,
    context?.expectedRegion,
    resourceType,
    logicalId,
    physicalId,
    'pre-update',
    'global'
  );
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);

  try {
    const newDistributionConfig =
      (properties['DistributionConfig'] as Record<string, unknown>) ?? {};
    const previousDistributionConfig =
      (previousProperties['DistributionConfig'] as Record<string, unknown>) ?? {};

    // Reverting a used policy or function changes the ETag concurrently: re-read and re-merge on
    // PreconditionFailed.
    let keptMembers: KeptMember[] = [];
    for (let attempt = 1; ; attempt++) {
      throwIfDeadlineExpired();
      const getConfigResponse = await this.cloudFrontClient.send(
        new GetDistributionConfigCommand({ Id: physicalId })
      );
      const etag = getConfigResponse.ETag!;
      const currentConfig = getConfigResponse.DistributionConfig!;

      keptMembers = [];
      const sdkConfig = this.mergeUpdateConfig(
        currentConfig as unknown as Record<string, unknown>,
        newDistributionConfig,
        previousDistributionConfig,
        logicalId,
        context?.replayingState === true,
        context?.restoredObservedProperties,
        keptMembers
      );

      try {
        throwIfDeadlineExpired();
        await this.cloudFrontClient.send(
          new UpdateDistributionCommand({
            Id: physicalId,
            IfMatch: etag,
            DistributionConfig: sdkConfig as unknown as DistributionConfig,
          })
        );
        break;
      } catch (error) {
        if (!isPreconditionFailed(error) || attempt >= UPDATE_PRECONDITION_ATTEMPTS) throw error;
        this.logger.debug(
          safeMsg`CloudFront Distribution ${logicalId}: UpdateDistribution was refused with PreconditionFailed (the ETag changed after it was read); re-reading the config and retrying (attempt ${attempt + 1}/${UPDATE_PRECONDITION_ATTEMPTS})`
        );
      }
    }

    const getResponse = await this.cloudFrontClient.send(
      new GetDistributionCommand({ Id: physicalId })
    );
    const domainName = getResponse.Distribution?.DomainName;
    const arn = getResponse.Distribution?.ARN;

    // Tag failures must throw: swallowing records the tags as applied and they are never retried.
    // Untag before tagging.
    await this.applyTagDiff(
      arn,
      previousProperties['Tags'],
      properties['Tags'],
      physicalId,
      logicalId,
      resourceType,
      context?.maskSecrets
    );

    await this.settleDistribution(logicalId, physicalId);

    this.logger.debug(`Updated CloudFront Distribution ${physicalId}`);

    return {
      physicalId,
      wasReplaced: false,
      ...(keptMembers.length > 0 && { keptMembers }),
      attributes: definedAttributes({
        Id: physicalId,
        DistributionId: physicalId,
        DomainName: domainName,
      }),
    };
  } catch (error) {
    if (error instanceof CdkdError) throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update CloudFront Distribution ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

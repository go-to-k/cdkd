/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return */
import {
  ABAC_DISABLED,
  ABAC_ENABLED,
  abacStatusOf,
  bucketNameRefusal,
  metadataBag,
  metadataConfigurationRefusal,
} from './metadata.js';
import type { AmbiguousCreateWindow } from '../ambiguous-create.js';
import {
  type BucketLocationConstraint,
  type BucketNamespace,
  CreateBucketCommand,
  DeleteBucketCommand,
} from '@aws-sdk/client-s3';
import {
  type BucketRegionProbe,
  createBucketLatch,
  holdCreateBucketWindow,
  isCreateTagResourceDenial,
  isCreateTagsShapeRefusal,
  takeCreateBucketWindow,
  takeOwnLeftoverBucket,
  untaggedExplicitDeny,
} from './create-identity.js';
import { type CfnTagEntry, refuseMalformedDesiredTags } from '../../tag-list.js';
import type { CreateContext, ResourceCreateResult } from '../../../types/resource.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import type { S3BucketProvider } from '../s3-bucket-provider.js';
import { applyAllSubConfigsForCreate, applyEffectiveOverrides } from './sub-config.js';
import { applyConfiguration } from './apply-configuration.js';
import { type CreatePlan, parseCreatePlan } from './create-plan.js';
import { canonicalizeRegion } from '../../../utils/aws-partition.js';
import { createMaskedLogSinks, withDerivedNameMasks } from '../../masked-retry-logger.js';
import { declaresBucketObjectLock, manualBucketDeletionClause } from './shared.js';
import { applyDefaultStorageClassForCreate } from './apply-default-storage-class.js';
import {
  describeAwsFailure,
  verbosePointerSentence,
  verbosePointerTail,
} from '../../../utils/aws-failure-text.js';
import { displaySafe, safeMsg } from '../../../utils/display-safe.js';
import {
  explicitDenyPolicyKind,
  isExplicitDenyError,
  markNonRetryable,
} from '../../../deployment/retryable-errors.js';
import { markAuxiliaryFailure, markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource, retractCreatedResource } from '../../created-resource-sink.js';
import { clearLifecycleWritesOf } from './lifecycle-baseline.js';
import { continueAfterDeadline } from '../../../deployment/resource-deadline.js';

/** Run on the masked view so a refusal quoting a resolved value is masked before it is stringified. */
export function refuseCreatePreflight(
  this: S3BucketProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): ReturnType<typeof createPreflight> {
  const view =
    this.opMask === undefined
      ? this.maskedView(createMaskedLogSinks(this.logger, context?.maskSecrets))
      : this;
  return createPreflight.call(view, logicalId, resourceType, properties, context);
}

/**
 * Sub-configurations applied after CreateBucket are parsed here too, so their refusals come before
 * a bucket exists.
 */
export function createPreflight(
  this: S3BucketProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): {
  desiredTags: CfnTagEntry[];
  nameRefusal: string | undefined;
  metadataRefusal: string | undefined;
  plan: CreatePlan;
} {
  const desiredTags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);

  const nameRefusal = bucketNameRefusal(properties);
  if (nameRefusal !== undefined && context?.replayingState !== true) {
    throw markNonRetryable(
      new ProvisioningError(
        `S3 bucket ${displaySafe(logicalId)} ${nameRefusal}; fix the template`,
        resourceType,
        logicalId
      )
    );
  }
  const metadataRefusal = metadataConfigurationRefusal(properties['MetadataConfiguration']);
  if (metadataRefusal !== undefined && context?.replayingState !== true) {
    throw markNonRetryable(
      new ProvisioningError(
        `S3 bucket ${displaySafe(logicalId)}: ${metadataRefusal}; fix the template`,
        resourceType,
        logicalId
      )
    );
  }
  const plan = parseCreatePlan.call(this, logicalId, resourceType, properties, context);
  return { desiredTags, nameRefusal, metadataRefusal, plan };
}

export async function create(
  this: S3BucketProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  if (this.opMask === undefined) {
    const sinks = createMaskedLogSinks(this.logger, context?.maskSecrets);
    // Mask the derived name too: it only contains the BucketNamePrefix, so a secret too short for
    // the masker's substring floor would print.
    const prefix = properties['BucketNamePrefix'];
    const derivedName =
      typeof prefix === 'string' && prefix !== '' && bucketNameRefusal(properties) === undefined
        ? await this.accountRegionalBucketName(prefix)
        : undefined;
    const view = withDerivedNameMasks(this.logger, sinks, [[prefix, derivedName]]);
    const opView = this.maskedView(view);
    try {
      return await opView.create(logicalId, resourceType, properties, context);
    } catch (err) {
      clearLifecycleWritesOf(opView);
      throw err;
    }
  }
  this.logger.debug(`Creating S3 bucket ${displaySafe(logicalId)}`);
  const { desiredTags, nameRefusal, metadataRefusal, plan } = createPreflight.call(
    this,
    logicalId,
    resourceType,
    properties,
    context
  );
  if (nameRefusal !== undefined) {
    this.logger.warn(
      safeMsg`S3 bucket ${displaySafe(logicalId)} ${nameRefusal}; restoring it anyway`
    );
  }

  // A BucketNamePrefix counts as explicit: CloudFormation sends `<prefix>-<account>-<region>-an`,
  // which repeats across runs.
  const declaredPrefix = properties['BucketNamePrefix'];
  const namePrefix = typeof declaredPrefix === 'string' ? declaredPrefix : undefined;
  const explicitBucketName = Boolean(properties['BucketName'] || namePrefix);
  const prefixedName = namePrefix ? await this.accountRegionalBucketName(namePrefix) : undefined;
  const bucketName =
    prefixedName ||
    (properties['BucketName'] as string | undefined) ||
    (this.generatedCreateName(resourceType, logicalId, properties) as string);
  let bucketLeftBehind = false;
  let ambiguousWindow: AmbiguousCreateWindow | undefined;
  let windowSpent = false;

  try {
    const createParams: {
      Bucket: string;
      CreateBucketConfiguration?: {
        LocationConstraint?: BucketLocationConstraint;
        Tags?: CfnTagEntry[];
      };
      ObjectLockEnabledForBucket?: boolean;
      BucketNamespace?: BucketNamespace;
    } = {
      Bucket: bucketName,
      ...(properties['BucketNamespace'] !== undefined
        ? { BucketNamespace: properties['BucketNamespace'] as BucketNamespace }
        : {}),
    };

    // Compare and send the canonical region. Never filter it to the SDK's BucketLocationConstraint
    // enum, which lags real regions.
    const region = await this.getRegion();
    const canonicalRegion = canonicalizeRegion(region);
    if (canonicalRegion !== 'us-east-1') {
      createParams.CreateBucketConfiguration = {
        LocationConstraint: canonicalRegion as BucketLocationConstraint,
      };
    }

    if (declaresBucketObjectLock(properties)) {
      createParams.ObjectLockEnabledForBucket = true;
    }

    if (desiredTags.length > 0) {
      createParams.CreateBucketConfiguration = {
        ...createParams.CreateBucketConfiguration,
        Tags: desiredTags,
      };
    }
    let tagsAppliedOnCreate = false;

    // us-east-1 answers 200 (resetting ACLs) for a bucket you already own, so probe first.
    // CreateBucket, not the probe, proves ownership.
    const preflight: BucketRegionProbe =
      canonicalizeRegion(region) === 'us-east-1'
        ? await this.probeBucketRegion(bucketName)
        : { kind: 'absent' };

    let createdNewBucket = false;
    const createClient = await this.getCreateClient();
    ambiguousWindow = takeCreateBucketWindow(logicalId);
    const ownLeftover = takeOwnLeftoverBucket(logicalId);
    // Decide before any send: a BucketAlreadyOwnedByYou answer moves the bucket's CreationDate.
    // Never on replay: that bucket is the forward create's orphan.
    const adoptedOwnLeftover =
      explicitBucketName &&
      ownLeftover !== undefined &&
      context?.replayingState !== true &&
      (await this.isOwnLeftoverBucket(ownLeftover, bucketName, resourceType, canonicalRegion));
    if (adoptedOwnLeftover) {
      createdNewBucket = true;
      bucketLeftBehind = true;
    }
    if (
      ambiguousWindow !== undefined &&
      (preflight.kind === 'indeterminate' ||
        (preflight.kind === 'region' && preflight.region === 'us-east-1'))
    ) {
      windowSpent = true;
      this.refuseAmbiguousCreateAdopt(
        logicalId,
        resourceType,
        bucketName,
        canonicalRegion,
        { preflight: preflight.kind },
        explicitBucketName
      );
    }
    if (explicitBucketName && preflight.kind === 'region' && preflight.region === 'us-east-1') {
      if (!adoptedOwnLeftover) {
        this.refuseExplicitNameHeld(logicalId, resourceType, bucketName, {
          preflightRegion: preflight.region,
        });
      }
    }
    let ownershipUnknown: string | undefined;
    // ListBuckets can lag a just-created bucket: absence permits sending the create, never
    // claiming the bucket for cleanup.
    if (explicitBucketName && preflight.kind === 'indeterminate' && !adoptedOwnLeftover) {
      const owned = await this.ownsBucketNamed(bucketName);
      if ('owned' in owned && owned.owned) {
        this.refuseExplicitNameHeld(logicalId, resourceType, bucketName, { listed: true });
      }
      if ('unknown' in owned) ownershipUnknown = owned.unknown;
    }
    try {
      const attemptStartMs = Date.now();
      if (!adoptedOwnLeftover) {
        let tagsSent = createParams.CreateBucketConfiguration?.Tags !== undefined;
        try {
          try {
            await createClient.send(new CreateBucketCommand(createParams));
          } catch (taggedError) {
            const tagResourceDenied = isCreateTagResourceDenial(taggedError);
            if (!tagsSent || !(tagResourceDenied || isCreateTagsShapeRefusal(taggedError))) {
              throw taggedError;
            }
            // Retry untagged once: tags on CreateBucket need s3:TagResource, and some regions or
            // partitions reject the Tags member.
            this.logger.debug(
              safeMsg`CreateBucket with tags was ${tagResourceDenied ? 'denied s3:TagResource' : 'refused for its Tags member'} for ${displaySafe(logicalId)}; ` +
                `retrying without tags and applying them with PutBucketTagging`
            );
            const { Tags: _omitted, ...rest } = createParams.CreateBucketConfiguration ?? {};
            const untagged = { ...createParams };
            if (Object.keys(rest).length > 0) untagged.CreateBucketConfiguration = rest;
            else delete untagged.CreateBucketConfiguration;
            tagsSent = false;
            try {
              await createClient.send(new CreateBucketCommand(untagged));
            } catch (untaggedError) {
              // If the untagged retry is denied too, surface the tagged denial (missing
              // s3:TagResource); an explicit denial is non-retryable.
              if (
                tagResourceDenied &&
                untaggedError instanceof Error &&
                untaggedError.name === 'AccessDenied'
              ) {
                this.logger.debug(
                  safeMsg`CreateBucket without tags was denied too for ${displaySafe(logicalId)}; ` +
                    `reporting the s3:TagResource denial`
                );
                const untaggedText = describeAwsFailure(untaggedError).detail;
                if (isExplicitDenyError(untaggedText) && taggedError instanceof Error) {
                  untaggedExplicitDeny.set(
                    taggedError,
                    explicitDenyPolicyKind(untaggedText) ?? null
                  );
                  markNonRetryable(taggedError);
                }
                throw taggedError;
              }
              throw untaggedError;
            }
          }
        } catch (sendError) {
          createBucketLatch.noteFailure(logicalId, sendError, attemptStartMs, ambiguousWindow);
          throw sendError;
        }
        // A us-east-1 200 over an existing bucket applies no tags, so only a bucket proven new
        // skips PutBucketTagging.
        tagsAppliedOnCreate = tagsSent && preflight.kind === 'absent';
      }
      createdNewBucket = adoptedOwnLeftover || preflight.kind === 'absent';
      bucketLeftBehind = createdNewBucket;
      if (createdNewBucket) reportCreatedResource(logicalId, resourceType, bucketName);
      if (createdNewBucket) windowSpent = true;
      if (preflight.kind === 'region' && preflight.region !== 'us-east-1') {
        this.refuseForeignRegionAdopt(
          logicalId,
          resourceType,
          bucketName,
          'us-east-1',
          preflight.region
        );
      }
      if (preflight.kind === 'region' && !adoptedOwnLeftover) {
        this.logger.warn(
          `S3 bucket ${this.shown(bucketName)} for ${displaySafe(logicalId)} (${resourceType}) already existed in ` +
            `${preflight.region} and was ADOPTED, not created. In us-east-1 S3 answers a ` +
            `re-create of a bucket you already own with 200 OK and RESETS that bucket's ` +
            `access control lists, so any ACL previously set on ${this.shown(bucketName)} is now the ` +
            `default. cdkd will not delete this bucket if the rest of this create fails.`
        );
      }
      if (ownershipUnknown !== undefined && preflight.kind === 'indeterminate') {
        this.logger.warn(
          safeMsg`S3 bucket ${this.shown(bucketName)} for ${displaySafe(logicalId)} (${resourceType}) was ` +
            `sent to CreateBucket without knowing whether a bucket of that explicit name ` +
            safeMsg`already existed: the region probe (${preflight.errorName}) and the bucket ` +
            safeMsg`listing (${ownershipUnknown}) both failed. In us-east-1 CreateBucket answers 200 ` +
            `OK over a bucket you own, so if one existed it has now been configured and ` +
            safeMsg`recorded as this stack's.${verbosePointerTail()}`
        );
      }
      this.logger.debug(`Created S3 bucket: ${this.shown(bucketName)}`);
    } catch (createError) {
      // Keep first: the already-owned arm below matches on message text and could swallow a cdkd
      // refusal.
      if (createError instanceof ProvisioningError) throw createError;
      if (createError instanceof Error && createError.name === 'BucketAlreadyExists') {
        windowSpent = true;
      }

      // BucketAlreadyOwnedByYou is account-global: it also fires for our bucket in another region,
      // so verify the region before adopting.
      if (
        createError instanceof Error &&
        (createError.name === 'BucketAlreadyOwnedByYou' ||
          createError.message.includes('you already own it'))
      ) {
        await this.assertExistingBucketRegion(
          logicalId,
          resourceType,
          bucketName,
          region,
          createError
        );
        if (ambiguousWindow !== undefined) {
          windowSpent = true;
          this.refuseAmbiguousCreateAdopt(
            logicalId,
            resourceType,
            bucketName,
            canonicalRegion,
            { cause: createError },
            explicitBucketName
          );
        }
        if (explicitBucketName) {
          this.refuseExplicitNameHeld(logicalId, resourceType, bucketName, {
            cause: createError,
          });
        }
        this.logger.debug(`S3 bucket ${this.shown(bucketName)} already exists and is owned by you`);
      } else {
        throw createError;
      }
    }

    for (const message of plan.deferredWarnings) this.logger.warn(message);

    let effectiveOverrides: Map<string, unknown>;
    // PutBucketTagging is refused while ABAC is on, so read ABAC from any pre-existing bucket
    // whatever the template says.
    const bucketPredates = !createdNewBucket || adoptedOwnLeftover;
    const desiredAbac = abacStatusOf(properties);
    const liveAbacOn = bucketPredates && (await this.readAbacStatus(bucketName)) === ABAC_ENABLED;
    try {
      // Only a declared Disabled turns ABAC off: it changes how IAM tag conditions evaluate, so an
      // undeclared value stays the owner's.
      const turnAbacOff = liveAbacOn && properties['AbacStatus'] === ABAC_DISABLED;
      if (turnAbacOff) {
        await this.applyAbacStatus(bucketName, ABAC_DISABLED);
      } else if (liveAbacOn && properties['AbacStatus'] === undefined) {
        this.logger.warn(
          safeMsg`Bucket ${this.shown(bucketName)} already existed with ABAC on, which the template does not declare; it stays on, and a later Tags change fails with BadRequest until the template declares AbacStatus`
        );
      }
      const tagsThroughControl = liveAbacOn && !turnAbacOff;
      effectiveOverrides = await applyConfiguration.call(this, bucketName, properties, {
        ...(context ? { context } : {}),
        parsed: plan.configuration,
        ...(tagsAppliedOnCreate || tagsThroughControl
          ? { skipTags: true as const }
          : { desiredTags }),
      });
      for (const [key, value] of await applyAllSubConfigsForCreate.call(
        this,
        bucketName,
        properties,
        plan.subConfigs
      )) {
        effectiveOverrides.set(key, value);
      }
      await applyDefaultStorageClassForCreate.call(this, bucketName, properties);
      if (tagsThroughControl && desiredTags.length > 0) {
        await this.replaceAbacBucketTags(bucketName, desiredTags);
      }
      // Must follow the tagging above: PutBucketTagging is refused once ABAC is on.
      if (desiredAbac !== ABAC_DISABLED) {
        await this.applyAbacStatus(bucketName, desiredAbac);
      }
      const metadata = metadataBag(properties['MetadataConfiguration']);
      const replaying = context?.replayingState === true;
      if (metadataRefusal !== undefined) {
        this.logger.warn(
          safeMsg`Bucket ${this.shown(bucketName)}: ${metadataRefusal}; no S3 Metadata configuration was restored`
        );
      } else if (metadata !== undefined && bucketPredates) {
        const live = await this.readMetadataForDrift(bucketName);
        await (live === 'unread' || live === undefined
          ? this.createMetadataConfiguration(bucketName, metadata, true)
          : this.convergeMetadataConfiguration(bucketName, metadata, live, replaying));
      } else if (metadata !== undefined) {
        await this.createMetadataConfiguration(bucketName, metadata, replaying);
      }
    } catch (innerError) {
      if (createdNewBucket) {
        try {
          // go-to-k/cdkd#8837: a failed create's cleanup runs on past the --resource-timeout.
          await continueAfterDeadline(async () => {
            await this.s3Client.send(new DeleteBucketCommand({ Bucket: bucketName }));
            bucketLeftBehind = false;
            retractCreatedResource(logicalId, resourceType, bucketName);
            this.logger.debug(
              `Cleaned up partially-created S3 bucket ${displaySafe(logicalId)} (${this.shown(bucketName)}) after wiring failure`
            );
          });
        } catch (cleanupError) {
          // AWS error text names the account, role and session: keep it at debug, only the error
          // class at warn.
          this.logger.debug(
            `DeleteBucket cleanup failed for S3 bucket ${displaySafe(logicalId)} (${this.shown(bucketName)}): ${describeAwsFailure(cleanupError).detail}`
          );
          this.logger.warn(
            safeMsg`Failed to clean up partially-created S3 bucket ${displaySafe(logicalId)} (${this.shown(bucketName)}) ` +
              safeMsg`(${cleanupError instanceof Error ? cleanupError.name : typeof cleanupError}). ` +
              safeMsg`${verbosePointerSentence()}` +
              safeMsg`${manualBucketDeletionClause(bucketName, this.shownMask, true)}`
          );
        }
      } else if (preflight.kind === 'indeterminate') {
        this.logger.debug(
          `GetBucketLocation failed for S3 bucket ${this.shown(bucketName)} (${displaySafe(logicalId)}) during create: ` +
            `${preflight.reason}`
        );
        this.logger.warn(
          safeMsg`Not cleaning up S3 bucket ${displaySafe(logicalId)} (${this.shown(bucketName)}) after a wiring failure: ` +
            `this deploy could not confirm whether it created the bucket (region probe failed: ` +
            safeMsg`${preflight.errorName}), and in us-east-1 a successful CreateBucket does not ` +
            safeMsg`prove it. ${verbosePointerSentence()}If cdkd created it, the ` +
            `bucket is an orphan. ` +
            safeMsg`${manualBucketDeletionClause(bucketName, this.shownMask, false)}`
        );
      }
      throw markAuxiliaryFailure(innerError, logicalId);
    }

    const attributes = await this.buildAttributes(bucketName);
    if (metadataBag(properties['MetadataConfiguration'])) {
      Object.assign(attributes, await this.readMetadataAttributesAfterWrites(bucketName, context));
    }

    this.logger.debug(
      `Successfully created S3 bucket ${displaySafe(logicalId)}: ${this.shown(bucketName)}`
    );

    const effectiveProperties = applyEffectiveOverrides(properties, effectiveOverrides);

    return {
      physicalId: bucketName,
      attributes,
      ...(effectiveProperties ? { effectiveProperties } : {}),
    };
  } catch (error) {
    if (ambiguousWindow !== undefined && !windowSpent) {
      holdCreateBucketWindow(logicalId, ambiguousWindow);
    }
    const thrown = this.wrapOperationError('create', logicalId, resourceType, bucketName, error);
    if (bucketLeftBehind) {
      markCreatedBeforeFailure(thrown, logicalId, resourceType, bucketName);
      if (explicitBucketName) await this.holdOwnLeftover(logicalId, resourceType, bucketName);
    }
    throw thrown;
  }
}

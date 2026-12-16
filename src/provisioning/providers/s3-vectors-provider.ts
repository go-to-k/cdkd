import {
  S3VectorsClient,
  CreateVectorBucketCommand,
  DeleteVectorBucketCommand,
  GetVectorBucketCommand,
  GetVectorBucketLoggingCommand,
  ListIndexesCommand,
  PutVectorBucketLoggingCommand,
  ListTagsForResourceCommand,
  TagResourceCommand,
  UntagResourceCommand,
  DeleteIndexCommand,
  type SseType,
} from '@aws-sdk/client-s3vectors';
import { isDeepStrictEqual } from 'node:util';
import { getLogger } from '../../utils/logger.js';
import { deployReplaceCommand } from '../../utils/pasteable-command.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { safeMsg } from '../../utils/display-safe.js';
import { ProvisioningError, ResourceUpdateNotSupportedError } from '../../utils/error-handler.js';
import { assertRegionMatch, holderRefusalMask, type DeleteContext } from '../region-check.js';
import { errorNamed, readAbsenceInRegion } from '../resource-absence.js';
import { normalizeAwsTagsToCfn } from '../import-helpers.js';
import {
  planTagDiff,
  tagPlanWarning,
  refuseMalformedDesiredTags,
  type CfnTagEntry,
} from '../tag-list.js';
import type {
  CreateContext,
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  ResourceImportInput,
  ResourceImportResult,
  UpdateContext,
  ResourceNotFound,
} from '../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../types/resource.js';
import { isoTimestampAttribute } from '../attribute-timestamp.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { withoutServerErrorRetries } from './ambiguous-create.js';
import { definedAttributes } from '../attribute-map.js';
import { ambientRegion } from '../../utils/stack-aws-scope.js';
import { unchangedBehindSecretReference } from '../secret-reference-immutable.js';
import {
  createMaskedLogSinks,
  withDerivedNameMasks,
  type MaskerFn,
  maskerOrIdentity,
} from '../masked-retry-logger.js';
import { markNotGone } from '../not-gone.js';
import { generatedNameFor } from '../resource-name.js';
import { markCreatedBeforeFailure } from '../auxiliary-failure.js';
import { reportCreatedResource } from '../created-resource-sink.js';
import {
  cfnVectorBucketLogging,
  readDesiredVectorBucketLogging,
  vectorBucketLoggingStatus,
} from './s3-vectors-logging.js';
import {
  wrapMaskedAwsError,
  markRedactedCause,
  markNonRetryable,
  relayedNameCollision,
} from '../../deployment/retryable-errors.js';

const READBACK_KEYS: readonly string[] = [
  'EncryptionConfiguration',
  'LoggingConfiguration',
  'Tags',
  'VectorBucketName',
];

/**
 * The `Fn::GetAtt` attributes a vector bucket records, on create and import:
 * `VectorBucketArn` and, go-to-k/cdkd#6242, `CreationTime` — AWS's timestamp
 * as CloudFormation passes it (`2026-11-14T07:49:04Z`, whole seconds, measured
 * on real CloudFormation 2026-11-14; the API answers epoch seconds). A value
 * AWS did not return stays ABSENT.
 */
export function vectorBucketAttributes(
  vectorBucketArn: string | undefined,
  creationTime: Date | undefined
): Record<string, unknown> {
  return definedAttributes({
    VectorBucketArn: vectorBucketArn,
    CreationTime: isoTimestampAttribute(creationTime),
  });
}

/**
 * SDK Provider for AWS S3 Vectors resources
 *
 * Supports:
 * - AWS::S3Vectors::VectorBucket
 *
 * S3 Vectors CreateVectorBucket is synchronous - the CC API adds unnecessary
 * polling overhead for operations that complete immediately.
 */
export class S3VectorsProvider implements ResourceProvider {
  private client: S3VectorsClient | undefined;
  private createClient: S3VectorsClient | undefined;
  private readonly providerRegion = ambientRegion();
  private logger = getLogger().child('S3VectorsProvider');

  /**
   * The failure wrap this provider's create, update and delete catches throw.
   *
   * An AWS-authored failure reaches `build` as its CLASS plus the `--verbose`
   * pointer (go-to-k/cdkd#2319): a thrown message is persisted to
   * `deployments/{runId}.jsonl`, and an `AccessDenied` names the caller's
   * assumed-role ARN. AWS's own text goes to `debug` through the operation's
   * masker, and the wrap is stamped `markRedactedCause`, so the retry
   * classifiers read the withheld text on the `cause` chain. An "already
   * exists" is restated ({@link relayedNameCollision}), so a create-first
   * replacement still recognises the collision. A cdkd-authored or transport
   * error keeps its text, masked, stamped only when the mask changed it
   * (`wrapMaskedAwsError`, issue #4244); a non-`Error` throw is withheld like
   * an AWS one, unstamped (it has no chain). A delete catch tests not-found
   * before it wraps.
   *
   * `build` must thread `error` as `cause`, and runs twice, so it must stay a
   * side-effect-free constructor call.
   */
  private wrapCaughtError(
    mask: MaskerFn,
    error: unknown,
    build: (text: string) => ProvisioningError
  ): ProvisioningError {
    const failure = describeAwsFailure(error);
    if (!failure.redacted) return wrapMaskedAwsError(mask, error, build);
    this.logger.debug(mask(build(mask(failure.detail)).message));
    const wrapped = build(`${mask(failure.summary)}${relayedNameCollision(failure.detail)}`);
    return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
  }

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::S3Vectors::VectorBucket',
      new Set(['VectorBucketName', 'EncryptionConfiguration', 'LoggingConfiguration', 'Tags']),
    ],
  ]);

  private getClient(): S3VectorsClient {
    if (!this.client) {
      this.client = new S3VectorsClient({
        ...ambientClientDefaults(),
        ...(this.providerRegion ? { region: this.providerRegion } : {}),
      });
      this.createClient = withoutServerErrorRetries(
        new S3VectorsClient({
          ...ambientClientDefaults(),
          ...(this.providerRegion ? { region: this.providerRegion } : {}),
        })
      );
    }
    return this.client;
  }

  /**
   * The client `CreateVectorBucket` goes through: SDK retries on, except a 5xx
   * (`withoutServerErrorRetries`, issue #4639). Separate so every other call
   * keeps the full SDK retry; built in {@link getClient}'s step, so both
   * capture the region and identity active at that ONE call.
   *
   * `CreateVectorBucket` carries no idempotency token, and a vector bucket
   * name is unique per account and region, so the SDK's own replay of a 5xx whose request had
   * succeeded collides with what the first send made, and that "already
   * exists" surfaced from the engine's FIRST attempt as a name somebody else
   * holds. Refused here, the 5xx reaches the deploy engine's retry, which
   * marks the create as possibly replayed (`withRetry`, #3978). Nothing is
   * adopted on that collision: a name is not attribution
   * (`docs/provider-rules.md`, "Adopt only on EXACT attribution").
   */
  private getCreateClient(): S3VectorsClient {
    this.getClient();
    return this.createClient as S3VectorsClient;
  }

  // ─── Dispatch ─────────────────────────────────────────────────────

  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    switch (resourceType) {
      case 'AWS::S3Vectors::VectorBucket':
        return this.createVectorBucket(logicalId, resourceType, properties, context);
      default:
        throw new ProvisioningError(
          `Unsupported resource type: ${resourceType}`,
          resourceType,
          logicalId
        );
    }
  }

  /** `create()`'s pre-flight, run before a destroy-then-create replacement's delete (go-to-k/cdkd#7627). */
  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): void {
    if (resourceType === 'AWS::S3Vectors::VectorBucket') {
      this.vectorBucketCreatePreflight(logicalId, resourceType, properties, context);
    }
  }

  async update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    switch (resourceType) {
      case 'AWS::S3Vectors::VectorBucket':
        return this.updateVectorBucket(
          logicalId,
          physicalId,
          resourceType,
          properties,
          previousProperties,
          context
        );
      default:
        throw new ProvisioningError(
          `Unsupported resource type: ${resourceType}`,
          resourceType,
          logicalId,
          physicalId
        );
    }
  }

  /**
   * The in-place-updatable properties of `AWS::S3Vectors::VectorBucket` are
   * `Tags` and `LoggingConfiguration` (PR #8389) — `VectorBucketName` and
   * `EncryptionConfiguration` are create-only (per the CFn registry schema),
   * so a change to either drives a replacement (handled by the deploy engine,
   * not here).
   *
   * Pre-fix this method was a silent no-op (`return { wasReplaced: false }`),
   * so a tag change was dropped while cdkd recorded the new Tags into state as
   * if applied — the next deploy then saw no diff and the AWS-side tags stayed
   * stale forever (the exact silent-drift failure mode documented in
   * `feedback_tags_on_update_must_throw`). We now diff old vs new tags and
   * apply them via TagResource / UntagResource, and any tag-API failure THROWS
   * (state is NOT written, so the next deploy retries) rather than being
   * swallowed. A non-Tags diff that somehow reaches here (immutable property)
   * is surfaced as `ResourceUpdateNotSupportedError`.
   */
  private async updateVectorBucket(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context: UpdateContext | undefined
  ): Promise<ResourceUpdateResult> {
    // go-to-k/cdkd#3994: a malformed desired Tags is refused before any call
    // (read as empty, it would untag every recorded key).
    refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);

    // PR #8389: an unusable LoggingConfiguration is refused before any call on
    // a template path; on a state-borne one (rollback replay, drift --revert)
    // it warns, leaves logging as AWS holds it, and records the previous value.
    const desiredLogging = readDesiredVectorBucketLogging(properties['LoggingConfiguration']);
    const stateBorne = context?.replayingState === true || context?.desiredFromAwsReadback === true;
    if (desiredLogging.kind === 'unusable') {
      const text = `${desiredLogging.reason} for ${resourceType} ${logicalId}`;
      if (!stateBorne) {
        throw new ProvisioningError(
          `${text}; refusing before any call`,
          resourceType,
          logicalId,
          physicalId
        );
      }
      this.logger.warn(`${text}; leaving the bucket's logging as AWS holds it`);
    }

    // The physical id IS the bucket name, which can be secret-derived. Paired
    // with the RECORDED name (go-to-k/cdkd#4339): after a secret rotation the
    // physical id is the PRE-rotation value, which this deploy's masker never
    // resolved, and a previous side still spelling `{{resolve:` makes it a
    // needle. Every message of this update below reads this one masker.
    const { mask } = withDerivedNameMasks(
      this.logger,
      createMaskedLogSinks(this.logger, context?.maskSecrets),
      [[previousProperties['VectorBucketName'], physicalId]]
    );

    // Guard: a create-only property reaching update() means the engine did not
    // replace — fail loudly rather than silently leaving AWS unchanged. A
    // secret-derived value is recorded as its `{{resolve:...}}` reference and
    // handed here resolved, which is no change; the physical id IS the bucket
    // name (go-to-k/cdkd#4275).
    for (const createOnly of ['VectorBucketName', 'EncryptionConfiguration']) {
      if (
        JSON.stringify(properties[createOnly]) !== JSON.stringify(previousProperties[createOnly]) &&
        !(await unchangedBehindSecretReference({
          resourceType,
          key: createOnly,
          desired: properties[createOnly],
          previous: previousProperties[createOnly],
          physicalName: createOnly === 'VectorBucketName' ? physicalId : undefined,
          maskSecrets: context?.maskSecrets,
        }))
      ) {
        throw new ResourceUpdateNotSupportedError(
          resourceType,
          logicalId,
          `'${createOnly}' is immutable (create-only) on VectorBucket '${mask(physicalId)}'; a change requires replacement (${deployReplaceCommand(true)} — the type is in cdkd's stateful-recreate guard set, so a bare --replace is refused a second time with STATEFUL_REPLACE_BLOCKED)`
        );
      }
    }

    // Both sides are read through `planTagDiff` (go-to-k/cdkd#3994): an
    // unreadable record untags nothing.
    const plan = planTagDiff(previousProperties['Tags'], properties['Tags']);
    const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
    if (tagWarning !== undefined) {
      this.logger.warn(tagWarning);
    }
    const toSet: Record<string, string> = Object.fromEntries(plan.set);
    const toRemove = plan.remove;

    // PR #8389: LoggingConfiguration is written only when it changed. A
    // removal sends the empty status, which turns logging off, as
    // CloudFormation does (measured; see `s3-vectors-logging.ts`).
    const previousLogging = readDesiredVectorBucketLogging(
      previousProperties['LoggingConfiguration']
    );
    let effectiveProperties: Record<string, unknown> | undefined;
    if (desiredLogging.kind === 'unusable') {
      // Skipped: record the previous value, or drop the key when that is
      // unusable too (it was never what AWS holds).
      effectiveProperties = { ...properties };
      if (previousLogging.kind === 'usable') {
        effectiveProperties['LoggingConfiguration'] = structuredClone(previousLogging.value);
      } else {
        delete effectiveProperties['LoggingConfiguration'];
      }
    } else {
      const next = desiredLogging.kind === 'usable' ? desiredLogging.value : undefined;
      if (!isDeepStrictEqual(next, previousProperties['LoggingConfiguration'])) {
        try {
          await this.getClient().send(
            new PutVectorBucketLoggingCommand({
              vectorBucketName: physicalId,
              vectorBucketLoggingStatus: vectorBucketLoggingStatus(next),
            })
          );
        } catch (error) {
          const cause = error instanceof Error ? error : undefined;
          throw this.wrapCaughtError(
            mask,
            error,
            (text) =>
              new ProvisioningError(
                `Failed to update logging for S3 VectorBucket ${logicalId} (${mask(physicalId)}): ${text}`,
                resourceType,
                logicalId,
                physicalId,
                cause
              )
          );
        }
        this.logger.debug(
          `${next === undefined ? 'Disabled' : 'Updated'} logging for S3 VectorBucket ${logicalId} (${mask(physicalId)})`
        );
      }
    }
    const result: ResourceUpdateResult = { physicalId, wasReplaced: false };
    if (effectiveProperties !== undefined) result.effectiveProperties = effectiveProperties;

    if (Object.keys(toSet).length === 0 && toRemove.length === 0) {
      // No tag delta — nothing more to do on AWS.
      return result;
    }

    // TagResource / UntagResource need the bucket ARN; the update() contract
    // only hands us the physicalId (the bucket name), so resolve the ARN.
    let resourceArn: string | undefined;
    try {
      const got = await this.getClient().send(
        new GetVectorBucketCommand({ vectorBucketName: physicalId })
      );
      resourceArn = got.vectorBucket?.vectorBucketArn;
    } catch (error) {
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapCaughtError(
        mask,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to resolve ARN for S3 VectorBucket ${logicalId} (${mask(physicalId)}) before tag update: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
    }
    if (!resourceArn) {
      throw new ProvisioningError(
        `Could not resolve ARN for S3 VectorBucket ${logicalId} (${mask(physicalId)}); cannot apply tag update.`,
        resourceType,
        logicalId,
        physicalId
      );
    }

    // Apply tag changes; a failure THROWS (state not written → next deploy
    // retries) instead of being swallowed — see the method doc above.
    try {
      if (Object.keys(toSet).length > 0) {
        await this.getClient().send(new TagResourceCommand({ resourceArn, tags: toSet }));
      }
      if (toRemove.length > 0) {
        await this.getClient().send(new UntagResourceCommand({ resourceArn, tagKeys: toRemove }));
      }
    } catch (error) {
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapCaughtError(
        mask,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to update tags for S3 VectorBucket ${logicalId} (${mask(physicalId)}): ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
    }

    // The physical id is the bucket name, which can be secret-derived.
    this.logger.debug(
      `Updated tags for S3 VectorBucket ${logicalId} (${mask(physicalId)}): set ${Object.keys(toSet).length}, removed ${toRemove.length}`
    );
    return result;
  }

  async delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    _properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    switch (resourceType) {
      case 'AWS::S3Vectors::VectorBucket':
        return this.deleteVectorBucket(logicalId, physicalId, resourceType, context);
      default:
        throw new ProvisioningError(
          `Unsupported resource type: ${resourceType}`,
          resourceType,
          logicalId,
          physicalId
        );
    }
  }

  // ─── AWS::S3Vectors::VectorBucket ─────────────────────────────────

  /**
   * `createVectorBucket()`'s checks before any AWS call, shared with
   * `refuseCreate` (go-to-k/cdkd#7627); returns the desired tags, and the
   * desired `LoggingConfiguration` (`undefined`: none to send).
   */
  private vectorBucketCreatePreflight(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): {
    tags: CfnTagEntry[];
    logging: Record<string, unknown> | undefined;
    loggingSkipped: boolean;
  } {
    // go-to-k/cdkd#3994: a malformed Tags is refused before any call.
    const tags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);
    // PR #8389: an unusable LoggingConfiguration is refused before any call;
    // a state replay (reverse replacement) warns and creates without it.
    const logging = readDesiredVectorBucketLogging(properties['LoggingConfiguration']);
    if (logging.kind === 'unusable') {
      const text = `${logging.reason} for ${resourceType} ${logicalId}`;
      if (context?.replayingState !== true) {
        throw new ProvisioningError(`${text}; refusing before any call`, resourceType, logicalId);
      }
      this.logger.warn(`${text}; creating the bucket without logging`);
    }
    return {
      tags,
      logging: logging.kind === 'usable' ? logging.value : undefined,
      loggingSkipped: logging.kind === 'unusable',
    };
  }

  private async createVectorBucket(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    this.logger.debug(`Creating S3 VectorBucket ${logicalId}`);
    const {
      tags: desiredTags,
      logging,
      loggingSkipped,
    } = this.vectorBucketCreatePreflight(logicalId, resourceType, properties, context);

    // go-to-k/cdkd#5309: the name is optional, as in CloudFormation, which
    // generates one; so does cdkd, through the shared rule.
    const vectorBucketName =
      (properties['VectorBucketName'] as string | undefined) ||
      generatedNameFor('AWS::S3Vectors::VectorBucket', logicalId);

    // CFn spells the two sub-keys `SseType` / `KmsKeyArn` (verified against the
    // live `AWS::S3Vectors::VectorBucket` registry schema and CDK's
    // `CfnVectorBucket` renderer) — NOT `SSEType` / `KMSKeyArn`. Reading the
    // all-caps spellings made both lookups permanently `undefined`, so
    // `CreateVectorBucket` silently shipped the account-default encryption
    // instead of the requested KMS key (issue #1385).
    const encryptionConfiguration = properties['EncryptionConfiguration'] as
      | Record<string, unknown>
      | undefined;

    // CFn shape: `Tags: [{ Key, Value }]`. SDK shape:
    // `tags?: Record<string, string>`. Convert the list read above
    // + omit-when-absent (an empty array would force a no-op CloudTrail event
    // per Tag).
    const tagRecord: Record<string, string> = Object.fromEntries(
      desiredTags.map((t) => [t.Key, t.Value])
    );
    const tags = Object.keys(tagRecord).length > 0 ? tagRecord : undefined;

    // Set once CreateVectorBucket returned: the bucket exists, whatever the
    // logging write after it does.
    let createdName: string | undefined;
    try {
      const result = await this.getCreateClient().send(
        new CreateVectorBucketCommand({
          vectorBucketName,
          encryptionConfiguration: encryptionConfiguration
            ? {
                sseType: encryptionConfiguration['SseType'] as SseType | undefined,
                kmsKeyArn: encryptionConfiguration['KmsKeyArn'] as string | undefined,
              }
            : undefined,
          ...(tags && Object.keys(tags).length > 0 ? { tags } : {}),
        })
      );

      createdName = vectorBucketName;
      reportCreatedResource(logicalId, resourceType, vectorBucketName);

      // PR #8389: CreateVectorBucket has no logging member, and logging is off
      // on a new bucket, so only a declared configuration is sent.
      if (logging !== undefined) {
        await this.getClient().send(
          new PutVectorBucketLoggingCommand({
            vectorBucketName,
            vectorBucketLoggingStatus: vectorBucketLoggingStatus(logging),
          })
        );
      }

      this.logger.debug(`Successfully created S3 VectorBucket ${logicalId}: ${vectorBucketName}`);

      // go-to-k/cdkd#6242: `CreateVectorBucket` answers only the ARN, so the
      // bucket is read back once for its `CreationTime`. The bucket exists by
      // now: a failed read omits the attribute rather than failing the create
      // (the resolver's heal re-reads it on a later deploy). `update()`
      // returns no attributes, so the record keeps this value.
      let creationTime: Date | undefined;
      try {
        creationTime = (
          await this.getClient().send(new GetVectorBucketCommand({ vectorBucketName }))
        ).vectorBucket?.creationTime;
      } catch (readError) {
        this.logger.debug(
          safeMsg`Could not read back S3 VectorBucket ${logicalId} after create (CreationTime omitted): ${describeAwsFailure(readError).detail}`
        );
      }

      const effectiveProperties = loggingSkipped ? { ...properties } : undefined;
      if (effectiveProperties !== undefined) delete effectiveProperties['LoggingConfiguration'];
      return {
        physicalId: vectorBucketName,
        attributes: vectorBucketAttributes(result.vectorBucketArn, creationTime),
        ...(effectiveProperties !== undefined && { effectiveProperties }),
      };
    } catch (error) {
      const cause = error instanceof Error ? error : undefined;
      const thrown = this.wrapCaughtError(
        maskerOrIdentity(context?.maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to create S3 VectorBucket ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            undefined,
            cause
          )
      );
      // A failed logging write leaves the bucket alive: journal it so
      // `cdkd rollback --revert-failed` can delete it (go-to-k/cdkd#1710).
      if (createdName !== undefined) {
        markCreatedBeforeFailure(thrown, logicalId, resourceType, createdName);
      }
      throw thrown;
    }
  }

  private async deleteVectorBucket(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    context?: DeleteContext
  ): Promise<void> {
    this.logger.debug(`Deleting S3 VectorBucket ${logicalId}: ${physicalId}`);

    // go-to-k/cdkd#6749, CloudFormation parity: CFn's delete handler holds only
    // `s3vectors:GetVectorBucket` / `s3vectors:DeleteVectorBucket`, so it never
    // deletes an index and a bucket that still holds one fails its delete. The
    // stack's own `AWS::S3Vectors::Index` resources are deleted before their
    // bucket by the DAG, so what is left here was created outside the stack. It
    // is deleted only under the deploy engine's `--force-stateful-recreation`
    // consent on a replacement delete; the type has no template-borne opt-in
    // (its registry schema declares none).
    const allowEmpty = context?.forceDataDelete === true;

    if (allowEmpty) {
      try {
        await this.emptyVectorBucket(logicalId, physicalId);
      } catch (error) {
        return this.failVectorBucketDelete(logicalId, physicalId, resourceType, error, context);
      }
    }
    // Two attempts at most: the second only after the settle below saw the
    // bucket empty, i.e. what refused the first was the stack's own indexes.
    for (let attempt = 1; ; attempt++) {
      try {
        await this.getClient().send(
          new DeleteVectorBucketCommand({
            vectorBucketName: physicalId,
          })
        );
        this.logger.debug(`Successfully deleted S3 VectorBucket ${logicalId}`);
        return;
      } catch (error) {
        if (this.isNotFoundError(error) || allowEmpty || attempt > 1) {
          return this.failVectorBucketDelete(logicalId, physicalId, resourceType, error, context);
        }
        // A failed delete of a bucket that still holds an index is refused with
        // the indexes it holds, and not retried: only the user can delete them.
        // Read only after a failure, so a delete that succeeds costs no extra
        // call; a listing that fails leaves the original error to its
        // classifiers.
        const held = await this.settledHeldIndexes(physicalId).catch((listError) => {
          this.logger.debug(
            safeMsg`Could not list S3 VectorBucket ${logicalId}'s indexes after its delete failed: ${listError instanceof Error ? listError.name : typeof listError}`
          );
          return undefined;
        });
        if (held === 'empty') continue;
        if (held !== undefined) {
          throw markNonRetryable(
            new ProvisioningError(
              // go-to-k/cdkd#6772: an index the stack retained can be named from a secret.
              holderRefusalMask(
                context,
                maskerOrIdentity(context?.maskSecrets)
              )(
                `Failed to delete S3 VectorBucket ${logicalId}: vector bucket ${physicalId} is not ` +
                  `empty: it holds vector index(es) ${held.names.join(', ')}` +
                  `${held.truncated ? ', and more' : ''}. This operation did not delete them: ` +
                  `they were created outside the stack, or retained by a DeletionPolicy. ` +
                  `Matching CloudFormation, cdkd does not delete them. Delete them first ` +
                  `(aws s3vectors delete-index) and retry the operation; a replacement deletes ` +
                  `them only under --force-stateful-recreation.`
              ),
              resourceType,
              logicalId,
              physicalId,
              error instanceof Error ? error : undefined
            )
          );
        }
        return this.failVectorBucketDelete(logicalId, physicalId, resourceType, error, context);
      }
    }
  }

  /** A vector bucket delete's failure, as every attempt surfaces it. */
  private async failVectorBucketDelete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    error: unknown,
    context?: DeleteContext
  ): Promise<void> {
    // Idempotency: treat not-found as success
    if (this.isNotFoundError(error)) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`S3 VectorBucket ${physicalId} does not exist, skipping deletion`);
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapCaughtError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete S3 VectorBucket ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
    // The wrap names an AWS failure by its CLASS, and the delete classifiers
    // read `NotFoundException` in a message as "already deleted": only the
    // typed not-found above means this resource is gone (go-to-k/cdkd#2319).
    throw error instanceof Error && error.name.includes('NotFound') ? markNotGone(thrown) : thrown;
  }

  /**
   * Up to five index names of a vector bucket, for a not-empty refusal: one
   * page, so a large bucket is never walked in full.
   */
  private async listHeldIndexes(
    vectorBucketName: string
  ): Promise<{ names: string[]; truncated: boolean }> {
    const limit = 5;
    const page = await this.getClient().send(new ListIndexesCommand({ vectorBucketName }));
    const names = (page.indexes ?? [])
      .map((index) => index.indexName)
      .filter((name): name is string => !!name);
    return {
      names: names.slice(0, limit),
      truncated: names.length > limit || !!page.nextToken,
    };
  }

  /**
   * The not-empty refusal's settle (go-to-k/cdkd#6749), as the table bucket's:
   * a listing every 2 s until the indexes have stayed the same for 5 listings
   * in a row (10 s), at most 30 (60 s). The stack's own `DeleteIndex` returns
   * before the index is gone from a listing; a set that changes is still
   * draining, and one that empties lets the delete be tried again.
   */
  private static readonly HELD_POLL_MS = 2000;
  private static readonly HELD_STABLE_POLLS = 5;
  private static readonly HELD_MAX_POLLS = 30;

  /** The settled indexes, or `'empty'` when a listing shows none. */
  private async settledHeldIndexes(
    vectorBucketName: string
  ): Promise<{ names: string[]; truncated: boolean } | 'empty'> {
    const key = (held: { names: string[]; truncated: boolean }) =>
      JSON.stringify([held.names, held.truncated]);
    let held = await this.listHeldIndexes(vectorBucketName);
    if (held.names.length === 0) return 'empty';
    let unchanged = 0;
    for (
      let poll = 0;
      poll < S3VectorsProvider.HELD_MAX_POLLS && unchanged < S3VectorsProvider.HELD_STABLE_POLLS;
      poll++
    ) {
      await new Promise((resolve) => setTimeout(resolve, S3VectorsProvider.HELD_POLL_MS));
      const next = await this.listHeldIndexes(vectorBucketName);
      if (next.names.length === 0) return 'empty';
      unchanged = key(next) === key(held) ? unchanged + 1 : 0;
      held = next;
    }
    return held;
  }

  /**
   * Empty a vector bucket by listing and deleting all indexes.
   * Paginates through all indexes using NextToken. Called only under
   * `DeleteContext.forceDataDelete` (go-to-k/cdkd#6749).
   */
  private async emptyVectorBucket(logicalId: string, vectorBucketName: string): Promise<void> {
    let nextToken: string | undefined;

    do {
      const listResult = await this.getClient().send(
        new ListIndexesCommand({
          vectorBucketName,
          nextToken,
        })
      );

      const indexes = listResult.indexes ?? [];
      for (const index of indexes) {
        if (index.indexName) {
          this.logger.debug(`Deleting index ${index.indexName} from VectorBucket ${logicalId}`);
          await this.getClient().send(
            new DeleteIndexCommand({
              vectorBucketName,
              indexName: index.indexName,
            })
          );
        }
      }

      nextToken = listResult.nextToken;
    } while (nextToken);
  }

  /** go-to-k/cdkd#8234: the keys readCurrentState reports whenever set (see ResourceProvider.getDriftReadbackKeys). */
  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return READBACK_KEYS;
  }

  /**
   * Read the AWS-current S3 Vector Bucket configuration in CFn-property
   * shape.
   *
   * Issues `GetVectorBucket` for the bucket name (the physical id) and
   * surfaces `VectorBucketName` and `EncryptionConfiguration`, then `Tags`
   * and `LoggingConfiguration` (PR #8389) from their own reads (re-shaping
   * the camelCase SDK response back to the CFn property names —
   * `sseType` → `SseType`, `kmsKeyArn` → `KmsKeyArn`).
   *
   * Returns `RESOURCE_NOT_FOUND` when the bucket is gone (`NotFoundException` /
   * `NoSuchVectorBucket`).
   */
  async readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    let resp;
    try {
      resp = await this.getClient().send(
        new GetVectorBucketCommand({ vectorBucketName: physicalId })
      );
    } catch (err) {
      if (this.isNotFoundError(err)) return RESOURCE_NOT_FOUND;
      throw err;
    }

    const result: Record<string, unknown> = {};
    const bucket = resp.vectorBucket;
    if (bucket?.vectorBucketName !== undefined) {
      result['VectorBucketName'] = bucket.vectorBucketName;
    } else {
      result['VectorBucketName'] = physicalId;
    }
    if (bucket?.encryptionConfiguration) {
      const enc: Record<string, unknown> = {};
      const sseType = bucket.encryptionConfiguration.sseType;
      if (sseType !== undefined) {
        enc['SseType'] = sseType;
      }
      // Class 1 guard (docs/provider-rules.md#readcurrentstate-for-drift-detection): KmsKeyArn is
      // KMS-only — only valid when SseType === 'aws:kms'. AWS will not
      // return kmsKeyArn for AES256-encrypted buckets, but defend
      // against a future SDK that surfaces an account-default KMS key
      // ARN on AES256 responses (which would round-trip back via
      // `cdkd drift --revert` and AWS would reject as
      // "KmsKeyArn is only valid when SseType is aws:kms").
      if (sseType === 'aws:kms' && bucket.encryptionConfiguration.kmsKeyArn !== undefined) {
        enc['KmsKeyArn'] = bucket.encryptionConfiguration.kmsKeyArn;
      }
      if (Object.keys(enc).length > 0) result['EncryptionConfiguration'] = enc;
    }
    // `Tags`: read back via `ListTagsForResource(resourceArn=vectorBucketArn)`
    // and convert SDK `Record<string, string>` → CFn `[{ Key, Value }]`.
    // The conversion goes through `normalizeAwsTagsToCfn` which strips
    // CDK's auto-injected `aws:cdk:path` (and any other `aws:`-prefixed
    // tag AWS reserves) — without that filter every CDK-deployed bucket
    // would fire false-positive drift on its first clean `cdkd drift` run
    // (state has only user tags; AWS-current carries the `aws:cdk:path`
    // overlay CDK adds for stack-resource resolution). When the bucket's
    // ARN is unexpectedly absent in the GetVectorBucket response (SDK
    // shape regression) the `Tags` field is intentionally omitted from
    // the readback result — the drift comparator's state-keys-only walk
    // then surfaces no false positive, while a `logger.debug` notes the
    // shape mismatch for operator investigation.
    if (bucket?.vectorBucketArn) {
      try {
        const tagsResp = await this.getClient().send(
          new ListTagsForResourceCommand({ resourceArn: bucket.vectorBucketArn })
        );
        result['Tags'] = normalizeAwsTagsToCfn(tagsResp.tags);
      } catch (err) {
        // go-to-k/cdkd#6759: only a bucket gone between the calls keeps the
        // `[]`; any other failure throws, so `cdkd drift` reports the bucket
        // not compared rather than "has no tags".
        if (!this.isNotFoundError(err)) throw err;
        this.logger.debug(
          `S3Vectors ListTagsForResource(${bucket.vectorBucketArn}) failed: ${describeAwsFailure(err).detail}`
        );
        result['Tags'] = [];
      }
    } else {
      this.logger.debug(
        `S3Vectors GetVectorBucket(${physicalId}) returned no vectorBucketArn; skipping Tags readback`
      );
    }
    // PR #8389: `LoggingConfiguration`, emitted only while logging is on
    // (every member is required, so there is no "off" value to emit). Only a
    // bucket gone between the calls leaves it out; any other failure throws,
    // as for Tags (go-to-k/cdkd#6759).
    try {
      const loggingResp = await this.getClient().send(
        new GetVectorBucketLoggingCommand({ vectorBucketName: physicalId })
      );
      const logging = cfnVectorBucketLogging(loggingResp.vectorBucketLoggingStatus);
      if (logging !== undefined) result['LoggingConfiguration'] = logging;
    } catch (err) {
      if (!this.isNotFoundError(err)) throw err;
      this.logger.debug(
        `S3Vectors GetVectorBucketLogging(${physicalId}) failed: ${describeAwsFailure(err).detail}`
      );
    }
    return result;
  }

  /**
   * Adopt an existing S3 Vector Bucket into cdkd state.
   *
   * Lookup order:
   *  1. `--resource <id>=<name>` override or `Properties.VectorBucketName`
   *     → verify via `GetVectorBucket`. The physical id is the bucket name.
   *     An `s3vectors` bucket ARN — CloudFormation's physical id, which
   *     `--migrate-from-cloudformation` passes verbatim — is looked up BY ARN,
   *     and the name AWS reports is recorded (issue #3627).
   */
  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    const explicit =
      input.knownPhysicalId ??
      (typeof input.properties?.['VectorBucketName'] === 'string' &&
      input.properties['VectorBucketName'].length > 0
        ? input.properties['VectorBucketName']
        : undefined);

    if (explicit) {
      // CloudFormation's physical id is the bucket ARN; cdkd's is the name. An
      // ARN is looked up BY ARN, so its region / account are honoured, and only
      // an `s3vectors` bucket ARN qualifies (an `s3tables` `…:bucket/<name>`
      // ARN must not adopt a same-named vector bucket).
      const isArn = explicit.startsWith('arn:');
      if (isArn && !/^arn:[^:]+:s3vectors:[^:]*:[^:]*:bucket\/[^/]+$/.test(explicit)) return null;
      try {
        const resp = await this.getClient().send(
          new GetVectorBucketCommand(
            isArn ? { vectorBucketArn: explicit } : { vectorBucketName: explicit }
          )
        );
        const name = isArn ? resp.vectorBucket?.vectorBucketName : explicit;
        if (!name) return null;
        // The map `create()` records; the physical id is the NAME, so without
        // it the resolver's shape guard refused `VectorBucketArn`.
        return {
          physicalId: name,
          attributes: vectorBucketAttributes(
            resp.vectorBucket?.vectorBucketArn,
            resp.vectorBucket?.creationTime
          ),
        };
      } catch (err) {
        if (this.isNotFoundError(err)) return null;
        throw err;
      }
    }

    // No `aws:cdk:path` tag walk: AWS rejects `aws:`-prefixed tag writes, so
    // that tag never exists on a real resource and the walk could not match
    // (issue #1134). Auto-mode import resolves ids from CloudFormation's
    // DescribeStackResources or the template's physical-name property; a vector
    // bucket reaching here needs an explicit `--resource` override.
    return null;
  }

  /**
   * go-to-k/cdkd#7977: `GetVectorBucket` on the bucket name in the stack's
   * region, gone on `NotFoundException`.
   */
  async readResourceAbsence(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    if (resourceType !== 'AWS::S3Vectors::VectorBucket') return undefined;
    if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(physicalId)) return undefined;
    const client = this.getClient();
    return readAbsenceInRegion(
      client,
      context.expectedRegion,
      async () => {
        const { vectorBucket } = await client.send(
          new GetVectorBucketCommand({ vectorBucketName: physicalId })
        );
        return vectorBucket?.vectorBucketName === physicalId ? false : undefined;
      },
      (error) => errorNamed(error, 'NotFoundException')
    );
  }

  private isNotFoundError(error: unknown): boolean {
    if (error instanceof Error) {
      const name = error.name;
      return (
        name === 'NotFoundException' ||
        name === 'ResourceNotFoundException' ||
        name === 'NoSuchVectorBucket' ||
        name === 'NoSuchBucket'
      );
    }
    return false;
  }
}

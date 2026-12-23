import { confirmRecordedIdentity } from '../recorded-identity-read.js';
import { RecordedIdentityError } from '../recorded-identity.js';
import {
  S3VectorsClient,
  CreateVectorBucketCommand,
  DeleteVectorBucketCommand,
  GetVectorBucketCommand,
  ListIndexesCommand,
  PutVectorBucketLoggingCommand,
  ListTagsForResourceCommand,
  TagResourceCommand,
  UntagResourceCommand,
  type SseType,
} from '@aws-sdk/client-s3vectors';
import { getLogger } from '../../utils/logger.js';
import { emptyVectorBucket } from './s3-vectors/empty.js';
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
  ReadCurrentStateContext,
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
import { markAuxiliaryFailure, markCreatedBeforeFailure } from '../auxiliary-failure.js';
import { reportCreatedResource } from '../created-resource-sink.js';
import {
  applyVectorBucketLoggingUpdate,
  checkDesiredVectorBucketLogging,
  clearVectorBucketLoggingWrite,
  noteVectorBucketLoggingWrite,
  readVectorBucketLoggingInto,
  vectorBucketLoggingStatus,
} from './s3-vectors/logging.js';
import {
  wrapMaskedAwsError,
  markRedactedCause,
  markNonRetryable,
  relayedNameCollision,
} from '../../deployment/retryable-errors.js';
import { deadlineSleep, throwIfDeadlineExpired } from '../../deployment/resource-deadline.js';

const READBACK_KEYS: readonly string[] = [
  'EncryptionConfiguration',
  'LoggingConfiguration',
  'Tags',
  'VectorBucketName',
];

/**
 * CreationTime uses CloudFormation's format (whole seconds, `Z`); the API answers epoch seconds. A
 * value AWS did not return stays absent.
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

export class S3VectorsProvider implements ResourceProvider {
  private client: S3VectorsClient | undefined;
  private createClient: S3VectorsClient | undefined;
  private readonly providerRegion = ambientRegion();
  private logger = getLogger().child('S3VectorsProvider');

  /**
   * AWS error text is persisted and can name role ARNs: keep it out of messages. `build` runs
   * twice: no side effects, `error` as cause.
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
   * CreateVectorBucket has no idempotency token: an SDK 5xx replay would hit "already exists", so
   * no server-error retries.
   */
  private getCreateClient(): S3VectorsClient {
    this.getClient();
    return this.createClient as S3VectorsClient;
  }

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

  private async updateVectorBucket(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context: UpdateContext | undefined
  ): Promise<ResourceUpdateResult> {
    refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);

    const desiredLogging = checkDesiredVectorBucketLogging(
      properties['LoggingConfiguration'],
      context?.replayingState === true || context?.desiredFromAwsReadback === true,
      resourceType,
      logicalId,
      physicalId,
      (message) => this.logger.warn(message),
      "leaving the bucket's logging as AWS holds it"
    );

    // After a secret rotation the physical id is an old value the masker never resolved, so mask
    // it paired with the recorded name.
    const { mask } = withDerivedNameMasks(
      this.logger,
      createMaskedLogSinks(this.logger, context?.maskSecrets),
      [[previousProperties['VectorBucketName'], physicalId]]
    );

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

    const plan = planTagDiff(previousProperties['Tags'], properties['Tags']);
    const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
    if (tagWarning !== undefined) {
      this.logger.warn(tagWarning);
    }
    const toSet: Record<string, string> = Object.fromEntries(plan.set);
    const toRemove = plan.remove;

    const effectiveProperties = await applyVectorBucketLoggingUpdate(
      this.getClient(),
      this.providerRegion ?? '',
      physicalId,
      desiredLogging,
      properties,
      previousProperties,
      (error) =>
        this.wrapCaughtError(
          mask,
          error,
          (failure) =>
            new ProvisioningError(
              `Failed to update logging for S3 VectorBucket ${logicalId} (${mask(physicalId)}): ${failure}`,
              resourceType,
              logicalId,
              physicalId,
              error instanceof Error ? error : undefined
            )
        )
    );
    const result: ResourceUpdateResult = { physicalId, wasReplaced: false };
    if (effectiveProperties !== undefined) result.effectiveProperties = effectiveProperties;

    if (Object.keys(toSet).length === 0 && toRemove.length === 0) {
      return result;
    }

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
    const tags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);
    const logging = checkDesiredVectorBucketLogging(
      properties['LoggingConfiguration'],
      context?.replayingState === true,
      resourceType,
      logicalId,
      undefined,
      (message) => this.logger.warn(message),
      'creating the bucket without logging'
    );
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

    const vectorBucketName =
      (properties['VectorBucketName'] as string | undefined) ||
      generatedNameFor('AWS::S3Vectors::VectorBucket', logicalId);

    const encryptionConfiguration = properties['EncryptionConfiguration'] as
      | Record<string, unknown>
      | undefined;

    const tagRecord: Record<string, string> = Object.fromEntries(
      desiredTags.map((t) => [t.Key, t.Value])
    );
    const tags = Object.keys(tagRecord).length > 0 ? tagRecord : undefined;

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

      clearVectorBucketLoggingWrite(this.providerRegion ?? '', vectorBucketName);
      if (logging !== undefined) {
        await this.getClient().send(
          new PutVectorBucketLoggingCommand({
            vectorBucketName,
            vectorBucketLoggingStatus: vectorBucketLoggingStatus(logging),
          })
        );
      }
      noteVectorBucketLoggingWrite(this.providerRegion ?? '', vectorBucketName, logging);

      this.logger.debug(`Successfully created S3 VectorBucket ${logicalId}: ${vectorBucketName}`);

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
      if (createdName !== undefined) markAuxiliaryFailure(error, logicalId);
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
      // Journal the live bucket after a failed logging write so `cdkd rollback --revert-failed`
      // can delete it.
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

    // Like CloudFormation, never delete indexes on bucket delete unless forceDataDelete is set.
    const allowEmpty = context?.forceDataDelete === true;

    const confirmIdentity = () =>
      confirmRecordedIdentity({
        label: 'S3 vector bucket',
        permission: 's3vectors:GetVectorBucket',
        resourceType,
        logicalId,
        physicalId,
        context,
        read: () =>
          this.getClient().send(new GetVectorBucketCommand({ vectorBucketName: physicalId })),
        identityOf: (live) => isoTimestampAttribute(live.vectorBucket?.creationTime),
      });
    try {
      await confirmIdentity();
    } catch (error) {
      if (error instanceof RecordedIdentityError) throw error;
      return this.failVectorBucketDelete(logicalId, physicalId, resourceType, error, context);
    }
    if (allowEmpty) {
      try {
        await this.emptyVectorBucket(logicalId, physicalId);
      } catch (error) {
        return this.failVectorBucketDelete(logicalId, physicalId, resourceType, error, context);
      }
    }
    for (let attempt = 1; ; attempt++) {
      throwIfDeadlineExpired();
      try {
        // Emptying, or the wait before a second try, leaves time for another bucket to take the name.
        if (allowEmpty || attempt > 1) await confirmIdentity();
        throwIfDeadlineExpired();
        await this.getClient().send(
          new DeleteVectorBucketCommand({
            vectorBucketName: physicalId,
          })
        );
        this.logger.debug(`Successfully deleted S3 VectorBucket ${logicalId}`);
        return;
      } catch (error) {
        if (error instanceof RecordedIdentityError) throw error;
        if (this.isNotFoundError(error) || allowEmpty || attempt > 1) {
          return this.failVectorBucketDelete(logicalId, physicalId, resourceType, error, context);
        }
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

  private async failVectorBucketDelete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    error: unknown,
    context?: DeleteContext
  ): Promise<void> {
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
    // The wrap names the AWS class and classifiers read `NotFound` as already deleted; only the
    // typed not-found above means gone.
    throw error instanceof Error && error.name.includes('NotFound') ? markNotGone(thrown) : thrown;
  }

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
   * DeleteIndex returns before the index leaves the listing, so poll until the set is stable or
   * empty.
   */
  private static readonly HELD_POLL_MS = 2000;
  private static readonly HELD_STABLE_POLLS = 5;
  private static readonly HELD_MAX_POLLS = 30;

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
      await deadlineSleep(S3VectorsProvider.HELD_POLL_MS);
      const next = await this.listHeldIndexes(vectorBucketName);
      if (next.names.length === 0) return 'empty';
      unchanged = key(next) === key(held) ? unchanged + 1 : 0;
      held = next;
    }
    return held;
  }

  private async emptyVectorBucket(logicalId: string, vectorBucketName: string): Promise<void> {
    await emptyVectorBucket(this.getClient(), this.logger, logicalId, vectorBucketName);
  }

  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return READBACK_KEYS;
  }

  async readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string,
    _properties?: Record<string, unknown>,
    context?: ReadCurrentStateContext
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
      // KmsKeyArn is valid only with SseType aws:kms; AWS rejects it otherwise on a revert.
      if (sseType === 'aws:kms' && bucket.encryptionConfiguration.kmsKeyArn !== undefined) {
        enc['KmsKeyArn'] = bucket.encryptionConfiguration.kmsKeyArn;
      }
      if (Object.keys(enc).length > 0) result['EncryptionConfiguration'] = enc;
    }
    if (bucket?.vectorBucketArn) {
      try {
        const tagsResp = await this.getClient().send(
          new ListTagsForResourceCommand({ resourceArn: bucket.vectorBucketArn })
        );
        result['Tags'] = normalizeAwsTagsToCfn(tagsResp.tags);
      } catch (err) {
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
    await readVectorBucketLoggingInto(
      result,
      this.getClient(),
      this.providerRegion ?? '',
      physicalId,
      context,
      (error) => this.isNotFoundError(error),
      (message) => this.logger.debug(message)
    );
    return result;
  }

  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    const explicit =
      input.knownPhysicalId ??
      (typeof input.properties?.['VectorBucketName'] === 'string' &&
      input.properties['VectorBucketName'].length > 0
        ? input.properties['VectorBucketName']
        : undefined);

    if (explicit) {
      // Only an `s3vectors` bucket ARN qualifies: an `s3tables` `:bucket/<name>` ARN must not
      // adopt a same-named vector bucket.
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

    return null;
  }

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

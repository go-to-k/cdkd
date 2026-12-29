import { SetTopicAttributesCommand, GetTopicAttributesCommand } from '@aws-sdk/client-sns';
import { getLogger } from '../../utils/logger.js';
import {
  sendsNoPolicy,
  sentPolicyDocument,
  serializeResourcePolicy,
} from '../emulator-secure-transport.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { markDeleteStarted } from '../delete-started.js';
import { assertRegionMatch, type DeleteContext, type RegionCheckPhase } from '../region-check.js';
import { logicalIdShown } from '../composite-id.js';
import { isPasteableIdent, safeMsg } from '../../utils/display-safe.js';
import {
  isPlainImportValue,
  refusalTypeShown,
  isPlainImportJson,
  remedyLogicalId,
  VALUE_NOT_SHOWN,
} from '../import-helpers.js';
import { commandHole } from '../../utils/pasteable-command.js';
import type {
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  ResourceDeleteResult,
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
  CreateContext,
  UpdateContext,
  ReadCurrentStateContext,
} from '../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../types/resource.js';
import { markCreatedBeforeFailure } from '../auxiliary-failure.js';
import { stateOrphanRecordRemedy } from '../state-orphan-remedy.js';
import { markNonRetryable, markRedactedCause } from '../../deployment/retryable-errors.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { attemptedPolicyDocument, policyContentKey } from '../policy-document-content.js';
import {
  memberWriterInFlight,
  settleUnresolvedHolders,
  settleSharedPolicyTarget,
  type SharedPolicySettlement,
} from '../surviving-holders.js';
import { inMemberTurn } from '../member-turn.js';
import {
  isSnsTopicArnList,
  splitTopicArns,
  listedTopics,
  writtenTopicArns,
  canonicalJson,
  arnPartition,
  canonicalPolicy,
  topicPolicyIdAttribute,
  topicPolicyResult,
  cfnTopicPolicyImport,
} from './sns-topic-policy/topic-arns.js';
import {
  defaultTopicPolicy,
  defaultTopicPolicyOrThrow,
  isSnsDefaultPolicy,
  isSnsTopicArn,
} from '../sns-default-topic-policy.js';
import {
  declaredPolicyDocument,
  OWN_WRITE_REREAD_DELAYS_MS,
  policyDocumentMatchesDeclared,
  reReadUntilSettled,
} from '../settle-after-own-write.js';
import { throwIfDeadlineExpired } from '../../deployment/resource-deadline.js';

export const TOPIC_POLICY_UNREADABLE_SKIP_REASON =
  'the policy of a topic it wrote could not be read, so whether that topic still carries it is unknown';
export const TOPIC_POLICY_UNRESOLVED_DOCUMENT_SKIP_REASON =
  'the policy document it attempted could not be resolved right now to compare its topics with';

export const TOPIC_POLICY_MISMATCH_LEFT_REASON =
  'a topic it wrote carries a policy that does not match the document it attempted, so that topic was not reset';
export const TOPIC_POLICY_SHARED_TOPIC_SKIP_REASON =
  'another TopicPolicy of this stack also wrote a topic it holds, and its document is redacted or differs from that of another holder, so that topic was left as it is';
export const TOPIC_POLICY_NOT_COMPARED_LEFT_REASON =
  'the document it attempted is missing, masked, or references a secret that does not exist or cannot be used, so none of its topics was reset';

export class SNSTopicPolicyProvider implements ResourceProvider {
  private logger = getLogger().child('SNSTopicPolicyProvider');
  protected ownWriteRereadDelaysMs: readonly number[] = OWN_WRITE_REREAD_DELAYS_MS;

  readonly idempotentCreateTypes: ReadonlySet<string> = new Set(['AWS::SNS::TopicPolicy']);

  handledProperties = new Map<string, ReadonlySet<string>>([
    ['AWS::SNS::TopicPolicy', new Set(['Topics', 'PolicyDocument'])],
  ]);

  refuseCreate(logicalId: string, resourceType: string, properties: Record<string, unknown>): void {
    this.requiredProperties(logicalId, resourceType, properties);
  }

  /** Must make no AWS call: a replacement runs this before deleting the old policy. */
  private requiredProperties(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    physicalId?: string
  ): { topics: string[]; policyDocument: unknown } {
    const topics = properties['Topics'] as string[] | undefined;
    const policyDocument = properties['PolicyDocument'];

    if (!topics || topics.length === 0) {
      throw new ProvisioningError(
        `Topics is required for SNS topic policy ${logicalId}`,
        resourceType,
        logicalId,
        physicalId
      );
    }

    if (!policyDocument) {
      throw new ProvisioningError(
        `PolicyDocument is required for SNS topic policy ${logicalId}`,
        resourceType,
        logicalId,
        physicalId
      );
    }
    return { topics, policyDocument };
  }

  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    this.logger.debug(`Creating SNS topic policy ${logicalId}`);

    const { topics, policyDocument } = this.requiredProperties(logicalId, resourceType, properties);

    const policyDoc = serializeResourcePolicy(policyDocument, resourceType, logicalId);

    const applied: string[] = [];
    try {
      for (const topicArn of topics) {
        throwIfDeadlineExpired();
        await inMemberTurn(
          resourceType,
          topicArn,
          () =>
            this.setTopicPolicy(
              topicArn,
              policyDoc ?? defaultTopicPolicyOrThrow(topicArn, resourceType, logicalId)
            ),
          logicalId
        );
        applied.push(topicArn);
      }

      this.logger.debug(`Successfully created SNS topic policy ${logicalId}`);

      return topicPolicyResult(topics.join(','));
    } catch (error) {
      const thrown = this.wrapOperationError(
        'create',
        logicalId,
        resourceType,
        undefined,
        error,
        context?.maskSecrets
      );
      // Mark only topics already written, so --revert-failed never clears a topic this create did
      // not reach.
      if (applied.length > 0) {
        markCreatedBeforeFailure(thrown, logicalId, resourceType, applied.join(','));
      }
      throw thrown;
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
    this.logger.debug(`Updating SNS topic policy ${logicalId}: ${physicalId}`);

    const { topics, policyDocument } = this.requiredProperties(
      logicalId,
      resourceType,
      properties,
      physicalId
    );

    const policyDoc = serializeResourcePolicy(policyDocument, resourceType, logicalId);

    // Read which topics listed only in previousProperties still carry its document BEFORE the
    // writes; only those are reset, along with dropped written topics.
    const mask = context?.maskSecrets ?? ((t: string) => t);
    const written = splitTopicArns(physicalId);
    const listedOnly = await this.topicsCarryingDocument(
      listedTopics(previousProperties).filter(
        (arn) => !written.includes(arn) && !topics.includes(arn)
      ),
      previousProperties['PolicyDocument'],
      logicalId,
      mask
    );
    const dropped = written.filter((arn) => !topics.includes(arn));
    const unaddressable = dropped.filter((arn) => !isSnsTopicArn(arn));
    if (unaddressable.length > 0) {
      const message = mask(
        safeMsg`The recorded id segment(s) ${unaddressable.join(', ')} of ${logicalId} are not topic ARNs; ` +
          (listedTopics(previousProperties).length > 0
            ? 'the topics its previous Topics listed were checked instead.'
            : 'its previous Topics lists no topic ARN either, so a topic it was attached to may still carry its policy.')
      );
      if (listedTopics(previousProperties).length > 0) this.logger.debug(message);
      else this.logger.warn(message);
    }
    const removed = [...dropped.filter((arn) => isSnsTopicArn(arn)), ...listedOnly];

    try {
      for (const topicArn of topics) {
        throwIfDeadlineExpired();
        await inMemberTurn(
          resourceType,
          topicArn,
          () =>
            this.setTopicPolicy(
              topicArn,
              policyDoc ?? defaultTopicPolicyOrThrow(topicArn, resourceType, logicalId)
            ),
          logicalId
        );
      }

      await settleUnresolvedHolders(resourceType, logicalId, removed, listedTopics);
      // Reset dropped topics only after the new set holds the policy.
      for (const topicArn of removed) {
        throwIfDeadlineExpired();
        await inMemberTurn(resourceType, topicArn, async () => {
          const writer = memberWriterInFlight(resourceType, logicalId, topicArn);
          if (writer !== undefined) {
            this.logger.info(
              safeMsg`SNS topic policy ${logicalId}: ${writer} of this stack is writing the policy of ${topicArn}, so it was left in place`
            );
            return;
          }
          const shared = await this.settleSharedTopic(
            topicArn,
            logicalId,
            resourceType,
            previousProperties['PolicyDocument'],
            { ...(context?.expectedRegion && { expectedRegion: context.expectedRegion }) },
            false
          );
          if (shared !== 'clear') return;
          await this.resetTopicPolicy(
            topicArn,
            resourceType,
            logicalId,
            context?.expectedRegion,
            'not-found',
            mask
          );
        });
      }

      this.logger.debug(`Successfully updated SNS topic policy ${logicalId}`);

      const newPhysicalId = topics.join(',');
      return {
        physicalId: newPhysicalId,
        wasReplaced: false,
        attributes: { Id: topicPolicyIdAttribute(physicalId, context?.recordedAttributes) },
      };
    } catch (error) {
      if (error instanceof ProvisioningError) throw error;
      throw this.wrapOperationError('update', logicalId, resourceType, physicalId, error, mask);
    }
  }

  /**
   * SNS requires a policy on a topic (an empty `Policy` cannot remove it), so delete writes the
   * default policy.
   */
  async delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void | ResourceDeleteResult> {
    this.logger.debug(`Deleting SNS topic policy ${logicalId}: ${physicalId}`);
    if (context?.failedCreateOrphan === true) {
      return this.deleteFailedCreateOrphan(
        logicalId,
        physicalId,
        resourceType,
        properties,
        context
      );
    }

    const named = splitTopicArns(physicalId);
    // Refuse an empty id rather than widen to the Topics list; returning normally reads as
    // DELETED.
    if (named.length === 0) {
      throw markNonRetryable(
        new ProvisioningError(
          `Failed to delete SNS topic policy ${logicalId}: its physical id is empty, so cdkd changed no ` +
            `topic. Set each topic the policy is attached to back to its default policy by hand, then ` +
            `drop the record with ${stateOrphanRecordRemedy(context, logicalId)}.`,
          resourceType,
          logicalId,
          physicalId
        )
      );
    }
    const topicArns = writtenTopicArns(physicalId, properties ?? {});
    if (topicArns.length === 0) {
      throw markNonRetryable(
        new ProvisioningError(
          `Failed to delete SNS topic policy ${logicalId}: its physical id names no SNS topic ARN and ` +
            `its Topics lists none either, so cdkd changed no topic. Set each topic the policy is ` +
            `attached to back to its default policy by hand, then drop the record with ` +
            `${stateOrphanRecordRemedy(context, logicalId)}.`,
          resourceType,
          logicalId,
          physicalId
        )
      );
    }

    let conflict = false;
    // Once any topic is cleared, a later refusal must not be read as the policy surviving whole.
    let clearedAny = false;
    for (const topicArn of topicArns) {
      try {
        throwIfDeadlineExpired();
        const shared = await this.settleSharedTopic(
          topicArn,
          logicalId,
          resourceType,
          properties?.['PolicyDocument'],
          context
        );
        if (shared === 'conflict') {
          conflict = true;
          continue;
        }
        if (shared === 'restored') clearedAny = true;
        if (shared !== 'clear') continue;
        throwIfDeadlineExpired();
        await this.resetTopicPolicy(topicArn, resourceType, logicalId, context?.expectedRegion);
        clearedAny = true;
      } catch (error) {
        const failure =
          error instanceof ProvisioningError
            ? error
            : this.wrapOperationError(
                'delete',
                logicalId,
                resourceType,
                physicalId,
                error,
                context?.maskSecrets
              );
        throw clearedAny ? markDeleteStarted(failure) : failure;
      }
    }

    if (conflict) return { outcome: 'skipped', reason: TOPIC_POLICY_SHARED_TOPIC_SKIP_REASON };
    this.logger.debug(`Successfully deleted SNS topic policy ${logicalId}`);
  }

  /**
   * Reset a topic only while its live policy matches the attempted document; keep the entry unless
   * the failure is known permanent.
   */
  private async deleteFailedCreateOrphan(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown> | undefined,
    context: DeleteContext
  ): Promise<void | ResourceDeleteResult> {
    const named = splitTopicArns(physicalId);
    if (named.length === 0) {
      throw markNonRetryable(
        new ProvisioningError(
          `Failed to delete SNS topic policy ${logicalId}: its physical id names no topic`,
          resourceType,
          logicalId,
          physicalId
        )
      );
    }
    const resolve = context.resolveAttemptedProperties;
    const attempted = await attemptedPolicyDocument(
      properties?.['PolicyDocument'],
      resolve && (async () => (await resolve())?.['PolicyDocument'])
    );
    if (attempted.kind === 'retry') {
      this.logger.warn(
        safeMsg`The policy document ${logicalId} attempted could not be resolved (${attempted.errorName}), so no topic it wrote is reset; the entry is kept for a re-run once that is fixed.`
      );
      return { outcome: 'skipped', reason: TOPIC_POLICY_UNRESOLVED_DOCUMENT_SKIP_REASON };
    }
    if (attempted.kind === 'unusable') {
      this.logger.warn(
        safeMsg`${logicalId} is not reset on any topic it wrote (${attempted.why}); check each by hand and reset its policy where it still grants what ${logicalId} declared: ${named.join(', ')}.`
      );
      return { outcome: 'deleted', leftInPlace: TOPIC_POLICY_NOT_COMPARED_LEFT_REASON };
    }
    const document = attempted.document;
    if (sendsNoPolicy(document)) {
      this.logger.debug(safeMsg`${logicalId} set no policy of its own; nothing to reset`);
      return;
    }
    const sent = sentPolicyDocument(document);
    // Never read back a topic written this run: a stale read may still show the failed create's
    // document.
    const fresh = new Set(
      (context.writtenThisRun ?? []).flatMap((r) =>
        r.resourceType === resourceType && typeof r.physicalId === 'string'
          ? [
              ...splitTopicArns(r.physicalId),
              ...listedTopics(
                r.properties !== null && typeof r.properties === 'object'
                  ? (r.properties as Record<string, unknown>)
                  : {}
              ),
            ]
          : []
      )
    );
    let unreadable = false;
    let mismatched = false;
    for (const topicArn of named) {
      let shared: SharedPolicySettlement;
      try {
        throwIfDeadlineExpired();
        shared = await this.settleSharedTopic(
          topicArn,
          logicalId,
          resourceType,
          attempted.document,
          context,
          false
        );
      } catch (error) {
        throw error instanceof ProvisioningError
          ? error
          : this.wrapOperationError(
              'delete',
              logicalId,
              resourceType,
              physicalId,
              error,
              context.maskSecrets
            );
      }
      if (shared === 'conflict') {
        mismatched = true;
        continue;
      }
      if (shared !== 'clear') continue;
      if (fresh.has(topicArn)) {
        mismatched = true;
        this.logger.warn(
          safeMsg`Topic ${topicArn} was written by a TopicPolicy of this deploy, so it is not reset: its policy may not read back current yet; if it still grants what ${logicalId} declared, reset it manually.`
        );
        continue;
      }
      const current = await this.readPolicyForWidening(topicArn);
      if (current.kind === 'gone') {
        const clientRegion = await getAwsClients().sns.config.region();
        assertRegionMatch(
          clientRegion,
          context.expectedRegion,
          resourceType,
          logicalId,
          topicArn,
          'not-found'
        );
        this.logger.debug(safeMsg`Topic ${topicArn} does not exist; nothing to reset`);
        continue;
      }
      if (current.kind === 'unreadable') {
        unreadable = true;
        this.logger.warn(
          safeMsg`Could not read the policy of topic ${topicArn} (${current.reason}), so it is not reset: it may still carry the policy of ${logicalId}.`
        );
        continue;
      }
      const partition = arnPartition(topicArn);
      const reference = policyContentKey(sent, partition);
      const live =
        current.kind === 'none' ? undefined : policyContentKey(current.policy, partition);
      // Reset when nothing is read back too: a stale read right after create can show no policy.
      if (live === undefined || live === reference) {
        try {
          throwIfDeadlineExpired();
          await this.resetTopicPolicy(topicArn, resourceType, logicalId, context.expectedRegion);
        } catch (error) {
          if (error instanceof ProvisioningError) throw error;
          throw this.wrapOperationError(
            'delete',
            logicalId,
            resourceType,
            physicalId,
            error,
            context.maskSecrets
          );
        }
        continue;
      }
      const defaultPolicy = defaultTopicPolicy(topicArn);
      if (defaultPolicy !== undefined && live === policyContentKey(defaultPolicy, partition)) {
        this.logger.debug(safeMsg`Topic ${topicArn} already carries its default policy`);
        continue;
      }
      mismatched = true;
      this.logger.warn(
        safeMsg`Topic ${topicArn} carries a policy that does not match the document ${logicalId} attempted (a later write, or AWS stored it in another form), so it is not reset; if it still grants what ${logicalId} declared, reset it manually.`
      );
    }
    if (unreadable) return { outcome: 'skipped', reason: TOPIC_POLICY_UNREADABLE_SKIP_REASON };
    if (mismatched) return { outcome: 'deleted', leftInPlace: TOPIC_POLICY_MISMATCH_LEFT_REASON };
    return undefined;
  }

  /**
   * SNS AuthorizationError text names the caller's ARN and messages are persisted: throw the class
   * only; retry classifiers read the cause.
   */
  private wrapOperationError(
    operation: 'create' | 'update' | 'delete',
    logicalId: string,
    resourceType: string,
    physicalId: string | undefined,
    error: unknown,
    maskSecrets: ((text: string) => string) | undefined
  ): ProvisioningError {
    const mask = maskSecrets ?? ((t: string) => t);
    const failure = describeAwsFailure(error);
    if (failure.redacted) {
      this.logger.debug(
        mask(`Failed to ${operation} SNS topic policy ${logicalId}: ${failure.detail}`)
      );
    }
    const cause = error instanceof Error ? error : undefined;
    const wrapped = new ProvisioningError(
      `Failed to ${operation} SNS topic policy ${logicalId}: ${failure.summary}`,
      resourceType,
      logicalId,
      physicalId,
      cause
    );
    return failure.redacted && cause !== undefined ? markRedactedCause(wrapped) : wrapped;
  }

  private async settleSharedTopic(
    topicArn: string,
    logicalId: string,
    resourceType: string,
    deletedDocument: unknown,
    context: DeleteContext | undefined,
    recordRemedy = true
  ): Promise<SharedPolicySettlement> {
    return settleSharedPolicyTarget({
      label: 'SNS topic policy',
      noun: 'topic',
      target: topicArn,
      logicalId,
      resourceType,
      deletedDocument,
      written: (r) =>
        typeof r.physicalId === 'string' ? writtenTopicArns(r.physicalId, r.properties ?? {}) : [],
      partition: () => Promise.resolve(arnPartition(topicArn)),
      putBack: (document, holder) =>
        this.resetTopicPolicy(
          topicArn,
          resourceType,
          logicalId,
          context?.expectedRegion,
          'not-found',
          undefined,
          serializeResourcePolicy(document, resourceType, holder)
        ),
      logger: this.logger,
      remedy: recordRemedy ? stateOrphanRecordRemedy(context, logicalId) : undefined,
    });
  }

  /** Only `NotFound` proves the policy gone; `InvalidParameter` and other errors must be thrown. */
  private async resetTopicPolicy(
    topicArn: string,
    resourceType: string,
    logicalId: string,
    expectedRegion: string | undefined,
    phase: RegionCheckPhase = 'not-found',
    mask: (text: string) => string = (t) => t,
    policy?: string
  ): Promise<void> {
    const defaultPolicy = policy ?? defaultTopicPolicy(topicArn);
    if (defaultPolicy === undefined) {
      throw new ProvisioningError(
        `Cannot remove SNS topic policy ${logicalId} from ${topicArn}: not an SNS topic ARN`,
        resourceType,
        logicalId,
        topicArn
      );
    }
    try {
      await this.setTopicPolicy(topicArn, defaultPolicy);
      this.logger.debug(mask(safeMsg`Reset the policy of topic ${topicArn} to the default`));
    } catch (error) {
      const name = (error as { name?: string } | undefined)?.name;
      if (name === 'NotFoundException' || name === 'NotFound') {
        const clientRegion = await getAwsClients().sns.config.region();
        assertRegionMatch(clientRegion, expectedRegion, resourceType, logicalId, topicArn, phase);
        this.logger.debug(mask(safeMsg`Topic ${topicArn} not found, skipping policy removal`));
        return;
      }
      throw error;
    }
  }

  /**
   * Compare only with the bag's own document, never a topic's live policy, so another writer's
   * topic is left alone.
   */
  private async topicsCarryingDocument(
    candidates: readonly string[],
    document: unknown,
    logicalId: string,
    mask: (text: string) => string
  ): Promise<string[]> {
    if (candidates.length === 0) return [];
    if (sendsNoPolicy(document)) return [];
    const sent = sentPolicyDocument(document);
    let reference: string | undefined;
    if (typeof sent === 'string' && sent.length > 0) reference = canonicalPolicy(sent);
    else if (sent !== null && typeof sent === 'object') reference = canonicalJson(sent);
    if (reference === undefined) {
      this.logger.warn(
        mask(
          safeMsg`The topics ${candidates.join(', ')} listed by ${logicalId} were not checked (no policy document recorded to compare with) and may still carry its policy.`
        )
      );
      return [];
    }

    const carrying: string[] = [];
    for (const topicArn of candidates) {
      const current = await this.readPolicyForWidening(topicArn);
      if (current.kind === 'policy' && canonicalPolicy(current.policy) === reference) {
        carrying.push(topicArn);
      } else if (current.kind === 'unreadable') {
        this.logger.warn(
          mask(
            safeMsg`Could not read the policy of topic ${topicArn} (${current.reason}), so it is not reset: it may still carry the policy of ${logicalId}.`
          )
        );
      } else {
        this.logger.debug(
          mask(safeMsg`Topic ${topicArn} does not carry the policy of ${logicalId}; left as is`)
        );
      }
    }
    return carrying;
  }

  private async readPolicyForWidening(
    topicArn: string
  ): Promise<
    | { kind: 'policy'; policy: string }
    | { kind: 'none' }
    | { kind: 'gone' }
    | { kind: 'unreadable'; reason: string }
  > {
    try {
      const resp = await getAwsClients().sns.send(
        new GetTopicAttributesCommand({ TopicArn: topicArn })
      );
      const policy = resp.Attributes?.['Policy'];
      return policy ? { kind: 'policy', policy } : { kind: 'none' };
    } catch (err) {
      const name = (err as { name?: string }).name;
      if (name === 'NotFoundException' || name === 'NotFound') return { kind: 'gone' };
      return { kind: 'unreadable', reason: name ?? 'error' };
    }
  }

  readonly getDriftReadbackKeys = (): readonly string[] => ['PolicyDocument'];
  /** Right after our own write, `Policy` can still read back as the previous one, so it is re-read. */
  async readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string,
    properties?: Record<string, unknown>,
    context?: ReadCurrentStateContext
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    if (properties !== undefined && sendsNoPolicy(properties['PolicyDocument'])) {
      const read = await this.readTopicPolicy(physicalId);
      return read !== undefined &&
        read !== RESOURCE_NOT_FOUND &&
        isSnsDefaultPolicy(read['PolicyDocument'])
        ? { ...properties }
        : read;
    }
    const declared =
      context?.afterOwnWrite === true ? declaredPolicyDocument(properties) : undefined;
    if (declared === undefined) return this.readTopicPolicy(physicalId);
    const { answer, settled } = await reReadUntilSettled(
      () => this.readTopicPolicy(physicalId),
      (read) =>
        read !== undefined &&
        read !== RESOURCE_NOT_FOUND &&
        policyDocumentMatchesDeclared(read['PolicyDocument'], declared),
      this.ownWriteRereadDelaysMs
    );
    if (settled) return answer;
    const read =
      answer === undefined || answer === RESOURCE_NOT_FOUND ? undefined : answer['PolicyDocument'];
    if (read !== undefined && !isSnsDefaultPolicy(read)) return answer;
    this.logger.debug(
      safeMsg`No drift baseline captured for topic policy ${physicalId}: its topic still read back its default policy after the write`
    );
    return undefined;
  }

  private async readTopicPolicy(
    physicalId: string
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    const topics = physicalId.split(',').filter((t) => t.length > 0);
    if (topics.length === 0) return undefined;

    const firstTopic = topics[0]!;
    let policyAttr: string | undefined;
    try {
      const resp = await getAwsClients().sns.send(
        new GetTopicAttributesCommand({ TopicArn: firstTopic })
      );
      policyAttr = resp.Attributes?.['Policy'];
    } catch (err) {
      const e = err as { name?: string; message?: string };
      if (e.name === 'NotFoundException' || e.name === 'NotFound') {
        return RESOURCE_NOT_FOUND;
      }
      throw err;
    }

    const result: Record<string, unknown> = {
      Topics: topics,
    };
    if (policyAttr) {
      try {
        result['PolicyDocument'] = JSON.parse(policyAttr) as unknown;
      } catch {
        result['PolicyDocument'] = policyAttr;
      }
    }
    return result;
  }

  /**
   * CloudFormation can give a generated policy NAME as physical id; import() runs before
   * intrinsics resolve, so `Ref` topics are unresolved.
   */
  // eslint-disable-next-line @typescript-eslint/require-await -- explicit-override-only intentionally has no AWS calls
  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    if (input.knownPhysicalId && isSnsTopicArnList(input.knownPhysicalId)) {
      return input.knownPhysicalIdFromCloudFormation === true
        ? cfnTopicPolicyImport(input.knownPhysicalId, input)
        : topicPolicyResult(input.knownPhysicalId);
    }

    const topics = input.properties['Topics'];
    if (Array.isArray(topics) && topics.length > 0) {
      const allLiteralArns = topics.every((t) => typeof t === 'string' && isSnsTopicArn(t));
      if (allLiteralArns) {
        return topicPolicyResult((topics as string[]).join(','));
      }
    }

    // The message carries a `--resource` command: show user values only when plain, or pasting it
    // could run them.
    const knownNote = input.knownPhysicalId
      ? ` Got knownPhysicalId=${isPlainImportValue(input.knownPhysicalId) ? `'${input.knownPhysicalId}'` : VALUE_NOT_SHOWN} (not a comma-joined list of SNS topic ARNs, such as a generated policy NAME CloudFormation recorded, which is not the operational identifier).`
      : '';
    const topicsNote =
      Array.isArray(topics) && topics.length > 0
        ? ` Properties.Topics${isPlainImportJson(topics) ? `=${JSON.stringify(topics)}` : ` ${VALUE_NOT_SHOWN}`} did not resolve to a list of literal topic ARNs (intrinsic-valued entries like {Ref: '<Topic>'} are not resolved at import time).`
        : ' Properties.Topics is missing or empty.';
    throw new Error(
      `Cannot determine topic ARNs for ${refusalTypeShown(input.resourceType)} ${logicalIdShown(input.logicalId)}.${knownNote}${topicsNote} ` +
        `Re-run with --resource ${remedyLogicalId(input.logicalId)}=${commandHole('comma-joined-topic-ARNs')} ` +
        `(e.g. arn:aws:sns:${isPasteableIdent(input.region) ? input.region : commandHole('region')}:'<account>':'<topic-name>') to point cdkd at the topic(s) this policy is attached to.`
    );
  }

  private async setTopicPolicy(topicArn: string, policyDoc: string): Promise<void> {
    const snsClient = getAwsClients().sns;
    await snsClient.send(
      new SetTopicAttributesCommand({
        TopicArn: topicArn,
        AttributeName: 'Policy',
        AttributeValue: policyDoc,
      })
    );
  }
}

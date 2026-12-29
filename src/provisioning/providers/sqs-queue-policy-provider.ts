import {
  SQSClient,
  SetQueueAttributesCommand,
  GetQueueAttributesCommand,
} from '@aws-sdk/client-sqs';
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
import { markRedactedCause } from '../../deployment/retryable-errors.js';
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
  isSqsQueueUrl,
  recordedQueues,
  listedQueues,
  canonicalPolicy,
  policyReference,
  queuePartition,
  splitQueueUrls,
  WRITTEN_QUEUES_KEY,
} from './sqs-queue-policy/queue-urls.js';

export { WRITTEN_QUEUES_KEY } from './sqs-queue-policy/queue-urls.js';
import { stateOrphanRecordRemedy } from '../state-orphan-remedy.js';
import {
  declaredPolicyDocument,
  OWN_WRITE_REREAD_DELAYS_MS,
  policyDocumentMatchesDeclared,
  reReadUntilSettled,
} from '../settle-after-own-write.js';
import { throwIfDeadlineExpired } from '../../deployment/resource-deadline.js';

const READBACK_KEYS: readonly string[] = ['PolicyDocument', 'Queues'];

export const QUEUE_POLICY_UNREADABLE_SKIP_REASON =
  'the policy of a queue it wrote could not be read, so whether that queue still carries it is unknown';
export const QUEUE_POLICY_UNRESOLVED_DOCUMENT_SKIP_REASON =
  'the policy document it attempted could not be resolved right now to compare its queues with';

export const QUEUE_POLICY_MISMATCH_LEFT_REASON =
  'a queue it wrote carries a policy that does not match the document it attempted, so that queue was not cleared';
export const QUEUE_POLICY_SHARED_QUEUE_SKIP_REASON =
  'another QueuePolicy of this stack also wrote a queue it holds, and its document is redacted or differs from that of another holder, so that queue was left as it is';
export const QUEUE_POLICY_NOT_COMPARED_LEFT_REASON =
  'the document it attempted is missing, masked, or references a secret that does not exist or cannot be used, so none of its queues was cleared';

export class SQSQueuePolicyProvider implements ResourceProvider {
  private sqsClient: SQSClient;
  private logger = getLogger().child('SQSQueuePolicyProvider');
  protected ownWriteRereadDelaysMs: readonly number[] = OWN_WRITE_REREAD_DELAYS_MS;

  // Queues are written in order, so a replay converges and writes the same first queue first.
  readonly idempotentCreateTypes: ReadonlySet<string> = new Set(['AWS::SQS::QueuePolicy']);

  handledProperties = new Map<string, ReadonlySet<string>>([
    ['AWS::SQS::QueuePolicy', new Set(['Queues', 'PolicyDocument'])],
  ]);

  constructor() {
    const awsClients = getAwsClients();
    this.sqsClient = awsClients.sqs;
  }

  refuseCreate(logicalId: string, resourceType: string, properties: Record<string, unknown>): void {
    this.requiredProperties(logicalId, resourceType, properties);
  }

  private requiredProperties(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    physicalId?: string
  ): { queues: string[]; policyDocument: unknown } {
    const queues = properties['Queues'] as string[] | undefined;
    const policyDocument = properties['PolicyDocument'];

    if (!queues || queues.length === 0) {
      throw new ProvisioningError(
        `Queues is required for SQS queue policy ${logicalId}`,
        resourceType,
        logicalId,
        physicalId
      );
    }

    if (!policyDocument) {
      throw new ProvisioningError(
        `PolicyDocument is required for SQS queue policy ${logicalId}`,
        resourceType,
        logicalId,
        physicalId
      );
    }
    return { queues, policyDocument };
  }

  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    this.logger.debug(`Creating SQS queue policy ${logicalId}`);

    const { queues, policyDocument } = this.requiredProperties(logicalId, resourceType, properties);

    const applied: string[] = [];
    try {
      const policyDoc = serializeResourcePolicy(policyDocument, resourceType, logicalId);

      for (const queueUrl of queues) {
        this.logger.debug(`Setting policy for queue: ${queueUrl}`);
        throwIfDeadlineExpired();
        await inMemberTurn(
          resourceType,
          queueUrl,
          () =>
            this.sqsClient.send(
              new SetQueueAttributesCommand({
                QueueUrl: queueUrl,
                Attributes: {
                  // '' clears the policy (--aws-emulator sends none).
                  Policy: policyDoc ?? '',
                },
              })
            ),
          logicalId
        );
        applied.push(queueUrl);
      }

      this.logger.debug(`Successfully created SQS queue policy ${logicalId}`);

      // Keep the physical id stable (first queue URL): rollback reads a changed id as a
      // replacement.
      return {
        physicalId: queues[0]!,
        attributes: { [WRITTEN_QUEUES_KEY]: queues.join(',') },
      };
    } catch (error) {
      const thrown = this.wrapOperationError(
        'create',
        logicalId,
        resourceType,
        queues[0],
        error,
        context?.maskSecrets
      );
      // Name only the written queues so revert clears no others; queue URLs carry no comma.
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
    this.logger.debug(`Updating SQS queue policy ${logicalId}: ${physicalId}`);

    const { queues, policyDocument } = this.requiredProperties(
      logicalId,
      resourceType,
      properties,
      physicalId
    );

    // Must read the listed-only queues BEFORE the writes below.
    const written = recordedQueues(physicalId, context?.recordedAttributes);
    const listedOnly = await this.queuesCarryingDocument(
      listedQueues(previousProperties).filter(
        (url) => !written.includes(url) && !queues.includes(url)
      ),
      previousProperties['PolicyDocument'],
      logicalId
    );
    const removed = [...written.filter((url) => !queues.includes(url)), ...listedOnly];

    try {
      const policyDoc = serializeResourcePolicy(policyDocument, resourceType, logicalId);

      for (const queueUrl of queues) {
        this.logger.debug(`Updating policy for queue: ${queueUrl}`);
        throwIfDeadlineExpired();
        await inMemberTurn(
          resourceType,
          queueUrl,
          () =>
            this.sqsClient.send(
              new SetQueueAttributesCommand({
                QueueUrl: queueUrl,
                Attributes: {
                  Policy: policyDoc ?? '',
                },
              })
            ),
          logicalId
        );
      }

      await settleUnresolvedHolders(resourceType, logicalId, removed, listedQueues);
      // Clear dropped queues only after the new set holds the policy.
      for (const queueUrl of removed) {
        throwIfDeadlineExpired();
        await inMemberTurn(resourceType, queueUrl, async () => {
          const writer = memberWriterInFlight(resourceType, logicalId, queueUrl);
          if (writer !== undefined) {
            this.logger.info(
              safeMsg`SQS queue policy ${logicalId}: ${writer} of this stack is writing the policy of ${queueUrl}, so it was left in place`
            );
            return;
          }
          const shared = await this.settleSharedQueue(
            queueUrl,
            logicalId,
            resourceType,
            previousProperties['PolicyDocument'],
            { ...(context?.expectedRegion && { expectedRegion: context.expectedRegion }) },
            false
          );
          if (shared !== 'clear') return;
          await this.clearQueuePolicy(
            queueUrl,
            resourceType,
            logicalId,
            context?.expectedRegion,
            'pre-update'
          );
        });
      }

      this.logger.debug(`Successfully updated SQS queue policy ${logicalId}`);

      return {
        physicalId: queues[0]!,
        wasReplaced: false,
        attributes: { [WRITTEN_QUEUES_KEY]: queues.join(',') },
      };
    } catch (error) {
      if (error instanceof ProvisioningError) throw error;
      throw this.wrapOperationError(
        'update',
        logicalId,
        resourceType,
        physicalId,
        error,
        context?.maskSecrets
      );
    }
  }

  async delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void | ResourceDeleteResult> {
    this.logger.debug(`Deleting SQS queue policy ${logicalId}: ${physicalId}`);
    if (context?.failedCreateOrphan === true) {
      return this.deleteFailedCreateOrphan(
        logicalId,
        physicalId,
        resourceType,
        properties,
        context
      );
    }

    // Unproven queues are cleared only while they carry the bag's document, and first, so a retry
    // still finds them by content.
    const named = physicalId.includes(',')
      ? splitQueueUrls(physicalId)
      : recordedQueues(physicalId, context?.recordedAttributes);
    const listedOnly = physicalId.includes(',')
      ? []
      : await this.queuesCarryingDocument(
          listedQueues(properties ?? {}).filter((url) => !named.includes(url)),
          properties?.['PolicyDocument'],
          logicalId
        );
    const queueUrls = [...listedOnly, ...named];
    // An id naming no queue must not return normally: that reads as DELETED.
    if (queueUrls.length === 0) {
      throw new ProvisioningError(
        `Failed to delete SQS queue policy ${logicalId}: its physical id names no queue URL`,
        resourceType,
        logicalId,
        physicalId
      );
    }

    // A queue holds ONE policy: clearing it would also strip another surviving QueuePolicy that
    // wrote it.
    let conflict = false;
    let clearedAny = false;
    for (const queueUrl of queueUrls) {
      try {
        throwIfDeadlineExpired();
        const shared = await this.settleSharedQueue(
          queueUrl,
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
        await this.clearQueuePolicy(queueUrl, resourceType, logicalId, context?.expectedRegion);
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

    if (conflict) return { outcome: 'skipped', reason: QUEUE_POLICY_SHARED_QUEUE_SKIP_REASON };
    this.logger.debug(`Successfully deleted SQS queue policy ${logicalId}`);
  }

  /**
   * SetQueueAttributes replaces the policy: clear only on a content match; keep the entry unless
   * the failure is known permanent.
   */
  private async deleteFailedCreateOrphan(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown> | undefined,
    context: DeleteContext
  ): Promise<void | ResourceDeleteResult> {
    const named = splitQueueUrls(physicalId);
    if (named.length === 0) {
      throw new ProvisioningError(
        `Failed to delete SQS queue policy ${logicalId}: its physical id names no queue URL`,
        resourceType,
        logicalId,
        physicalId
      );
    }
    const resolve = context.resolveAttemptedProperties;
    const attempted = await attemptedPolicyDocument(
      properties?.['PolicyDocument'],
      resolve && (async () => (await resolve())?.['PolicyDocument'])
    );
    if (attempted.kind === 'retry') {
      this.logger.warn(
        safeMsg`The policy document ${logicalId} attempted could not be resolved (${attempted.errorName}), so no queue it wrote is cleared; the entry is kept for a re-run once that is fixed.`
      );
      return { outcome: 'skipped', reason: QUEUE_POLICY_UNRESOLVED_DOCUMENT_SKIP_REASON };
    }
    if (attempted.kind === 'unusable') {
      this.logger.warn(
        safeMsg`${logicalId} is not cleared from any queue it wrote (${attempted.why}); check each by hand and remove its policy where it still grants what ${logicalId} declared: ${named.join(', ')}.`
      );
      return { outcome: 'deleted', leftInPlace: QUEUE_POLICY_NOT_COMPARED_LEFT_REASON };
    }
    // Compare IAM-equivalent forms: SQS stores a bare account-id principal as its root ARN, in the
    // queue's partition.
    const sent = sentPolicyDocument(attempted.document);
    const sqsRegion = await this.sqsClient.config.region();
    // Never read back queues written this run: SQS may return the old document for up to 60
    // seconds.
    const fresh = new Set(
      (context.writtenThisRun ?? []).flatMap((r) =>
        r.resourceType === resourceType && typeof r.physicalId === 'string'
          ? [
              ...recordedQueues(
                r.physicalId,
                r.attributes !== null && typeof r.attributes === 'object'
                  ? (r.attributes as Record<string, unknown>)
                  : undefined
              ),
              ...listedQueues(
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
    for (const queueUrl of named) {
      let shared: SharedPolicySettlement;
      try {
        throwIfDeadlineExpired();
        shared = await this.settleSharedQueue(
          queueUrl,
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
      if (fresh.has(queueUrl)) {
        mismatched = true;
        this.logger.warn(
          safeMsg`Queue ${queueUrl} was written by a QueuePolicy of this deploy, so it is not cleared: its policy may not read back current yet; if it still grants what ${logicalId} declared, remove it manually.`
        );
        continue;
      }
      const current = await this.readPolicyForWidening(queueUrl);
      if (current.kind === 'gone') {
        // A gone queue counts as cleared only once the client is proven to be in the recorded
        // region.
        const clientRegion = await this.sqsClient.config.region();
        assertRegionMatch(
          clientRegion,
          context.expectedRegion,
          resourceType,
          logicalId,
          queueUrl,
          'not-found'
        );
        this.logger.debug(safeMsg`Queue ${queueUrl} does not exist; nothing to clear`);
      } else if (current.kind === 'unreadable') {
        unreadable = true;
        this.logger.warn(
          safeMsg`Could not read the policy of queue ${queueUrl} (${current.reason}), so it is not cleared: it may still carry the policy of ${logicalId}.`
        );
      } else if (
        current.kind === 'none' ||
        policyContentKey(current.policy, queuePartition(queueUrl, sqsRegion)) ===
          policyContentKey(sent, queuePartition(queueUrl, sqsRegion))
      ) {
        // Clear even when the read shows no policy: a read right after the write can be stale.
        try {
          throwIfDeadlineExpired();
          await this.clearQueuePolicy(queueUrl, resourceType, logicalId, context.expectedRegion);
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
      } else {
        mismatched = true;
        this.logger.warn(
          safeMsg`Queue ${queueUrl} carries a policy that does not match the document ${logicalId} attempted (a later write, or AWS stored it in another form), so it is not cleared; if it still grants what ${logicalId} declared, remove it manually.`
        );
      }
    }
    if (unreadable) return { outcome: 'skipped', reason: QUEUE_POLICY_UNREADABLE_SKIP_REASON };
    if (mismatched) return { outcome: 'deleted', leftInPlace: QUEUE_POLICY_MISMATCH_LEFT_REASON };
    return undefined;
  }

  /**
   * Messages are persisted and AWS error text names account and role: log it at debug only; keep
   * the cause for retry classifiers.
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
        mask(`Failed to ${operation} SQS queue policy ${logicalId}: ${failure.detail}`)
      );
    }
    const cause = error instanceof Error ? error : undefined;
    const wrapped = new ProvisioningError(
      `Failed to ${operation} SQS queue policy ${logicalId}: ${failure.summary}`,
      resourceType,
      logicalId,
      physicalId,
      cause
    );
    return failure.redacted && cause !== undefined ? markRedactedCause(wrapped) : wrapped;
  }

  private async settleSharedQueue(
    queueUrl: string,
    logicalId: string,
    resourceType: string,
    deletedDocument: unknown,
    context: DeleteContext | undefined,
    recordRemedy = true
  ): Promise<SharedPolicySettlement> {
    return settleSharedPolicyTarget({
      label: 'SQS queue policy',
      noun: 'queue',
      target: queueUrl,
      logicalId,
      resourceType,
      deletedDocument,
      written: (r) =>
        typeof r.physicalId === 'string' ? recordedQueues(r.physicalId, r.attributes) : [],
      partition: async () => queuePartition(queueUrl, await this.sqsClient.config.region()),
      putBack: (document, holder) =>
        this.clearQueuePolicy(
          queueUrl,
          resourceType,
          logicalId,
          context?.expectedRegion,
          'not-found',
          serializeResourcePolicy(document, resourceType, holder) ?? ''
        ),
      logger: this.logger,
      remedy: recordRemedy ? stateOrphanRecordRemedy(context, logicalId) : undefined,
    });
  }

  private async clearQueuePolicy(
    queueUrl: string,
    resourceType: string,
    logicalId: string,
    expectedRegion: string | undefined,
    phase: RegionCheckPhase = 'not-found',
    policy = ''
  ): Promise<void> {
    try {
      await this.sqsClient.send(
        new SetQueueAttributesCommand({
          QueueUrl: queueUrl,
          Attributes: {
            Policy: policy,
          },
        })
      );
    } catch (error) {
      if (
        error instanceof Error &&
        (error.name === 'QueueDoesNotExist' || error.message.includes('does not exist'))
      ) {
        const clientRegion = await this.sqsClient.config.region();
        assertRegionMatch(clientRegion, expectedRegion, resourceType, logicalId, queueUrl, phase);
        this.logger.debug(`Queue ${queueUrl} does not exist, skipping policy deletion`);
        return;
      }
      throw error;
    }
  }

  /**
   * Compare only against the bag's document, never a live policy, so another writer's queue is
   * left alone.
   */
  private async queuesCarryingDocument(
    candidates: readonly string[],
    document: unknown,
    logicalId: string
  ): Promise<string[]> {
    const carrying: string[] = [];
    if (candidates.length === 0) return carrying;
    if (sendsNoPolicy(document)) return carrying;
    const reference = policyReference(sentPolicyDocument(document));
    if (reference === undefined) {
      this.logger.warn(
        safeMsg`The queues ${candidates.join(', ')} listed by ${logicalId} were not checked (no policy document recorded to compare with) and may still carry its policy.`
      );
      return carrying;
    }

    for (const queueUrl of candidates) {
      const current = await this.readPolicyForWidening(queueUrl);
      if (current.kind === 'policy' && canonicalPolicy(current.policy) === reference) {
        carrying.push(queueUrl);
      } else if (current.kind === 'unreadable') {
        this.logger.warn(
          safeMsg`Could not read the policy of queue ${queueUrl} (${current.reason}), so it is not cleared: it may still carry the policy of ${logicalId}.`
        );
      } else {
        this.logger.debug(
          safeMsg`Queue ${queueUrl} does not carry the policy of ${logicalId}; left as is`
        );
      }
    }
    return carrying;
  }

  private async readPolicyForWidening(
    queueUrl: string
  ): Promise<
    | { kind: 'policy'; policy: string }
    | { kind: 'none' }
    | { kind: 'gone' }
    | { kind: 'unreadable'; reason: string }
  > {
    try {
      const resp = await this.sqsClient.send(
        new GetQueueAttributesCommand({ QueueUrl: queueUrl, AttributeNames: ['Policy'] })
      );
      const policy = resp.Attributes?.['Policy'];
      return policy ? { kind: 'policy', policy } : { kind: 'none' };
    } catch (err) {
      const name = (err as { name?: string }).name;
      if (name === 'QueueDoesNotExist' || name === 'AWS.SimpleQueueService.NonExistentQueue') {
        return { kind: 'gone' };
      }
      return { kind: 'unreadable', reason: name ?? 'error' };
    }
  }

  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return READBACK_KEYS;
  }

  /**
   * SetQueueAttributes is eventually consistent: the post-write baseline read can return the old
   * policy or none.
   */
  async readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string,
    properties?: Record<string, unknown>,
    context?: ReadCurrentStateContext
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    if (properties !== undefined && sendsNoPolicy(properties['PolicyDocument'])) {
      // --aws-emulator sets no policy: queues holding none are the declared state, not a deleted
      // record.
      const read = await this.readQueuePolicy(physicalId);
      return read === RESOURCE_NOT_FOUND ? { ...properties } : read;
    }
    const declared =
      context?.afterOwnWrite === true ? declaredPolicyDocument(properties) : undefined;
    if (declared === undefined) return this.readQueuePolicy(physicalId);
    const queueCount = splitQueueUrls(physicalId).length;
    let policies: string[] = [];
    const { answer, settled } = await reReadUntilSettled(
      () => {
        policies = [];
        return this.readQueuePolicy(physicalId, policies);
      },
      (read) =>
        read !== undefined &&
        read !== RESOURCE_NOT_FOUND &&
        policies.length === queueCount &&
        policies.every((policy) => policyDocumentMatchesDeclared(policy, declared)),
      this.ownWriteRereadDelaysMs
    );
    if (settled) return answer;
    if (
      answer !== undefined &&
      answer !== RESOURCE_NOT_FOUND &&
      (answer['Queues'] as string[]).length === queueCount
    ) {
      return answer;
    }
    this.logger.debug(
      safeMsg`No drift baseline captured for queue policy ${physicalId}: a queue still read back no policy after the write`
    );
    return undefined;
  }

  private async readQueuePolicy(
    physicalId: string,
    policies?: string[]
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    const queueUrls = splitQueueUrls(physicalId);
    if (queueUrls.length === 0) return undefined;

    const held: string[] = [];
    let firstPolicy: string | undefined;
    for (const queueUrl of queueUrls) {
      let policyAttr: string | undefined;
      try {
        const resp = await this.sqsClient.send(
          new GetQueueAttributesCommand({
            QueueUrl: queueUrl,
            AttributeNames: ['Policy'],
          })
        );
        policyAttr = resp.Attributes?.['Policy'];
      } catch (err) {
        const e = err as { name?: string; message?: string };
        // Match the error NAME only: SQS's cross-account denial message also says "does not
        // exist".
        if (
          e.name === 'QueueDoesNotExist' ||
          e.name === 'AWS.SimpleQueueService.NonExistentQueue'
        ) {
          continue;
        }
        throw err;
      }
      if (!policyAttr) continue;
      held.push(queueUrl);
      policies?.push(policyAttr);
      firstPolicy ??= policyAttr;
    }
    if (firstPolicy === undefined) return RESOURCE_NOT_FOUND;

    const result: Record<string, unknown> = {
      Queues: held,
    };
    try {
      result['PolicyDocument'] = JSON.parse(firstPolicy) as unknown;
    } catch {
      result['PolicyDocument'] = firstPolicy;
    }
    return result;
  }

  /** CloudFormation's physical id for a QueuePolicy is a generated name, not a queue URL. */
  // eslint-disable-next-line @typescript-eslint/require-await -- explicit-override-only intentionally has no AWS calls
  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    if (input.knownPhysicalId && isSqsQueueUrl(input.knownPhysicalId)) {
      return { physicalId: input.knownPhysicalId, attributes: {} };
    }

    const queues = input.properties['Queues'];
    if (Array.isArray(queues) && queues.length > 0) {
      const first = queues[0];
      if (typeof first === 'string' && isSqsQueueUrl(first)) {
        return { physicalId: first, attributes: {} };
      }
    }

    // The message is a pasteable command: show ids and values only when plain, to prevent shell
    // injection.
    const knownNote = input.knownPhysicalId
      ? ` Got knownPhysicalId=${isPlainImportValue(input.knownPhysicalId) ? `'${input.knownPhysicalId}'` : VALUE_NOT_SHOWN} (not a queue URL; CloudFormation returns the policy resource NAME for AWS::SQS::QueuePolicy, which is not the operational identifier).`
      : '';
    const queuesNote =
      Array.isArray(queues) && queues.length > 0
        ? ` Properties.Queues[0]${isPlainImportJson(queues[0]) ? `=${JSON.stringify(queues[0])}` : ` ${VALUE_NOT_SHOWN}`} did not resolve to a literal queue URL (intrinsic-valued entries like {Ref: '<Queue>'} are not resolved at import time).`
        : ' Properties.Queues is missing or empty.';
    throw new Error(
      `Cannot determine queue URL for ${refusalTypeShown(input.resourceType)} ${logicalIdShown(input.logicalId)}.${knownNote}${queuesNote} ` +
        `Re-run with --resource ${remedyLogicalId(input.logicalId)}=${commandHole('queueUrl')} ` +
        `(e.g. https://sqs.${isPasteableIdent(input.region) ? input.region : commandHole('region')}.amazonaws.com/'<account>'/'<queue-name>') to point cdkd at the queue this policy is attached to.`
    );
  }
}

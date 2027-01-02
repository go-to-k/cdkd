import { reportCreateRequest } from '../created-resource-sink.js';
import { randomUUID } from 'node:crypto';
import type { CloudControlProvider } from '../cloud-control-provider.js';
import {
  CloudControlClient,
  CreateResourceCommand,
  DeleteResourceCommand,
} from '@aws-sdk/client-cloudcontrol';
import { ProvisioningError } from '../../utils/error-handler.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { displaySafe, safeMsg } from '../../utils/display-safe.js';
import { maskDeep, maskerOrIdentity, type MaskerFn } from '../masked-retry-logger.js';
import { getTopLevelDeployAttributeNames } from '../read-only-properties.js';
import { isWaitAbandonedError } from '../wait-abandoned.js';
import type {
  CreateContext,
  ResourceCreateResult,
  ResourceDeleteResult,
} from '../../types/resource.js';
import {
  stringifyJsonProperties,
  stripNullValues,
  CloudControlOperationFailedError,
  noteNamedEarlier,
  handlerTextOf,
} from './shared.js';
import {
  CANARY_ANSWER_TIMEOUT_MS,
  CANARY_TYPE,
  isMultiLocationCanary,
  keptCanaryText,
  removeOwnFailedCanary,
  type CanaryRemnantOutcome,
} from './canary-remnant.js';
import { isNotFoundMessage } from './poll-failure.js';
import {
  IdScrubLog,
  abandonedRequestTokens,
  inIdLogScope,
  identifierCarriedBy,
  holdsSecretDerivedLeaf,
} from './id-log.js';
import { awaitRefusalEdgeTarget } from '../deferred-refusal-edges.js';
import { cfnIgnoredKeysOf, cfnIgnoredKeysWarning, withoutKeys } from './cfn-ignored-keys.js';
import { createWithoutReadOnly } from './declared-read-only.js';
import { captureRemnantCompanions, sweepRemnantCompanions } from './remnant-companions.js';
import { storedName } from '../stored-name.js';
import { unmeasuredProtectionPath } from '../unmeasured-protection.js';
import { markUnnamedReplayCollides } from '../../deployment/retryable-errors/fresh-principal-provenance.js';
import { markNonRetryable } from '../../deployment/retryable-errors/marks.js';
import {
  isSettlingDeleteRefusal,
  isUnsettledDeleteFailure,
  regionOrUndefined,
  sleepUnlessInterrupted,
} from './handler-settle.js';
import { confirmManagedStackAfterCreate } from './managed-stack-settle.js';
import { recoverFailedCreateIdentifier } from './failed-create-recovery.js';
import {
  declaredCreateKey,
  refuseHeldCreateKey,
  unnamedReplayCollides,
} from './create-held-key.js';
import { resendOnConflict } from './update-conflict-resend.js';
import { withCreateSlot } from './create-slot.js';
import { STACK_SET_TYPE } from './stack-set-instances.js';
import {
  isInterruptedWaitError,
  startInterruptWatch,
  type InterruptWatch,
} from '../interrupt-watch.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { withReadDeadline } from './companion-read-deadline.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { continueAfterDeadline } from '../../deployment/resource-deadline.js';
import { createTokenFor, noteCreateAnswered } from '../../deployment/create-token-scope.js';
import { injectiveKey } from '../../state/record-keys.js';
import { forgetSecretsWrittenThrough } from '../secret-written-versions.js';

/**
 * The identifier may be secret-derived: add it to idLog as soon as an event or error carries it,
 * so later lines and errors are scrubbed.
 */
export async function create(
  this: CloudControlProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  refuseHeldCreateKey(
    logicalId,
    resourceType,
    declaredCreateKey(resourceType, properties),
    'before'
  );
  await awaitRefusalEdgeTarget(logicalId, resourceType, properties);
  forgetSecretsWrittenThrough(resourceType, [properties['SecretId']]);
  const mask = maskerOrIdentity(context?.maskSecrets);
  const idLog = new IdScrubLog(this.logger, mask, holdsSecretDerivedLeaf(properties, mask));
  const send = (): Promise<ResourceCreateResult> =>
    resendOnConflict(
      () =>
        inIdLogScope(idLog, () =>
          this.createInIdLogScope(logicalId, resourceType, properties, idLog, mask)
        ),
      {
        logicalId,
        sleep: (ms) => this.sleep(ms),
        info: (message) => this.logger.info(message),
        create: { resourceType },
      }
    );
  return withCreateSlot(
    logicalId,
    resourceType,
    {
      client: this.cloudControlClient,
      sleep: (ms) => this.sleep(ms),
      info: (message) => this.logger.info(message),
      debug: (message) => this.logger.debug(message),
    },
    () => withCreateSideSteps(this, logicalId, resourceType, properties, send)
  );
}

/** What CloudFormation's create also does, around a create or the resume of an interrupted one. */
export async function withCreateSideSteps(
  provider: CloudControlProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  create: () => Promise<ResourceCreateResult>,
  resumed = false
): Promise<ResourceCreateResult> {
  if (resourceType !== 'AWS::EC2::SecurityGroupEgress') return create();
  const { createSeparateEgressRule } = await import('./sg-default-egress.js');
  return createSeparateEgressRule(provider, logicalId, properties, create, resumed);
}

export async function createInIdLogScope(
  this: CloudControlProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  idLog: IdScrubLog,
  mask: MaskerFn
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating resource ${logicalId} (${resourceType})`);
  const attributeNamesLookup = getTopLevelDeployAttributeNames(resourceType);
  let requestToken: string | undefined;
  let acceptedAt: Date | undefined;

  try {
    // Cloud Control refuses keys CloudFormation ignores on this type, so they are left out of the
    // request; the record keeps them.
    const ignoredKeys = await cfnIgnoredKeysOf(resourceType, [properties]);
    const ignoredWarning = cfnIgnoredKeysWarning(logicalId, resourceType, properties, ignoredKeys);
    if (ignoredWarning !== undefined) idLog.warn(ignoredWarning);
    let ccProperties: Record<string, unknown> = {};
    const { response: createResponse, sent: cleanProperties } = await createWithoutReadOnly({
      logicalId,
      resourceType,
      properties: withoutKeys(stripNullValues(properties) as Record<string, unknown>, ignoredKeys),
      warn: (message) => idLog.warn(message),
      send: (desired) => {
        ccProperties = stringifyJsonProperties(resourceType, desired);
        // Log top-level keys only, never values: they can hold resolved secrets. Mask before
        // stringifying.
        this.logger.debug(
          `DesiredState for ${logicalId}: keys=${JSON.stringify(maskDeep(Object.keys(ccProperties), mask))}`
        );
        const desiredState = JSON.stringify(ccProperties);
        return this.cloudControlClient.send(
          new CreateResourceCommand({
            TypeName: resourceType,
            DesiredState: desiredState,
            ClientToken: createTokenFor(logicalId, injectiveKey(resourceType, desiredState)),
          })
        );
      },
    });
    noteCreateAnswered(logicalId);

    if (!createResponse.ProgressEvent?.RequestToken) {
      throw new ProvisioningError(
        `Failed to create resource ${logicalId}: No request token received`,
        resourceType,
        logicalId
      );
    }

    this.logger.debug(
      `Create request submitted for ${logicalId}, token: ${createResponse.ProgressEvent.RequestToken}`
    );
    requestToken = createResponse.ProgressEvent.RequestToken;
    acceptedAt = createResponse.ProgressEvent.EventTime;
    reportCreateRequest(logicalId, resourceType, {
      requestToken,
      ...(acceptedAt instanceof Date && { acceptedAt: acceptedAt.getTime() }),
    });

    let progressEvent: {
      Identifier?: string | undefined;
      ResourceModel?: string | undefined;
      adopted?: true;
    };
    try {
      progressEvent = await this.waitForOperation(
        createResponse.ProgressEvent.RequestToken,
        logicalId,
        'CREATE',
        resourceType,
        undefined,
        // true: a failed deploy journals this token.
        true
      );
    } catch (waitError) {
      if (
        createResponse.ProgressEvent.Identifier &&
        waitError instanceof CloudControlOperationFailedError
      ) {
        noteNamedEarlier(waitError);
      }
      const adopted = await recoverFailedCreateIdentifier({
        logicalId,
        resourceType,
        properties: cleanProperties,
        error: waitError,
        acceptedAt,
        region: () => regionOrUndefined(this.cloudControlClient),
        warn: (message) => idLog.warn(message),
        info: (message) => this.logger.info(message),
        sleep: (ms) => this.sleep(ms),
      });
      if (adopted === undefined) throw waitError;
      progressEvent = { Identifier: adopted, adopted: true };
    }

    if (!progressEvent.Identifier) {
      throw new ProvisioningError(
        `Failed to create resource ${logicalId}: No physical ID returned`,
        resourceType,
        logicalId
      );
    }

    const physicalId = storedName(resourceType, progressEvent.Identifier);
    idLog.addId(progressEvent.Identifier);
    idLog.addId(physicalId);
    refuseHeldCreateKey(logicalId, resourceType, physicalId, 'success');

    // A handler's SUCCESS can hide a failed service-managed stack; the FAILED thrown here makes
    // the catch below remove the resource.
    await confirmManagedStackAfterCreate({
      logicalId,
      resourceType,
      physicalId,
      region: () => regionOrUndefined(this.cloudControlClient),
      warn: (message) => idLog.warn(message),
      debug: (message) => this.logger.debug(message),
      sleep: (ms) => this.sleep(ms),
    });
    this.logger.debug(`Created resource ${logicalId}, physical ID: ${physicalId}`);

    const result: ResourceCreateResult = {
      physicalId,
      ...(progressEvent.adopted !== true && { sentTopLevelKeys: Object.keys(ccProperties) }),
    };

    if (progressEvent.ResourceModel) {
      result.attributes = withStoredName(
        this.parseResourceModel(progressEvent.ResourceModel),
        progressEvent.Identifier,
        physicalId
      );
    }

    // Must run before the per-type enrichment, whose `if (!enriched[...])` gating depends on it.
    result.attributes = await this.mergeSparseModelReadback(
      resourceType,
      physicalId,
      result.attributes || {}
    );

    // Only model keys are narrowed, so capture them before enrichment adds computed attributes.
    const modelKeys = Object.keys(result.attributes);

    result.attributes = await this.enrichResourceAttributes(
      resourceType,
      physicalId,
      result.attributes
    );

    // Must precede the narrowing below, which can mask the ARN this reads from the model.
    await this.reconcileCopiedNestedTagsAfterCcCreate(
      logicalId,
      resourceType,
      physicalId,
      result.attributes,
      properties,
      mask
    );

    result.attributes = await this.maskDeployedNonAttributeKeys(
      result.attributes,
      modelKeys,
      resourceType,
      physicalId,
      attributeNamesLookup,
      properties,
      mask
    );

    return result;
  } catch (error) {
    // Register the id before the remnant cleanup, whose log lines name it.
    idLog.addId(identifierCarriedBy(error));
    await this.cleanupFailedCreateRemnant(
      error,
      resourceType,
      logicalId,
      mask,
      properties,
      requestToken,
      acceptedAt
    );
    this.handleError(error, 'CREATE', resourceType, logicalId);
  }
}

/** The event's model can echo the declared case, which `Fn::GetAtt` of the name would return. */
function withStoredName(
  model: Record<string, unknown>,
  reported: string,
  stored: string
): Record<string, unknown> {
  if (reported === stored) return model;
  return Object.fromEntries(
    Object.entries(model).map(([key, value]) => [key, value === reported ? stored : value])
  );
}

/**
 * On AlreadyExists the identifier names a pre-existing resource: never delete it. Only a confirmed
 * delete permits a companion sweep.
 */
export async function cleanupFailedCreateRemnant(
  this: CloudControlProvider,
  error: unknown,
  resourceType: string,
  logicalId: string,
  mask: MaskerFn,
  properties?: Record<string, unknown>,
  requestToken?: string,
  acceptedAt?: Date
): Promise<void> {
  if (!(error instanceof CloudControlOperationFailedError)) return;
  if (error.ccOperation !== 'CREATE') return;
  if (error.ccErrorCode === 'AlreadyExists') return;
  // ResourceConflict: another operation is in flight and the resource may not be ours, so do not
  // delete it.
  if (error.ccErrorCode === 'ResourceConflict') return;
  if (error.physicalId) refuseHeldCreateKey(logicalId, resourceType, error.physicalId, 'failure');

  const attachLookup = async (failure: Error, warn = false): Promise<void> => {
    const suffix = requestToken
      ? ` Inspect the failed CREATE with:\n  ${await this.buildResumeCommand(requestToken)}`
      : ' Inspect the failed Cloud Control CREATE in AWS.';
    const log = this.logger;
    if (log instanceof IdScrubLog) {
      log.deferCreateLookup(failure, suffix, warn);
    } else {
      failure.message += mask(suffix);
      if (warn) log.warn(mask(failure.message));
    }
  };
  const stopRetry = (detail: string): Promise<void> => {
    markNonRetryable(error);
    error.message += ` ${detail}`;
    return attachLookup(error);
  };
  if (isMultiLocationCanary(resourceType, properties)) {
    const outcome = await removeFailedCanary.call(this, error, logicalId, properties, acceptedAt);
    if (outcome?.outcome === 'removed') return;
    const detail = keptCanaryText(error.physicalId, outcome);
    if (outcome?.outcome === 'unconfirmed' && outcome.deleteToken !== undefined) {
      // The only handle on the delete: keep the command whole and last.
      const command = await this.buildResumeCommand(outcome.deleteToken);
      const line = `${detail} Check that delete with:\n  ${command}`;
      const log = this.logger;
      if (log instanceof IdScrubLog) log.warnKeepingResume(line, [outcome.deleteToken]);
      else log.warn(line);
      return stopRetry(detail);
    }
    this.logger.warn(detail);
    return stopRetry(detail);
  }
  if (!error.physicalId) {
    // InvalidRequest is refused before anything is made, so a replay of it cannot collide.
    if (
      error.ccErrorCode !== 'InvalidRequest' &&
      properties &&
      unnamedReplayCollides(resourceType, properties)
    ) {
      markUnnamedReplayCollides(error);
    }
    return;
  }
  const unconfirmed =
    'cdkd could not confirm removal of the failed CREATE remnant. ' +
    'Verify ownership and reconcile it in AWS before retrying.';

  const protection = unmeasuredProtectionPath(resourceType, properties);
  if (protection) {
    // An identifier on FAILED is not proof of ownership: do not hand it to rollback or retry into
    // a second resource.
    const message =
      safeMsg`Cloud Control CREATE of ${logicalId} (${resourceType}) failed. ${protection} may protect a resource left in AWS. ` +
      'cdkd did not delete it. Verify ownership and reconcile it in AWS before retrying.';
    const refusal = markNonRetryable(
      new ProvisioningError(message, resourceType, logicalId, undefined, error)
    );
    await attachLookup(refusal, true);
    throw refusal;
  }
  this.logger.info(
    `CREATE of ${logicalId} failed after materializing ${error.physicalId}; deleting the remnant so a retry can re-create it`
  );
  // Companions must be read before the delete erases what identifies them.
  const companionDeps = {
    cloudControl: this.cloudControlClient,
    lambda: () => getAwsClients().lambda,
  };
  const companions = await captureRemnantCompanions(
    resourceType,
    error.physicalId,
    logicalId,
    companionDeps,
    this.logger
  );
  try {
    // The cleanup must finish past the per-resource deadline, or the remnant is left behind.
    const remnantId = error.physicalId;
    const cleanupResult = await continueAfterDeadline(() =>
      deleteRemnantOnceSettled.call(
        this,
        logicalId,
        remnantId,
        resourceType,
        mask,
        resourceType === STACK_SET_TYPE ? properties : undefined
      )
    );
    if (cleanupResult?.outcome === 'skipped') {
      this.logger.warn(
        `Skipped deleting the remnant ${error.physicalId} left by the failed CREATE of ${logicalId} ` +
          `(a retry may fail with AlreadyExists until it is removed manually): ${displaySafe(cleanupResult.reason)}`
      );
      return stopRetry(unconfirmed);
    }
    this.logger.debug(`Removed failed-create remnant ${error.physicalId} for ${logicalId}`);
    if (companions !== undefined) {
      await continueAfterDeadline(() =>
        sweepRemnantCompanions(companions, remnantId, companionDeps, this.logger)
      );
    }
  } catch (cleanupError) {
    // Keep the raw message: isNotFoundMessage below matches AWS prose, which a reduced form would
    // hide.
    const message = describeAwsFailure(cleanupError).detail;
    // Must precede isNotFoundMessage: an abandoned wait's message can contain ENOTFOUND, which
    // matches /not\s*found/i.
    if (isWaitAbandonedError(cleanupError)) {
      // cdkd text goes before the message, which ends with a pasteable command that must stay last
      // on the line.
      const line =
        `Could not confirm whether the remnant ${error.physicalId} left by the failed CREATE of ${logicalId} was removed ` +
        `(a retry may fail with AlreadyExists until it is removed manually): ${displaySafe(message)}`;
      // Keep the trailing resume command whole: it is the only handle on the remnant delete, so a
      // short id needle must not cut it.
      const log = this.logger;
      if (log instanceof IdScrubLog) {
        log.warnKeepingResume(line, abandonedRequestTokens(cleanupError));
      } else {
        log.warn(line);
      }
      return stopRetry(unconfirmed);
    }
    // A text match may name a missing dependency; only CodeDeploy's refusal for this very group
    // permits a retry. Never sweep on a message.
    if (isNotFoundMessage(message)) {
      if (
        resourceType === 'AWS::CodeDeploy::DeploymentGroup' &&
        cleanupError instanceof CloudControlOperationFailedError &&
        cleanupError.ccOperation === 'DELETE'
      ) {
        const group = error.physicalId.split('|').at(-1);
        if (
          group &&
          message.startsWith(
            `DELETE failed for ${logicalId}: No Deployment Group found for name: ${group} (Service: CodeDeploy,`
          )
        ) {
          this.logger.info(
            safeMsg`CodeDeploy reported no deployment group named ${group} for ${logicalId}.`
          );
          return;
        }
      }
      this.logger.info(
        safeMsg`The delete of the remnant ${error.physicalId} left by the failed CREATE of ${logicalId} reported a missing resource. Removal is unconfirmed.`
      );
      return stopRetry(unconfirmed);
    }
    this.logger.warn(
      `Failed to delete the remnant ${error.physicalId} left by the failed CREATE of ${logicalId} ` +
        `(a retry may fail with AlreadyExists until it is removed manually): ${displaySafe(message)}`
    );
    return stopRetry(unconfirmed);
  }
}

async function removeFailedCanary(
  this: CloudControlProvider,
  error: CloudControlOperationFailedError,
  logicalId: string,
  properties: Record<string, unknown> | undefined,
  acceptedAt: Date | undefined
): Promise<CanaryRemnantOutcome | undefined> {
  const name = error.physicalId;
  if (!name) return undefined;
  // Kept until Cloud Control answers: a delete that got no answer may be running, and the same token
  // joins it. After an answer the same token would only return that request's end again.
  let clientToken: string | undefined;
  const outcome = await continueAfterDeadline(() =>
    removeOwnFailedCanary({
      name,
      handlerText: handlerTextOf(error),
      acceptedAt,
      properties,
      region: () => regionOrUndefined(this.cloudControlClient),
      deleteThroughCloudControl: async (region, watch) => {
        clientToken ??= randomUUID();
        const requestToken = await sendCanaryDelete(name, region, clientToken);
        clientToken = undefined;
        await waitForCanaryDelete.call(this, requestToken, name, logicalId, watch);
      },
      sleep: (ms) => this.sleep(ms),
      retryDelaysMs: REMNANT_DELETE_RETRY_DELAYS_MS,
      onProven: () =>
        this.logger.info(
          safeMsg`CREATE of ${logicalId} failed after materializing ${name}, which shows this request's ` +
            'own failure; deleting it and its replicas so a retry can re-create it'
        ),
      info: (message) => this.logger.info(message),
      warn: (message) => this.logger.warn(message),
    })
  ).catch((unexpected: unknown) => {
    // The create's own failure must reach the user, whatever goes wrong here.
    this.logger.debug(
      safeMsg`Could not check the failed canary ${name}: ${describeAwsFailure(unexpected).summary}`
    );
    return undefined;
  });
  if (outcome?.outcome === 'removed') {
    this.logger.debug(
      safeMsg`Removed failed-create remnant ${name} for ${logicalId} in every Region`
    );
  }
  return outcome;
}

/** The delete goes by name, so the SDK must not send it again without a new read of the canary. */
async function sendCanaryDelete(
  name: string,
  region: string,
  clientToken: string
): Promise<string> {
  const client = new CloudControlClient({ ...ambientClientDefaults(), region, maxAttempts: 1 });
  const command = new DeleteResourceCommand({
    TypeName: CANARY_TYPE,
    Identifier: name,
    ClientToken: clientToken,
  });
  try {
    const { ProgressEvent } = await withReadDeadline(
      (abortSignal) => client.send(command, { abortSignal }),
      CANARY_ANSWER_TIMEOUT_MS,
      'the delete request'
    );
    if (!ProgressEvent?.RequestToken) throw new Error('the delete returned no request token');
    return ProgressEvent.RequestToken;
  } finally {
    client.destroy();
  }
}

async function waitForCanaryDelete(
  this: CloudControlProvider,
  token: string,
  name: string,
  logicalId: string,
  watch: InterruptWatch
): Promise<void> {
  try {
    await this.waitForOperation(token, logicalId, 'DELETE', CANARY_TYPE, undefined, false, watch);
  } catch (error) {
    if (!isInterruptedWaitError(error)) throw error;
    throw await this.abandonWait(
      token,
      logicalId,
      'DELETE',
      CANARY_TYPE,
      name,
      'the wait was interrupted',
      undefined
    );
  }
}

/**
 * A handler can report FAILED while the resource is still being created, and the service refuses
 * deletes until it settles.
 */
export const REMNANT_DELETE_RETRY_DELAYS_MS: readonly number[] = [5_000, 10_000, 15_000, 30_000];

async function deleteRemnantOnceSettled(
  this: CloudControlProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  mask: MaskerFn,
  properties: Record<string, unknown> | undefined
): Promise<void | ResourceDeleteResult> {
  const watch = startInterruptWatch(`The remnant delete of ${logicalId}`);
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.delete(logicalId, physicalId, resourceType, properties, {
          maskSecrets: mask,
          remnantOfFailedCreate: true,
        });
      } catch (deleteError) {
        const delay = REMNANT_DELETE_RETRY_DELAYS_MS[attempt];
        if (
          delay === undefined ||
          !isSettlingDeleteRefusal(deleteError) ||
          // delete() already re-sent this for its whole window; retrying here would nest that
          // window inside this schedule.
          isUnsettledDeleteFailure(deleteError) ||
          isNotFoundMessage(describeAwsFailure(deleteError).detail)
        ) {
          throw deleteError;
        }
        this.logger.info(
          safeMsg`The remnant ${physicalId} left by the failed CREATE of ${logicalId} refused its delete ` +
            safeMsg`(it may still be settling from its create); retrying in ${delay / 1000}s ` +
            safeMsg`(${attempt + 1}/${REMNANT_DELETE_RETRY_DELAYS_MS.length}): ${describeAwsFailure(deleteError).detail}`
        );
        if (!(await sleepUnlessInterrupted((ms) => this.sleep(ms), delay, watch))) {
          throw deleteError;
        }
      }
    }
  } finally {
    watch.dispose();
  }
}

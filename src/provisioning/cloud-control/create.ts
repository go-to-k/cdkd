import type { CloudControlProvider } from '../cloud-control-provider.js';
import { CreateResourceCommand } from '@aws-sdk/client-cloudcontrol';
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
} from './shared.js';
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
import { withCreateSlot } from './create-slot.js';
import { STACK_SET_TYPE } from './stack-set-instances.js';
import { startInterruptWatch } from '../interrupt-watch.js';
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
    inIdLogScope(idLog, () =>
      this.createInIdLogScope(logicalId, resourceType, properties, idLog, mask)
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
      const adopted = await recoverFailedCreateIdentifier({
        logicalId,
        resourceType,
        properties: cleanProperties,
        error: waitError,
        acceptedAt: createResponse.ProgressEvent.EventTime,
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

    idLog.addId(progressEvent.Identifier);
    refuseHeldCreateKey(logicalId, resourceType, progressEvent.Identifier, 'success');

    // A handler's SUCCESS can hide a failed service-managed stack; the FAILED thrown here makes
    // the catch below remove the resource.
    await confirmManagedStackAfterCreate({
      logicalId,
      resourceType,
      physicalId: progressEvent.Identifier,
      region: () => regionOrUndefined(this.cloudControlClient),
      warn: (message) => idLog.warn(message),
      debug: (message) => this.logger.debug(message),
      sleep: (ms) => this.sleep(ms),
    });
    this.logger.debug(`Created resource ${logicalId}, physical ID: ${progressEvent.Identifier}`);

    const result: ResourceCreateResult = {
      physicalId: progressEvent.Identifier,
      ...(progressEvent.adopted !== true && { sentTopLevelKeys: Object.keys(ccProperties) }),
    };

    if (progressEvent.ResourceModel) {
      result.attributes = this.parseResourceModel(progressEvent.ResourceModel);
    }

    // Must run before the per-type enrichment, whose `if (!enriched[...])` gating depends on it.
    result.attributes = await this.mergeSparseModelReadback(
      resourceType,
      progressEvent.Identifier,
      result.attributes || {}
    );

    // Only model keys are narrowed, so capture them before enrichment adds computed attributes.
    const modelKeys = Object.keys(result.attributes);

    result.attributes = await this.enrichResourceAttributes(
      resourceType,
      progressEvent.Identifier,
      result.attributes
    );

    // Must precede the narrowing below, which can mask the ARN this reads from the model.
    await this.reconcileCopiedNestedTagsAfterCcCreate(
      logicalId,
      resourceType,
      progressEvent.Identifier,
      result.attributes,
      properties,
      mask
    );

    result.attributes = await this.maskDeployedNonAttributeKeys(
      result.attributes,
      modelKeys,
      resourceType,
      progressEvent.Identifier,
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
      requestToken
    );
    this.handleError(error, 'CREATE', resourceType, logicalId);
  }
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
  requestToken?: string
): Promise<void> {
  if (!(error instanceof CloudControlOperationFailedError)) return;
  if (error.ccOperation !== 'CREATE') return;
  if (error.ccErrorCode === 'AlreadyExists') return;
  // ResourceConflict: another operation is in flight and the resource may not be ours, so do not
  // delete it.
  if (error.ccErrorCode === 'ResourceConflict') return;
  // A multi-location canary's id is its reusable name, so it may name another holder: do not
  // delete, sweep or retry it.
  const replicas = properties?.['Replicas'];
  const multiLocation =
    resourceType === 'AWS::Synthetics::Canary' &&
    replicas != null &&
    !(Array.isArray(replicas) && replicas.length === 0);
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
  if (multiLocation) {
    const reported = error.physicalId ? safeMsg` (reported name: ${error.physicalId})` : '';
    const detail =
      `A multi-location canary${reported} may remain in AWS. cdkd cannot verify ownership by name, ` +
      'so it did not delete or retry. Before retrying, compare the canary ID and execution role ' +
      'with the CreateCanary event in CloudTrail and check each replica region. ' +
      'Remove only resources you verify belong to this request.';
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

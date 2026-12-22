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
import { captureRemnantCompanions, sweepRemnantCompanions } from './remnant-companions.js';
import { unmeasuredProtectionPath } from '../unmeasured-protection.js';
import { markNonRetryable } from '../../deployment/retryable-errors/marks.js';
import {
  isSettlingDeleteRefusal,
  isUnsettledDeleteFailure,
  regionOrUndefined,
  sleepUnlessInterrupted,
} from './handler-settle.js';
import { confirmManagedStackAfterCreate } from './managed-stack-settle.js';
import { recoverFailedCreateIdentifier } from './failed-create-recovery.js';
import { declaredCreateKey, refuseHeldCreateKey } from './create-held-key.js';
import { startInterruptWatch } from '../interrupt-watch.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { continueAfterDeadline } from '../../deployment/resource-deadline.js';

/**
 * Create a resource using Cloud Control API.
 *
 * Runs under an {@link IdScrubLog} (go-to-k/cdkd#3869): the identifier is
 * not known until Cloud Control names it, so it is added once a progress
 * event or a thrown error carries it, and from then on every line, and the
 * error leaving this method, is scrubbed of it when the desired bag holds a
 * secret-derived value.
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
  // go-to-k/cdkd#6962: a create AWS refuses until a --no-wait target is ready.
  await awaitRefusalEdgeTarget(logicalId, resourceType, properties);
  const mask = maskerOrIdentity(context?.maskSecrets);
  const idLog = new IdScrubLog(this.logger, mask, holdsSecretDerivedLeaf(properties, mask));
  return inIdLogScope(idLog, () =>
    this.createInIdLogScope(logicalId, resourceType, properties, idLog, mask)
  );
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
  // Started NOW, resolved at the end: the schema lookup the narrowing needs
  // (issue #2925) runs alongside the create rather than after it. Never
  // rejects, so an early return or a throw below leaves nothing unhandled.
  const attributeNamesLookup = getTopLevelDeployAttributeNames(resourceType);
  let requestToken: string | undefined;

  try {
    // Start resource creation
    // go-to-k/cdkd#7594: a key CloudFormation ignores on this type, which
    // Cloud Control refuses, is left out (see the helper); the record keeps it.
    const ignoredKeys = await cfnIgnoredKeysOf(resourceType, [properties]);
    const ignoredWarning = cfnIgnoredKeysWarning(logicalId, resourceType, properties, ignoredKeys);
    if (ignoredWarning !== undefined) idLog.warn(ignoredWarning);
    const cleanProperties = withoutKeys(
      stripNullValues(properties) as Record<string, unknown>,
      ignoredKeys
    );
    const ccProperties = stringifyJsonProperties(resourceType, cleanProperties);
    const desiredState = JSON.stringify(ccProperties);
    // Log the top-level property KEYS only, never the values (GHSA fix, sibling
    // of the update-path patch-log masking): a CC-routed resource with no SDK
    // provider may carry a resolved `{{resolve:secretsmanager:...}}` value in
    // `ccProperties`, and the values are never needed to debug a CREATE. A key
    // cannot hold a resolved dynamic reference (CloudFormation resolves one only
    // in a value), but each still goes through the caller's masker BEFORE the
    // stringify, so the line stays masked if it ever renders more (#5894). The
    // full document still goes to AWS below.
    this.logger.debug(
      `DesiredState for ${logicalId}: keys=${JSON.stringify(maskDeep(Object.keys(ccProperties), mask))}`
    );
    const createResponse = await this.cloudControlClient.send(
      new CreateResourceCommand({
        TypeName: resourceType,
        DesiredState: desiredState,
      })
    );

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

    // Wait for creation to complete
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
        // go-to-k/cdkd#8728: a failed deploy journals this token.
        true
      );
    } catch (waitError) {
      // go-to-k/cdkd#8179: a handler that failed after the service call
      // succeeded, naming no identifier; this request's resource is adopted,
      // anything else is named and the failure surfaces.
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

    // go-to-k/cdkd#8173: the handler's SUCCESS is not CloudFormation's
    // verdict when the service's own stack behind the resource failed.
    // Throws a FAILED create carrying the identifier, so the catch below
    // removes the resource as CloudFormation's rollback does.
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

    // Parse resource properties to extract attributes
    const result: ResourceCreateResult = {
      physicalId: progressEvent.Identifier,
      // go-to-k/cdkd#8171: what the DesiredState carried; unknown on an adopted failure.
      ...(progressEvent.adopted !== true && { sentTopLevelKeys: Object.keys(ccProperties) }),
    };

    if (progressEvent.ResourceModel) {
      result.attributes = this.parseResourceModel(progressEvent.ResourceModel);
    }

    // Generic sparse-model read-back (issue #1105) — BEFORE the per-type
    // enrichment switch so its `if (!enriched['X'])` gating composes.
    result.attributes = await this.mergeSparseModelReadback(
      resourceType,
      progressEvent.Identifier,
      result.attributes || {}
    );

    // Every key so far came from the Cloud Control model (the event's, or
    // the read-back that wins over it); the enrichment below adds computed
    // attributes. Only the MODEL keys are narrowed (issue #2925).
    const modelKeys = Object.keys(result.attributes);

    // Enrich attributes with computed values for specific resource types
    result.attributes = await this.enrichResourceAttributes(
      resourceType,
      progressEvent.Identifier,
      result.attributes
    );

    // go-to-k/cdkd#7969: AWS copied a nested ManagedVpcResource.Tags onto
    // the new resource; CloudFormation's never holds it. Reads the ARN from
    // the model before the narrowing below can mask it.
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
    // Before the remnant cleanup, whose lines name it: a FAILED event, a
    // cancellation or an abandoned wait can carry the identifier the
    // handler materialized, and the status text can quote it.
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
 * Best-effort deletion of the physical resource a FAILED async CREATE left
 * behind.
 *
 * Some Cloud Control create handlers materialize the resource first and
 * stabilize it afterwards (e.g. `AWS::Synthetics::Canary` creates the canary
 * entity, then builds its backing Lambda). When stabilization fails — most
 * commonly the just-created-IAM-role propagation race cdkd's fast path is
 * prone to — the FAILED progress event carries the materialized resource's
 * `Identifier`, but the half-created remnant keeps occupying the name. The
 * deploy engine's outer `withRetry` then re-invokes `create()` (the
 * stabilization message matches the transient-error patterns) and every
 * retry fails with `AlreadyExists` instead of recovering, and the remnant is
 * ALSO invisible to rollback (the create never returned, so it is not in
 * state) — an orphan CloudFormation would have deleted on rollback.
 *
 * When cleanup succeeds the next retry starts with a free name.
 * A canary's code layer can survive even that delete, so it is read first
 * and removed afterwards (`remnant-companions.ts`, #7997).
 *
 * Safety: never fires when the handler reported `ErrorCode: AlreadyExists`
 * — there the identifier names a resource that pre-dates this create (our
 * CreateCanary repro's SECOND attempt reported exactly that shape), and
 * deleting it would destroy a user's pre-existing resource. Handlers may
 * also stuff a speculative identifier into a FAILED event without having
 * materialized anything (observed on `AWS::CodeDeploy::DeploymentGroup`);
 * the delete then no-ops via the NotFound-idempotent path (structured
 * `ErrorCode: NotFound` or `ResourceNotFoundException`), and a
 * service-worded not-found the delete path cannot recognize (CodeDeploy's
 * "No Deployment Group found for name: ...") is downgraded here to an
 * informational message (#1252). CodeDeploy's exact group miss permits
 * a retry. Only a confirmed delete permits a companion sweep. If cleanup is
 * uncertain, keep the original error and its recovery handle together in
 * the deployment event, without granting rollback a deletion right (#8375).
 */
export async function cleanupFailedCreateRemnant(
  this: CloudControlProvider,
  error: unknown,
  resourceType: string,
  logicalId: string,
  // The create's masker, forwarded to the remnant's delete (go-to-k/cdkd#2007).
  mask: MaskerFn,
  properties?: Record<string, unknown>,
  requestToken?: string
): Promise<void> {
  if (!(error instanceof CloudControlOperationFailedError)) return;
  if (error.ccOperation !== 'CREATE') return;
  if (error.ccErrorCode === 'AlreadyExists') return;
  // ResourceConflict means the identifier is undergoing ANOTHER in-flight
  // operation — the identifier may name a resource this request did not
  // materialize, so deleting it is not ours to do either.
  if (error.ccErrorCode === 'ResourceConflict') return;
  // A multi-location canary can be left in ERROR with a replica that the
  // handler cannot remove (#8375). Its Identifier is the reusable Name.
  // Reading an Id by that name now would identify only the current holder,
  // even if its role and replica settings match. Do not send the first
  // delete, sweep its Lambda resources, or retry over an unresolved name.
  const replicas = properties?.['Replicas'];
  const multiLocation =
    resourceType === 'AWS::Synthetics::Canary' &&
    replicas != null &&
    !(Array.isArray(replicas) && replicas.length === 0);
  if (error.physicalId) refuseHeldCreateKey(logicalId, resourceType, error.physicalId, 'failure');

  // Keep the handler's typed failure. Neither the diagnostic nor the
  // original physicalId marks a resource as created before failure.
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
  if (!error.physicalId) return;
  const unconfirmed =
    'cdkd could not confirm removal of the failed CREATE remnant. ' +
    'Verify ownership and reconcile it in AWS before retrying.';

  // This compensating delete has no state record or delete bag.
  const protection = unmeasuredProtectionPath(resourceType, properties);
  if (protection) {
    // An identifier on FAILED is not proof of ownership. Do not hand it
    // to rollback as a deletable orphan or retry into a second resource.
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
  // What the service created for the remnant is identified before the
  // delete erases it, and removed only once the remnant is gone (#7997).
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
    // Reuse the provider's own delete: it polls the async operation to
    // completion and already treats NotFound as idempotent success.
    // go-to-k/cdkd#8837: a cleanup that must finish. Stopping it at the
    // per-resource deadline would leave the remnant behind.
    const remnantId = error.physicalId;
    const cleanupResult = await continueAfterDeadline(() =>
      deleteRemnantOnceSettled.call(this, logicalId, remnantId, resourceType, mask)
    );
    // A skip is unconfirmed even if the provider returned normally. Do
    // not report success, replay the create or sweep its companions.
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
    // Deliberately the RAW message, and deliberately NOT the guarded
    // `describePollFailure(...).display` that `disableCcProtection`'s twin
    // catch takes. Two points, both measured after a round-10 review
    // proposed converting this site as well:
    //
    //  - `describeAwsFailure(...).detail` is NOT that reduction: it is the
    //    `Error`'s message verbatim, and `String(value)` without the throw
    //    for anything else (go-to-k/cdkd#3361). Its non-`Error` arm is
    //    UNREACHABLE here today: `delete()` wraps everything inside its
    //    `handleError` try into a `ProvisioningError`, and of its four
    //    awaits outside that try, three (`asgProvider.delete`,
    //    `disableInstanceApiTermination`, `disableCcProtection`) are gated on
    //    `context?.removeProtection === true`, which this call never passes
    //    (its context carries only the create's masker, go-to-k/cdkd#2007),
    //    while the fourth, `ec2ClientInCcRegion` (issue #3455), throws only
    //    a cdkd-authored `ProvisioningError`. It is still the guarded form,
    //    as defence in depth: give this call a `removeProtection` context
    //    and a null-prototype rejection would otherwise make a bare
    //    `String()` throw out of this catch and replace the create failure.
    //  - reducing the text here would be a NO-OP today and a decision-changer
    //    the moment the wrapper stops being cdkd-authored. Measured: applying
    //    the conversion leaves the whole provisioning suite green, because
    //    every error leaving `this.delete()` is a cdkd-authored
    //    `ProvisioningError` carrying no `$fault` and no numeric
    //    `httpStatusCode`, so `describePollFailure` hands back the raw
    //    message anyway. The risk is real but LATENT: `message` feeds
    //    `isNotFoundMessage` below, which matches service PROSE
    //    ("No Deployment Group found for name: ..."), so on any future path
    //    where an AWS-authored error reaches this catch the reduction would
    //    silently stop that classifier recognising the shapes it exists for.
    //    An earlier revision of this comment stated that as a live risk,
    //    which review measured false.
    const message = describeAwsFailure(cleanupError).detail;
    // Ahead of `isNotFoundMessage`, and NOT a duplicate of the four
    // already-deleted guards elsewhere — this one matches with a
    // case-INSENSITIVE regex, so it has a failure mode they do not. Since
    // issue go-to-k/cdkd#3236 the cleanup delete can abandon its own wait,
    // and that message interpolates the transport cause: a
    // `getaddrinfo ENOTFOUND cloudcontrolapi...` contains `NOTFOUND`, which
    // `/not\s*found/i` matches. Suppressing that warning would lose
    // the recovery command for the pending DELETE.
    if (isWaitAbandonedError(cleanupError)) {
      // The clause goes BEFORE the interpolated message, not after it: that
      // message ends with the abandonment's pasteable `aws cloudcontrol` line
      // and `displaySafe`'s default mode flattens its newline to a space, so
      // appending cdkd prose puts text after a command on one line — the rule
      // `buildResumeCommand` establishes, one level out.
      const line =
        `Could not confirm whether the remnant ${error.physicalId} left by the failed CREATE of ${logicalId} was removed ` +
        `(a retry may fail with AlreadyExists until it is removed manually): ${displaySafe(message)}`;
      // The resume command at its end is the remnant delete's only handle:
      // kept whole, not cut by a short id needle (go-to-k/cdkd#3869).
      const log = this.logger;
      if (log instanceof IdScrubLog) {
        log.warnKeepingResume(line, abandonedRequestTokens(cleanupError));
      } else {
        log.warn(line);
      }
      return stopRetry(unconfirmed);
    }
    // delete() absorbs structured NotFound. An arbitrary text match can
    // name a missing dependency. Only CodeDeploy's measured refusal for
    // this very group (#1252) permits the original IAM propagation retry.
    // A service message never authorizes a companion sweep.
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
    // `displaySafe` for the same reason its siblings in this function carry
    // it: the message is an AWS failure, not cdkd-authored text, and
    // `ConsoleLogger.formatMessage` sanitizes EXTRA ARGS only. All THREE warn
    // arms in this function take the same treatment — sanitize the
    // interpolated value, and put cdkd's own clause before it rather than
    // after. An earlier revision did two of the three and miscounted them.
    //
    // Only THIS arm's call is load-bearing, and the asymmetry is measured
    // rather than assumed: deleting `displaySafe` from the ABANDONED arm or
    // the SKIPPED arm leaves the whole suite green, because the first
    // receives text `abandonWait` has already sanitized and the second
    // receives a provider-authored skip reason. This arm is the only one
    // interpolating a raw caught message, and it is the one the fence in
    // `cloud-control-wait-abandoned.test.ts` pins. The other two stay: what
    // arrives sanitized today is an upstream property, not one this function
    // controls.
    this.logger.warn(
      `Failed to delete the remnant ${error.physicalId} left by the failed CREATE of ${logicalId} ` +
        `(a retry may fail with AlreadyExists until it is removed manually): ${displaySafe(message)}`
    );
    return stopRetry(unconfirmed);
  }
}

/**
 * How long the remnant delete waits before each re-send after the handler
 * refused it (go-to-k/cdkd#8063): 60 s in all.
 *
 * A create handler can report FAILED while the resource it materialized is
 * still in its OWN create (`AWS::VpcLattice::TargetGroup` read
 * `CREATE_IN_PROGRESS` 15 s after it was created, measured), and the
 * service refuses a delete until it leaves that state ("Invalid resource
 * status for this operation ... status: CREATE_IN_PROGRESS"). Sent once, the
 * delete left the remnant in AWS and out of state, so the rollback could not
 * delete what it sits in (its VPC: `DependencyViolation`).
 *
 * Every service spells that refusal its own way, so the re-send is keyed on
 * WHO refused (the handler's verdict on this delete), not on the wording: a
 * refusal that does not clear only costs this bounded wait before the same
 * warning as before. How long a remnant stays in its own create is NOT
 * measured beyond that 15 s, so the 60 s is a bound on the cost, not a
 * proof that every remnant settles inside it. An exhausted schedule
 * stops the outer create retry as well.
 */
export const REMNANT_DELETE_RETRY_DELAYS_MS: readonly number[] = [5_000, 10_000, 15_000, 30_000];

/**
 * Delete a failed create's remnant, re-sending the delete on the
 * {@link REMNANT_DELETE_RETRY_DELAYS_MS} schedule while the handler refuses
 * it with a code that can mean "not settled yet" ({@link isSettlingDeleteRefusal},
 * go-to-k/cdkd#8063). A not-found message or Ctrl-C ends the waits.
 * The last refusal is thrown. Only a structured not-found confirms
 * that the remnant is gone.
 */
async function deleteRemnantOnceSettled(
  this: CloudControlProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  mask: MaskerFn
): Promise<void | ResourceDeleteResult> {
  const watch = startInterruptWatch(`The remnant delete of ${logicalId}`);
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.delete(logicalId, physicalId, resourceType, undefined, {
          maskSecrets: mask,
          remnantOfFailedCreate: true,
        });
      } catch (deleteError) {
        const delay = REMNANT_DELETE_RETRY_DELAYS_MS[attempt];
        if (
          delay === undefined ||
          !isSettlingDeleteRefusal(deleteError) ||
          // `delete()` already re-sent it for its whole window: one more round
          // here would nest that window inside this schedule.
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
        // A Ctrl-C ends the waits: the last refusal takes the caller's warning.
        if (!(await sleepUnlessInterrupted((ms) => this.sleep(ms), delay, watch))) {
          throw deleteError;
        }
      }
    }
  } finally {
    watch.dispose();
  }
}

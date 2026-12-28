import { maskHandlerText } from '../../../deployment/resource-secrets-scope.js';
import type { CustomResourceProvider } from '../custom-resource-provider.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { GetFunctionCommand } from '@aws-sdk/client-lambda';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { markNotGone } from '../../not-gone.js';
import type { DeleteContext } from '../../region-check.js';
import { stateOrphanRecordRemedy, recordNamesAnother } from '../../state-orphan-remedy.js';
import type { ResourceDeleteResult } from '../../../types/resource.js';
import type { MaskerFn } from '../../masked-retry-logger.js';
import { getCurrentResourceSecrets } from '../../../deployment/resource-secrets-scope.js';
import {
  carriesResolvedSecret,
  findResolvedSecretPaths,
} from '../../custom-resource-secure-references.js';
import { dynamicReferenceTokens, SECRET_MASK } from '../../../deployment/secret-redaction.js';
import { holdsMaskLeaf } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import { applyNoEchoDeleteValues } from '../../../deployment/noecho-delete-reresolution.js';
import {
  deletePathMasker,
  CR_NO_PROPERTIES_SKIP_REASON,
  CR_NO_SERVICE_TOKEN_SKIP_REASON,
  CR_MASKED_SERVICE_TOKEN_SKIP_REASON,
  CR_NOECHO_PROPERTIES_SKIP_REASON,
  CR_MASKED_PROPERTIES_SKIP_REASON,
  NOECHO_RERESOLUTION_BOUND,
  noEchoPropertiesRemedy,
  CR_REFERENCE_SERVICE_TOKEN_SKIP_REASON,
  CR_DELETE_INVOKE_FAILED_SKIP_REASON,
  CR_DELETE_HANDLER_FAILED_SKIP_REASON,
  CR_BACKING_LAMBDA_GONE_SKIP_REASON,
  DEPLOY_SKIP_CAVEAT,
  handlerSkipRemedy,
  noEchoSkipIsRetry,
  CR_SUPERSEDED_COPY_REMEDY,
  unresolvedTokenDeleteRemedy,
  unaddressableServiceTokenRemedy,
} from './delete-skip-reasons.js';
import { asSentence } from './lambda-payload.js';
import { ResponseWaitCutShortError } from './response.js';
import { isUntaggedAutoDeleteBucket } from './s3-auto-delete-untagged.js';
import { SNS_SERVICE_TOKEN_ARN_RE } from './retry-policy.js';
import { rethrowIfDeadlineStopped } from '../../../deployment/resource-deadline.js';

export async function deleteImpl(
  this: CustomResourceProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void | ResourceDeleteResult> {
  this.logger.debug(`Deleting custom resource ${logicalId} (${resourceType})`);

  if (!properties) {
    this.logger.warn(
      `No properties available for custom resource ${logicalId}, skipping deletion — the ` +
        `handler is never invoked, so anything this custom resource manages is LEFT IN ` +
        `PLACE. ` +
        (recordNamesAnother(context)
          ? CR_SUPERSEDED_COPY_REMEDY
          : `Restore the record's properties in state.json and re-run, or tear the ` +
            `resource down by hand. ${DEPLOY_SKIP_CAVEAT}`)
    );
    return { outcome: 'skipped', reason: CR_NO_PROPERTIES_SKIP_REASON };
  }

  const serviceToken = properties['ServiceToken'];

  if (!serviceToken) {
    this.logger.warn(
      `No ServiceToken found for custom resource ${logicalId}, skipping deletion — there is ` +
        `no handler to send the Delete request to, so anything this custom resource manages ` +
        `is LEFT IN PLACE. ` +
        (recordNamesAnother(context)
          ? CR_SUPERSEDED_COPY_REMEDY
          : `Restore ServiceToken in state.json and re-run, or tear the ` +
            `resource down by hand. ${DEPLOY_SKIP_CAVEAT}`)
    );
    return { outcome: 'skipped', reason: CR_NO_SERVICE_TOKEN_SKIP_REASON };
  }

  if (typeof serviceToken !== 'string') {
    throw new ProvisioningError(
      `Custom Resource ${logicalId}: ServiceToken is not a resolved string ARN (got ${typeof serviceToken}). ` +
        `This usually indicates state was written by a pre-fix cdkd import; ` +
        unresolvedTokenDeleteRemedy(context, logicalId),
      resourceType,
      logicalId,
      physicalId
    );
  }

  // Must precede the backing-Lambda check: a masked ServiceToken would be misreported as "backing
  // Lambda gone".
  if (holdsMaskLeaf(serviceToken)) {
    this.logger.warn(
      safeMsg`ServiceToken for custom resource ${logicalId} is recorded in state as the redaction ` +
        safeMsg`mask '${SECRET_MASK}' (a NoEcho value this resource reads equals, or is contained ` +
        `in, its ServiceToken), so cdkd cannot address the handler; skipping deletion — ` +
        `anything this custom resource manages is LEFT IN PLACE. Re-deploying does not repair ` +
        `the record while that attribute still carries the value. ` +
        safeMsg`${unaddressableServiceTokenRemedy(context, logicalId)}`
    );
    return { outcome: 'skipped', reason: CR_MASKED_SERVICE_TOKEN_SKIP_REASON };
  }

  if (dynamicReferenceTokens(serviceToken).length > 0) {
    this.logger.warn(
      safeMsg`ServiceToken for custom resource ${logicalId} is recorded in state as a ` +
        `'{{resolve:...}}' dynamic reference, which cdkd does not resolve on delete, so it ` +
        `cannot address the handler; skipping deletion — anything this custom resource ` +
        `manages is LEFT IN PLACE. CloudFormation does not support secure (secretsmanager / ` +
        `ssm-secure) dynamic references in custom resources, and cdkd now refuses such a ` +
        `template at deploy time. ` +
        safeMsg`${unaddressableServiceTokenRemedy(context, logicalId)}`
    );
    return { outcome: 'skipped', reason: CR_REFERENCE_SERVICE_TOKEN_SKIP_REASON };
  }

  const reresolved = context?.noEchoDeleteValues;
  const { payload, unresolved } = applyNoEchoDeleteValues(
    properties,
    context?.recordedNoEchoLeaves,
    reresolved
  );
  if (unresolved.length > 0) {
    const maskedNoEchoPaths = unresolved.map((coordinate) => coordinate.join('.'));
    this.logger.warn(
      safeMsg`Custom resource ${logicalId} is recorded in state with ${maskedNoEchoPaths.join(', ')} ` +
        `holding the '***' mask of a NoEcho value (a NoEcho parameter, or an attribute declared ` +
        `NoEcho), which cdkd does not keep, so its handler would receive the mask in ` +
        `ResourceProperties; skipping deletion — the handler is not invoked, so anything this ` +
        `custom resource manages is LEFT IN PLACE. ${NOECHO_RERESOLUTION_BOUND} ` +
        safeMsg`${noEchoPropertiesRemedy(context, logicalId)}`
    );
    return {
      outcome: 'skipped',
      reason: CR_NOECHO_PROPERTIES_SKIP_REASON,
      ...(noEchoSkipIsRetry(context) && { retryNeedsDependencies: true as const }),
    };
  }
  // Never send a masked value: a tolerant handler answers SUCCESS on `***` and the record is
  // dropped.
  if (holdsMaskLeaf(payload)) {
    this.logger.warn(
      safeMsg`Custom resource ${logicalId} is recorded in state with a property holding the ` +
        `'***' redaction mask, which no NoEcho coordinate of the record names, so cdkd cannot ` +
        `re-resolve it and its handler would receive the mask in ResourceProperties; skipping ` +
        `deletion — the handler is not invoked, so anything this custom resource manages is ` +
        `LEFT IN PLACE. ` +
        (recordNamesAnother(context)
          ? ''
          : safeMsg`For a record 'cdkd import' or 'cdkd scrub' wrote, a ${proseQuoted(cdkdRemedy('cdkd deploy'))} of the ` +
            safeMsg`app first records which positions hold a NoEcho value, after which ${proseQuoted(cdkdRemedy('cdkd destroy'))} ` +
            `sends the delete. `) +
        safeMsg`${noEchoPropertiesRemedy(context, logicalId)}`
    );
    return {
      outcome: 'skipped',
      reason: CR_MASKED_PROPERTIES_SKIP_REASON,
      ...(noEchoSkipIsRetry(context) && { retryNeedsDependencies: true as const }),
    };
  }
  const deleteMask: MaskerFn | undefined = deletePathMasker(
    context?.maskSecrets,
    payload === properties ? undefined : reresolved?.maskSecrets
  );
  const show = (text: string): string => (deleteMask === undefined ? text : deleteMask(text));
  this.logger.debug(show(`Physical id of custom resource ${logicalId}: ${show(physicalId)}`));

  // Probe first: the readiness waiters retry ResourceNotFoundException for 10 min. Delete only;
  // create/update must fail loudly.
  if (!this.isSnsServiceToken(serviceToken) && (await this.isBackingLambdaGone(serviceToken))) {
    if (context?.stackDestroy === true && context.supersededCopy === true) {
      this.logger.warn(
        safeMsg`Backing Lambda for custom resource ${logicalId}'s old copy no longer exists ` +
          safeMsg`(${serviceToken}), so its Delete handler cannot be invoked; skipping deletion — ` +
          safeMsg`anything it manages may still be LIVE. ${CR_SUPERSEDED_COPY_REMEDY}`
      );
      return { outcome: 'skipped', reason: CR_BACKING_LAMBDA_GONE_SKIP_REASON };
    }
    if (context?.stackDestroy === true) {
      this.logger.warn(
        safeMsg`Backing Lambda for custom resource ${logicalId} no longer exists (${serviceToken}), so ` +
          `its Delete handler cannot be invoked and cdkd cannot confirm the resource was ` +
          `deleted; skipping deletion — anything this custom resource manages may still be ` +
          `LIVE. cdkd is KEEPING the state record and the run exits non-zero, as CloudFormation ` +
          `leaves such a stack DELETE_FAILED. A re-run skips it again unless a function with ` +
          `that exact ARN exists again (e.g. a shared provider stack destroyed before this one, ` +
          `then redeployed). Otherwise confirm by hand that whatever it manages is gone (or tear ` +
          `it down), then drop the record with ` +
          safeMsg`${stateOrphanRecordRemedy(context, logicalId)}.`
      );
      return { outcome: 'skipped', reason: CR_BACKING_LAMBDA_GONE_SKIP_REASON };
    }
    this.logger.warn(
      safeMsg`Backing Lambda for custom resource ${logicalId} no longer exists (${serviceToken}); ` +
        `treating the custom resource as already deleted and DROPPING its state record, as ` +
        `CloudFormation ignores a delete failure in an update's cleanup phase. The handler ` +
        `can never run again, so if its teardown was never PROVEN, whatever it manages may ` +
        `still be LIVE and is now untracked by cdkd. Check for leftovers by hand.`
    );
    return;
  }

  try {
    const cfnResponse = await this.invokeCustomResourceWithRetry(
      serviceToken,
      logicalId,
      'Delete',
      (invocation) => ({
        RequestType: 'Delete',
        RequestId: invocation.requestId,
        ResponseURL: invocation.responseURL,
        ResourceType: resourceType,
        LogicalResourceId: logicalId,
        PhysicalResourceId: physicalId,
        StackId: invocation.stackId,
        ResourceProperties: this.stringifyProperties(payload, context?.recordedTypedPayloadLeaves),
      }),
      deleteMask,
      undefined,
      context?.recordedCustomResourceStackId
    );

    if (cfnResponse.Status === 'FAILED') {
      // The one FAILED treated as deleted; decide it by cdkd's own S3 read, never by the handler's
      // Reason.
      if (await isUntaggedAutoDeleteBucket(resourceType, payload)) {
        this.logger.info(
          show(
            `Custom resource ${logicalId} (${resourceType}): the handler answered FAILED, but S3 ` +
              `reports bucket ${show(String(payload['BucketName']))} carries no tags, so it is not ` +
              `tagged for auto-delete and the handler had nothing to empty; treating the ` +
              `delete as done (CloudFormation's bucket keeps its aws:cloudformation:* tags, so ` +
              `its handler skips here instead)`
          )
        );
        return;
      }
      this.logger.warn(
        show(
          `Custom resource delete handler returned FAILED for ${logicalId}: ` +
            `${maskHandlerText(cfnResponse.Reason || 'Unknown reason', deleteMask)}. The handler reported that it did NOT ` +
            `delete, so anything this custom resource manages is LEFT IN PLACE${handlerSkipRemedy(context, logicalId)}`
        )
      );
      return {
        outcome: 'skipped',
        reason: CR_DELETE_HANDLER_FAILED_SKIP_REASON,
        retryNeedsDependencies: true,
      };
    }
    this.logger.debug(`Successfully deleted custom resource ${logicalId}`);
  } catch (error) {
    rethrowIfDeadlineStopped(error);
    // A skip drops an old copy's only record while its handler may still be running.
    if (context?.supersededCopy === true && error instanceof ResponseWaitCutShortError) {
      throw markNonRetryable(markNotGone(error));
    }
    // Keep AWS text out of `reason`: deploy-side catches classify "already deleted" by substring,
    // e.g. `does not exist`.
    const failure = describeAwsFailure(error);
    this.logger.warn(
      show(
        `Failed to delete custom resource ${logicalId}, but continuing: ${asSentence(failure.summary)} ` +
          `The Delete handler did not complete, so anything this custom resource manages may still ` +
          `be LIVE${handlerSkipRemedy(context, logicalId)}`
      )
    );
    if (failure.redacted) {
      this.logger.debug(
        show(`Custom resource ${logicalId} delete failure detail: ${failure.detail}`)
      );
    }
    return {
      outcome: 'skipped',
      reason: CR_DELETE_INVOKE_FAILED_SKIP_REASON,
      retryNeedsDependencies: true,
    };
  }
}

/**
 * Not downgraded on replay: this guards against disclosure. The message names property paths only,
 * never values.
 */
export function refuseResolvedSecret(
  this: CustomResourceProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  physicalId?: string,
  previousProperties?: Record<string, unknown>
): void {
  const secrets = getCurrentResourceSecrets();
  if (!carriesResolvedSecret(secrets)) return;
  const paths = [
    ...findResolvedSecretPaths(properties, secrets),
    ...findResolvedSecretPaths(previousProperties, secrets).map(
      (path) => `OldResourceProperties.${path}`
    ),
  ];
  const where =
    paths.length > 0
      ? paths.join(', ')
      : 'a property (in a form cdkd cannot point to, e.g. base64-encoded or a fragment)';
  throw markNonRetryable(
    new ProvisioningError(
      `Custom resource ${logicalId}: ${where} resolved to the value of a secret ` +
        `(a Secrets Manager secret, or an SSM SecureString parameter -- including one read ` +
        `through a plain {{resolve:ssm:...}} reference or a nested stack parameter). ` +
        `CloudFormation does not support secure dynamic references in custom resources, so ` +
        `cdkd does not send the secret's value to the handler. Pass the secret's name or ARN ` +
        `instead and have the handler read it.`,
      resourceType,
      logicalId,
      physicalId
    )
  );
}

export function isSnsServiceToken(this: CustomResourceProvider, serviceToken: string): boolean {
  return SNS_SERVICE_TOKEN_ARN_RE.test(serviceToken);
}

export async function isBackingLambdaGone(
  this: CustomResourceProvider,
  serviceToken: string
): Promise<boolean> {
  try {
    await this.lambdaClient.send(new GetFunctionCommand({ FunctionName: serviceToken }));
    return false;
  } catch (error) {
    if ((error as { name?: string }).name === 'ResourceNotFoundException') {
      return true;
    }
    this.logger.debug(
      `GetFunction pre-check for ${serviceToken} failed inconclusively (${
        describeAwsFailure(error).detail
      }); proceeding with the normal delete invoke`
    );
    return false;
  }
}

import { leavingSharedIds } from '../../same-id-holder.js';
import { owedDeleteContext } from '../../../state/unsettled-properties.js';
import {
  refuseCreateAfterReadsBeforeDelete,
  refuseCreateBeforeDelete,
  replacedCopy,
} from '../../../provisioning/refuse-create.js';
import { displayPhysicalId } from '../../../provisioning/secret-physical-id.js';
import { protectionRefusalNote } from '../../../provisioning/protection-refusal.js';
import type { NoEchoDeleteValues } from '../../noecho-delete-reresolution.js';
import { InterruptedError } from '../../deploy-engine.js';
import { printingSecretsFor, secretNameBagFor } from '../masking.js';
import type {
  CreateContext,
  ResourceDeleteResult,
  ResourceProvider,
} from '../../../types/resource.js';
import type { ResourceState } from '../../../types/state.js';
import { green } from '../../../utils/colors.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { asIsMessage, safeMsg } from '../../../utils/display-safe.js';
import { deleteSkipReason, deleteSkippedMessage } from '../../delete-outcome.js';
import { reportDeleteGuards } from '../../delete-guard-scope.js';
import { withCurrentResourceSecrets, withPrintingSecrets } from '../../resource-secrets-scope.js';
import { throwIfDeadlineExpired } from '../../resource-deadline.js';
import { withRetry } from '../../retry.js';
import { refuseRestoreFromItself } from '../../../provisioning/restore-source-guard.js';
import { verifyRestoreSourceIdentity } from '../../restore-source-identity.js';
import { isRecreateRetryableError, markRedactedCause } from '../../retryable-errors.js';
import {
  type RecordedSecretValues,
  createSecretMasker,
  createUnionSecretMasker,
  maskSecretsInError,
  maskSecretsInText,
  unionOfSecretBags,
} from '../../secret-redaction.js';
import { convertDeleteBag } from '../../scalar-coerce.js';
import { recreatedAsContext } from '../../../provisioning/inline-parent-holders.js';
import { replacementDeleteContext, prepareFinalSnapshotForDelete } from './delete-context.js';
import type { ReplacementRunState, ReplacementDeps } from './run-state.js';
import { replaysCreatedResource } from '../../idempotent-create.js';

export async function replaceDeleteFirstAndRecreate(
  run: ReplacementRunState,
  deps: ReplacementDeps,
  logicalId: string,
  resourceType: string,
  oldResourceType: string,
  currentResource: ResourceState,
  oldDeleteProvider: ResourceProvider,
  replaceProvider: ResourceProvider,
  replaceProps: Record<string, unknown>,
  // Pass the bag the caller resolved with; a lookup by logical id can differ under concurrency.
  secrets: RecordedSecretValues,
  updateReplacePolicy: 'Delete' | 'Retain' | 'Snapshot' | 'RetainExceptOnCreate' | undefined,
  oldDeleteProvisionedBy: 'sdk' | 'cc-api' | undefined,
  noEchoDeleteValues?: NoEchoDeleteValues,
  order = 'the --replace delete-first fallback',
  newResource: {
    typedPayloadLeaves?: (string | number)[][] | undefined;
    customResourceStackId?: string | undefined;
  } = {}
): Promise<Awaited<ReturnType<ResourceProvider['create']>>> {
  refuseRestoreFromItself(resourceType, replaceProps, currentResource.physicalId, logicalId, {
    region: deps.stackRegion,
    account: deps.options.consumerAccount,
    attributes: currentResource.attributes,
  });
  await verifyRestoreSourceIdentity({
    resourceType,
    logicalId,
    physicalId: currentResource.physicalId,
    properties: replaceProps,
    attributes: currentResource.attributes,
    stackName: '',
    region: deps.stackRegion,
    provider: () => deps.providerRegistry().getProvider(resourceType),
  });
  const createContext: CreateContext = {
    maskSecrets: createSecretMasker(secrets),
    ...(newResource.typedPayloadLeaves !== undefined && {
      typedPayloadLeaves: newResource.typedPayloadLeaves,
    }),
    ...(newResource.customResourceStackId !== undefined && {
      customResourceStackId: newResource.customResourceStackId,
    }),
  };
  // Run the create's refusals before the delete, in its secret scope, so a refused create keeps
  // the old resource.
  withCurrentResourceSecrets(secrets, () =>
    refuseCreateBeforeDelete(replaceProvider, logicalId, resourceType, replaceProps, createContext)
  );
  await withCurrentResourceSecrets(secrets, () =>
    refuseCreateAfterReadsBeforeDelete(
      replaceProvider,
      logicalId,
      resourceType,
      replaceProps,
      createContext,
      replacedCopy(currentResource, oldResourceType),
      (operation) => deps.withRetry(operation, logicalId, undefined, undefined, replaceProvider)
    )
  );
  const deleteMask = createUnionSecretMasker([
    secrets,
    secretNameBagFor(deps.secretsRun(), logicalId),
  ]);
  const stopIfAsked = (): void => {
    if (deps.userInterrupted()) throw new InterruptedError('user');
    throwIfDeadlineExpired();
  };
  stopIfAsked();
  // Outside the delete's try, so FINAL_SNAPSHOT_* errors are not rewrapped as a failed delete.
  const finalSnapshotIdentifier = await prepareFinalSnapshotForDelete(
    deps,
    logicalId,
    oldResourceType,
    currentResource,
    updateReplacePolicy,
    deleteMask
  );
  const deleteProperties = await convertDeleteBag(oldResourceType, currentResource.properties, [
    secrets,
    secretNameBagFor(deps.secretsRun(), logicalId),
  ]);
  // The final snapshot can take minutes.
  stopIfAsked();
  await run.markBeforeOldDelete(logicalId);
  try {
    stopIfAsked();
  } catch (stopped) {
    run.deleteMarking.settle(logicalId);
    throw stopped;
  }
  let deleteResult: void | ResourceDeleteResult;
  run.noteOldDeleteSent(logicalId);
  try {
    deleteResult = await withPrintingSecrets(secrets, () =>
      leavingSharedIds(oldDeleteProvider, currentResource).delete(
        logicalId,
        currentResource.physicalId,
        oldResourceType,
        deleteProperties,
        {
          expectedRegion: deps.stackRegion,
          forceDataDelete: deps.options.forceStatefulRecreation === true,
          ...(finalSnapshotIdentifier !== undefined && { finalSnapshotIdentifier }),
          ...replacementDeleteContext(deps, updateReplacePolicy),
          stackHoldersStillAttached: true,
          ...recreatedAsContext(oldResourceType, replaceProps),
          recordedAttributes: currentResource.attributes,
          recordedCreateOnlyDrops: currentResource.acceptedCreateOnlyDrops,
          recordedNoEchoLeaves: currentResource.noEchoLeaves,
          recordedTypedPayloadLeaves: currentResource.typedPayloadLeaves,
          recordedCustomResourceStackId: currentResource.customResourceStackId,
          ...owedDeleteContext(currentResource),
          ...(noEchoDeleteValues !== undefined && { noEchoDeleteValues }),
          maskSecrets: deleteMask,
        }
      )
    );
  } catch (deleteError) {
    run.noteOldDeleteFailed(logicalId, deleteError);
    // Chain the error as cause (keeps retry markers and AWS metadata), masked like the message.
    const shownSecrets = unionOfSecretBags([
      secrets,
      printingSecretsFor(deps.secretsRun(), logicalId),
    ]);
    const deleteText = fallbackFailureText(
      deps,
      deleteError,
      shownSecrets,
      (failure) =>
        // Mask each value before safeMsg flattens it: a flattened newline no longer matches its
        // secret needle.
        safeMsg`Failed to delete old resource ${maskSecretsInText(logicalId, shownSecrets)} ` +
        safeMsg`(${maskSecretsInText(String(displayPhysicalId(currentResource.resourceType, currentResource.physicalId)), shownSecrets)}) ` +
        safeMsg`during ${order}` +
        protectionRefusalNote(deleteError, currentResource.physicalId) +
        ': ' +
        // The wrapped message goes as-is and LAST: it can end in remedy command lines.
        safeMsg`${asIsMessage(failure)}`
    );
    throw stampRedacted(
      new Error(deleteText.message, {
        cause: deleteError instanceof Error ? maskSecretsInError(deleteError, secrets) : undefined,
      }),
      deleteText.redacted
    );
  }
  // A skipped delete must fail the resource: the old one is alive and still holds the name.
  reportDeleteGuards(deleteResult, {
    physicalId: currentResource.physicalId,
    resourceType: oldResourceType,
    provisionedBy: oldDeleteProvisionedBy,
  });
  const replaceSkipReason = deleteSkipReason(deleteResult);
  if (replaceSkipReason !== undefined) {
    run.deleteMarking.settle(logicalId);
    throw new Error(
      deleteSkippedMessage(
        logicalId,
        displayPhysicalId(currentResource.resourceType, currentResource.physicalId),
        replaceSkipReason,
        `during ${order}`
      )
    );
  }
  const oldGone = run.noteOldDeleted(logicalId, deleteResult);
  if (oldGone) {
    deps.logger.info(safeMsg`  ${green('✓')} Old resource deleted`);
    await oldDeleteProvider.waitForNameReleased?.(
      logicalId,
      currentResource.physicalId,
      oldResourceType,
      {
        isInterrupted: () => deps.userInterrupted(),
        maskSecrets: (text) => maskSecretsInText(text, secrets),
      }
    );
  }
  deps.logger.info(safeMsg`  Re-creating ${logicalId}...`);
  try {
    // Async deletes free names late (SQS ~60s) and "already exists" is not a generic transient, so
    // retry it here.
    return await withRetry(
      () =>
        deps.withRetry(
          () =>
            withCurrentResourceSecrets(secrets, () =>
              deps.noteAbandonedCreate(logicalId, () =>
                replaceProvider.create(logicalId, resourceType, replaceProps, createContext)
              )
            ),
          logicalId,
          undefined,
          undefined,
          replaceProvider,
          true,
          resourceType
        ),
      logicalId,
      {
        stopAtResourceDeadline: true,
        ...(replaysCreatedResource(replaceProvider, resourceType) && {
          replayCreatedResource: true,
        }),
        maxRetries: 8,
        initialDelayMs: 2_000,
        maxDelayMs: 10_000,
        logger: deps.maskingRetryLoggerFor(secrets),
        // Only a user interrupt stops this: stopping on a sibling's failure would leave neither
        // old nor new resource.
        isInterrupted: () => deps.userInterrupted(),
        onInterrupted: () => new InterruptedError('user'),
        isRetryable: isRecreateRetryableError,
      }
    );
  } catch (recreateError) {
    if (!oldGone) throw recreateError;
    const shownSecrets = unionOfSecretBags([
      secrets,
      printingSecretsFor(deps.secretsRun(), logicalId),
    ]);
    const recreateText = fallbackFailureText(
      deps,
      recreateError,
      shownSecrets,
      (failure) =>
        safeMsg`Failed to re-create ${maskSecretsInText(logicalId, shownSecrets)} after ` +
        safeMsg`${order} already deleted the old resource (${maskSecretsInText(String(displayPhysicalId(currentResource.resourceType, currentResource.physicalId)), shownSecrets)}). ` +
        safeMsg`Re-run the deploy to create it fresh. Cause: ${asIsMessage(failure)}`
    );
    throw stampRedacted(
      new Error(recreateText.message, {
        cause:
          recreateError instanceof Error ? maskSecretsInError(recreateError, secrets) : undefined,
      }),
      recreateText.redacted
    );
  }
}

/**
 * The message is persisted and AWS text can name the caller's ARN: use the error class, send the
 * text to debug.
 */
function fallbackFailureText(
  deps: Pick<ReplacementDeps, 'logger'>,
  error: unknown,
  secrets: RecordedSecretValues,
  build: (failure: string) => string
): { message: string; redacted: boolean } {
  const failure = describeAwsFailure(error);
  const detail = maskSecretsInText(failure.detail, secrets);
  if (!failure.redacted) return { message: build(detail), redacted: false };
  deps.logger.debug(build(detail));
  return { message: build(maskSecretsInText(failure.summary, secrets)), redacted: true };
}

function stampRedacted(error: Error, redacted: boolean): Error {
  return redacted && error.cause instanceof Error ? markRedactedCause(error) : error;
}

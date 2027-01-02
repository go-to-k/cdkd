import { samePhysicalId } from '../../replacement-name-holder/name-keys.js';
import { displayPhysicalId } from '../../../provisioning/secret-physical-id.js';
import type { NoEchoDeleteValues } from '../../noecho-delete-reresolution.js';
import { printingSecretsFor, secretNameBagFor } from '../masking.js';
import type { ProvisionedBy } from '../../../provisioning/provider-registry.js';
import type { ResourceCreateResult, ResourceProvider } from '../../../types/resource.js';
import type { ResourceState } from '../../../types/state.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import {
  asIsMessage,
  displayAwsMessage,
  displaySafe,
  safeMsg,
} from '../../../utils/display-safe.js';
import { CdkdError } from '../../../utils/error-handler.js';
import {
  type ReplacementNameChange,
  renderReplacementNameChange,
  maskRewrittenSentName,
} from '../../replacement-name-holder.js';
import { withCurrentResourceSecrets } from '../../resource-secrets-scope.js';
import { withReplacementHolder } from '../../stack-records-scope.js';
import { generatedReplacementHolderAdvice } from '../name-collision.js';
import { getCurrentStackInstanceId } from '../../../provisioning/resource-name.js';
import { isNameCollisionErrorFrom, markNonRetryable } from '../../retryable-errors.js';
import {
  type RecordedSecretValues,
  createSecretMasker,
  createUnionSecretMasker,
  maskSecretsInText,
  unionOfSecretBags,
} from '../../secret-redaction.js';
import { prepareCreateFirstFinalSnapshot } from './delete-context.js';
import { deleteReplacedAfterCreate } from './delete-replaced.js';
import type { ReplacementRunState, ReplacementDeps } from './run-state.js';
import { ownNameHolderAdvice } from '../../own-name-holder.js';
import { refusedBeforeApplyingUnlessReplayed } from '../../own-name-holder.js';

export async function createFirstThenDeleteOld(
  run: ReplacementRunState,
  deps: ReplacementDeps,
  input: {
    logicalId: string;
    resourceType: string;
    oldResourceType: string;
    currentResource: ResourceState;
    createProvider: ResourceProvider;
    createProps: Record<string, unknown>;
    deleteProvider: ResourceProvider;
    deleteProvisionedBy: 'sdk' | 'cc-api' | undefined;
    deleteProperties: Record<string, unknown>;
    secrets: RecordedSecretValues;
    typedPayloadLeaves?: (string | number)[][] | undefined;
    customResourceStackId?: string | undefined;
    change: ReplacementNameChange;
    equalIdIsSameResource: boolean;
    snapshotPolicy: 'Delete' | 'Retain' | 'Snapshot' | 'RetainExceptOnCreate' | undefined;
    deletePolicy: 'Delete' | 'Retain' | 'Snapshot' | 'RetainExceptOnCreate' | undefined;
    trigger: string;
    retainOld?: boolean;
    noEchoDeleteValues?: NoEchoDeleteValues | undefined;
    stackName: string;
    createdVia: ProvisionedBy | undefined;
    resolvedProps: Record<string, unknown>;
  }
): Promise<ResourceCreateResult> {
  const { logicalId, resourceType, currentResource, secrets } = input;
  const retainOld = input.retainOld === true;
  // Before the create, so a snapshot refusal changes nothing.
  const finalSnapshotIdentifier = retainOld
    ? undefined
    : await prepareCreateFirstFinalSnapshot(
        deps,
        logicalId,
        input.oldResourceType,
        currentResource,
        input.snapshotPolicy,
        createUnionSecretMasker([secrets, secretNameBagFor(deps.secretsRun(), logicalId)])
      );
  deps.logger.info(
    retainOld
      ? safeMsg`  ${logicalId}'s new name differs from the one the old resource holds — creating the new resource (the old one is retained)...`
      : safeMsg`  ${logicalId}'s new name differs from the one the old resource holds — creating the new resource before deleting the old one...`
  );
  // One pass over old and new secrets: masking the new ones first would cut an old value.
  const maskName = maskRewrittenSentName(resourceType, input.createProps, logicalId, (text) =>
    maskSecretsInText(
      text,
      unionOfSecretBags([secrets, printingSecretsFor(deps.secretsRun(), logicalId)])
    )
  );
  let createResult: ResourceCreateResult;
  try {
    createResult = await deps.guardedReplacementCreate(
      {
        logicalId,
        resourceType,
        stackName: input.stackName,
        createdVia: input.createdVia,
        resolvedProps: input.resolvedProps,
      },
      () =>
        deps.withRetry(
          () =>
            withReplacementHolder(
              logicalId,
              resourceType,
              retainOld ? undefined : currentResource,
              () =>
                withCurrentResourceSecrets(secrets, () =>
                  input.createProvider.create(logicalId, resourceType, input.createProps, {
                    maskSecrets: createSecretMasker(secrets),
                    ...(input.typedPayloadLeaves !== undefined && {
                      typedPayloadLeaves: input.typedPayloadLeaves,
                    }),
                    ...(input.customResourceStackId !== undefined && {
                      customResourceStackId: input.customResourceStackId,
                    }),
                  })
                )
            ),
          logicalId,
          undefined,
          undefined,
          input.createProvider,
          undefined,
          resourceType
        )
    );
  } catch (createError) {
    if (!isNameCollisionErrorFrom(createError, logicalId)) throw createError;
    const createFailure = describeAwsFailure(createError);
    const createAwsMsg = displayAwsMessage(maskName(createFailure.detail));
    const createMsg = createFailure.redacted
      ? displaySafe(maskName(createFailure.summary)).replace(/\.$/, '')
      : createAwsMsg;
    if (createFailure.redacted) {
      deps.logger.debug(
        safeMsg`${maskName(logicalId)}: the create-first attempt collided: ${asIsMessage(createAwsMsg)}`
      );
    }
    // With an instance id the next generation's name is newer than any old copy.
    const ownCopyAdvice =
      input.change?.generated === true && getCurrentStackInstanceId() !== undefined
        ? undefined
        : ownNameHolderAdvice(
            deps.ownStateRecords?.(),
            input.stackName,
            logicalId,
            resourceType,
            input.resolvedProps
          );
    // Non-retryable: the message quotes the collision text, which the recreate retry classifier
    // would retry.
    throw refusedBeforeApplyingUnlessReplayed(
      createError,
      markNonRetryable(
        new CdkdError(
          maskName(
            `${displaySafe(logicalId)} (${displaySafe(resourceType)}) requires replacement ` +
              `(${input.trigger}), and cdkd created the new resource first because its name ` +
              `differs, but the create collided: ${createMsg}. If the collision is on the ` +
              `requested name: ${renderReplacementNameChange(input.change, input.createProps, input.oldResourceType)}. The old resource was not deleted` +
              (retainOld ? ` (UpdateReplacePolicy: Retain keeps the old resource in place)` : '') +
              `. ` +
              (ownCopyAdvice ??
                `Choose a name no other resource holds, or delete the resource holding it if it ` +
                  `is yours.`) +
              generatedReplacementHolderAdvice({
                stackName: input.stackName,
                logicalId,
                change: ownCopyAdvice === undefined ? input.change : undefined,
                oldPhysicalId: currentResource.physicalId,
                oldResourceType: currentResource.resourceType,
                mask: maskName,
              })
          ),
          'NAMED_REPLACEMENT_COLLISION',
          createError instanceof Error ? createError : undefined
        )
      )
    );
  }
  if (
    input.equalIdIsSameResource &&
    samePhysicalId(resourceType, createResult.physicalId, currentResource.physicalId)
  ) {
    // A name-idempotent create can return the old resource; deleting it would delete the "new"
    // one.
    throw markNonRetryable(
      new CdkdError(
        maskName(
          `${displaySafe(logicalId)} (${displaySafe(resourceType)}) requires replacement ` +
            `(${input.trigger}) under a new name, but the create returned the resource being ` +
            `replaced (${displaySafe(displayPhysicalId(currentResource.resourceType, currentResource.physicalId))}) instead of a new one, so ` +
            `cdkd cannot tell which name it holds. Nothing was deleted. Delete that resource ` +
            `by hand if it is yours, then re-run the deploy.`
        ),
        'NAMED_REPLACEMENT_IDEMPOTENT_CREATE'
      )
    );
  }
  if (retainOld) return createResult;
  await deleteReplacedAfterCreate(
    run,
    deps,
    logicalId,
    input.oldResourceType,
    currentResource,
    input.deleteProvider,
    input.deleteProperties,
    finalSnapshotIdentifier,
    input.deletePolicy,
    secrets,
    input.deleteProvisionedBy,
    input.noEchoDeleteValues,
    false,
    createResult.physicalId === currentResource.physicalId && resourceType === input.oldResourceType
  );
  return createResult;
}

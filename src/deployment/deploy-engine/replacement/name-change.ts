import { usableRecordedName } from '../../secret-redaction/recorded-secrecy.js';
import { displayPhysicalId } from '../../../provisioning/secret-physical-id.js';
import type { ProvisionedBy } from '../../../provisioning/provider-registry.js';
import { explicitNamePropertyFor } from '../../../provisioning/resource-name.js';
import type { ResourceProvider } from '../../../types/resource.js';
import type { ResourceState } from '../../../types/state.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { displayAwsMessage, displaySafe } from '../../../utils/display-safe.js';
import { CdkdError } from '../../../utils/error-handler.js';
import {
  ownNameHolderAdvice,
  ownStateRecordHolding,
  ownStateRecordRemedy,
} from '../../own-name-holder.js';
import { markRefusedBeforeApplying } from '../../prior-attempt-scope.js';
import {
  type ReplacementNameChange,
  probeErrorMeansNameHeld,
  probeFoundSameId,
  replacementCreateAdoptsName,
  replacementMovesEventBus,
  replacementNameProbe,
  replacementOrderIsCaseSensitive,
  renderReplacementNameChange,
  replacementRequestsDifferentName,
  maskRewrittenSentName,
  replacementSentNameMoves,
  replacementGeneratedNameMoves,
  replacementNameKeyMoves,
} from '../../replacement-name-holder.js';
import { markNonRetryable, markRedactedCause } from '../../retryable-errors.js';
import { type RecordedSecretValues, maskSecretsInText } from '../../secret-redaction.js';
import type { ReplacementDeps } from './run-state.js';

export function typeChangeNameQuestion(
  resourceType: string,
  input: { desiredProperties: Record<string, unknown>; currentResource: ResourceState }
): ReplacementNameChange | undefined {
  const property = explicitNamePropertyFor(resourceType);
  if (property === undefined) return undefined;
  const desired = usableRecordedName(input.desiredProperties[property]);
  if (desired === undefined) return undefined;
  return {
    property,
    desiredName: desired,
    heldName: undefined,
    heldProperty: undefined,
    physicalId: input.currentResource.physicalId,
  };
}

export async function checkedReplacementNameChange(
  deps: ReplacementDeps,
  input: CheckedReplacementNameChangeInput
): Promise<ReplacementNameChange | undefined> {
  try {
    return await checkReplacementNameChange(deps, input);
  } catch (error) {
    throw error instanceof CdkdError && error.code === 'NAMED_REPLACEMENT_COLLISION'
      ? markRefusedBeforeApplying(error)
      : error;
  }
}

interface CheckedReplacementNameChangeInput {
  logicalId: string;
  resourceType: string;
  oldResourceType: string;
  stackName: string;
  currentResource: ResourceState;
  desiredProperties: Record<string, unknown>;
  createProvider: ResourceProvider;
  createdVia: ProvisionedBy | undefined;
  createProps: Record<string, unknown>;
  secrets: RecordedSecretValues;
  recreate?: boolean;
}

async function checkReplacementNameChange(
  deps: ReplacementDeps,
  input: CheckedReplacementNameChangeInput
): Promise<ReplacementNameChange | undefined> {
  const { logicalId, resourceType, currentResource, secrets } = input;
  const question = {
    oldResourceType: input.oldResourceType,
    newResourceType: resourceType,
    desiredProperties: input.desiredProperties,
    recorded: currentResource.properties,
    observed: currentResource.observedProperties,
    physicalId: currentResource.physicalId,
  };
  const adopts = replacementCreateAdoptsName(resourceType, input.createdVia);
  const typeChanged = input.oldResourceType !== resourceType;
  const generatedMove = replacementGeneratedNameMoves({
    oldVia: currentResource.provisionedBy,
    oldResourceType: input.oldResourceType,
    newResourceType: resourceType,
    createdVia: input.createdVia,
    desiredProperties: input.desiredProperties,
    physicalId: currentResource.physicalId,
    logicalId,
  });
  const change =
    replacementRequestsDifferentName(question) ??
    (adopts || replacementOrderIsCaseSensitive(resourceType)
      ? replacementRequestsDifferentName({ ...question, caseSensitive: true })
      : undefined) ??
    replacementMovesEventBus(question) ??
    replacementSentNameMoves({
      oldResourceType: input.oldResourceType,
      newResourceType: resourceType,
      createdVia: input.createdVia,
      desiredProperties: input.desiredProperties,
      physicalId: currentResource.physicalId,
      logicalId,
    }) ??
    (adopts && typeChanged ? typeChangeNameQuestion(resourceType, input) : undefined) ??
    (input.recreate === true && !typeChanged
      ? replacementNameKeyMoves({
          ...question,
          resourceType,
          oldVia: currentResource.provisionedBy,
        })
      : undefined) ??
    generatedMove;
  if (change === undefined) return undefined;
  if (change === generatedMove && deps.generatedNameGuarded(logicalId)) return change;
  const probe = replacementNameProbe({
    resourceType,
    createdVia: input.createdVia,
    change,
    region: deps.stackRegion,
  });
  if (probe === undefined) return change;
  // ELBv2 rewrites a name before sending it, so mask the rewritten spelling too.
  const maskName = maskRewrittenSentName(resourceType, input.createProps, logicalId, (text) =>
    maskSecretsInText(text, secrets)
  );
  const subject = `${displaySafe(logicalId)} (${displaySafe(resourceType)})`;
  const adoptsText =
    `its create API hands back or overwrites an existing resource of that name instead of ` +
    `refusing it`;
  if (probe === null) {
    throw markNonRetryable(
      new CdkdError(
        maskName(
          `${subject} requires replacement under a new name, and ${adoptsText}, but cdkd cannot ` +
            `check whether another resource already holds it. Nothing was created or deleted.`
        ),
        'NAMED_REPLACEMENT_COLLISION'
      )
    );
  }
  const lookup = input.createProvider.import?.bind(input.createProvider);
  if (lookup === undefined) return change;
  let found: Awaited<ReturnType<NonNullable<ResourceProvider['import']>>>;
  try {
    found = await deps.withRetry(
      () =>
        lookup({
          logicalId,
          resourceType,
          stackName: input.stackName,
          region: deps.stackRegion,
          properties: input.createProps,
          ...probe,
        }),
      logicalId,
      undefined,
      undefined,
      input.createProvider
    );
  } catch (probeError) {
    if (probeErrorMeansNameHeld(resourceType, probeError)) {
      const ownCopyAdvice = ownNameHolderAdvice(
        deps.ownStateRecords?.(),
        input.stackName,
        logicalId,
        resourceType,
        input.createProps
      );
      throw markNonRetryable(
        new CdkdError(
          maskName(
            `${subject} requires replacement, and S3 answered 403 Forbidden for bucket ` +
              `${displaySafe(change.desiredName)}: another account owns that name, or a bucket ` +
              `of this account denies this identity \`s3:ListBucket\`, or the request's ` +
              `credentials were rejected. Nothing was created or deleted. Choose another name, ` +
              `or if the bucket is yours grant \`s3:ListBucket\` on it` +
              (ownCopyAdvice === undefined
                ? ` (or delete it) and re-run.`
                : ` and re-run. ${ownCopyAdvice}`)
          ),
          'NAMED_REPLACEMENT_COLLISION',
          probeError instanceof Error ? probeError : undefined
        )
      );
    }
    // The thrown message is persisted and AWS error text names the caller's ARN and account, so
    // keep it out.
    const failure = describeAwsFailure(probeError);
    const failureText = (text: string): string =>
      maskName(
        `${subject} requires replacement under a new name, and ${adoptsText}, but cdkd could ` +
          `not check whether another resource already holds it: ${text}${text.endsWith('.') ? '' : '.'} ` +
          `Nothing was created or deleted. Re-run the deploy once the check can succeed.`
      );
    const awsText = displayAwsMessage(maskName(failure.detail));
    if (failure.redacted) deps.logger.debug(failureText(awsText));
    const refusal = new CdkdError(
      failureText(failure.redacted ? displaySafe(maskName(failure.summary)) : awsText),
      'NAMED_REPLACEMENT_COLLISION',
      probeError instanceof Error ? probeError : undefined
    );
    throw markNonRetryable(
      failure.redacted && probeError instanceof Error ? markRedactedCause(refusal) : refusal
    );
  }
  if (found === null) return change;
  if (
    !typeChanged &&
    probeFoundSameId(resourceType, found.physicalId, currentResource.physicalId)
  ) {
    return undefined;
  }
  const ownRecord = ownStateRecordHolding(deps.ownStateRecords?.(), resourceType, (id) =>
    probeFoundSameId(resourceType, id, found.physicalId)
  );
  if (ownRecord !== undefined) {
    throw markNonRetryable(
      new CdkdError(
        maskName(
          `${subject} requires replacement, and the name it asks for is held. ` +
            `${renderReplacementNameChange(change, input.createProps, input.oldResourceType)}. Since ${adoptsText}, creating the replacement ` +
            `would take that resource over. Nothing was created or deleted. ` +
            ownStateRecordRemedy(ownRecord, input.stackName, {
              ...deps.deployStateResources(),
              [logicalId]: currentResource,
            })
        ),
        'NAMED_REPLACEMENT_COLLISION'
      )
    );
  }
  const keptByRollback =
    (await deps.rollbackRetainedCopies?.(input.stackName).catch(() => [])) ?? [];
  const ownRetainedCopy = keptByRollback.some(
    (copy) =>
      copy.logicalId === logicalId &&
      copy.resourceType === resourceType &&
      probeFoundSameId(resourceType, copy.physicalId, found.physicalId)
  );
  // Word this as history: the kept copy may be gone and the name now held by an unrelated
  // resource.
  const remedy = ownRetainedCopy
    ? `This stack's event history records that a rolled-back deploy kept ` +
      `${displaySafe(logicalId)}'s replacement under this name because of ` +
      `UpdateReplacePolicy: Retain, as CloudFormation also does, untracked by cdkd. If the ` +
      `holder is that copy and you no longer need it, delete it; otherwise choose another name.`
    : `Choose a name no other resource holds, or delete the resource holding it if it is yours.`;
  throw markNonRetryable(
    new CdkdError(
      maskName(
        `${subject} requires replacement, and another existing resource ` +
          `(${displaySafe(displayPhysicalId(resourceType, found.physicalId))}) already holds the name it asks for. ` +
          `${renderReplacementNameChange(change, input.createProps, input.oldResourceType)}. Since ${adoptsText}, creating the replacement ` +
          `would take that resource over and record it as this stack's. Nothing was ` +
          `created or deleted. ${remedy}`
      ),
      'NAMED_REPLACEMENT_COLLISION'
    )
  );
}

import { updateLeavingSharedIds } from '../same-id-holder.js';
import { UPDATABLE_IDENTIFIER_FIELDS } from '../../provisioning/cloud-control/moved-identifier.js';
import type { ResourceState } from '../../types/state.js';
import { keepingCommandMark, withChildRecordChanged } from '../../state/nested-child-record.js';
import { convertReplayedScalars } from '../scalar-coerce.js';
import type {
  ResourceCreateResult,
  ResourceProvider,
  ResourceUpdateResult,
} from '../../types/resource.js';
import { withCurrentResourceSecrets } from '../resource-secrets-scope.js';
import {
  prepareRemovalForUpdate,
  removalWarning,
  withoutInjectedRemovals,
} from '../../provisioning/update-removal.js';
import { createMaskedRetryLogger, type MaskerFn } from '../../provisioning/masked-retry-logger.js';
import {
  type RecordedSecretValues,
  isSameGenerationBag,
  markLeafCertifiedBag,
  markSameGenerationBag,
} from '../secret-redaction.js';
import { withCreateTokens } from '../create-token-scope.js';
import { deadlineAllowsRetryAfter } from '../resource-deadline.js';
import { withRetry } from '../retry.js';
import { isRetryableDeleteFailure } from '../retryable-errors.js';
import { runDeleteAttempt } from '../../provisioning/providers/deletion-protection-compensation.js';
import { replaysAmbiguousCreate, replaysCreatedResource } from '../idempotent-create.js';
import { MAX_CAUSE_CHAIN_DEPTH } from '../retryable-errors/marks.js';
import { safeMsg } from '../../utils/display-safe.js';
import { CloudControlProvider } from '../../provisioning/cloud-control-provider.js';
import {
  CC_TOP_LEVEL_REMOVALS,
  declaresCcProperty,
} from '../../provisioning/cc-top-level-removals.js';
import { readOnlyRemovalRefusalOn } from '../../provisioning/cc-read-only-removal-proof.js';
import {
  leftUnsettledItemsOf,
  withLeftUnsettled,
  withUnsettledItems,
  withoutUnsettledProperties,
  withUnsettledProperties,
} from '../../state/unsettled-properties.js';
import {
  addedByFailedUpdateWarning,
  settleUnsettledPrevious,
  splitUnhandledRemovals,
} from '../unsettled-convergence.js';
import { type RollbackExecutorContext } from './types.js';
import { currentAttemptGuard } from './attempt-guard.js';
import { type RevertProof, withRevertedVersions } from '../same-content-versions.js';
import { keepRecordedIdentity } from '../recorded-identity-attributes.js';
import { safe } from './messages.js';
import { withoutVersionAttestation } from '../reference-provenance-record.js';
import { createOnlyByValueKeys } from '../../provisioning/write-only-refused-on-update.js';
import { markReplacedByRevert } from '../../provisioning/undeclared-unset-recapture.js';

/**
 * Retries total about 64s to cover the SQS 60s same-name cooldown and late name release by async
 * deletes.
 */
const RECREATE_RETRY_SCHEDULE = {
  maxRetries: 8,
  initialDelayMs: 2_000,
  maxDelayMs: 10_000,
} as const;

function refuseConvergedReadOnlyRemovals(
  provider: ResourceProvider,
  logicalId: string,
  resourceType: string,
  previous: Record<string, unknown>,
  sent: Record<string, unknown>,
  unsettled: ReadonlySet<string> | undefined
): void {
  if (unsettled === undefined) return;
  const rows = CC_TOP_LEVEL_REMOVALS.get(resourceType) ?? {};
  for (const name of unsettled) {
    // Cloud Control strips a null, so a null is a removal too.
    if (declaresCcProperty(sent[name]) || Object.hasOwn(rows, name)) continue;
    const refusal = readOnlyRemovalRefusalOn(resourceType, name, previous[name], previous);
    if (refusal === undefined || !(provider instanceof CloudControlProvider)) continue;
    throw new Error(
      `Rollback refused for ${safe(logicalId)} (${safe(resourceType)}): AWS holds ${safe(name)}, ` +
        `which the record names unsettled and the revert removes. ${refusal.cause}. Next: ${refusal.nextStep}, ` +
        `and deploy again.`
    );
  }
}

export async function updateWithRollbackRetry(
  provider: ResourceProvider,
  args: Parameters<ResourceProvider['update']>,
  logicalId: string,
  logger: RollbackExecutorContext['logger'],
  isInterrupted: (() => boolean) | undefined,
  secrets: RecordedSecretValues,
  mask: MaskerFn,
  logOnlyNeedles?: RecordedSecretValues,
  /** The caller built the previous side from AWS itself, so its unsettled names are not re-read. */
  previousSettled = false,
  /** Awaited right before every attempt's send; a throw ends the retries. */
  beforeSend?: () => Promise<void>
): Promise<ResourceUpdateResult | undefined> {
  const [, , resourceType, recordedDesired, recordedPrevious, context] = args;
  await currentAttemptGuard()?.admit({
    logicalId: args[0],
    physicalId: args[1],
    resourceType,
    kind: 'update',
    properties: [recordedDesired, recordedPrevious],
  });
  const desired = await convertReplayedScalars(resourceType, recordedDesired, [
    secrets,
    logOnlyNeedles,
  ]);
  const attempted =
    context?.unsettledForwardValues === undefined && context?.previousIsAttempted !== undefined;
  const forward = attempted ? recordedPrevious : context?.unsettledForwardValues;
  const previous = await settleUnsettledPrevious({
    provider,
    logicalId: args[0],
    physicalId: args[1],
    resourceType,
    recordedProperties: recordedPrevious,
    names: (previousSettled ? undefined : context?.unsettledProperties) ?? new Set(),
    ...(forward !== undefined && { sent: [forward] }),
    ...(attempted && { owned: desired }),
    previous: recordedPrevious,
    desired,
    ...(context?.unsettledItems !== undefined && { attemptedItems: context.unsettledItems }),
    observed: context?.restoredObservedProperties,
    warn: (message) => logger.warn(mask(message)),
  });
  const keeping = updateLeavingSharedIds(provider);
  const removal = prepareRemovalForUpdate(provider, resourceType, desired, previous);
  refuseConvergedReadOnlyRemovals(provider, args[0], resourceType, previous, removal.properties, context?.unsettledProperties); // prettier-ignore
  const revertArgs: Parameters<ResourceProvider['update']> = [
    args[0],
    args[1],
    resourceType,
    removal.properties,
    await convertReplayedScalars(resourceType, previous, [secrets, logOnlyNeedles]),
    { ...context, ...removal.context, runningOperationWaits: { count: 0 } },
  ];
  // An injected reset is sent but never recorded: the record keeps the template.
  const recorded = (result: ResourceUpdateResult | undefined): ResourceUpdateResult | undefined => {
    const unhandledByCause = splitUnhandledRemovals(
      removal.unhandled,
      recordedPrevious,
      context?.unsettledProperties ?? new Set()
    );
    if (unhandledByCause.removedFromTemplate.length > 0) {
      logger.warn(
        mask(
          removalWarning(logicalId, resourceType, unhandledByCause.removedFromTemplate, 'rollback')
        )
      );
    }
    if (unhandledByCause.addedByFailedUpdate.length > 0) {
      logger.warn(
        mask(
          addedByFailedUpdateWarning(logicalId, resourceType, unhandledByCause.addedByFailedUpdate)
        )
      );
    }
    return result === undefined ? undefined : withoutInjectedRemovals(result, removal.injected);
  };
  const attempt = async (
    send: () => Promise<ResourceUpdateResult>
  ): Promise<ResourceUpdateResult> => {
    await beforeSend?.();
    return await withCurrentResourceSecrets(secrets, send);
  };
  if (provider.disableOuterRetry) {
    return recorded(await attempt(() => keeping.update(...revertArgs)));
  }
  const maskedLogger = createMaskedRetryLogger(logger, mask);
  const shownId = safe(logicalId);
  const interrupt = (message: string) =>
    isInterrupted && { isInterrupted, onInterrupted: () => new Error(message) };
  // The inner retry must take no knobs: a custom classifier would replace the default transient
  // schedule.
  let unsettledFailures = 0;
  const resendDeadline = Date.now() + UNSETTLED_REVERT_RESEND_WINDOW_MS;
  const result = await withRetry(
    () =>
      withRetry(
        // Bind secrets inside the retry arrow, once per attempt.
        () => attempt(() => keeping.update(...revertArgs)),
        shownId,
        {
          logger: maskedLogger,
          ...(replaysCreatedResource(provider, resourceType) && { replayCreatedResource: true }),
          ...interrupt('Rollback interrupted while retrying a resource update'),
        }
      ),
    shownId,
    {
      ...UNSETTLED_REVERT_RETRY_SCHEDULE,
      ...(replaysCreatedResource(provider, resourceType) && { replayCreatedResource: true }),
      logger: maskedLogger,
      ...interrupt('Rollback interrupted while waiting for a resource to settle'),
      isRetryable: (_text, error) => {
        const code = unsettledUpdateErrorCode(error);
        if (code === undefined) return false;
        if (Date.now() >= resendDeadline) return false;
        if (++unsettledFailures <= UNSETTLED_REVERT_RETRY_SCHEDULE.maxRetries) {
          logger.info(
            safeMsg`  Rollback: ${shownId} has not settled from the update being reverted ` +
              safeMsg`(Cloud Control ${code}); re-sending the revert after a wait`
          );
        }
        return true;
      },
    }
  );
  return recorded(result);
}

/**
 * Rollback path only: Cloud Control UPDATE codes meaning the resource is still busy with an
 * earlier operation, so the revert is re-sent after a wait.
 */
const UNSETTLED_UPDATE_CC_ERROR_CODES: ReadonlySet<string> = new Set([
  'NotStabilized',
  'ResourceConflict',
]);

const UNSETTLED_REVERT_RETRY_SCHEDULE = {
  maxRetries: 4,
  initialDelayMs: 30_000,
  maxDelayMs: 60_000,
} as const;

const UNSETTLED_REVERT_RESEND_WINDOW_MS = 15 * 60_000;

export function isUnsettledUpdateFailure(error: unknown): boolean {
  return unsettledUpdateErrorCode(error) !== undefined;
}

function unsettledUpdateErrorCode(error: unknown): string | undefined {
  try {
    let current: unknown = error;
    for (
      let depth = 0;
      depth < MAX_CAUSE_CHAIN_DEPTH && typeof current === 'object' && current !== null;
      depth++
    ) {
      const link = current as { ccErrorCode?: unknown; ccOperation?: unknown; cause?: unknown };
      if (
        link.ccOperation === 'UPDATE' &&
        typeof link.ccErrorCode === 'string' &&
        UNSETTLED_UPDATE_CC_ERROR_CODES.has(link.ccErrorCode)
      ) {
        return link.ccErrorCode;
      }
      current = link.cause;
    }
  } catch {
    // Unreadable chain: not a known unsettled failure.
  }
  return undefined;
}

/**
 * Inner loop takes no knobs, or IAM-propagation retry is lost. `disableOuterRetry` skips both
 * loops. Bind secrets inside each `create` thunk.
 */
export async function createWithRollbackRetry(
  provider: ResourceProvider,
  create: () => Promise<ResourceCreateResult>,
  logicalId: string,
  logger: RollbackExecutorContext['logger'],
  isInterrupted: (() => boolean) | undefined,
  mask: MaskerFn,
  outer: {
    /** The first argument may be the joined cause chain: classify on it, never log or throw it. */
    isRetryable: (classificationText: string, error: unknown) => boolean;
    interruptedMessage: string;
    resourceType: string;
  }
): Promise<ResourceCreateResult> {
  if (provider.disableOuterRetry) {
    return await create();
  }
  const maskedLogger = createMaskedRetryLogger(logger, mask);
  const shownId = safe(logicalId);
  const recreate = (): Promise<ResourceCreateResult> =>
    withRetry(
      () =>
        withRetry(create, shownId, {
          logger: maskedLogger,
          ...(replaysAmbiguousCreate(provider, outer.resourceType) && {
            replayAmbiguousSocketError: true,
          }),
          ...(replaysCreatedResource(provider, outer.resourceType) && {
            replayCreatedResource: true,
          }),
          ...(isInterrupted && {
            isInterrupted,
            onInterrupted: () =>
              new Error('Rollback interrupted while retrying the replay re-create'),
          }),
        }),
      shownId,
      {
        ...RECREATE_RETRY_SCHEDULE,
        ...(replaysCreatedResource(provider, outer.resourceType) && {
          replayCreatedResource: true,
        }),
        logger: maskedLogger,
        ...(isInterrupted && {
          isInterrupted,
          onInterrupted: () => new Error(outer.interruptedMessage),
        }),
        isRetryable: outer.isRetryable,
      }
    );
  return await withCreateTokens(logicalId, recreate);
}

const ROLLBACK_DELETE_RETRY_SCHEDULE = {
  maxRetries: 3,
  initialDelayMs: 5_000,
  maxDelayMs: 8_000,
} as const;

/** Must stay the predicate that protection-flip compensation uses to predict a delete retry. */
function isRetryableRollbackDeleteError(classificationText: string, error: unknown): boolean {
  return isRetryableDeleteFailure(error, classificationText);
}

/**
 * With `removeProtection`, waits must not be interruptible: compensation assumes a retry follows
 * every non-final failure.
 */
export async function deleteWithRollbackRetry<T>(
  provider: Pick<ResourceProvider, 'disableOuterRetry'>,
  attempt: () => Promise<T>,
  logicalId: string,
  scope: {
    logger: RollbackExecutorContext['logger'];
    isInterrupted: (() => boolean) | undefined;
    mask: MaskerFn;
    removeProtection?: boolean;
  }
): Promise<T> {
  const removeProtection = scope.removeProtection === true;
  if (provider.disableOuterRetry) {
    return removeProtection ? await runDeleteAttempt(true, attempt) : await attempt();
  }
  let attempts = 0;
  // Asked once per attempt and kept: the compensation and the loop must act on the same answer.
  let retryFitsDeadline = (): boolean => true;
  const run = removeProtection
    ? () => {
        const sent = attempts++;
        let fits: boolean | undefined;
        const answer = (): boolean =>
          (fits ??= deadlineAllowsRetryAfter(
            Math.min(
              ROLLBACK_DELETE_RETRY_SCHEDULE.initialDelayMs * Math.pow(2, sent),
              ROLLBACK_DELETE_RETRY_SCHEDULE.maxDelayMs
            )
          ));
        retryFitsDeadline = answer;
        return runDeleteAttempt(
          () => sent >= ROLLBACK_DELETE_RETRY_SCHEDULE.maxRetries || !answer(),
          attempt
        );
      }
    : attempt;
  const { isInterrupted } = scope;
  return await withRetry(run, safe(logicalId), {
    ...ROLLBACK_DELETE_RETRY_SCHEDULE,
    logger: createMaskedRetryLogger(scope.logger, scope.mask),
    isRetryable: (text, error) =>
      isRetryableRollbackDeleteError(text, error) && retryFitsDeadline(),
    ...(!removeProtection && { stopAtResourceDeadline: true }),
    ...(!removeProtection &&
      isInterrupted && {
        isInterrupted,
        onInterrupted: () => new Error('Rollback interrupted while retrying a resource delete'),
      }),
  });
}

export function recordAfterRollbackUpdate(
  restored: ResourceState,
  result: ResourceUpdateResult | undefined,
  onDiffering?: (attribute: string) => void,
  proof?: RevertProof
): ResourceState {
  const recorded = withoutVersionAttestation(
    withoutNoEchoValueMacs(
      withUnsettledItems(
        withUnsettledProperties(
          withoutUnsettledProperties(
            recordAfterRollbackUpdateUnsettled(restored, result, onDiffering)
          ),
          withLeftUnsettled([], result)
        ),
        leftUnsettledItemsOf(result)
      ),
      result?.wasReplaced === true
    )
  );
  const record = withRevertedVersions(recorded, result?.wasReplaced === true ? undefined : proof);
  if (result?.wasReplaced !== true) return record;
  const { undeclaredWrittenKeys: _oldResourceNames, ...replaced } = record;
  return markReplacedByRevert(replaced as ResourceState);
}

/**
 * A revert never sends the value `noEchoValueMacs` describe: drop them so the next deploy
 * re-sends. Not for a key AWS takes only at create: it still holds that value.
 */
function withoutNoEchoValueMacs(record: ResourceState, replaced: boolean): ResourceState {
  if (record.noEchoValueMacs === undefined) return record;
  const { noEchoValueMacs, ...rest } = record;
  const createOnly = replaced
    ? []
    : createOnlyByValueKeys(record.resourceType, record.properties ?? {});
  const held = Object.entries(noEchoValueMacs).filter(([key]) => createOnly.includes(key));
  return (
    held.length > 0 ? { ...rest, noEchoValueMacs: Object.fromEntries(held) } : rest
  ) as ResourceState;
}

function recordAfterRollbackUpdateUnsettled(
  restored: ResourceState,
  result: ResourceUpdateResult | undefined,
  onDiffering: ((attribute: string) => void) | undefined
): ResourceState {
  if (result === undefined) return restored;
  if (result.childHoldsUnsentWork === true) return withChildRecordChanged(restored, 'unsettled');
  const returned = result.attributes;
  const replacedId =
    result.wasReplaced && typeof result.physicalId === 'string' && result.physicalId !== ''
      ? result.physicalId
      : undefined;
  const movedId =
    !result.wasReplaced &&
    // Cloud Control records only: an SDK record reverted through Cloud Control keeps its SDK id.
    restored.provisionedBy === 'cc-api' &&
    UPDATABLE_IDENTIFIER_FIELDS.has(restored.resourceType) &&
    typeof result.physicalId === 'string' &&
    result.physicalId !== '' &&
    result.physicalId !== restored.physicalId
      ? result.physicalId
      : undefined;
  if (
    !result.effectiveProperties &&
    returned === undefined &&
    replacedId === undefined &&
    movedId === undefined
  ) {
    return restored;
  }
  const idChanged = replacedId !== undefined && replacedId !== restored.physicalId;
  const { attributes: _removedResourceAttributes, ...withoutAttributes } = restored;
  return {
    ...(returned === undefined && idChanged ? withoutAttributes : restored),
    ...(replacedId !== undefined && { physicalId: replacedId }),
    ...(movedId !== undefined && { physicalId: movedId }),
    ...(result.effectiveProperties && {
      properties: copyClaimingProviderBag(result.effectiveProperties),
    }),
    ...(returned !== undefined && {
      attributes: result.wasReplaced
        ? { ...returned }
        : keepRecordedIdentity(
            restored.resourceType,
            restored.attributes,
            { ...restored.attributes, ...returned },
            onDiffering
          ),
    }),
  };
}

export function recordedPropertiesAfterReplayCreate(
  restored: Omit<ResourceState, 'observedProperties'>,
  result: ResourceCreateResult
): ResourceState['properties'] {
  return result.effectiveProperties === undefined
    ? restored.properties
    : copyClaimingProviderBag(result.effectiveProperties);
}

/** A plain spread drops the bag's redaction marks; carry them onto the copy. */
function copyClaimingProviderBag(properties: Record<string, unknown>): Record<string, unknown> {
  const copy = markLeafCertifiedBag({ ...properties });
  return isSameGenerationBag(properties) ? markSameGenerationBag(copy) : copy;
}

export async function preflightWithRollbackRetry(
  provider: ResourceProvider,
  preflight: () => Promise<void>,
  logicalId: string,
  logger: RollbackExecutorContext['logger'],
  isInterrupted: (() => boolean) | undefined,
  mask: MaskerFn
): Promise<void> {
  if (provider.disableOuterRetry) return await preflight();
  await withRetry(preflight, safe(logicalId), {
    logger: createMaskedRetryLogger(logger, mask),
    ...(isInterrupted && {
      isInterrupted,
      onInterrupted: () =>
        new Error("Rollback interrupted while retrying the replay re-create's pre-flight"),
    }),
  });
}

/**
 * Record the id the revert updated: the journaled previous id may name a resource that no longer
 * exists.
 */
export function restoredOnUpdatedId(prev: ResourceState, current: ResourceState): ResourceState {
  const restored =
    prev.physicalId === current.physicalId
      ? prev
      : { ...prev, physicalId: current.physicalId, attributes: current.attributes ?? {} };
  return keepingCommandMark(current, restored);
}

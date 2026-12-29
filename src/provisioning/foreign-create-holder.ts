import { ProvisioningError } from '../utils/error-handler.js';
import { markNonRetryable } from '../deployment/retryable-errors.js';
import { isAmbiguousOutcomeError } from '../deployment/retryable-errors/transient.js';
import { getPriorAttempts, markRefusedBeforeApplying } from '../deployment/prior-attempt-scope.js';
import { getStackRecords, type JournaledWrite } from '../deployment/stack-records-scope.js';
import { scalarText } from './comparable-scalars.js';
import { logicalIdShown } from './composite-id.js';
import { maskerOrIdentity, type MaskerFn } from './masked-retry-logger.js';
import { isAccessDeniedError } from './name-lookup.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { safeMsg } from '../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../utils/pasteable-command.js';

/**
 * Refuse a create that lands on an existing object unless this stack or its own prior attempt
 * holds it, or destroy would remove another owner's resource.
 */

export function stackRecordHoldingKey(
  replayingState: boolean,
  holds: (write: JournaledWrite) => boolean
): string | undefined {
  const view = getStackRecords();
  if (view === undefined) return undefined;
  const asText = <W extends JournaledWrite>(write: W): W => ({
    ...write,
    properties: scalarText(write.properties) as W['properties'],
  });
  const own = view.replacing;
  if (own && holds(asText(own[1]))) return logicalIdShown(own[0]);
  for (const [lid, record] of view.live()) {
    if (holds(asText(record))) return logicalIdShown(lid);
  }
  if (replayingState) {
    for (const write of view.journaledWrites?.() ?? []) {
      if (holds(asText(write))) return 'rolled-back write';
    }
  }
  return undefined;
}

/** A create whose answer was lost: the retry finds its own object, not somebody else's. */
export function notePossiblyLandedOn(error: unknown, logicalId: string): void {
  if (isAmbiguousOutcomeError(error)) getPriorAttempts(logicalId)?.notePossiblyLanded();
}

export async function ownAttemptLeft(logicalId: string, physicalId: string): Promise<boolean> {
  const lookup = getPriorAttempts(logicalId);
  if (lookup === undefined) return false;
  if (lookup.possiblyLanded()) return true;
  try {
    return (await lookup.provenOrphanIds?.())?.includes(physicalId) === true;
  } catch {
    return false;
  }
}

export function foreignHolderRefusal(
  message: string,
  resourceType: string,
  logicalId: string
): ProvisioningError {
  const refusal = markNonRetryable(new ProvisioningError(message, resourceType, logicalId));
  return getPriorAttempts(logicalId)?.possiblyLanded() === true
    ? refusal
    : markRefusedBeforeApplying(refusal);
}

/**
 * For a create AWS answers with an existing identical object: refuse one that no record of this
 * stack names. `find` answers the existing object's id; `physicalId` is that id where the template
 * alone gives it.
 */
export async function refuseExistingOutsideStack(input: {
  logger: { warn(message: string): void };
  logicalId: string;
  resourceType: string;
  physicalId?: string;
  /** What exists and what to do about it, unmasked. */
  what: string;
  readAction: string;
  replayingState: boolean;
  maskSecrets: MaskerFn | undefined;
  namesIt?: (recordedId: string) => boolean;
  find: () => Promise<string | undefined>;
}): Promise<void> {
  const { logicalId, resourceType, replayingState } = input;
  const recorded = (physicalId: string): boolean => {
    const namesIt = input.namesIt ?? ((id: string) => id === physicalId);
    const holds = (write: { resourceType: string; physicalId?: string | undefined }): boolean =>
      write.resourceType === resourceType &&
      typeof write.physicalId === 'string' &&
      namesIt(write.physicalId);
    if (stackRecordHoldingKey(replayingState, holds) !== undefined) return true;
    const view = getStackRecords();
    return [...(view?.recorded?.() ?? []), ...(view?.previous?.() ?? [])].some(([, record]) =>
      holds(record)
    );
  };
  if (input.physicalId !== undefined && recorded(input.physicalId)) return;
  const mask = maskerOrIdentity(input.maskSecrets);
  let found: string | undefined;
  try {
    found = await input.find();
  } catch (error) {
    if (isAccessDeniedError(error)) {
      input.logger.warn(
        mask(
          safeMsg`${logicalId}: could not check whether its ${resourceType} already exists outside this stack (${describeAwsFailure(error).summary}); creating anyway. Grant ${input.readAction} to the deploying principal to enable this check.`
        )
      );
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    const failure = new ProvisioningError(
      mask(
        `Failed to create ${logicalId}: could not check whether ${input.what} already exists: ` +
          describeAwsFailure(error).summary
      ),
      resourceType,
      logicalId,
      undefined,
      cause
    );
    throw getPriorAttempts(logicalId)?.possiblyLanded() === true
      ? failure
      : markRefusedBeforeApplying(failure);
  }
  if (found === undefined || recorded(found)) return;
  if (await ownAttemptLeft(logicalId, found)) return;
  if (replayingState) {
    input.logger.warn(mask(`${logicalId}: ${input.what} already exists; the rollback adopts it.`));
    return;
  }
  throw foreignHolderRefusal(
    mask(
      `Failed to create ${logicalId}: ${input.what} already exists. Nothing was sent: no record ` +
        `of this stack names it, and AWS would answer an identical create with it, so a later ` +
        `destroy would delete it. Delete the existing one first if it is no longer used, or ` +
        `adopt it with ${proseQuoted(cdkdRemedy('cdkd import'))}.`
    ),
    resourceType,
    logicalId
  );
}

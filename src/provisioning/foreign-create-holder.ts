import { ProvisioningError } from '../utils/error-handler.js';
import { markNonRetryable } from '../deployment/retryable-errors.js';
import { getPriorAttempts, markRefusedBeforeApplying } from '../deployment/prior-attempt-scope.js';
import { getStackRecords, type JournaledWrite } from '../deployment/stack-records-scope.js';
import { scalarText } from './comparable-scalars.js';
import { logicalIdShown } from './composite-id.js';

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

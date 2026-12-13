import { ProvisioningError } from '../utils/error-handler.js';
import { markNonRetryable } from '../deployment/retryable-errors.js';
import { getPriorAttempts, markRefusedBeforeApplying } from '../deployment/prior-attempt-scope.js';
import { getStackRecords, type JournaledWrite } from '../deployment/stack-records-scope.js';
import { scalarText } from './comparable-scalars.js';
import { logicalIdShown } from './composite-id.js';

/**
 * go-to-k/cdkd#7433: a CREATE whose API hands back, or takes over, an object
 * that already holds its key (an idempotent `CreateListener` on a taken port,
 * a `ReplaceNetworkAclAssociation` of a subnet another owner associated)
 * would record that object as this stack's, and the stack's destroy or
 * rollback would then remove it. CloudFormation refuses those creates
 * ("... already exists"); a provider asks these helpers who holds the key
 * before it sends anything, and refuses any holder they do not name.
 *
 * The holders a create may land on:
 * - a record of THIS stack: another logical id's (a construct moved or
 *   renamed is created under its new logical id before the old one is
 *   deleted, go-to-k/cdkd#7372), or this logical id's own, which a CREATE
 *   meets only as the old resource of its own create-first replacement (or,
 *   on a rollback replay, as the forward deploy's copy);
 * - on a rollback replay (`replayingState`), also the replayed journal's
 *   writes;
 * - this logical id's own leftover ({@link ownAttemptLeft}).
 */

/**
 * The record of this stack holding the key, shown for a message, or
 * `undefined` for none. `holds` reads one record or journaled write. No bound
 * view (a caller outside a deploy) is no holder.
 */
export function stackRecordHoldingKey(
  replayingState: boolean,
  holds: (write: JournaledWrite) => boolean
): string | undefined {
  const view = getStackRecords();
  if (view === undefined) return undefined;
  // go-to-k/cdkd#8038: a record's members read as text, as the converted bag
  // the caller compares them with spells a string member.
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

/**
 * Is `physicalId` what this logical id itself left: a create of THIS dispatch
 * that got no definite answer (`notePossiblyLanded`), or an id an earlier
 * failed create of it proved it left behind (`provenOrphanIds`)? An
 * unreadable journal is no evidence.
 */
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

/**
 * The refusal of a create whose key another owner holds: non-retryable, and
 * marked as applying nothing, so the journal keeps no bag of it, unless an
 * earlier create of this dispatch may have landed.
 */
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

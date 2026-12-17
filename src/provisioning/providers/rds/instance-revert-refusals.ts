import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { type ReplicaSourceChange, sameReplicaSource } from './read-replica.js';

interface ResourceNames {
  readonly resourceType: string;
  readonly logicalId: string;
  readonly physicalId: string;
}

/**
 * go-to-k/cdkd#8510: `cdkd drift` reads a DB instance's replica source back,
 * so it reports a replica promoted (or re-pointed) out of band. No call makes
 * an instance a replica again, so `drift --revert` refuses before any write,
 * as the DB cluster's revert refuses its replica source
 * (`cluster-revert-refusals.ts`): the update's warn-and-record path would write
 * the other keys and record the live absence, hiding the difference. The
 * previous side of a revert is the live read, whose source is an ARN; the
 * desired one may spell the same source bare or in another case.
 */
export function refuseUnrestorableReplicaSource(
  sourceChange: ReplicaSourceChange,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  own: { region?: string },
  { resourceType, logicalId, physicalId }: ResourceNames
): void {
  if (sourceChange.kind !== 'immutable') return;
  const unkept = sourceChange.keys.filter((key) => {
    const desired = properties[key];
    const live = previousProperties[key];
    return !(
      typeof desired === 'string' &&
      typeof live === 'string' &&
      sameReplicaSource(desired, live, own)
    );
  });
  if (unkept.length === 0) return;
  throw markNonRetryable(
    new ProvisioningError(
      `${resourceType} ${logicalId}: drift --revert cannot restore ${unkept.join(' and ')}: an instance becomes a read replica only when it is created, so one promoted or re-pointed out of band cannot be made a replica of its recorded source again. Nothing was changed. Replace the instance, or record the live value with ${proseQuoted(cdkdRemedy('cdkd drift', '--accept'))}`,
      resourceType,
      logicalId,
      physicalId
    )
  );
}

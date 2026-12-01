import type { UpdateContext } from '../../../types/resource.js';

/**
 * go-to-k/cdkd#7538: the retention period `update()` converges to when the
 * desired bag does not declare `RetentionPeriodHours`, or `undefined` to send
 * nothing.
 *
 * A template that removes the property sends nothing: CloudFormation keeps
 * the live retention (measured: 48 stayed 48). So a record without it says
 * nothing about the retention AWS holds, and the two callers that must still
 * converge read a snapshot of what AWS held instead:
 *
 * - a rollback revert (`replayingState`) of a failed record that declared a
 *   retention or left it unsettled: the RESTORED record's
 *   `restoredObservedProperties`;
 * - a template-path update finding the key UNSETTLED (go-to-k/cdkd#5487: a
 *   change of cdkd's own a failed deploy gave up on): the CURRENT record's
 *   `currentRecordObservedProperties`, which a failed update does not
 *   refresh, so it predates the attempt.
 *
 * Lowering the retention deletes the records older than the new period, so
 * with no usable reading (no snapshot, no value, a redacted or malformed one)
 * nothing is sent and a warning says so: never AWS's 24-hour default on a
 * guess. Any other caller (a plain removal, `cdkd drift --revert`) sends
 * nothing.
 */
export function absentRetentionTarget(
  context: UpdateContext | undefined,
  previousDeclared: boolean,
  warn: (message: string) => void,
  physicalId: string
): number | undefined {
  const unsettled = context?.unsettledProperties?.has('RetentionPeriodHours') === true;
  if (context?.replayingState === true) {
    // A failed record that neither declared nor touched it changed nothing.
    if (!previousDeclared && !unsettled) return undefined;
    return observedHours(context.restoredObservedProperties, warn, physicalId, 'restored');
  }
  if (!unsettled) return undefined;
  return observedHours(context?.currentRecordObservedProperties, warn, physicalId, 'unsettled');
}

function observedHours(
  snapshot: Readonly<Record<string, unknown>> | undefined,
  warn: (message: string) => void,
  physicalId: string,
  arm: 'restored' | 'unsettled'
): number | undefined {
  const observed = snapshot?.['RetentionPeriodHours'];
  // A redacted reading is a string, so the number test also refuses it.
  if (typeof observed === 'number' && Number.isInteger(observed) && observed > 0) {
    return observed;
  }
  warn(
    `Kinesis stream ${physicalId}: the ${arm === 'restored' ? 'restored template' : 'template'} ` +
      `declares no RetentionPeriodHours and cdkd recorded no usable pre-deploy reading of it, ` +
      `so the live retention period stays as it is. ` +
      `Declare RetentionPeriodHours to set it.`
  );
  return undefined;
}

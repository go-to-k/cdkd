import { safeMsg } from '../../../utils/display-safe.js';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';

/**
 * go-to-k/cdkd#7538: the `Handler` an `AWS::Lambda::Function` update sends to
 * `UpdateFunctionConfiguration`, or `undefined` when the handler is no change
 * of this update.
 *
 * - Declared: sent when it differs from the recorded handler.
 * - REMOVED by a template (`cdkd deploy`): nothing. CloudFormation keeps the
 *   live handler (real CloudFormation A/B, us-east-1: removing `Handler` from
 *   a zip function updated the stack in place and left the live handler as
 *   it was). An absent `Handler` member already means "no change" to the
 *   API, so this only stops the removal counting as a change that sends a
 *   call of its own.
 * - Absent from the record a rollback revert (`replayingState`) restores, and
 *   present on the failed deploy's: the handler AWS held after the restored
 *   record's own deploy, read from its `observedProperties`
 *   (`readCurrentState` emits it for a zip function). The record alone cannot
 *   say which handler ran before the failed deploy, since a kept removal
 *   leaves it undeclared. With no usable reading it sends nothing and warns:
 *   `replayingState` alone never licenses changing the live handler.
 *
 * `cdkd drift --revert` never reaches the removal arm: its desired bag is the
 * observed baseline over the live readback, which holds the handler.
 */
export function handlerToSend(args: {
  desired: unknown;
  previous: unknown;
  replayingState: boolean;
  restoredObservedProperties: Readonly<Record<string, unknown>> | undefined;
  logicalId: string;
  warn: (message: string) => void;
}): string | undefined {
  const { desired, previous } = args;
  if (desired == null) {
    if (previous == null || !args.replayingState) return undefined;
    const observed = args.restoredObservedProperties?.['Handler'];
    if (typeof observed === 'string' && observed !== '' && !isRedactedRecordedValue(observed)) {
      return observed === previous ? undefined : observed;
    }
    args.warn(
      safeMsg`${args.logicalId} (AWS::Lambda::Function): Handler is absent from the state being restored and cdkd recorded no usable pre-deploy reading of it, so the rollback keeps the handler the failed deploy applied. Declare Handler to set it.`
    );
    return undefined;
  }
  return desired === previous ? undefined : (desired as string);
}

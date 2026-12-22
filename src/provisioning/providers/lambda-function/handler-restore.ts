import { safeMsg } from '../../../utils/display-safe.js';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';

/**
 * A removed Handler keeps the live one (as CloudFormation). Replay restores the observed handler;
 * with none, send nothing.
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

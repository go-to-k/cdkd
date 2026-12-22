import { isRedactedRecordedValue } from '../../redacted-delete-address.js';
import { declaredIamPathMove } from './shared.js';

export interface PathReplay {
  restoredObservedProperties: Readonly<Record<string, unknown>> | undefined;
}

const IAM_PATH = /^\/(?:[!-~]*\/)?$/;
const IAM_PATH_MAX_LENGTH = 512;

const declares = (bag: Readonly<Record<string, unknown>>): boolean => bag['Path'] != null;

// CloudFormation keeps the live path when Path is removed; an explicit / against no recorded Path
// is still a move.
export function pathToSend(
  properties: Readonly<Record<string, unknown>>,
  previousProperties: Readonly<Record<string, unknown>>,
  replay: PathReplay | undefined,
  warn: (message: string) => void,
  label: string
): string | undefined {
  if (declares(properties)) {
    return declaredIamPathMove(previousProperties['Path'], properties['Path']);
  }
  if (replay === undefined || !declares(previousProperties)) return undefined;
  const observed = replay.restoredObservedProperties?.['Path'];
  if (
    typeof observed === 'string' &&
    !isRedactedRecordedValue(observed) &&
    observed.length <= IAM_PATH_MAX_LENGTH &&
    IAM_PATH.test(observed)
  ) {
    return observed;
  }
  warn(
    `${label}: the restored template declares no Path and cdkd recorded no usable pre-deploy ` +
      `reading of it, so the principal stays at the path the failed deploy moved it to. ` +
      `Declare Path to set it.`
  );
  return undefined;
}

import { safeMsg } from '../../utils/display-safe.js';
import { isRedactedRecordedValue } from '../redacted-delete-address.js';

export interface DescriptionReplay {
  restoredObservedProperties: Readonly<Record<string, unknown>> | undefined;
}

/**
 * CloudFormation keeps a removed Description live; only a rollback revert restores it from the
 * observed snapshot ('' if AWS had none).
 */
export function descriptionToSend(
  properties: Readonly<Record<string, unknown>>,
  previousProperties: Readonly<Record<string, unknown>>,
  replay: DescriptionReplay | undefined,
  warn: (message: string) => void,
  logicalId: string
): string | undefined {
  const declared = properties['Description'];
  if (declared !== undefined) return declared as string;
  if (replay === undefined) return undefined;
  const failed = previousProperties['Description'];
  if (typeof failed !== 'string') return undefined;
  const snapshot = replay.restoredObservedProperties;
  if (snapshot !== undefined) {
    if (!Object.hasOwn(snapshot, 'Description')) return failed === '' ? undefined : '';
    const observed = snapshot['Description'];
    if (typeof observed === 'string' && !isRedactedRecordedValue(observed)) {
      return observed === failed ? undefined : observed;
    }
  }
  warn(
    safeMsg`AppConfig Environment ${logicalId}: the restored template declares no Description ` +
      `and cdkd recorded no usable pre-deploy reading of it, so the description the failed ` +
      `deploy set stays. Declare Description to set it.`
  );
  return undefined;
}

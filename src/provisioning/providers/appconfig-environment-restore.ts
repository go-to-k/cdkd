import { safeMsg } from '../../utils/display-safe.js';
import { isRedactedRecordedValue } from '../redacted-delete-address.js';

/** What a rollback revert hands {@link descriptionToSend}; `undefined` on every other caller. */
export interface DescriptionReplay {
  restoredObservedProperties: Readonly<Record<string, unknown>> | undefined;
}

/**
 * go-to-k/cdkd#7538: the `Description` an `AWS::AppConfig::Environment`
 * update sends, or `undefined` to send nothing.
 *
 * A declared value is sent as it is. A TEMPLATE that removes it sends
 * nothing: CloudFormation updates the environment in place and keeps the live
 * text (real CloudFormation A/B: "desc A" stayed), and `UpdateEnvironment`
 * leaves an omitted `Description` as it is. So a record without it says
 * nothing about what AWS held before a failed deploy, and only a rollback
 * revert (`replayingState`) sends anything for an absent side — what AWS held
 * after the RESTORED record's deploy, read from its `observedProperties`
 * (`UpdateContext.restoredObservedProperties`, where `readCurrentState` emits
 * `Description` whenever `GetEnvironment` returns one):
 *
 * - the failed deploy declared no string: it sent nothing, so there is
 *   nothing to put back;
 * - the snapshot holds a string: send it back, unless it is the text the
 *   failed deploy declared (nothing changed);
 * - the snapshot omits it: AWS held none, so send `''` (AppConfig has no call
 *   that unsets it; `GetEnvironment` then reports `""`);
 * - no snapshot (a record older than the capture), or an unusable / redacted
 *   value: send nothing and say so — `replayingState` alone never licenses
 *   changing the live text.
 *
 * `cdkd drift --revert` never reaches the absent arm with a kept value: its
 * desired bag overlays the observed baseline, which carries the live text.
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

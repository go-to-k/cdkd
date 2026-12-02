import { isRedactedRecordedValue } from '../../redacted-delete-address.js';
import { iamPathOf } from './shared.js';

/**
 * go-to-k/cdkd#7538: the `NewPath` an `AWS::IAM::User` / `AWS::IAM::Group`
 * update sends (`UpdateUser` / `UpdateGroup`), or `undefined` to send none.
 *
 * A TEMPLATE that removes `Path` sends nothing: CloudFormation updates the
 * principal in place and keeps the live path (real CloudFormation A/B: a
 * user and a group at `/a/` stayed at `/a/`, same UserId / GroupId). So a
 * record without `Path` says nothing about where the principal lives, and:
 *
 * - a declared `Path` is sent whenever the recorded side declares none or a
 *   different one: an absent recorded side may be a kept removal, the
 *   principal still at the old path, so an explicit `/` against none moves it;
 * - only a rollback revert (`replayingState`) of a failed deploy that
 *   declared a `Path` sends anything for an absent desired side — what AWS
 *   held after the RESTORED record's deploy, read from its
 *   `observedProperties` (`UpdateContext.restoredObservedProperties`, where
 *   `readCurrentState` always emits `Path`, IAM returning one for every
 *   principal);
 * - no snapshot (a record older than the capture), or an unusable / redacted
 *   value: send nothing and say so — `replayingState` alone never licenses
 *   moving the principal.
 *
 * `cdkd drift --revert` never reaches the absent arm with a moved principal:
 * its desired bag overlays the baseline on the live readback, which always
 * carries `Path`.
 */

/** What a rollback revert hands `pathToSend`; `undefined` on every other caller. */
export interface PathReplay {
  restoredObservedProperties: Readonly<Record<string, unknown>> | undefined;
}

/** IAM's path constraint: `/`, or `/.../` of printable ASCII, at most 512 characters. */
const IAM_PATH = /^\/(?:[!-~]*\/)?$/;
const IAM_PATH_MAX_LENGTH = 512;

const declares = (bag: Readonly<Record<string, unknown>>): boolean => bag['Path'] != null;

/**
 * @param warn called (once) when a rollback revert keeps the live path for
 *   want of a usable reading.
 * @param label `IAM user <name>` / `IAM group <name>`, already masked.
 */
export function pathToSend(
  properties: Readonly<Record<string, unknown>>,
  previousProperties: Readonly<Record<string, unknown>>,
  replay: PathReplay | undefined,
  warn: (message: string) => void,
  label: string
): string | undefined {
  if (declares(properties)) {
    const desired = iamPathOf(properties['Path']);
    if (declares(previousProperties) && iamPathOf(previousProperties['Path']) === desired) {
      return undefined;
    }
    return desired;
  }
  // A template removal, or a failed record that declared none: AWS keeps it.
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

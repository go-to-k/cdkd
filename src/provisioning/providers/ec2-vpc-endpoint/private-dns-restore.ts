import { safeMsg } from '../../../utils/display-safe.js';
import { readBoolean } from './shape.js';

/** What a rollback revert hands {@link restoredPrivateDns}; `undefined` on every other caller. */
export interface PrivateDnsReplay {
  restoredObservedProperties: Readonly<Record<string, unknown>> | undefined;
}

/**
 * go-to-k/cdkd#7538: the `PrivateDnsEnabled` an `AWS::EC2::VPCEndpoint`
 * update sends when the desired bag does not declare it, or `undefined` to
 * send nothing.
 *
 * A TEMPLATE that removes it sends nothing: CloudFormation updates the
 * endpoint in place and keeps the live value (real CloudFormation A/B on an
 * Interface endpoint: `true` stayed `true`, `false` stayed `false`). So a
 * record without it says nothing about what AWS held before a failed deploy,
 * and only a rollback revert (`replayingState`) sends anything for an absent
 * side — what AWS held after the RESTORED record's deploy, read from its
 * `observedProperties` (`UpdateContext.restoredObservedProperties`, where
 * `readCurrentState` emits `PrivateDnsEnabled` whenever EC2 returns it):
 *
 * - the failed deploy declared nothing usable: it sent nothing, so there is
 *   nothing to put back;
 * - the snapshot holds a boolean: send it back, unless it is the value the
 *   failed deploy declared (nothing changed);
 * - no snapshot (a record older than the capture), or an unusable / redacted
 *   value: send nothing and say so — `replayingState` alone never licenses
 *   changing the live setting.
 *
 * `cdkd drift --revert` never reaches the absent arm with a kept value: its
 * desired bag overlays the observed baseline, which carries the live flag.
 */
export function restoredPrivateDns(
  previousProperties: Readonly<Record<string, unknown>>,
  replay: PrivateDnsReplay | undefined,
  warn: (message: string) => void,
  logicalId: string
): boolean | undefined {
  if (replay === undefined) return undefined;
  const failed = readBoolean(previousProperties['PrivateDnsEnabled']);
  if (failed.kind !== 'usable') return undefined;
  const observed = replay.restoredObservedProperties?.['PrivateDnsEnabled'];
  if (typeof observed === 'boolean') {
    return observed === failed.value ? undefined : observed;
  }
  warn(
    safeMsg`VPC endpoint ${logicalId}: the restored template declares no PrivateDnsEnabled and cdkd ` +
      `recorded no usable pre-deploy reading of it, so whatever private DNS setting the ` +
      `failed deploy left stays. Declare PrivateDnsEnabled to set it.`
  );
  return undefined;
}

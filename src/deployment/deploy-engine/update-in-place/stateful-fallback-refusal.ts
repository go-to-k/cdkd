import {
  recordedProtectionNote,
  type recordedProtectionEvidence,
} from '../../../provisioning/recorded-protection.js';
import {
  renderStatefulReason,
  type isStatefulRecreateTargetForReplace,
} from '../../../provisioning/stateful-types.js';
import { safeMsg } from '../../../utils/display-safe.js';

/** Said before the deploy when the plan knows the update is refused, else during it. */
export function statefulFallbackRefusal(
  logicalId: string,
  resourceType: string,
  reason: NonNullable<ReturnType<typeof isStatefulRecreateTargetForReplace>>,
  protection: ReturnType<typeof recordedProtectionEvidence>
): string {
  return (
    safeMsg`${logicalId} (${resourceType}) cannot be updated in place by the ` +
    `provisioning layer it routes through, so applying this change would ` +
    `DELETE + CREATE it — but it is a stateful resource: ` +
    safeMsg`${renderStatefulReason(reason)}. ` +
    (protection
      ? safeMsg`${recordedProtectionNote(protection, '--force-stateful-recreation')} ` +
        `Or change the resource's definition to avoid the update.`
      : `Re-run with --force-stateful-recreation to confirm the data loss, or ` +
        `change the resource definition to avoid the update.`)
  );
}

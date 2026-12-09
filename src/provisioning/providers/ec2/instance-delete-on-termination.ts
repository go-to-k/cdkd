import { coerceCfnBoolean } from '../../config-shape.js';
import type { UpdateContext } from '../../../types/resource.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { refusedBeforeApplying } from './instance-support.js';

/** One `ModifyInstanceAttribute` BlockDeviceMappings entry. */
export interface DeleteOnTerminationFlip {
  DeviceName: string;
  DeleteOnTermination: boolean;
}

/** Who the refusal and the warning name. */
export interface DeleteOnTerminationSite {
  logicalId: string;
  physicalId: string;
  resourceType: string;
  warn: (message: string) => void;
}

type Bag = Record<string, unknown>;

const isBag = (v: unknown): v is Bag => typeof v === 'object' && v !== null && !Array.isArray(v);

const ebsOf = (mapping: unknown): Bag | undefined => {
  const ebs = isBag(mapping) ? mapping['Ebs'] : undefined;
  return isBag(ebs) ? ebs : undefined;
};

const declares = (ebs: Bag | undefined): boolean =>
  ebs !== undefined && ebs['DeleteOnTermination'] != null;

/**
 * go-to-k/cdkd#7905: the `ModifyInstanceAttribute` flips a
 * `BlockDeviceMappings[].Ebs.DeleteOnTermination`-only change of an
 * `AWS::EC2::Instance` sends. Only called once
 * `blockDeviceMappingsDifferOnlyInDeleteOnTermination` holds, so both lists
 * name the same devices in the same order; any other change replaces the
 * instance (go-to-k/cdkd#5446), and the new one is launched with the
 * create path's `DeleteOnTermination: true` default for an omitted member.
 *
 * No absent member is ever sent as a default here (cdkd used to send `true`,
 * arming a volume declared `false` for deletion):
 *
 * - A DECLARED value is sent when the recorded side declares none or a
 *   different one. A record without the member says nothing certain about the
 *   live flag (a rollback below may have kept or restored a value), so an
 *   explicit `true` against none is sent rather than assumed.
 * - A TEMPLATE that removes a recorded `false` (or unreadable) member, its
 *   `Ebs` kept, is refused before any call: CloudFormation FAILS that update (real A/B, us-east-1, #7683 batch
 *   8: `Ebs: { VolumeSize, VolumeType, DeleteOnTermination: false }` -> the
 *   member removed is `UpdateFailed` with a handler `InternalFailure`, rolled
 *   back, the volume still `false`; reproduced twice), as it fails the
 *   removal of `DisableApiTermination`, `InstanceInitiatedShutdownBehavior`,
 *   `EbsOptimized` and a `PrivateDnsNameOptions` member, which this provider
 *   refuses the same way. A removed recorded `true` sends nothing: the
 *   volume keeps the launch default, so no flag changes (that removal is
 *   unmeasured on CloudFormation).
 * - A rollback revert (`replayingState`) to a record without the member,
 *   where the failed deploy declared it, cannot be refused (the user cannot
 *   edit a state record): it sends what EC2 reported after the RESTORED
 *   record's deploy, read from its `observedProperties`
 *   (`UpdateContext.restoredObservedProperties`; `readCurrentState` emits the
 *   live flag of every declared EBS device). With no usable reading (no
 *   snapshot, no single matching device, a non-boolean value) nothing is
 *   sent, and a warning says the volume keeps the flag the failed deploy set.
 * - `cdkd drift --revert` (`desiredFromAwsReadback`) never removes a member:
 *   its desired bag overlays the baseline on the live readback, which carries
 *   the flag, so an absent one there sends nothing rather than being refused.
 */
export function planDeleteOnTerminationFlips(
  after: readonly unknown[],
  before: readonly unknown[],
  context: UpdateContext | undefined,
  site: DeleteOnTerminationSite
): DeleteOnTerminationFlip[] {
  const { logicalId, physicalId, resourceType } = site;
  const flips: DeleteOnTerminationFlip[] = [];
  const removed: string[] = [];
  const unreadable: string[] = [];
  const unrestored: string[] = [];
  after.forEach((mapping, i) => {
    const deviceName = isBag(mapping) ? mapping['DeviceName'] : undefined;
    const ebs = ebsOf(mapping);
    const recordedEbs = ebsOf(before[i]);
    if (typeof deviceName !== 'string' || ebs === undefined) return;
    if (declares(ebs)) {
      const want = coerceCfnBoolean(ebs['DeleteOnTermination']);
      if (want === undefined) {
        unreadable.push(deviceName);
        return;
      }
      const had = declares(recordedEbs)
        ? coerceCfnBoolean(recordedEbs!['DeleteOnTermination'])
        : undefined;
      if (had !== want) flips.push({ DeviceName: deviceName, DeleteOnTermination: want });
      return;
    }
    // The desired side omits the member: never send a default for it.
    if (!declares(recordedEbs) || context?.desiredFromAwsReadback === true) return;
    if (context?.replayingState !== true) {
      // Only the removal of a recorded `false` (or an unreadable value) is
      // refused: that is the measured CloudFormation failure, and sending
      // nothing would leave a record that no longer says the volume is kept.
      // A recorded `true` removal sends nothing: the volume keeps `true`, the
      // launch default, so nothing about it changes (unmeasured on
      // CloudFormation; no data-safety effect either way).
      if (coerceCfnBoolean(recordedEbs!['DeleteOnTermination']) !== true) removed.push(deviceName);
      return;
    }
    const observed = observedDeleteOnTermination(context.restoredObservedProperties, deviceName);
    if (observed === undefined) {
      unrestored.push(deviceName);
      return;
    }
    if (observed !== coerceCfnBoolean(recordedEbs!['DeleteOnTermination'])) {
      flips.push({ DeviceName: deviceName, DeleteOnTermination: observed });
    }
  });
  if (unreadable.length > 0) {
    throw refusedBeforeApplying(
      new ProvisioningError(
        safeMsg`${logicalId} (${resourceType}): BlockDeviceMappings Ebs.DeleteOnTermination of ${unreadable.join(', ')} is neither true nor false. Set it to true or false. The instance was not updated.`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }
  if (removed.length > 0) {
    throw refusedBeforeApplying(
      new ProvisioningError(
        safeMsg`${logicalId} (${resourceType}): BlockDeviceMappings Ebs.DeleteOnTermination of ${removed.join(', ')} was removed from the template, and CloudFormation fails that update for an existing instance. Keep it declared (set it to the value the volume has to leave it unchanged). The instance was not updated.`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }
  if (unrestored.length > 0) {
    site.warn(
      safeMsg`${logicalId} (${resourceType}): the state being restored does not declare BlockDeviceMappings Ebs.DeleteOnTermination of ${unrestored.join(', ')}, and cdkd recorded no usable reading of it from that state's deploy, so the rollback leaves it at the value the failed deploy set. Declare DeleteOnTermination to set it.`
    );
  }
  return flips;
}

/** The `DeleteOnTermination` a restored record's snapshot read for `deviceName`, when usable. */
function observedDeleteOnTermination(
  observed: Readonly<Record<string, unknown>> | undefined,
  deviceName: string
): boolean | undefined {
  const mappings = observed?.['BlockDeviceMappings'];
  if (!Array.isArray(mappings)) return undefined;
  const matches = mappings.filter((m) => isBag(m) && m['DeviceName'] === deviceName);
  if (matches.length !== 1) return undefined;
  // A redaction mask is a string, so a boolean here is a real reading.
  const value = ebsOf(matches[0])?.['DeleteOnTermination'];
  return typeof value === 'boolean' ? value : undefined;
}

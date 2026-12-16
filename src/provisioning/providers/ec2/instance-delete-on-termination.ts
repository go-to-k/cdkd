import { isDeepStrictEqual } from 'node:util';
import { coerceCfnBoolean } from '../../config-shape.js';
import { scalarsAsStrings } from '../../../analyzer/replacement-rules/predicates.js';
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

const sameValue = (a: unknown, b: unknown): boolean =>
  isDeepStrictEqual(scalarsAsStrings(a), scalarsAsStrings(b));

/**
 * go-to-k/cdkd#8452: each `after` mapping's partner in `before`, by
 * `DeviceName`, `undefined` where `before` has none. A device names one
 * mapping, and a template may list its devices in any order (DescribeInstances
 * returns its own). Only when a name is missing (an unresolved intrinsic) or
 * repeated on either side does it fall back to position.
 */
export function pairBlockDeviceMappings(
  after: readonly unknown[],
  before: readonly unknown[]
): unknown[] {
  const names = (list: readonly unknown[]): Array<string | undefined> =>
    list.map((m) =>
      isBag(m) && typeof m['DeviceName'] === 'string' ? m['DeviceName'] : undefined
    );
  const usable = (list: Array<string | undefined>): list is string[] =>
    list.every((n) => n !== undefined) && new Set(list).size === list.length;
  const afterNames = names(after);
  const beforeNames = names(before);
  if (!usable(afterNames) || !usable(beforeNames)) return after.map((_, i) => before[i]);
  const byName = new Map(beforeNames.map((n, i) => [n, before[i]]));
  return afterNames.map((n) => byName.get(n));
}

/**
 * go-to-k/cdkd#8452: `cdkd drift --revert`'s counterpart of
 * `blockDeviceMappingsDifferOnlyInDeleteOnTermination`, which compares two
 * templates by position. Here `read` is the instance read (DescribeInstances'
 * order, every member DescribeVolumes fills) and `desired` the drift baseline
 * (a template's order and declared members, or an observed capture). True
 * when every mapping pairs by device ({@link pairBlockDeviceMappings}) and
 * every member the DESIRED side declares, `Ebs.DeleteOnTermination` aside,
 * equals the read's. A member only the read holds is not compared: the
 * baseline leaves it to AWS (go-to-k/cdkd#8444), and this is a gate only:
 * {@link planDeleteOnTerminationFlips} still sends only a flag the desired
 * side declares. A desired mapping with no `Ebs` that the read cannot hold
 * (`NoDevice`, `VirtualName`; go-to-k/cdkd#8438) needs no partner; any other
 * unpaired mapping, on either side, is a difference.
 */
export function revertMappingsDifferOnlyInDeleteOnTermination(
  read: unknown,
  desired: unknown
): boolean {
  if (!Array.isArray(read) || !Array.isArray(desired)) return false;
  const partners = pairBlockDeviceMappings(desired, read);
  const paired = new Set<unknown>();
  const unreported = (m: Bag): boolean =>
    m['Ebs'] == null && (m['NoDevice'] != null || m['VirtualName'] != null);
  const matches = desired.every((want, i) => {
    const have = partners[i];
    if (!isBag(want)) return false;
    if (have === undefined) return unreported(want);
    if (!isBag(have) || paired.has(have)) return false;
    paired.add(have);
    if ((want['Ebs'] == null) !== (have['Ebs'] == null)) return false;
    return Object.entries(want).every(([key, value]) => {
      if (value === undefined) return true;
      if (key !== 'Ebs') return sameValue(value, have[key]);
      const haveEbs = ebsOf(have);
      if (!isBag(value) || haveEbs === undefined) return false;
      return Object.entries(value).every(
        ([member, v]) =>
          member === 'DeleteOnTermination' || v === undefined || sameValue(v, haveEbs[member])
      );
    });
  });
  return matches && read.every((m) => paired.has(m));
}

// cfn-verdict: ec2-instance-delete-on-termination-removal (dated in scripts/cfn-verdicts.ts, #8006)
/**
 * go-to-k/cdkd#7905: the `ModifyInstanceAttribute` flips a
 * `BlockDeviceMappings[].Ebs.DeleteOnTermination`-only change of an
 * `AWS::EC2::Instance` sends. Only called once
 * `blockDeviceMappingsDifferOnlyInDeleteOnTermination` holds (on a drift
 * revert, {@link revertMappingsDifferOnlyInDeleteOnTermination}), so both
 * lists name the same devices; each mapping is paired with its recorded one
 * by {@link pairBlockDeviceMappings}, never by position alone (a template's
 * order is not the read's, go-to-k/cdkd#8452). Any other change replaces the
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
 * - A TEMPLATE that removes a declared member (`true` or `false`), its `Ebs`
 *   kept, is refused before any call: CloudFormation FAILS that update (real
 *   A/B, us-east-1, #7683 batch 8: `Ebs: { VolumeSize, VolumeType,
 *   DeleteOnTermination: false }` -> the member removed, and the same from an
 *   explicit `true`, are each `UpdateFailed` with a handler `InternalFailure`
 *   ("request" is null), rolled back, the volume unchanged; each reproduced
 *   twice). This provider refuses the removal of `EbsOptimized` and of a
 *   `PrivateDnsNameOptions.HostnameType` the same way (each needs a stop).
 *   A declared value that reads as neither boolean is refused too.
 * - A rollback revert (`replayingState`) to a record without the member,
 *   where the failed deploy declared it, or to a record declaring an
 *   unreadable value, cannot be refused (the user cannot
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
  const recorded = pairBlockDeviceMappings(after, before);
  after.forEach((mapping, i) => {
    const deviceName = isBag(mapping) ? mapping['DeviceName'] : undefined;
    const ebs = ebsOf(mapping);
    const recordedEbs = ebsOf(recorded[i]);
    if (typeof deviceName !== 'string' || ebs === undefined) return;
    const had = declares(recordedEbs)
      ? coerceCfnBoolean(recordedEbs!['DeleteOnTermination'])
      : undefined;
    if (declares(ebs)) {
      const want = coerceCfnBoolean(ebs['DeleteOnTermination']);
      if (want !== undefined) {
        if (had !== want) flips.push({ DeviceName: deviceName, DeleteOnTermination: want });
        return;
      }
      // An unreadable value a STATE-borne bag declares cannot be refused:
      // the user cannot edit it. `drift --revert` sends nothing for the
      // device (it has no snapshot to restore from); a rollback revert takes
      // the snapshot arm below.
      if (context?.desiredFromAwsReadback === true) return;
      if (context?.replayingState !== true) {
        unreadable.push(deviceName);
        return;
      }
    } else {
      // The desired side omits the member: never send a default for it.
      if (!declares(recordedEbs) || context?.desiredFromAwsReadback === true) return;
      if (context?.replayingState !== true) {
        removed.push(deviceName);
        return;
      }
    }
    const observed = observedDeleteOnTermination(context?.restoredObservedProperties, deviceName);
    if (observed === undefined) {
      unrestored.push(deviceName);
      return;
    }
    if (observed !== had) flips.push({ DeviceName: deviceName, DeleteOnTermination: observed });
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
  // cfn-verdict: ec2-instance-delete-on-termination-removal (dated in scripts/cfn-verdicts.ts, #8006)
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
      safeMsg`${logicalId} (${resourceType}): the state being restored declares no readable BlockDeviceMappings Ebs.DeleteOnTermination for ${unrestored.join(', ')}, and cdkd recorded no usable reading of it from that state's deploy, so the rollback leaves it at the value the failed deploy set. Declare DeleteOnTermination to set it.`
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

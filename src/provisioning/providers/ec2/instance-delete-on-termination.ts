import { isDeepStrictEqual } from 'node:util';
import { coerceCfnBoolean } from '../../config-shape.js';
import { scalarsAsStrings } from '../../../analyzer/replacement-rules/predicates.js';
import type { UpdateContext } from '../../../types/resource.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { refusedBeforeApplying } from './instance-support.js';
import { declaresLaunchTemplate, projectInstanceEbsRead } from './instance-drift-ebs.js';
import type { ArmedVolume, DetectedInstanceVolumes } from './instance-volume-identity.js';
import type { EC2Client } from '@aws-sdk/client-ec2';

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
 * templates by position. `read` is the instance read AS THE DRIFT COMPARISON
 * SEES IT: `projectInstanceEbsRead` (go-to-k/cdkd#8444) has dropped each
 * member the baseline leaves to AWS while it holds the launch's value, so
 * what remains is the read's real difference from a launch of `desired`.
 * `desired` is the drift baseline (a template's order and declared members,
 * or an observed capture). True when every mapping pairs by device
 * ({@link pairBlockDeviceMappings}) and the two agree in every member on
 * either side but `Ebs.DeleteOnTermination`: a member the read keeps and the
 * baseline lacks (a volume replaced out of band with another size, type or
 * snapshot) is a difference, so no flag is sent for that volume. A desired
 * mapping with no `Ebs` that the read cannot hold (`NoDevice`,
 * `VirtualName`; go-to-k/cdkd#8438) needs no partner; any other unpaired
 * mapping, on either side, is a difference.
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
  const sameBut = (a: Bag, b: Bag, skip: string): boolean =>
    [...new Set([...Object.keys(a), ...Object.keys(b)])].every(
      (key) => key === skip || sameValue(a[key], b[key])
    );
  const matches = desired.every((want, i) => {
    const have = partners[i];
    if (!isBag(want)) return false;
    if (have === undefined) return unreported(want);
    if (!isBag(have)) return false;
    paired.add(have);
    if (!sameBut(want, have, 'Ebs')) return false;
    if (want['Ebs'] == null && have['Ebs'] == null) return true;
    const wantEbs = ebsOf(want);
    const haveEbs = ebsOf(have);
    return (
      wantEbs !== undefined &&
      haveEbs !== undefined &&
      sameBut(wantEbs, haveEbs, 'DeleteOnTermination')
    );
  });
  return matches && read.every((m) => paired.has(m));
}

/** go-to-k/cdkd#8452: why a revert changed no flag on a read missing a volume's details. */
export function unreadVolumeReason(): string {
  return `drift --revert could not read the volume details of every BlockDeviceMappings device (a volume was gone when it was described), so no Ebs.DeleteOnTermination is changed. Run ${proseQuoted(cdkdRemedy('cdkd drift', '--revert'))} again.`;
}

/**
 * go-to-k/cdkd#8452: on a drift revert, the read's mappings as the drift
 * comparison saw them ({@link revertMappingsDifferOnlyInDeleteOnTermination}),
 * projected against the record's template
 * (`UpdateContext.revertTemplateProperties`; the baseline stands in when it
 * is absent); `undefined` elsewhere. Stricter than the comparison where a write
 * needs proof: with the AMI unknown, an empty `SnapshotId` is not taken as
 * the launch's, and a read missing a volume's details is `false`, which the
 * gate refuses.
 */
export async function revertComparedMappings(
  provider: {
    ec2Client: EC2Client;
    logger: { debug(message: string): void; warn(message: string): void };
  },
  logicalId: string,
  desired: Record<string, unknown>,
  read: Record<string, unknown>,
  context: UpdateContext | undefined
): Promise<unknown> {
  if (context?.desiredFromAwsReadback !== true) return undefined;
  if (context.changedProperties?.has('BlockDeviceMappings') === false) return undefined;
  const recorded = desired['BlockDeviceMappings'];
  const live = read['BlockDeviceMappings'];
  if (!Array.isArray(recorded) || !Array.isArray(live)) return live;
  // A volume DescribeVolumes did not describe (`InvalidVolume.NotFound` drops
  // every device's details, `read-instance-state.ts`) proves nothing about
  // what is at its device: `false` makes the gate refuse.
  const described = (m: unknown): boolean => {
    const ebs = ebsOf(m);
    return ebs === undefined || (ebs['VolumeSize'] != null && ebs['VolumeType'] != null);
  };
  if (!live.every(described)) {
    provider.logger.warn(safeMsg`${logicalId} (AWS::EC2::Instance): ${unreadVolumeReason()}`);
    return false;
  }
  // As detection's `templateOf`: the record's template whenever it is handed
  // over (no list there declares no member, and its `LaunchTemplate` still
  // counts); the baseline stands in only when it is not.
  const given = context.revertTemplateProperties;
  const template: Bag = given !== undefined ? { ...given } : desired;
  return projectInstanceEbsRead(
    { ec2: () => provider.ec2Client, debug: (m) => provider.logger.debug(m) },
    recorded,
    live,
    template['BlockDeviceMappings'],
    read['ImageId'],
    declaresLaunchTemplate(template),
    true
  );
}

/** go-to-k/cdkd#8452 / #8463: the reason a `true` flip was not sent, with its next step. */
export function armingWithheldReason(devices: readonly string[], why: string): string {
  return safeMsg`BlockDeviceMappings Ebs.DeleteOnTermination was not set to true on ${devices.join(', ')}: ${why}, so cdkd cannot prove the volume there is the recorded one, and true deletes it when the instance terminates. If it is, set the flag with aws ec2 modify-instance-attribute; to keep the current value, run ${proseQuoted(cdkdRemedy('cdkd drift', '--accept'))}.`;
}

/** What a revert proved for the `true` flips it plans to send (go-to-k/cdkd#8463). */
export interface ArmingProof {
  imageId: string;
  volumes: ArmedVolume[];
}

/** The identity evidence a revert holds for {@link withholdUnprovenArming}. */
export interface ArmingEvidence {
  /** The drift read's record of the volume at each device, when it is the read `update()` got. */
  detected: DetectedInstanceVolumes | undefined;
  /** The image the record says the instance was launched from. */
  recordedImageId: string | undefined;
  /** The `ImageId` of the read `update()` got. */
  readImageId: unknown;
}

/**
 * go-to-k/cdkd#8452 / #8463: on a drift revert, the flips that may be sent.
 * Pairing by device and comparing the projected read show the mapping is the
 * template's, not that the volume at the device is the one the read
 * described. So clearing the flag (`false`, which keeps the volume) goes out
 * on that evidence, and setting it `true`, which deletes the volume when the
 * instance terminates, also needs identity: each device named once in the
 * record, the drift read's `VolumeId` at each armed device
 * (`DetectedInstanceVolumes`, the record of the very read `update()` got),
 * and the instance's image equal to the recorded one (the launch values the
 * comparison derives come from it). The volume ids returned are re-checked
 * against AWS immediately before the write (`revalidateArming`). A withheld
 * flip is warned with its next step, and the revert's verification reports
 * the resource as still differing.
 */
export function withholdUnprovenArming(
  flips: DeleteOnTerminationFlip[],
  desired: unknown,
  evidence: ArmingEvidence,
  site: DeleteOnTerminationSite
): { flips: DeleteOnTerminationFlip[]; withheld?: string; proof?: ArmingProof } {
  const devices = flips.filter((f) => f.DeleteOnTermination).map((f) => f.DeviceName);
  if (devices.length === 0) return { flips };
  const why = armingUnprovenBecause(devices, desired, evidence);
  if (why === undefined) {
    const volumes = devices.map((DeviceName) => ({
      DeviceName,
      VolumeId: evidence.detected!.volumes.get(DeviceName)![0]!,
    }));
    return { flips, proof: { imageId: evidence.recordedImageId!, volumes } };
  }
  const withheld = armingWithheldReason(devices, why);
  site.warn(safeMsg`${site.logicalId} (${site.resourceType}): ${withheld}`);
  return { flips: flips.filter((f) => !f.DeleteOnTermination), withheld };
}

/**
 * Why arming `devices` is unproven, or `undefined` when it is proven. Shared
 * with the Cloud Control route (go-to-k/cdkd#8477, `ccInstanceArmingGate`).
 */
export function armingUnprovenBecause(
  devices: readonly string[],
  desired: unknown,
  { detected, recordedImageId, readImageId }: ArmingEvidence
): string | undefined {
  // Every recorded mapping named, each name once: otherwise which mapping is
  // the device's is ambiguous.
  const names = Array.isArray(desired)
    ? desired.map((m) => (isBag(m) ? m['DeviceName'] : undefined))
    : [];
  if (
    !Array.isArray(desired) ||
    !names.every((n) => typeof n === 'string') ||
    new Set(names).size !== names.length
  ) {
    return 'the recorded mappings name a device twice or not at all';
  }
  if (recordedImageId === undefined) {
    return 'the record names no image the instance was launched from';
  }
  if (readImageId !== recordedImageId) {
    return safeMsg`the instance reports image ${typeof readImageId === 'string' ? readImageId : 'none'}, not the recorded ${recordedImageId}`;
  }
  if (detected === undefined || detected.imageId !== recordedImageId) {
    return 'cdkd holds no record of which volume the drift read found at each device';
  }
  const unidentified = devices.filter((d) => detected.volumes.get(d)?.length !== 1);
  if (unidentified.length > 0) {
    return safeMsg`the drift read found no single volume at ${unidentified.join(', ')}`;
  }
  return undefined;
}

// cfn-verdict: ec2-instance-delete-on-termination-removal (dated in scripts/cfn-verdicts.ts, #8006)
/**
 * go-to-k/cdkd#7905: the `ModifyInstanceAttribute` flips a
 * `BlockDeviceMappings[].Ebs.DeleteOnTermination`-only change of an
 * `AWS::EC2::Instance` sends. Only called once
 * `blockDeviceMappingsDifferOnlyInDeleteOnTermination` (a drift revert's
 * {@link revertMappingsDifferOnlyInDeleteOnTermination}) holds, pairing by
 * device ({@link pairBlockDeviceMappings}). Any other change replaces the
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

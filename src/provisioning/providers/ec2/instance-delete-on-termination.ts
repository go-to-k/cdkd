import { isDeepStrictEqual } from 'node:util';
import { coerceCfnBoolean } from '../../config-shape.js';
import {
  blockDeviceMappingsDifferOnlyInDeleteOnTermination,
  scalarsAsStrings,
} from '../../../analyzer/replacement-rules/predicates.js';
import type { UpdateContext } from '../../../types/resource.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { refusedBeforeApplying } from './instance-support.js';
import { declaresLaunchTemplate, projectInstanceEbsRead } from './instance-drift-ebs.js';
import type { ArmedVolume, DetectedInstanceVolumes } from './instance-volume-identity.js';
import type { EC2Client } from '@aws-sdk/client-ec2';

export interface DeleteOnTerminationFlip {
  DeviceName: string;
  DeleteOnTermination: boolean;
}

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
 * Pair by DeviceName, since DescribeInstances lists devices in its own order. Fall back to
 * position only when a name is missing or repeated on either side.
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

export function unreadVolumeReason(): string {
  return `drift --revert could not read the volume details of every BlockDeviceMappings device (a volume was gone when it was described), so no Ebs.DeleteOnTermination is changed. Run ${proseQuoted(cdkdRemedy('cdkd drift', '--revert'))} again.`;
}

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
  // InvalidVolume.NotFound drops every device's details; an undescribed volume proves nothing, so
  // refuse.
  const described = (m: unknown): boolean => {
    const ebs = ebsOf(m);
    return ebs === undefined || (ebs['VolumeSize'] != null && ebs['VolumeType'] != null);
  };
  if (!live.every(described)) {
    provider.logger.warn(safeMsg`${logicalId} (AWS::EC2::Instance): ${unreadVolumeReason()}`);
    return false;
  }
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

export function armingWithheldReason(devices: readonly string[], why: string): string {
  return safeMsg`BlockDeviceMappings Ebs.DeleteOnTermination was not set to true on ${devices.join(', ')}: ${why}, so cdkd cannot prove the volume there is the recorded one, and true deletes it when the instance terminates. If it is, set the flag with aws ec2 modify-instance-attribute; to keep the current value, run ${proseQuoted(cdkdRemedy('cdkd drift', '--accept'))}.`;
}

export interface ArmingProof {
  imageId: string;
  volumes: ArmedVolume[];
}

export interface ArmingEvidence {
  detected: DetectedInstanceVolumes | undefined;
  recordedImageId: string | undefined;
  readImageId: unknown;
}

/**
 * `false` keeps the volume, but `true` deletes it on terminate, so arming also needs proof of the
 * volume's and image's identity.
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

export function armingUnprovenBecause(
  devices: readonly string[],
  desired: unknown,
  { detected, recordedImageId, readImageId }: ArmingEvidence
): string | undefined {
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

const dropsFlag = (mapping: unknown, recorded: unknown): boolean => {
  const ebs = ebsOf(mapping);
  return (
    isBag(mapping) &&
    typeof mapping['DeviceName'] === 'string' &&
    ebs !== undefined &&
    !declares(ebs) &&
    declares(ebsOf(recorded))
  );
};

/** Judge only lists the instance update plans in place, or a replaced device reads as a removal. */
export function dropsDeleteOnTermination(after: unknown, before: unknown): boolean {
  if (!blockDeviceMappingsDifferOnlyInDeleteOnTermination(before, after)) return false;
  const recorded = pairBlockDeviceMappings(after as unknown[], before as unknown[]);
  return (after as unknown[]).some((mapping, i) => dropsFlag(mapping, recorded[i]));
}

// cfn-verdict: ec2-instance-delete-on-termination-removal (dated in scripts/cfn-verdicts.ts, #8006)
/**
 * Never send an absent DeleteOnTermination as a default. CloudFormation fails removal of a
 * declared one, so a template removal is refused.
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
      // An unreadable value from a state record cannot be refused: the user cannot edit state.
      if (context?.desiredFromAwsReadback === true) return;
      if (context?.replayingState !== true) {
        unreadable.push(deviceName);
        return;
      }
    } else {
      if (!dropsFlag(mapping, recorded[i]) || context?.desiredFromAwsReadback === true) return;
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

function observedDeleteOnTermination(
  observed: Readonly<Record<string, unknown>> | undefined,
  deviceName: string
): boolean | undefined {
  const mappings = observed?.['BlockDeviceMappings'];
  if (!Array.isArray(mappings)) return undefined;
  const matches = mappings.filter((m) => isBag(m) && m['DeviceName'] === deviceName);
  if (matches.length !== 1) return undefined;
  const value = ebsOf(matches[0])?.['DeleteOnTermination'];
  return typeof value === 'boolean' ? value : undefined;
}

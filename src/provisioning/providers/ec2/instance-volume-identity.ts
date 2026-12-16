import { isDeepStrictEqual } from 'node:util';
import { DescribeInstancesCommand, type EC2Client, type Instance } from '@aws-sdk/client-ec2';
import { scalarsAsStrings } from '../../../analyzer/replacement-rules/predicates.js';

/**
 * go-to-k/cdkd#8463: which volume a `cdkd drift` read of an instance found at
 * each device, and the instance's image, so a later `drift --revert` sets a
 * volume's `DeleteOnTermination` to `true` (which deletes it when the instance
 * terminates) only on the volume that read described.
 *
 * The read model carries no `VolumeId` (no launch value exists for it, so the
 * comparison would report every volume as drifted), and the bag `update()`
 * receives is a transformed copy of the read, so the evidence is kept here,
 * per instance id, beside the exact mappings it describes. `update()` uses it
 * only while those mappings are the ones it was handed, and only while every
 * read of the instance in this process that returned those mappings found the
 * same volumes: a later read (the revert's settle step re-reads an instance
 * with unsettled names) of a volume swapped for an identical one never
 * stands in for the drift read.
 */
export interface DetectedInstanceVolumes {
  /** `DescribeInstances`' `ImageId` at that read. */
  readonly imageId: string | undefined;
  /** Each device name and the volume ids attached at it (one, unless AWS repeats a name). */
  readonly volumes: ReadonlyMap<string, readonly string[]>;
  /** The `BlockDeviceMappings` that read returned, as returned. */
  readonly mappings: unknown;
}

/**
 * Every read of each instance in this process, oldest first. An instance read
 * more than {@link MAX_READS_PER_INSTANCE} times keeps none and is never
 * proved again in this process: dropping the oldest read (the drift read)
 * would let later reads of a swapped volume agree among themselves.
 */
const detected = new Map<string, DetectedInstanceVolumes[]>();
const overflowed = new Set<string>();
const MAX_READS_PER_INSTANCE = 32;

function volumesByDevice(instance: Instance): Map<string, string[]> {
  const volumes = new Map<string, string[]>();
  for (const m of instance.BlockDeviceMappings ?? []) {
    if (m.DeviceName === undefined || m.Ebs?.VolumeId === undefined) continue;
    volumes.set(m.DeviceName, [...(volumes.get(m.DeviceName) ?? []), m.Ebs.VolumeId]);
  }
  return volumes;
}

/** Record what an instance read found, beside the instance's earlier reads. */
export function recordDetectedInstanceVolumes(
  physicalId: string,
  instance: Instance,
  mappings: unknown
): void {
  if (overflowed.has(physicalId)) return;
  const reads = detected.get(physicalId) ?? [];
  if (reads.length >= MAX_READS_PER_INSTANCE) {
    detected.delete(physicalId);
    overflowed.add(physicalId);
    return;
  }
  reads.push({
    imageId: instance.ImageId,
    volumes: volumesByDevice(instance),
    mappings: structuredClone(mappings),
  });
  detected.set(physicalId, reads);
}

/** Test seam: forget every recorded read. */
export function forgetDetectedInstanceVolumes(): void {
  detected.clear();
  overflowed.clear();
}

/** The EBS mappings of a list, device name and `Ebs` only, scalars as text. */
function ebsMappings(list: unknown): unknown {
  if (!Array.isArray(list)) return list;
  return scalarsAsStrings(
    list
      .filter(
        (m) => typeof m === 'object' && m !== null && (m as Record<string, unknown>)['Ebs'] != null
      )
      .map((m) => {
        const bag = m as Record<string, unknown>;
        return { DeviceName: bag['DeviceName'], Ebs: bag['Ebs'] };
      })
  );
}

/**
 * What the drift read the user confirmed proves, or `undefined` when it
 * proves nothing. That read is the instance's OLDEST read in this process
 * (`cdkd drift --revert` reads it before the prompt); a later read (the
 * settle step re-reads an instance with unsettled names, and may hand
 * `update()` its mappings instead) never stands in for it.
 *
 * `undefined` when no read returned `mappings` (compared on each EBS
 * mapping's device and `Ebs`, scalars as text: the revert hands `update()` a
 * copy of a read whose scalar types and write-only leaves beside `Ebs` it may
 * have changed), or when any read reports another image than the oldest.
 * Otherwise the oldest read, with only the devices at which EVERY read of the
 * instance found the same volume, whatever mappings each returned: a volume
 * swapped after the drift read for one differing only in a member the
 * comparison drops (`Encrypted`, `KmsKeyId`) is not proved by the read that
 * found it.
 */
export function detectedVolumesFor(
  physicalId: string,
  mappings: unknown
): DetectedInstanceVolumes | undefined {
  const reads = detected.get(physicalId) ?? [];
  const oldest = reads[0];
  if (oldest === undefined) return undefined;
  const wanted = ebsMappings(mappings);
  if (!reads.some((r) => isDeepStrictEqual(ebsMappings(r.mappings), wanted))) return undefined;
  if (!reads.every((r) => r.imageId === oldest.imageId)) return undefined;
  const volumes = new Map(
    [...oldest.volumes].filter(([device, ids]) =>
      reads.every((r) => isDeepStrictEqual(r.volumes.get(device), ids))
    )
  );
  return { ...oldest, volumes };
}

/**
 * The image an instance's record says it was launched from: the deploy-time
 * read's `ImageId` (`observedProperties`, what EC2 reported for the launched
 * instance), else the template's when the record has no such read.
 * `undefined` when neither is a non-empty string. A template value that is
 * not an image id (an unresolved `{{resolve:ssm:...}}` reference kept in
 * state) never equals a read, so arming is withheld.
 */
export function recordedInstanceImageId(
  properties: Readonly<Record<string, unknown>> | undefined,
  observed: Readonly<Record<string, unknown>> | undefined
): string | undefined {
  const usable = (v: unknown): v is string => typeof v === 'string' && v !== '';
  const fromRead = observed?.['ImageId'];
  if (usable(fromRead)) return fromRead;
  const fromTemplate = properties?.['ImageId'];
  return usable(fromTemplate) ? fromTemplate : undefined;
}

/** The volume a revert proved at a device, for {@link revalidateArming}. */
export interface ArmedVolume {
  DeviceName: string;
  VolumeId: string;
}

/** What {@link revalidateArming} found. */
export interface ArmingRevalidation {
  /** The devices still holding the proved volume, on the proved image. */
  confirmed: ReadonlySet<string>;
  /** Why each other device is not armed. */
  reasons: string[];
}

/**
 * go-to-k/cdkd#8463: re-read the instance immediately before the
 * `ModifyInstanceAttribute` that sets `DeleteOnTermination` to `true`, and keep
 * a device only while the volume the revert proved is still the one attached
 * there and the instance still reports the proved image. Called on every
 * attempt, so a retried update re-checks too.
 */
export async function revalidateArming(
  client: EC2Client,
  physicalId: string,
  armed: readonly ArmedVolume[],
  imageId: string
): Promise<ArmingRevalidation> {
  const resp = await client.send(new DescribeInstancesCommand({ InstanceIds: [physicalId] }));
  const instance = resp.Reservations?.[0]?.Instances?.[0];
  const confirmed = new Set<string>();
  const reasons: string[] = [];
  if (instance === undefined) {
    reasons.push('DescribeInstances did not return the instance');
    return { confirmed, reasons };
  }
  if (instance.ImageId !== imageId) {
    reasons.push(`the instance now reports image ${instance.ImageId ?? 'none'}, not ${imageId}`);
    return { confirmed, reasons };
  }
  const live = volumesByDevice(instance);
  for (const { DeviceName, VolumeId } of armed) {
    const now = live.get(DeviceName) ?? [];
    if (now.length === 1 && now[0] === VolumeId) confirmed.add(DeviceName);
    else
      reasons.push(
        `${DeviceName} now holds ${now.length === 0 ? 'no volume' : now.join(', ')}, not ${VolumeId}`
      );
  }
  return { confirmed, reasons };
}

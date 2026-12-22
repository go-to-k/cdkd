import { isDeepStrictEqual } from 'node:util';
import { DescribeInstancesCommand, type EC2Client, type Instance } from '@aws-sdk/client-ec2';
import { scalarsAsStrings } from '../../../analyzer/replacement-rules/predicates.js';

export interface DetectedInstanceVolumes {
  readonly imageId: string | undefined;
  readonly volumes: ReadonlyMap<string, readonly string[]>;
  readonly mappings: unknown;
}

/**
 * Overflow discards all reads for good: evicting only the oldest (the drift read) would let reads
 * of a swapped volume agree.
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

export function recordDetectedInstanceVolumes(
  physicalId: string,
  instance: Instance,
  mappings: unknown
): void {
  recordRead(physicalId, {
    imageId: instance.ImageId,
    volumes: volumesByDevice(instance),
    mappings: structuredClone(mappings),
  });
}

export function recordDetectedCcInstanceVolumes(
  physicalId: string,
  model: Readonly<Record<string, unknown>>
): void {
  const volumes = new Map<string, string[]>();
  const listed = model['Volumes'];
  for (const v of Array.isArray(listed) ? listed : []) {
    const bag = (typeof v === 'object' && v !== null ? v : {}) as Record<string, unknown>;
    const [device, id] = [bag['Device'], bag['VolumeId']];
    if (typeof device !== 'string' || typeof id !== 'string') continue;
    volumes.set(device, [...(volumes.get(device) ?? []), id]);
  }
  const imageId = model['ImageId'];
  recordRead(physicalId, {
    imageId: typeof imageId === 'string' ? imageId : undefined,
    volumes,
    mappings: structuredClone(model['BlockDeviceMappings']),
  });
}

function recordRead(physicalId: string, read: DetectedInstanceVolumes): void {
  if (overflowed.has(physicalId)) return;
  const reads = detected.get(physicalId) ?? [];
  if (reads.length >= MAX_READS_PER_INSTANCE) {
    detected.delete(physicalId);
    overflowed.add(physicalId);
    return;
  }
  reads.push(read);
  detected.set(physicalId, reads);
}

export function forgetDetectedInstanceVolumes(): void {
  detected.clear();
  overflowed.clear();
}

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

/** The oldest read is the drift read the user confirmed; a later read must never stand in for it. */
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

export interface ArmedVolume {
  DeviceName: string;
  VolumeId: string;
}

export interface ArmingRevalidation {
  confirmed: ReadonlySet<string>;
  reasons: string[];
}

/** Must run on every attempt, immediately before the write that arms DeleteOnTermination. */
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

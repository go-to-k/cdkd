import { isDeepStrictEqual } from 'node:util';
import type { UpdateLiveModel } from './update-live-read.js';

type Bag = Record<string, unknown>;
const isBag = (v: unknown): v is Bag => typeof v === 'object' && v !== null && !Array.isArray(v);
const entries = (v: unknown): Bag[] => (Array.isArray(v) ? v.filter(isBag) : []);

/**
 * The handler detaches every read volume (root included) missing from the sent Volumes, so keep
 * the undeclared ones listed.
 */
export async function withUndeclaredInstanceVolumesKept(
  properties: Bag,
  previousProperties: Bag,
  live: Pick<UpdateLiveModel, 'readRequired'>,
  desiredFromAwsReadback = false,
  heldByAttachment: (volumeId: unknown) => boolean = () => false
): Promise<Bag> {
  const desired = properties['Volumes'];
  const previous = previousProperties['Volumes'];
  if (isDeepStrictEqual(desired, previous)) return properties;
  const model = await live.readRequired(
    'keep attached the volumes the template does not declare (the root volume among them)',
    true
  );
  // A drift revert's previous side is the live read (root included), so none of it counts as
  // declared.
  const declared = desiredFromAwsReadback ? [] : entries(previous);
  const desiredEntries = entries(desired);
  const kept = entries(model?.['Volumes']).filter(
    (read) =>
      (!declared.some(
        (d) => d['Device'] === read['Device'] && d['VolumeId'] === read['VolumeId']
      ) ||
        (heldByAttachment(read['VolumeId']) &&
          !desiredEntries.some((d) => d['VolumeId'] === read['VolumeId']))) &&
      !desiredEntries.some((d) => d['Device'] === read['Device'])
  );
  if (kept.length === 0) return properties;
  return {
    ...properties,
    Volumes: [
      ...kept.map((k) => ({ Device: k['Device'], VolumeId: k['VolumeId'] })),
      ...(Array.isArray(desired) ? desired : []),
    ],
  };
}

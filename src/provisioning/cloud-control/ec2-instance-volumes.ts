import { isDeepStrictEqual } from 'node:util';
import type { UpdateLiveModel } from './update-live-read.js';

type Bag = Record<string, unknown>;
const isBag = (v: unknown): v is Bag => typeof v === 'object' && v !== null && !Array.isArray(v);
const entries = (v: unknown): Bag[] => (Array.isArray(v) ? v.filter(isBag) : []);

/**
 * go-to-k/cdkd#8705: the `Volumes` a Cloud Control update of an
 * `AWS::EC2::Instance` sends.
 *
 * MEASURED (us-east-1, 2026-12-20, a throwaway Cloud Control t3.micro): the
 * handler's read lists EVERY attached EBS volume under `Volumes`, the root
 * (`/dev/xvda`) included, and an update detaches each read entry the sent list
 * lacks. So `remove /Volumes` (the template dropped `[/dev/sdf]`) detached
 * `/dev/sdf` and then failed `Unable to detach root volume`, and so did adding
 * `[/dev/sdg]` to an instance that declared none; the same changes sent with
 * the root entry kept succeeded and moved only the declared volume.
 * CloudFormation's handler diffs the two TEMPLATES, so it detaches only a
 * volume the previous template declared.
 *
 * So whenever the two sides' `Volumes` differ, the sent list is the desired
 * one plus each read entry the previous side did not declare (same `Device`
 * and `VolumeId`) at a device the desired side does not name: the root, and an
 * attachment made outside the template, stay attached as under CloudFormation.
 * The read is a `GetResource` of its own; one that fails refuses before
 * anything is sent (sending the template's list would fail on the root).
 * With nothing to keep, the properties go out unchanged.
 */
export async function withUndeclaredInstanceVolumesKept(
  properties: Bag,
  previousProperties: Bag,
  live: Pick<UpdateLiveModel, 'readRequired'>,
  desiredFromAwsReadback = false
): Promise<Bag> {
  const desired = properties['Volumes'];
  const previous = previousProperties['Volumes'];
  if (isDeepStrictEqual(desired, previous)) return properties;
  const model = await live.readRequired(
    'keep attached the volumes the template does not declare (the root volume among them)',
    true
  );
  // A `cdkd drift --revert` sends the live read as the previous side, root
  // included, so nothing on it counts as declared: every attachment the desired
  // list does not name stays, and only the desired devices move.
  const declared = desiredFromAwsReadback ? [] : entries(previous);
  const desiredEntries = entries(desired);
  const kept = entries(model?.['Volumes']).filter(
    (read) =>
      !declared.some((d) => d['Device'] === read['Device'] && d['VolumeId'] === read['VolumeId']) &&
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

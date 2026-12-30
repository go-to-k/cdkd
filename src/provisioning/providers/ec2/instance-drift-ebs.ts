/**
 * Comparison-only: never write an inferred value to the baseline, which drift --revert sends.
 * Launch sets DeleteOnTermination true even over AMI false.
 */
import { CLASSIC_ELB_RESOURCE_TYPE } from '../../cloud-control/elb-classic-held-before.js';
import { hasHiddenPolicy } from '../../cloud-control/elb-classic-mirrors.js';
import type { EC2Client } from '@aws-sdk/client-ec2';
import { DescribeImagesCommand, DescribeSnapshotsCommand } from '@aws-sdk/client-ec2';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { sameScalarText } from '../../../analyzer/drift-scalar-text.js';
import { driftLookupsBarred } from '../../drift-lookup-scope.js';

export interface EbsLaunchLookupIo {
  ec2(): EC2Client | Promise<EC2Client>;
  debug(message: string): void;
}

type Completion = 'creation' | 'derived';

export const INSTANCE_EBS_COMPLETION: Readonly<Record<string, Completion>> = {
  DeleteOnTermination: 'derived',
  VolumeType: 'derived',
  VolumeSize: 'derived',
  Iops: 'derived',
  Throughput: 'derived',
  SnapshotId: 'derived',
  Encrypted: 'creation',
  KmsKeyId: 'creation',
};

const NEW_VOLUME_TYPE = 'gp2';

type Bag = Record<string, unknown>;

function isPlainObject(value: unknown): value is Bag {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function has(bag: Bag | undefined, key: string): boolean {
  return (
    bag !== undefined && Object.hasOwn(bag, key) && bag[key] !== undefined && bag[key] !== null
  );
}

function sizeOf(value: unknown): number | undefined {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : undefined;
}

export function defaultIops(type: unknown, size: unknown): number | undefined {
  if (type === 'gp3') return 3000;
  if (type !== 'gp2') return undefined;
  const gib = sizeOf(size);
  return gib === undefined ? undefined : Math.min(16000, Math.max(100, gib * 3));
}

export function defaultThroughput(type: unknown): number | undefined {
  return type === 'gp3' ? 125 : undefined;
}

interface LaunchSources {
  amiMappings(): Promise<Map<string, Bag> | undefined>;
  snapshotSize(snapshotId: string): Promise<number | undefined>;
}

async function readAmi(client: EC2Client, imageId: string): Promise<Map<string, Bag> | undefined> {
  const out = await client.send(new DescribeImagesCommand({ ImageIds: [imageId] }));
  const image = out.Images?.find((i) => i.ImageId === imageId);
  if (image === undefined) return undefined;
  const byDevice = new Map<string, Bag>();
  for (const m of image.BlockDeviceMappings ?? []) {
    if (m.DeviceName !== undefined && m.Ebs !== undefined) byDevice.set(m.DeviceName, m.Ebs as Bag);
  }
  return byDevice;
}

const AMI_CACHE = new WeakMap<object, Map<string, Promise<Map<string, Bag> | undefined>>>();

function launchSources(lookupIo: EbsLaunchLookupIo, imageId: unknown): LaunchSources {
  const io: EbsLaunchLookupIo = {
    debug: (m) => lookupIo.debug(m),
    ec2: () =>
      driftLookupsBarred()
        ? Promise.reject(new Error('drift lookups are barred here'))
        : lookupIo.ec2(),
  };
  let ami: Promise<Map<string, Bag> | undefined> | undefined;
  const snapshots = new Map<string, Promise<number | undefined>>();
  // No id in the message: a declared snapshot may come from a resolved reference.
  const failed = (what: string) => (err: unknown) => {
    io.debug(
      safeMsg`Could not read ${what} for an instance's drift baseline: ${describeAwsFailure(err).summary}`
    );
    return undefined;
  };
  return {
    amiMappings() {
      if (typeof imageId !== 'string' || imageId === '') return Promise.resolve(undefined);
      ami ??= Promise.resolve()
        .then(() => io.ec2())
        .then((client) => {
          let byClient = AMI_CACHE.get(client);
          if (byClient === undefined) {
            byClient = new Map();
            AMI_CACHE.set(client, byClient);
          }
          let cached = byClient.get(imageId);
          if (cached === undefined) {
            cached = readAmi(client, imageId).catch((err: unknown) => {
              byClient.delete(imageId);
              throw err;
            });
            byClient.set(imageId, cached);
          }
          return cached.catch(failed('its AMI'));
        }, failed('its AMI'));
      return ami;
    },
    snapshotSize(snapshotId) {
      let lookup = snapshots.get(snapshotId);
      if (lookup === undefined) {
        lookup = Promise.resolve()
          .then(async () =>
            (await io.ec2()).send(new DescribeSnapshotsCommand({ SnapshotIds: [snapshotId] }))
          )
          .then(
            (out) => sizeOf(out.Snapshots?.find((s) => s.SnapshotId === snapshotId)?.VolumeSize),
            failed('a declared snapshot')
          );
        snapshots.set(snapshotId, lookup);
      }
      return lookup;
    },
  };
}

function sameValue(a: unknown, b: unknown): boolean {
  return sameScalarText(a, b) || JSON.stringify(a) === JSON.stringify(b);
}

async function projectEbs(
  device: string,
  recorded: Bag,
  declared: Bag | undefined,
  live: Bag,
  sources: LaunchSources,
  derive: boolean,
  knownAmiOnly = false
): Promise<Bag> {
  const open = (key: string): boolean =>
    !has(recorded, key) && !has(declared, key) && has(live, key);
  const drop = new Set<string>();
  const dropIf = (key: string, expected: unknown): void => {
    if (open(key) && expected !== undefined && sameValue(live[key], expected)) drop.add(key);
  };
  for (const key of Object.keys(INSTANCE_EBS_COMPLETION)) {
    if (INSTANCE_EBS_COMPLETION[key] === 'creation' && open(key)) drop.add(key);
  }
  dropIf('DeleteOnTermination', true);
  const given = (key: string): unknown => (has(recorded, key) ? recorded[key] : declared?.[key]);
  const givenType = given('VolumeType');
  const givenSize = given('VolumeSize');
  if (derive) {
    const needsAmi =
      ['VolumeType', 'VolumeSize', 'SnapshotId'].some(open) ||
      (['Iops', 'Throughput'].some(open) && givenType !== 'gp2');
    const ami = needsAmi ? await sources.amiMappings() : undefined;
    if (ami !== undefined) {
      const fromAmi = ami.get(device);
      const snapshot = given('SnapshotId');
      const ownSnapshot =
        typeof snapshot === 'string' && snapshot !== '' && snapshot !== fromAmi?.['SnapshotId'];
      const type = givenType ?? (fromAmi !== undefined ? fromAmi['VolumeType'] : NEW_VOLUME_TYPE);
      dropIf('VolumeType', type);
      dropIf('SnapshotId', fromAmi !== undefined ? fromAmi['SnapshotId'] : '');
      let size = givenSize;
      if (size === undefined || size === null) {
        size = ownSnapshot
          ? open('VolumeSize')
            ? await sources.snapshotSize(snapshot)
            : undefined
          : fromAmi?.['VolumeSize'];
        dropIf('VolumeSize', size);
      }
      const keepsAmiType =
        fromAmi !== undefined && type === fromAmi['VolumeType'] && type !== 'gp2';
      dropIf(
        'Iops',
        keepsAmiType && has(fromAmi, 'Iops') ? fromAmi['Iops'] : defaultIops(type, size)
      );
      dropIf(
        'Throughput',
        keepsAmiType && has(fromAmi, 'Throughput') ? fromAmi['Throughput'] : defaultThroughput(type)
      );
    } else {
      // A known AMI mapping the device makes "" a replacement; for a write (knownAmiOnly), an
      // unknown AMI cannot prove "" is the launch's.
      if (!knownAmiOnly) dropIf('SnapshotId', '');
      if (givenType === 'gp2') dropIf('Iops', defaultIops('gp2', givenSize));
    }
  }
  if (drop.size === 0) return live;
  return Object.fromEntries(Object.entries(live).filter(([key]) => !drop.has(key)));
}

export async function projectInstanceEbsRead(
  io: EbsLaunchLookupIo,
  mappings: readonly unknown[],
  live: readonly unknown[],
  template: unknown,
  imageId: unknown,
  launchTemplate: boolean,
  knownAmiOnly = false
): Promise<readonly unknown[]> {
  const byDevice = (list: unknown): Map<string, Bag> => {
    const out = new Map<string, Bag>();
    for (const m of Array.isArray(list) ? list : []) {
      if (isPlainObject(m) && typeof m['DeviceName'] === 'string' && isPlainObject(m['Ebs'])) {
        if (!out.has(m['DeviceName'])) out.set(m['DeviceName'], m['Ebs']);
      }
    }
    return out;
  };
  const recordedByDevice = byDevice(mappings);
  const declaredByDevice = byDevice(template);
  const sources = launchSources(io, imageId);
  let changed = false;
  const out: unknown[] = [];
  for (const m of live) {
    const device = isPlainObject(m) ? m['DeviceName'] : undefined;
    const recorded = typeof device === 'string' ? recordedByDevice.get(device) : undefined;
    if (!isPlainObject(m) || !isPlainObject(m['Ebs']) || recorded === undefined) {
      out.push(m);
      continue;
    }
    const ebs = await projectEbs(
      device as string,
      recorded,
      declaredByDevice.get(device as string),
      m['Ebs'],
      sources,
      !launchTemplate,
      knownAmiOnly
    );
    if (ebs !== m['Ebs']) changed = true;
    out.push(ebs === m['Ebs'] ? m : { ...m, Ebs: ebs });
  }
  return changed ? out : live;
}

export async function projectInstanceEbsBag(
  io: EbsLaunchLookupIo,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  properties: Record<string, unknown> | undefined
): Promise<Record<string, unknown>> {
  const recorded = baseline['BlockDeviceMappings'];
  const live = aws['BlockDeviceMappings'];
  if (!Array.isArray(recorded) || !Array.isArray(live)) return aws;
  const template = templateOf(properties, baseline);
  const projected = await projectInstanceEbsRead(
    io,
    recorded,
    live,
    template['BlockDeviceMappings'],
    aws['ImageId'],
    declaresLaunchTemplate(template)
  );
  return projected === live ? aws : { ...aws, BlockDeviceMappings: projected };
}

export function declaresLaunchTemplate(bag: Record<string, unknown> | undefined): boolean {
  const lt = bag?.['LaunchTemplate'];
  return lt !== undefined && lt !== null;
}

export function templateOf(
  properties: Record<string, unknown> | undefined,
  baseline: Record<string, unknown>
): Record<string, unknown> {
  return properties !== undefined && Object.keys(properties).length > 0 ? properties : baseline;
}

/**
 * `drift --accept` records the raw read, never the projection, so later reverts and rollbacks keep
 * every member.
 */
const READ_PROJECTED_PATHS: Readonly<Record<string, readonly string[]>> = {
  'AWS::EC2::Instance': ['BlockDeviceMappings'],
  // Its empty `PolicyNames`, dropped for the comparison, says that no policy is attached.
  [CLASSIC_ELB_RESOURCE_TYPE]: ['Listeners'],
};

export function acceptRawReadValue(
  resourceType: string,
  path: string,
  rawAws: Record<string, unknown>,
  /** What the record holds: beside a hidden policy, a load balancer's change is saved as compared. */
  recorded: readonly (Record<string, unknown> | undefined)[] = []
): { value: unknown } | undefined {
  if (
    resourceType === CLASSIC_ELB_RESOURCE_TYPE &&
    hasHiddenPolicy(recorded.map((bag) => bag ?? {}))
  )
    return undefined;
  if (!(READ_PROJECTED_PATHS[resourceType] ?? []).includes(path)) return undefined;
  return Object.hasOwn(rawAws, path) ? { value: rawAws[path] } : undefined;
}

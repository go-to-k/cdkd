/**
 * go-to-k/cdkd#8444: complete a declared `AWS::EC2::Instance` EBS mapping's
 * undeclared volume members, in a drift baseline that lacks them, with the
 * value AWS gave the volume when it was launched.
 *
 * The instance read fills each EBS mapping from DescribeVolumes
 * (`read-instance-state.ts`), so it holds every member below whenever the
 * volume has it. A baseline that is the template (a record with no
 * `observedProperties`) holds only the declared members, and the comparator
 * compares a list element whole: each undeclared member made the declared
 * mapping drift on every run. The completion is keyed on the BASELINE's
 * shape, as `canonicalizeDriftPair` requires: a member the baseline holds is
 * compared as it is, and a member the read lacks is never completed.
 *
 * Each member the read emits has one rule ({@link INSTANCE_EBS_COMPLETION}),
 * measured us-east-1 by launching volumes that omitted it:
 *
 * - `creation`: `Encrypted`, `KmsKeyId`, `SnapshotId`. AWS fixes them when it
 *   creates the volume (the AMI's snapshot, the account's default encryption
 *   and key, `""` for a volume from no snapshot) and no call changes them on
 *   it, so the read's value is what the launch set.
 * - `derived`: the value the launch derives from the effective
 *   configuration, written into the baseline whether or not the read agrees,
 *   so an out-of-band change to it is still reported (and `drift --revert`
 *   sends the launch value):
 *   - `Iops`: gp3 3000; gp2 three per GiB, 100 to 16000; none for io1 / io2
 *     (RunInstances refuses them without it), st1, sc1 or standard.
 *   - `Throughput`: gp3 125; none for any other type.
 *   - `VolumeType`, `VolumeSize`, `DeleteOnTermination`: the AMI's own
 *     mapping at the device (DescribeImages), else the RunInstances default
 *     for a new volume (`gp2`, `true`). A declared `SnapshotId` other than
 *     the AMI's sizes the volume (DescribeSnapshots). A lookup that fails
 *     completes nothing, so the difference stays visible.
 */
import type { EC2Client } from '@aws-sdk/client-ec2';
import { DescribeImagesCommand, DescribeSnapshotsCommand } from '@aws-sdk/client-ec2';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';

/**
 * Where the read-only lookups go: the EC2 client of the region the instance
 * was read in (the SDK provider's own, or the Cloud Control route's), and a
 * debug sink for a lookup that failed.
 */
export interface EbsLaunchLookupIo {
  ec2(): EC2Client | Promise<EC2Client>;
  debug(message: string): void;
}

/** How an undeclared member of one EBS mapping is completed. */
type Completion = 'creation' | 'derived';

/**
 * Every `Ebs` member the instance read emits, with its completion rule.
 * `tests/unit/provisioning/ec2-instance-ebs-completion-8444.test.ts` fails on
 * a member the read emits that this table does not name.
 */
export const INSTANCE_EBS_COMPLETION: Readonly<Record<string, Completion>> = {
  DeleteOnTermination: 'derived',
  VolumeType: 'derived',
  VolumeSize: 'derived',
  Iops: 'derived',
  Throughput: 'derived',
  Encrypted: 'creation',
  KmsKeyId: 'creation',
  SnapshotId: 'creation',
};

/** Members whose derivation needs the AMI's mapping or a snapshot's size. */
const LOOKUP_MEMBERS: ReadonlySet<string> = new Set([
  'DeleteOnTermination',
  'VolumeType',
  'VolumeSize',
]);

/** The RunInstances default type of a new volume no AMI mapping describes (measured). */
const NEW_VOLUME_TYPE = 'gp2';

type Bag = Record<string, unknown>;

function isPlainObject(value: unknown): value is Bag {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function has(bag: Bag, key: string): boolean {
  return Object.hasOwn(bag, key) && bag[key] !== undefined && bag[key] !== null;
}

/** A size a template may spell as a string; `undefined` unless a positive integer. */
function sizeOf(value: unknown): number | undefined {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : undefined;
}

/** The `Iops` a volume of `type` and `size` GiB gets when none is sent (measured). */
export function defaultIops(type: unknown, size: unknown): number | undefined {
  if (type === 'gp3') return 3000;
  if (type !== 'gp2') return undefined;
  const gib = sizeOf(size);
  return gib === undefined ? undefined : Math.min(16000, Math.max(100, gib * 3));
}

/** The `Throughput` a volume of `type` gets when none is sent (measured). */
export function defaultThroughput(type: unknown): number | undefined {
  return type === 'gp3' ? 125 : undefined;
}

/** Lazily read, once per call, what the launch derived its defaults from. */
interface LaunchSources {
  /** The AMI's EBS mappings by device; `undefined` when unreadable. */
  amiMappings(): Promise<Map<string, Bag> | undefined>;
  /** A snapshot's size in GiB; `undefined` when unreadable. */
  snapshotSize(snapshotId: string): Promise<number | undefined>;
}

function launchSources(io: EbsLaunchLookupIo, imageId: unknown): LaunchSources {
  let ami: Promise<Map<string, Bag> | undefined> | undefined;
  const snapshots = new Map<string, Promise<number | undefined>>();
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
        .then(async () => (await io.ec2()).send(new DescribeImagesCommand({ ImageIds: [imageId] })))
        .then(
          (out) => {
            const image = out.Images?.find((i) => i.ImageId === imageId);
            if (image === undefined) return undefined;
            const byDevice = new Map<string, Bag>();
            for (const m of image.BlockDeviceMappings ?? []) {
              if (m.DeviceName !== undefined && m.Ebs !== undefined) {
                byDevice.set(m.DeviceName, m.Ebs as Bag);
              }
            }
            return byDevice;
          },
          failed(`the AMI ${imageId}`)
        );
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
            failed(`the snapshot ${snapshotId}`)
          );
        snapshots.set(snapshotId, lookup);
      }
      return lookup;
    },
  };
}

/**
 * The value the launch gave the undeclared lookup member `key` of the volume
 * at `device`, whose baseline `Ebs` is `declared`; `undefined` when unknown.
 */
async function launchValue(
  key: string,
  device: string,
  declared: Bag,
  sources: LaunchSources
): Promise<unknown> {
  const snapshot = declared['SnapshotId'];
  const ami = await sources.amiMappings();
  const fromAmi = ami?.get(device);
  // A declared snapshot other than the AMI's own sizes the volume.
  if (
    key === 'VolumeSize' &&
    typeof snapshot === 'string' &&
    snapshot !== '' &&
    snapshot !== fromAmi?.['SnapshotId']
  ) {
    return sources.snapshotSize(snapshot);
  }
  if (ami === undefined) return undefined;
  if (fromAmi !== undefined) return fromAmi[key];
  if (key === 'VolumeType') return NEW_VOLUME_TYPE;
  if (key === 'DeleteOnTermination') return true;
  return undefined;
}

/** `declared` (a baseline mapping's `Ebs`) completed against the read's `live` one. */
async function completeEbs(
  device: string,
  declared: Bag,
  live: Bag,
  sources: LaunchSources
): Promise<Bag> {
  const out: Bag = { ...declared };
  let changed = false;
  const missing = (key: string): boolean => !has(declared, key) && has(live, key);
  for (const key of Object.keys(INSTANCE_EBS_COMPLETION)) {
    if (!missing(key)) continue;
    if (INSTANCE_EBS_COMPLETION[key] === 'creation') {
      out[key] = live[key];
      changed = true;
    } else if (LOOKUP_MEMBERS.has(key)) {
      const value = await launchValue(key, device, declared, sources);
      if (value !== undefined && value !== null) {
        out[key] = value;
        changed = true;
      }
    }
  }
  // Derived from the effective type and size, so after those are completed.
  const type = out['VolumeType'];
  const size = out['VolumeSize'];
  for (const [key, value] of [
    ['Iops', defaultIops(type, size)],
    ['Throughput', defaultThroughput(type)],
  ] as const) {
    if (missing(key) && value !== undefined) {
      out[key] = value;
      changed = true;
    }
  }
  return changed ? out : declared;
}

/**
 * `baseline`'s `BlockDeviceMappings` with each mapping the read also holds
 * (paired by `DeviceName`) completed by {@link completeEbs}. Returns
 * `mappings` itself when nothing is completed.
 */
export async function completeInstanceEbsBaseline(
  io: EbsLaunchLookupIo,
  mappings: readonly unknown[],
  live: readonly unknown[],
  imageId: unknown
): Promise<readonly unknown[]> {
  const liveByDevice = new Map<string, Bag>();
  for (const m of live) {
    if (isPlainObject(m) && typeof m['DeviceName'] === 'string' && isPlainObject(m['Ebs'])) {
      liveByDevice.set(m['DeviceName'], m['Ebs']);
    }
  }
  const sources = launchSources(io, imageId);
  let changed = false;
  const out: unknown[] = [];
  for (const m of mappings) {
    const device = isPlainObject(m) ? m['DeviceName'] : undefined;
    const liveEbs = typeof device === 'string' ? liveByDevice.get(device) : undefined;
    if (!isPlainObject(m) || !isPlainObject(m['Ebs']) || liveEbs === undefined) {
      out.push(m);
      continue;
    }
    const ebs = await completeEbs(device as string, m['Ebs'], liveEbs, sources);
    if (ebs !== m['Ebs']) changed = true;
    out.push(ebs === m['Ebs'] ? m : { ...m, Ebs: ebs });
  }
  return changed ? out : mappings;
}

/**
 * `baseline` with its `BlockDeviceMappings` completed against `aws`'s
 * ({@link completeInstanceEbsBaseline}); `baseline` itself when nothing is.
 * For a route with no declared-device narrowing of its own (Cloud Control).
 */
export async function completeInstanceEbsBag(
  io: EbsLaunchLookupIo,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const recorded = baseline['BlockDeviceMappings'];
  const live = aws['BlockDeviceMappings'];
  if (!Array.isArray(recorded) || !Array.isArray(live)) return baseline;
  const completed = await completeInstanceEbsBaseline(io, recorded, live, aws['ImageId']);
  return completed === recorded ? baseline : { ...baseline, BlockDeviceMappings: completed };
}

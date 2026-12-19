/**
 * go-to-k/cdkd#8444: compare a declared `AWS::EC2::Instance` EBS mapping
 * without the volume members the template leaves to AWS, while each holds the
 * value the launch gave it.
 *
 * The instance read fills each EBS mapping from DescribeVolumes
 * (`read-instance-state.ts`), so it holds every member below whenever the
 * volume has it. A baseline that is the template (a record with no
 * `observedProperties`) holds only the declared members, and the comparator
 * compares a list element whole: each undeclared member made the declared
 * mapping drift on every run.
 *
 * The rule is COMPARISON-ONLY: it drops such a member from the READ side and
 * never writes an inferred value into the baseline, which `drift --revert`
 * sends (an inferred `DeleteOnTermination: true` in a whole-array Cloud
 * Control patch could re-arm a volume for deletion). A member is dropped only
 * when the baseline lacks it, the TEMPLATE does not declare it (a sparse
 * observed capture keeps a declared member compared), and the read's value is
 * the launch value ({@link INSTANCE_EBS_COMPLETION}, measured us-east-1):
 *
 * - `creation`: `Encrypted`, `KmsKeyId`. AWS fixes them when it creates the
 *   volume (the AMI's snapshot, the account's default encryption and key) and
 *   no call changes them on it; any value is the launch's.
 * - `derived`: the value the launch derives; any other value stays compared:
 *   - `DeleteOnTermination`: `true`, for any mapping that sends `Ebs`, even
 *     over an AMI mapping declaring `false` (and cdkd's create sends `true`).
 *   - `SnapshotId`: the AMI's at its device, else `""` (a new volume); with
 *     the AMI unreadable (deregistered), only `""`.
 *   - `VolumeType`, `VolumeSize`: the AMI's mapping at the device
 *     (DescribeImages), else `gp2` and none; a declared `SnapshotId` other
 *     than the AMI's sizes the volume (DescribeSnapshots).
 *   - `Iops`, `Throughput`: the AMI's at the device while the volume keeps
 *     the AMI's type; else gp3 3000 and 125, gp2 three IOPS per GiB from 100
 *     to 16000 (always, by size), none for io1 / io2 (RunInstances refuses
 *     them without it), st1, sc1 or standard.
 *
 * An unreadable or missing AMI (gp2 IOPS aside), or a declared
 * `LaunchTemplate` (whose own mappings feed the launch; it is write-only, so
 * the template's properties decide), drops no derived member but
 * `DeleteOnTermination`, so the difference stays visible. `--accept` records
 * the raw read ({@link acceptRawReadValue}). Residuals against a template
 * baseline: a volume replaced out of band by one differing only in
 * `Encrypted` / `KmsKeyId`; with the AMI unreadable, a device the AMI mapped
 * replaced by an empty volume (`""`); and an instance launched elsewhere with
 * `DeleteOnTermination: false` (an import) then flipped to `true`.
 */
import type { EC2Client } from '@aws-sdk/client-ec2';
import { DescribeImagesCommand, DescribeSnapshotsCommand } from '@aws-sdk/client-ec2';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { sameScalarText } from '../../../analyzer/drift-scalar-text.js';
import { driftLookupsBarred } from '../../drift-lookup-scope.js';

/**
 * Where the read-only lookups go: the EC2 client of the region the instance
 * was read in (the SDK provider's own, or the Cloud Control route's), and a
 * debug sink for a lookup that failed.
 */
export interface EbsLaunchLookupIo {
  ec2(): EC2Client | Promise<EC2Client>;
  debug(message: string): void;
}

/** How an undeclared member of one EBS mapping is matched to the launch. */
type Completion = 'creation' | 'derived';

/**
 * Every `Ebs` member the instance read emits, with its rule.
 * `tests/unit/provisioning/ec2-instance-ebs-completion-8444.test.ts` fails on
 * a member the read emits that this table does not name.
 */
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

/** The RunInstances default type of a new volume no AMI mapping describes (measured). */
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

/** The AMI's EBS mappings by device; `undefined` when DescribeImages lists no such image. */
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

/**
 * AMI mappings already read, per client (one region and account) and AMI
 * id, so one drift run reads an AMI once however many instances (and the
 * `--revert` / `--accept` passes) share it. A failed read is not kept.
 */
const AMI_CACHE = new WeakMap<object, Map<string, Promise<Map<string, Bag> | undefined>>>();

function launchSources(lookupIo: EbsLaunchLookupIo, imageId: unknown): LaunchSources {
  // go-to-k/cdkd#8661: no lookup inside `withoutDriftLookups`: answered as failed.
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

/** One value by JSON form, or one scalar spelled in two types (`"8"` and `8`). */
function sameValue(a: unknown, b: unknown): boolean {
  return sameScalarText(a, b) || JSON.stringify(a) === JSON.stringify(b);
}

/**
 * `live` (the read's `Ebs` of `device`) without each member the baseline
 * `recorded` and the template `declared` both leave out, where the read holds
 * the launch value; `live` itself when nothing is dropped.
 */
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
  // What the launch was given: the baseline's value, else the template's.
  const given = (key: string): unknown => (has(recorded, key) ? recorded[key] : declared?.[key]);
  const givenType = given('VolumeType');
  const givenSize = given('VolumeSize');
  if (derive) {
    // A gp2 volume's IOPS follow its size and it has no throughput: no AMI needed.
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
      // A new empty volume's `""` needs no AMI only when the AMI is unknown:
      // a known AMI mapping the device makes `""` a replacement.
      // `knownAmiOnly` (a revert's write gate, go-to-k/cdkd#8452): an
      // unknown AMI cannot prove `""` is the launch's snapshot.
      if (!knownAmiOnly) dropIf('SnapshotId', '');
      if (givenType === 'gp2') dropIf('Iops', defaultIops('gp2', givenSize));
    }
  }
  if (drop.size === 0) return live;
  return Object.fromEntries(Object.entries(live).filter(([key]) => !drop.has(key)));
}

/**
 * The read's `BlockDeviceMappings` (`live`) with each mapping the baseline
 * (`mappings`) also holds, paired by `DeviceName`, projected by
 * {@link projectEbs}. `template` is the template's own list (the record's
 * `properties`), deciding what is declared. Returns `live` itself when nothing
 * is dropped.
 */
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

/**
 * `aws` with its `BlockDeviceMappings` projected against `baseline`'s
 * ({@link projectInstanceEbsRead}); `aws` itself when nothing is dropped.
 * `properties` is the template's (the record's `properties`), else the
 * baseline stands in for it.
 */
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

/** Whether `bag` declares a `LaunchTemplate`, whose mappings also feed the launch. */
export function declaresLaunchTemplate(bag: Record<string, unknown> | undefined): boolean {
  const lt = bag?.['LaunchTemplate'];
  return lt !== undefined && lt !== null;
}

/** The template's properties: `properties`, else (absent or `{}`) the baseline. */
export function templateOf(
  properties: Record<string, unknown> | undefined,
  baseline: Record<string, unknown>
): Record<string, unknown> {
  return properties !== undefined && Object.keys(properties).length > 0 ? properties : baseline;
}

/**
 * The properties whose READ side {@link projectInstanceEbsBag} projects for
 * the comparison. `cdkd drift --accept` records the raw read there, never the
 * projection, so a recorded baseline keeps every member AWS holds (a later
 * revert, rollback or comparison needs them).
 */
const READ_PROJECTED_PATHS: Readonly<Record<string, readonly string[]>> = {
  'AWS::EC2::Instance': ['BlockDeviceMappings'],
};

/** The raw read `--accept` records at `path`, when the comparison projected it. */
export function acceptRawReadValue(
  resourceType: string,
  path: string,
  rawAws: Record<string, unknown>
): { value: unknown } | undefined {
  if (!(READ_PROJECTED_PATHS[resourceType] ?? []).includes(path)) return undefined;
  return Object.hasOwn(rawAws, path) ? { value: rawAws[path] } : undefined;
}

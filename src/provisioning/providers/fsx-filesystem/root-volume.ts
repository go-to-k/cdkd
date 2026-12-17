/**
 * go-to-k/cdkd#8510: an OpenZFS file system's `RootVolumeConfiguration`, read
 * back for drift. The settings live on the root VOLUME, which
 * `DescribeFileSystems` names only by `RootVolumeId`, so the read is a
 * `DescribeVolumes` on that id, sent only when the template declares the
 * block: an ordinary deploy of a file system without it makes no extra call.
 *
 * AWS fills every member with its own default (no compression, 128 KiB
 * records, an export to every client, no quotas, ...), so a member is read
 * back only where the template declares it, and a baseline captured before
 * the read is completed with the declared members alone.
 *
 * A changed member is never reverted: `update()` refuses it before any call
 * (`UpdateFileSystem` cannot change it; CloudFormation replaces the file
 * system on each, #7083).
 */
import type { FSxFileSystemProvider } from '../fsx-filesystem-provider.js';
import {
  DescribeVolumesCommand,
  VolumeNotFound,
  type OpenZFSVolumeConfiguration,
} from '@aws-sdk/client-fsx';
import { hasOwnKey } from '../../../utils/own-keys.js';
import { coerceCfnBoolean } from '../../config-shape.js';
import { putIfDefined } from './shared.js';

type Bag = Record<string, unknown>;

const isBag = (value: unknown): value is Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The CFn `RootVolumeConfiguration` members the root volume's read returns. */
export const ROOT_VOLUME_MEMBERS = [
  'CopyTagsToSnapshots',
  'DataCompressionType',
  'NfsExports',
  'ReadOnly',
  'RecordSizeKiB',
  'UserAndGroupQuotas',
] as const;

/**
 * `properties`' `OpenZFSConfiguration.RootVolumeConfiguration`, limited to the
 * members that hold a value (`{}` for a block declared with none, as CDK's
 * `rootVolumeConfiguration: {}` synthesizes), or `undefined` when the
 * template declares no such block.
 */
export function declaredRootVolumeConfiguration(properties: unknown): Bag | undefined {
  if (!isBag(properties)) return undefined;
  const openzfs = properties['OpenZFSConfiguration'];
  if (!isBag(openzfs)) return undefined;
  const root = openzfs['RootVolumeConfiguration'];
  if (!isBag(root)) return undefined;
  const declared: Bag = {};
  for (const m of ROOT_VOLUME_MEMBERS) {
    if (hasOwnKey(root, m) && root[m] !== undefined && root[m] !== null) declared[m] = root[m];
  }
  return declared;
}

/**
 * Whether `quota` is the zero quota AWS lists for user and group 0 on every
 * root volume (measured on go-to-k/cdkd#8510: listed beside the quotas
 * sent, and alone after an update to none), which no template declares.
 */
function isAwsFilledRootQuota(quota: Bag, declared: unknown): boolean {
  if (quota['Id'] !== 0 || quota['StorageCapacityQuotaGiB'] !== 0) return false;
  return !(
    Array.isArray(declared) &&
    declared.some((d) => isBag(d) && Number(d['Id']) === 0 && d['Type'] === quota['Type'])
  );
}

/**
 * The root volume's settings in CFn shape, limited to `members`. A declared
 * list AWS returns none of reads as `[]`, so an export or quota list cleared
 * out of band is reported. `undefined` when the volume is gone
 * (`VolumeNotFound`, or no volume in the answer); any other failure throws.
 */
export async function readOpenZFSRootVolumeConfiguration(
  this: FSxFileSystemProvider,
  rootVolumeId: string,
  declared: Bag
): Promise<Bag | undefined> {
  let config: OpenZFSVolumeConfiguration | undefined;
  try {
    const resp = await this.getClient().send(
      new DescribeVolumesCommand({ VolumeIds: [rootVolumeId] })
    );
    const volume = resp.Volumes?.find((v) => v.VolumeId === rootVolumeId) ?? resp.Volumes?.[0];
    if (!volume) return undefined;
    config = volume.OpenZFSConfiguration ?? {};
  } catch (err) {
    if (err instanceof VolumeNotFound) return undefined;
    throw err;
  }
  const wanted = new Set(Object.keys(declared));
  const out: Bag = {};
  if (wanted.has('CopyTagsToSnapshots')) {
    putIfDefined(out, 'CopyTagsToSnapshots', config.CopyTagsToSnapshots);
  }
  if (wanted.has('DataCompressionType')) {
    putIfDefined(out, 'DataCompressionType', config.DataCompressionType);
  }
  if (wanted.has('NfsExports')) {
    out['NfsExports'] = (config.NfsExports ?? []).map((exp) => ({
      ClientConfigurations: (exp.ClientConfigurations ?? []).map((client) => {
        const entry: Bag = {};
        putIfDefined(entry, 'Clients', client.Clients);
        putIfDefined(entry, 'Options', client.Options ? [...client.Options] : undefined);
        return entry;
      }),
    }));
  }
  if (wanted.has('ReadOnly')) putIfDefined(out, 'ReadOnly', config.ReadOnly);
  if (wanted.has('RecordSizeKiB')) putIfDefined(out, 'RecordSizeKiB', config.RecordSizeKiB);
  if (wanted.has('UserAndGroupQuotas')) {
    out['UserAndGroupQuotas'] = (config.UserAndGroupQuotas ?? [])
      .map((quota) => {
        const entry: Bag = {};
        putIfDefined(entry, 'Id', quota.Id);
        putIfDefined(entry, 'StorageCapacityQuotaGiB', quota.StorageCapacityQuotaGiB);
        putIfDefined(entry, 'Type', quota.Type);
        return entry;
      })
      .filter((entry) => !isAwsFilledRootQuota(entry, declared['UserAndGroupQuotas']));
  }
  return out;
}

/**
 * `baseline` completed at `OpenZFSConfiguration.RootVolumeConfiguration`,
 * member by member, with each declared member the baseline's block lacks and
 * the readback (`aws`) holds: a capture before go-to-k/cdkd#8510 never read
 * the block, and a `drift --accept` on such a baseline writes only the
 * accepted member into it. The members are create-only in effect (a deploy
 * changing one replaced the file system), so the declared value is what the
 * file system was created with. A capture by this read holds every declared
 * member AWS returned, so it is left as is. Returns `baseline` by identity
 * when nothing applies; never mutates it.
 */
export function withRootVolumeBaseline(
  resourceType: string,
  baseline: Bag,
  aws: Bag,
  properties: Bag | undefined
): Bag {
  if (resourceType !== 'AWS::FSx::FileSystem') return baseline;
  const openzfs = baseline['OpenZFSConfiguration'];
  if (!isBag(openzfs)) return baseline;
  const held = openzfs['RootVolumeConfiguration'];
  if (held !== undefined && held !== null && !isBag(held)) return baseline;
  const live = aws['OpenZFSConfiguration'];
  if (!isBag(live) || !isBag(live['RootVolumeConfiguration'])) return baseline;
  const liveRoot = live['RootVolumeConfiguration'];
  const declared = declaredRootVolumeConfiguration(properties);
  if (declared === undefined) return baseline;
  const heldRoot: Bag = isBag(held) ? held : {};
  const missing = Object.keys(declared).filter(
    (m) =>
      (!hasOwnKey(heldRoot, m) || heldRoot[m] === undefined || heldRoot[m] === null) &&
      hasOwnKey(liveRoot, m) &&
      liveRoot[m] !== undefined
  );
  if (missing.length === 0 && isBag(held)) return baseline;
  const completed: Bag = { ...heldRoot };
  for (const m of missing) completed[m] = structuredClone(declared[m]);
  return {
    ...baseline,
    OpenZFSConfiguration: { ...openzfs, RootVolumeConfiguration: completed },
  };
}

/** A scalar as `update()` would send it: a numeric or boolean string as its value. */
function scalar(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const bool = coerceCfnBoolean(value);
  if (bool !== undefined) return bool;
  return value.trim() !== '' && Number.isFinite(Number(value)) ? Number(value) : value;
}

/** `value` with object keys sorted and scalars as sent, for an order-free compare. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!isBag(value)) return scalar(value);
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((k) => [k, canonical(value[k])])
  );
}

const sortedByJson = (list: unknown): unknown =>
  Array.isArray(list)
    ? list.map(canonical).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1))
    : canonical(list);

/**
 * Whether two `RootVolumeConfiguration` values are the same settings: each
 * export's clients and the quotas compared as sets (`DescribeVolumes` returns
 * them in an order of its own, go-to-k/cdkd#8510), a client's options in
 * order. A `drift --revert` sends the recorded block against the live one, so
 * a reorder alone must not read as the change `update()` refuses.
 */
export function sameRootVolumeConfiguration(a: unknown, b: unknown): boolean {
  const normalize = (value: unknown): unknown => {
    if (!isBag(value)) return canonical(value);
    const out = canonical(value) as Bag;
    if (Array.isArray(value['NfsExports'])) {
      out['NfsExports'] = value['NfsExports'].map((exp) =>
        isBag(exp)
          ? {
              ...(canonical(exp) as Bag),
              ClientConfigurations: sortedByJson(exp['ClientConfigurations']),
            }
          : canonical(exp)
      );
    }
    if (hasOwnKey(value, 'UserAndGroupQuotas')) {
      out['UserAndGroupQuotas'] = sortedByJson(value['UserAndGroupQuotas']);
    }
    return out;
  };
  return JSON.stringify(normalize(a)) === JSON.stringify(normalize(b));
}

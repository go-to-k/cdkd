/**
 * AWS defaults every RootVolumeConfiguration member, so only declared members are read back and
 * compared.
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

export const ROOT_VOLUME_MEMBERS = [
  'CopyTagsToSnapshots',
  'DataCompressionType',
  'NfsExports',
  'ReadOnly',
  'RecordSizeKiB',
  'UserAndGroupQuotas',
] as const;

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
 * AWS lists a zero quota for user and group 0 on every root volume: ignore it unless the template
 * declares a quota for that id and type.
 */
function isAwsFilledRootQuota(quota: Bag, declared: unknown): boolean {
  if (quota['Id'] !== 0 || quota['StorageCapacityQuotaGiB'] !== 0) return false;
  return !(
    Array.isArray(declared) &&
    declared.some((d) => isBag(d) && Number(d['Id']) === 0 && d['Type'] === quota['Type'])
  );
}

/** A declared list that AWS returns none of must read as `[]`, so an out-of-band clear is reported. */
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

/** Never mutates `baseline`; returns it by identity when nothing applies. */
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

function scalar(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const bool = coerceCfnBoolean(value);
  if (bool !== undefined) return bool;
  return value.trim() !== '' && Number.isFinite(Number(value)) ? Number(value) : value;
}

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
 * DescribeVolumes returns clients and quotas in its own order (compare as sets); option order
 * matters.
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

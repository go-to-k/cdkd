import { isDeepStrictEqual } from 'node:util';
import type {
  AdditionalStorageVolume,
  DBInstance,
  ModifyAdditionalStorageVolume,
} from '@aws-sdk/client-rds';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { ProvisioningError } from '../../../utils/error-handler.js';

const NUMERIC_MEMBERS = [
  ['AllocatedStorage', 'AllocatedStorage'],
  ['Iops', 'IOPS'],
  ['MaxAllocatedStorage', 'MaxAllocatedStorage'],
  ['StorageThroughput', 'StorageThroughput'],
] as const;

function wholeNumber(value: unknown): number | 'malformed' {
  if (typeof value === 'number') return Number.isInteger(value) ? value : 'malformed';
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim());
  return 'malformed';
}

export function additionalStorageVolumeList(
  value: unknown
): AdditionalStorageVolume[] | undefined | 'malformed' {
  if (value == null) return undefined;
  if (!Array.isArray(value)) return 'malformed';
  const out: AdditionalStorageVolume[] = [];
  const names = new Set<string>();
  for (const item of value as unknown[]) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return 'malformed';
    const entry = item as Record<string, unknown>;
    const name = entry['VolumeName'];
    if (typeof name !== 'string' || name === '' || names.has(name)) return 'malformed';
    names.add(name);
    const volume: AdditionalStorageVolume = { VolumeName: name };
    for (const [cfn, sdk] of NUMERIC_MEMBERS) {
      if (entry[cfn] == null) continue;
      const parsed = wholeNumber(entry[cfn]);
      if (parsed === 'malformed') return 'malformed';
      volume[sdk] = parsed;
    }
    const storageType = entry['StorageType'];
    if (storageType != null) {
      if (typeof storageType !== 'string') return 'malformed';
      volume.StorageType = storageType;
    }
    out.push(volume);
  }
  return out;
}

function refusalText(resourceType: string, logicalId: string): string {
  return `${resourceType} ${logicalId}: AdditionalStorageVolumes must be a list of { VolumeName, StorageType, AllocatedStorage, Iops, MaxAllocatedStorage, StorageThroughput } objects with distinct VolumeName values and whole-number sizes`;
}

export function desiredAdditionalStorageVolumes(
  properties: Record<string, unknown>,
  resourceType: string,
  logicalId: string
): AdditionalStorageVolume[] | undefined {
  const volumes = additionalStorageVolumeList(properties['AdditionalStorageVolumes']);
  if (volumes === 'malformed')
    throw markNonRetryable(
      new ProvisioningError(refusalText(resourceType, logicalId), resourceType, logicalId)
    );
  return volumes;
}

/**
 * Never read a malformed list as empty or allow a case-only volume rename: either can delete data.
 * A rollback replay only warns on a rename.
 */
export function sendableVolumeLists(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  resourceType: string,
  logicalId: string,
  physicalId: string,
  rollbackWarn?: (message: string) => void
):
  | {
      desired: AdditionalStorageVolume[] | undefined;
      previous: AdditionalStorageVolume[] | undefined | 'malformed';
    }
  | undefined {
  const desiredRaw = properties['AdditionalStorageVolumes'];
  const previousRaw = previousProperties['AdditionalStorageVolumes'];
  if (isDeepStrictEqual(desiredRaw, previousRaw)) return undefined;
  const desired = additionalStorageVolumeList(desiredRaw);
  if (desired === 'malformed') {
    throw markNonRetryable(
      new ProvisioningError(
        refusalText(resourceType, logicalId),
        resourceType,
        logicalId,
        physicalId
      )
    );
  }
  const previous = additionalStorageVolumeList(previousRaw);
  if (previous !== 'malformed' && previous !== undefined && desired !== undefined) {
    const before = new Set(previous.map((volume) => volume.VolumeName));
    const after = new Set(desired.map((volume) => volume.VolumeName));
    for (const name of after) {
      if (name === undefined || before.has(name)) continue;
      const renamed = [...before].find(
        (old) => old !== undefined && !after.has(old) && old.toLowerCase() === name.toLowerCase()
      );
      if (renamed !== undefined && rollbackWarn !== undefined) {
        rollbackWarn(
          safeMsg`${logicalId}: the rollback leaves AdditionalStorageVolumes as it is, because restoring it would rename volume ${renamed} to ${name} by case only`
        );
        return undefined;
      }
      if (renamed !== undefined) {
        throw markNonRetryable(
          new ProvisioningError(
            safeMsg`${resourceType} ${logicalId}: AdditionalStorageVolumes renames volume ${renamed} to ${name} by case only, which would delete ${renamed} while RDS may read both names as one volume; keep the recorded spelling`,
            resourceType,
            logicalId,
            physicalId
          )
        );
      }
    }
  }
  return { desired, previous };
}

export interface VolumeChangeSource {
  rollback: boolean;
  fromReadback: boolean;
}

function declaredMemberChanged(
  volume: AdditionalStorageVolume,
  old: AdditionalStorageVolume
): boolean {
  return (Object.keys(volume) as (keyof AdditionalStorageVolume)[]).some((key) => {
    const value = volume[key];
    if (value === undefined) return false;
    if (key === 'StorageType' && typeof old.StorageType === 'string') {
      return String(value).toLowerCase() !== old.StorageType.toLowerCase();
    }
    return value !== old[key];
  });
}

/**
 * Never shrink a volume (autoscaling may have grown it); a malformed record or a drift revert
 * never deletes volumes.
 */
export async function additionalStorageVolumeChanges(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  readLive: () => Promise<DBInstance | undefined>,
  source: VolumeChangeSource,
  resourceType: string,
  logicalId: string,
  physicalId: string,
  warn: (message: string) => void
): Promise<ModifyAdditionalStorageVolume[] | undefined> {
  const lists = sendableVolumeLists(
    properties,
    previousProperties,
    resourceType,
    logicalId,
    physicalId,
    source.rollback ? warn : undefined
  );
  if (lists === undefined) return undefined;
  const { desired } = lists;
  let liveRead: Promise<DBInstance | undefined> | undefined;
  const liveVolumes = async () => (await (liveRead ??= readLive()))?.AdditionalStorageVolumes ?? [];
  const named = new Set((desired ?? []).map((volume) => volume.VolumeName));
  let previous = lists.previous;
  const deletes = !source.fromReadback;
  if (previous === 'malformed') {
    const live = await liveVolumes();
    const unnamed = live
      .map((volume) => volume.VolumeName)
      .filter((name): name is string => name !== undefined && !named.has(name));
    if (unnamed.length > 0) {
      warn(
        safeMsg`${logicalId}: the recorded AdditionalStorageVolumes is unreadable, so additional storage volume(s) ${unnamed.join(', ')} the template does not declare are left in place rather than deleted`
      );
    }
    previous = live
      .filter((volume) => volume.VolumeName !== undefined && named.has(volume.VolumeName))
      .map((volume) => liveVolume(volume));
  }
  const before = new Map((previous ?? []).map((volume) => [volume.VolumeName, volume]));
  const out: ModifyAdditionalStorageVolume[] = [];
  for (const declared of desired ?? []) {
    const old = before.get(declared.VolumeName);
    if (old === undefined) {
      out.push(declared);
      continue;
    }
    let volume = declared;
    if (
      source.rollback &&
      volume.AllocatedStorage !== undefined &&
      old.AllocatedStorage !== undefined &&
      old.AllocatedStorage > volume.AllocatedStorage
    ) {
      volume = { ...volume, AllocatedStorage: old.AllocatedStorage };
    }
    if (!declaredMemberChanged(volume, old)) continue;
    if (
      volume.AllocatedStorage !== undefined &&
      (source.rollback || volume.AllocatedStorage === old.AllocatedStorage)
    ) {
      const live = (await liveVolumes()).find((item) => item.VolumeName === volume.VolumeName);
      if (live?.AllocatedStorage !== undefined && live.AllocatedStorage > volume.AllocatedStorage) {
        volume = { ...volume, AllocatedStorage: live.AllocatedStorage };
      }
    }
    out.push(volume);
  }
  const removed = (previous ?? []).filter((volume) => !named.has(volume.VolumeName));
  if (deletes) {
    // RDS refuses to delete a volume it does not have, which would fail the whole rollback.
    const listed = source.rollback
      ? new Set((await liveVolumes()).map((volume) => volume.VolumeName))
      : undefined;
    for (const volume of removed) {
      if (listed !== undefined && !listed.has(volume.VolumeName)) {
        warn(
          safeMsg`${logicalId}: the rollback sends no delete for additional storage volume ${volume.VolumeName ?? ''}, which the instance does not list`
        );
        continue;
      }
      out.push({ VolumeName: volume.VolumeName, SetForDelete: true });
    }
  } else if (source.fromReadback && removed.length > 0) {
    warn(
      safeMsg`${logicalId}: drift --revert leaves additional storage volume(s) ${removed.map((volume) => volume.VolumeName).join(', ')} in place: they are not in the recorded configuration, and deleting one discards its data. Delete it with ModifyDBInstance (SetForDelete) if that is intended`
    );
  }
  return out.length > 0 ? out : undefined;
}

function liveVolume(
  volume: NonNullable<DBInstance['AdditionalStorageVolumes']>[number]
): AdditionalStorageVolume {
  const out: AdditionalStorageVolume = { VolumeName: volume.VolumeName };
  for (const [, sdk] of NUMERIC_MEMBERS) {
    if (volume[sdk] !== undefined) out[sdk] = volume[sdk];
  }
  if (volume.StorageType !== undefined) out.StorageType = volume.StorageType;
  return out;
}

export function readAdditionalStorageVolumes(
  instance: DBInstance
): Record<string, unknown>[] | undefined {
  const live = instance.AdditionalStorageVolumes;
  if (live === undefined || live.length === 0) return undefined;
  return live.map((volume) => {
    const out: Record<string, unknown> = {};
    if (volume.VolumeName !== undefined) out['VolumeName'] = volume.VolumeName;
    if (volume.StorageType !== undefined) out['StorageType'] = volume.StorageType;
    for (const [cfn, sdk] of NUMERIC_MEMBERS) {
      if (volume[sdk] !== undefined) out[cfn] = volume[sdk];
    }
    return out;
  });
}

const QUIET_READS = 3;

function changeUnderWay(instance: DBInstance): boolean {
  return (
    instance.DBInstanceStatus !== 'available' ||
    (instance.PendingModifiedValues?.AdditionalStorageVolumes ?? []).length > 0
  );
}

/**
 * The instance may still read `available` before RDS registers the change, so require it seen
 * under way or several quiet reads.
 */
export function additionalStorageVolumesSettled(
  sent: readonly ModifyAdditionalStorageVolume[],
  modified: DBInstance | undefined
): (instance: DBInstance) => boolean {
  let changeSeen = modified !== undefined && changeUnderWay(modified);
  let quietReads = 0;
  return (instance) => {
    if (changeUnderWay(instance)) {
      changeSeen = true;
      return false;
    }
    const live = instance.AdditionalStorageVolumes ?? [];
    const applied = sent.every((volume) => {
      const match = live.find((item) => item.VolumeName === volume.VolumeName);
      if (volume.SetForDelete === true) return match === undefined;
      if (match === undefined) return false;
      if (
        volume.AllocatedStorage !== undefined &&
        (match.AllocatedStorage === undefined || match.AllocatedStorage < volume.AllocatedStorage)
      ) {
        return false;
      }
      return (
        volume.StorageType === undefined ||
        match.StorageType?.toLowerCase() === volume.StorageType.toLowerCase()
      );
    });
    if (!applied) return false;
    if (changeSeen) return true;
    quietReads += 1;
    return quietReads >= QUIET_READS;
  };
}

export function canonicalAdditionalStorageVolumes(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return (value as unknown[]).map((item) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return item;
    const entry = { ...(item as Record<string, unknown>) };
    for (const [cfn] of NUMERIC_MEMBERS) {
      const member = entry[cfn];
      if (typeof member === 'string' && /^\d+$/.test(member.trim())) {
        entry[cfn] = Number(member.trim());
      }
    }
    if (typeof entry['StorageType'] === 'string') {
      entry['StorageType'] = entry['StorageType'].toLowerCase();
    }
    return entry;
  });
}

/** RDS lists defaults for every volume member; compare only those the baseline declares. */
export function withDeclaredVolumeMembers(
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>
): Record<string, unknown> {
  const declared = baseline['AdditionalStorageVolumes'];
  const live = aws['AdditionalStorageVolumes'];
  if (!Array.isArray(declared) || !Array.isArray(live)) return aws;
  const members = new Map<unknown, string[]>();
  for (const item of declared as unknown[]) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return aws;
    const entry = item as Record<string, unknown>;
    members.set(
      entry['VolumeName'],
      Object.keys(entry).filter((key) => entry[key] !== undefined)
    );
  }
  let changed = false;
  const narrowed = (live as unknown[]).map((item) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return item;
    const entry = item as Record<string, unknown>;
    const keys = members.get(entry['VolumeName']);
    if (keys === undefined) return item;
    const out: Record<string, unknown> = {};
    for (const key of keys) if (key in entry) out[key] = entry[key];
    if (Object.keys(out).length !== Object.keys(entry).length) changed = true;
    return out;
  });
  return changed ? { ...aws, AdditionalStorageVolumes: narrowed } : aws;
}

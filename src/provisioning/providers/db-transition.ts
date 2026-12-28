import { coerceCfnBoolean } from '../config-shape.js';
import type { ReadCurrentStateContext } from '../../types/resource.js';
import { keyOrderFreeJson } from '../../deployment/deploy-value-equality.js';
import { isProceedDbStatus } from './deletion-protection-compensation.js';

export function holdsPendingValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'object') return Object.values(value).some(holdsPendingValue);
  return true;
}

/** `backing-up` counts as unmoving, so a nightly backup does not refuse a deploy. */
export function isUnmovingDbStatus(status: string | undefined): boolean {
  return isProceedDbStatus(status) || status === 'backing-up';
}

/** RDS moves these together: gp2 to gp3 also sets the IOPS and the throughput. */
const STORAGE_KEYS: readonly string[] = [
  'AllocatedStorage',
  'Iops',
  'StorageThroughput',
  'StorageType',
];

const PENDING_KEYS: readonly string[] = [
  ...STORAGE_KEYS,
  'DBInstanceClass',
  'BackupRetentionPeriod',
  'MultiAZ',
  'EngineVersion',
  'LicenseModel',
  'CACertificateIdentifier',
  'DedicatedLogVolume',
];

/**
 * AWS answers the replaced value until it applies an update, and the new one as pending. Only what
 * this write sent, or a declared class or `resets` key, which every update sends again: another
 * pending value was asked for outside cdkd, and drift must report it. A
 * property the template dropped was not sent, as CloudFormation keeps its value, except `resets`.
 */
export function overlayOwnPendingValues(
  result: Record<string, unknown>,
  pending: unknown,
  properties: Readonly<Record<string, unknown>> | undefined,
  context: ReadCurrentStateContext | undefined,
  resets: readonly string[] = []
): void {
  const previous = context?.previousProperties;
  if (context?.afterOwnWrite !== true || previous === undefined) return;
  if (typeof pending !== 'object' || pending === null) return;
  const sent = (key: string): boolean =>
    (properties?.[key] !== undefined || resets.includes(key)) &&
    keyOrderFreeJson(previous[key]) !== keyOrderFreeJson(properties?.[key]);
  // These bring values of their own for the other storage members.
  const storage = sent('StorageType') || sent('AllocatedStorage');
  for (const key of PENDING_KEYS) {
    const value = (pending as Record<string, unknown>)[key];
    if (value === undefined) continue;
    if (
      sent(key) ||
      (storage && STORAGE_KEYS.includes(key)) ||
      ((key === 'DBInstanceClass' || resets.includes(key)) &&
        String(value) === String(properties?.[key]))
    ) {
      result[key] = value;
    }
  }
}

/**
 * After a switch to `MasterUserPassword`, AWS keeps answering the secret it managed until it applies
 * the switch. Recorded, its removal would be drift.
 */
export function dropsManagedPassword(
  properties: Readonly<Record<string, unknown>> | undefined,
  context: ReadCurrentStateContext | undefined
): boolean {
  const managed = (bag: Readonly<Record<string, unknown>> | undefined): boolean =>
    coerceCfnBoolean(bag?.['ManageMasterUserPassword']) === true;
  return (
    context?.afterOwnWrite === true &&
    managed(context.previousProperties) &&
    !managed(properties) &&
    properties?.['MasterUserPassword'] !== undefined
  );
}

export function isMajorEngineChange(previous: unknown, desired: unknown): boolean {
  if (typeof previous !== 'string' || typeof desired !== 'string') return false;
  const major = (version: string): string => version.split('.').slice(0, 2).join('.');
  return major(previous) !== major(desired);
}

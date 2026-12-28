import { coerceCfnBoolean } from '../config-shape.js';
import type { ReadCurrentStateContext, UpdateContext } from '../../types/resource.js';
import { safeMsg } from '../../utils/display-safe.js';
import { keyOrderFreeJson } from '../../deployment/deploy-value-equality.js';
import { isProceedDbStatus, isTerminalDbWaitStatus } from './deletion-protection-compensation.js';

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

export function isMajorEngineChange(
  previous: unknown,
  desired: unknown,
  engine?: unknown
): boolean {
  if (previous == null || desired == null) return false;
  // PostgreSQL numbers its major versions with one part since 10.
  const onePart = (version: string): boolean =>
    typeof engine === 'string' && engine.includes('postgres') && parseInt(version, 10) >= 10;
  const major = (version: string): string =>
    version
      .split('.')
      .slice(0, onePart(version) ? 1 : 2)
      .join('.');
  // A raw template can hold a number.
  return major(String(previous as string)) !== major(String(desired as string));
}

/**
 * A rollback leaves an upgraded cluster on the new major version, where AWS refuses the old engine
 * family's parameter group: the replay must not send it, or nothing else is restored either.
 */
export function replayStaysOnNewMajor(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined
): boolean {
  return (
    context?.replayingState === true &&
    previousProperties['EngineVersion'] != null &&
    // With no old version on record, the failed deploy may have been a major upgrade.
    (properties['EngineVersion'] == null ||
      isMajorEngineChange(
        previousProperties['EngineVersion'],
        properties['EngineVersion'],
        properties['Engine']
      ))
  );
}

/** Reads of `available` on another version that settle that AWS gave the upgrade up. */
const ROLLED_BACK_READS = 6;

/**
 * AWS can accept an upgrade, fail it, and bring the cluster back `available` on the old version.
 * Returns the applied check of an upgrade's wait, which throws then.
 */
export function engineUpgradeApplied(
  logicalId: string,
  version: unknown
): (
  cluster: { Status?: string | undefined; EngineVersion?: string | undefined } | undefined
) => boolean {
  // AWS picks the minor version when the template names only the major one.
  const reached = (live: string | undefined): boolean =>
    live === String(version) || live?.startsWith(`${String(version)}.`) === true;
  let started = false;
  let back = 0;
  return (cluster) => {
    const available = cluster?.Status === 'available';
    if (available && reached(cluster?.EngineVersion)) return true;
    if (isTerminalDbWaitStatus(cluster?.Status)) {
      throw new Error(
        safeMsg`${logicalId} entered status ${cluster?.Status ?? ''} during its upgrade to EngineVersion ${String(version)}`
      );
    }
    if (cluster?.Status === 'upgrading') started = true;
    back = started && available ? back + 1 : 0;
    if (back >= ROLLED_BACK_READS) {
      throw new Error(
        safeMsg`AWS did not complete the upgrade of ${logicalId} to EngineVersion ${String(version)}: the cluster is available again on ${cluster?.EngineVersion ?? 'its old version'}. Its events in the AWS console name the reason.`
      );
    }
    return false;
  };
}

import {
  EVENTBRIDGE_CONFIG_KEY,
  NOTIFICATION_LIST_KEYS,
  effectiveNotificationConfiguration,
} from './effective-items.js';
import { listMatchesWithGeneratedIds } from './generated-ids.js';
import { lifecycleReadIsAbsent, lifecycleSettled } from './lifecycle-baseline.js';
import { DEFAULT_STORAGE_CLASS_UNSET } from './apply-default-storage-class.js';
import { ABAC_DISABLED } from './metadata.js';
import { declaresBucketObjectLock, isPlainObject } from './shared.js';

function notificationSettled(desired: Record<string, unknown>, live: unknown): boolean | undefined {
  const declared = desired['NotificationConfiguration'];
  if (!isPlainObject(live) || !isPlainObject(declared)) return undefined;
  const sent = effectiveNotificationConfiguration(declared);
  if (!isPlainObject(sent)) return undefined;
  const known = new Set<string>([...NOTIFICATION_LIST_KEYS, EVENTBRIDGE_CONFIG_KEY]);
  if (Object.keys(sent).some((key) => !known.has(key))) return undefined;
  const sentEb = sent[EVENTBRIDGE_CONFIG_KEY];
  if (
    sentEb !== undefined &&
    !(isPlainObject(sentEb) && typeof sentEb['EventBridgeEnabled'] === 'boolean')
  ) {
    return undefined;
  }
  let settled = true;
  for (const family of NOTIFICATION_LIST_KEYS) {
    const items = sent[family];
    const held = live[family];
    if (items === undefined) {
      if (Array.isArray(held) && held.length > 0) return false;
      continue;
    }
    if (!Array.isArray(items) || !items.every(isPlainObject)) return undefined;
    if (!listMatchesWithGeneratedIds(items, held)) settled = false;
  }
  const liveEb = live[EVENTBRIDGE_CONFIG_KEY];
  const liveEnabled = isPlainObject(liveEb) && liveEb['EventBridgeEnabled'] === true;
  const sentEnabled = isPlainObject(sentEb) && sentEb['EventBridgeEnabled'] === true;
  return settled && liveEnabled === sentEnabled;
}

export function holdsNothing(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return true;
  if (Array.isArray(value)) return value.length === 0;
  if (isPlainObject(value)) return Object.values(value).every(holdsNothing);
  return false;
}

function notificationCleared(live: unknown): boolean {
  if (!isPlainObject(live)) return false;
  return Object.entries(live).every(([key, value]) =>
    key === EVENTBRIDGE_CONFIG_KEY
      ? holdsNothing(value) ||
        (isPlainObject(value) &&
          Object.keys(value).length === 1 &&
          value['EventBridgeEnabled'] === false)
      : holdsNothing(value)
  );
}

/** `BlockedEncryptionTypes` is not judged: S3 applies its own default there. */
function encryptionAtDefault(live: unknown): boolean {
  if (!isPlainObject(live)) return false;
  const rules = live['ServerSideEncryptionConfiguration'];
  if (rules === undefined) return true;
  if (!Array.isArray(rules)) return false;
  return rules.every((rule: unknown) => {
    if (!isPlainObject(rule) || rule['BucketKeyEnabled'] === true) return false;
    const sse = rule['ServerSideEncryptionByDefault'];
    if (sse === undefined) return true;
    if (!isPlainObject(sse)) return false;
    return (
      (sse['SSEAlgorithm'] === undefined || sse['SSEAlgorithm'] === 'AES256') &&
      sse['KMSMasterKeyID'] === undefined
    );
  });
}

type RemovalVerdict = 'sends-nothing' | ((live: unknown) => boolean);

/** Tuples, not an object literal: gen-nested-key-coverage reads a spelled CFn key here as a write. */
export const S3_REMOVAL_VERDICTS: ReadonlyMap<string, RemovalVerdict> = new Map<
  string,
  RemovalVerdict
>([
  ['AbacStatus', (live) => live === undefined || live === ABAC_DISABLED],
  ['AccelerateConfiguration', 'sends-nothing'],
  ['AnalyticsConfigurations', holdsNothing],
  ['BucketEncryption', encryptionAtDefault],
  ['BucketName', 'sends-nothing'],
  ['CorsConfiguration', holdsNothing],
  ['DefaultStorageClass', (live) => live === undefined || live === DEFAULT_STORAGE_CLASS_UNSET],
  ['IntelligentTieringConfigurations', holdsNothing],
  ['InventoryConfigurations', holdsNothing],
  ['LifecycleConfiguration', (live) => isPlainObject(live) && lifecycleReadIsAbsent(live)],
  ['LoggingConfiguration', holdsNothing],
  ['MetadataConfiguration', holdsNothing],
  ['MetricsConfigurations', holdsNothing],
  ['NotificationConfiguration', notificationCleared],
  ['ObjectLockConfiguration', (live) => isPlainObject(live) && holdsNothing(live['Rule'])],
  ['OwnershipControls', holdsNothing],
  ['PublicAccessBlockConfiguration', 'sends-nothing'],
  ['ReplicationConfiguration', holdsNothing],
  ['Tags', 'sends-nothing'],
  ['VersioningConfiguration', (live) => isPlainObject(live) && live['Status'] === 'Suspended'],
  ['WebsiteConfiguration', holdsNothing],
]);

/**
 * The top-level flag reaches S3 only at create, so the live read decides; the flag is the fallback
 * when that read has no answer.
 */
function objectLocked(
  desired: Record<string, unknown>,
  liveProperties: Record<string, unknown> | undefined
): boolean {
  const enabled = (config: unknown): boolean =>
    isPlainObject(config) && config['ObjectLockEnabled'] === 'Enabled';
  if (enabled(desired['ObjectLockConfiguration'])) return true;
  const live = liveProperties?.['ObjectLockConfiguration'];
  if (isPlainObject(live)) return enabled(live);
  return declaresBucketObjectLock(desired);
}

export function s3UnsettledValueSettled(
  name: string,
  desired: Record<string, unknown>,
  live: unknown,
  liveProperties?: Record<string, unknown>
): boolean | undefined {
  if (desired[name] === undefined) {
    if (name === 'VersioningConfiguration' && objectLocked(desired, liveProperties)) {
      return undefined;
    }
    const removed = S3_REMOVAL_VERDICTS.get(name);
    if (removed === undefined) return false;
    return removed === 'sends-nothing' ? undefined : removed(live);
  }
  if (name === 'LifecycleConfiguration') return lifecycleSettled(name, desired, live);
  if (name === 'NotificationConfiguration') return notificationSettled(desired, live);
  return undefined;
}

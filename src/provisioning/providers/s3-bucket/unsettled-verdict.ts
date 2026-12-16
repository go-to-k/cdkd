/**
 * go-to-k/cdkd#8445: `AWS::S3::Bucket`'s verdicts for the settle proof after
 * an update (`ResourceProvider.unsettledValueSettled`), where drift's
 * comparator, which walks only the keys the sent value declares, cannot tell.
 */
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

/**
 * Whether AWS holds the notification configuration the update sent:
 * `PutBucketNotificationConfiguration` replaces the whole configuration, so
 * each family reads back as sent (a target declared without an `Id`, which
 * the CloudFormation target has no member for, matches the `Id` S3 generated,
 * go-to-k/cdkd#8453), a family the sent configuration omits or empties reads
 * back empty, and EventBridge delivery reads back as sent (off when
 * undeclared). No verdict for a shape the writer does not send as declared
 * (it refuses or skips it), so the comparator decides there.
 */
function notificationSettled(desired: Record<string, unknown>, live: unknown): boolean | undefined {
  const declared = desired['NotificationConfiguration'];
  if (!isPlainObject(live) || !isPlainObject(declared)) return undefined;
  const sent = effectiveNotificationConfiguration(declared);
  if (!isPlainObject(sent)) return undefined;
  const known = new Set<string>([...NOTIFICATION_LIST_KEYS, EVENTBRIDGE_CONFIG_KEY]);
  if (Object.keys(sent).some((key) => !known.has(key))) return undefined;
  const sentEb = sent[EVENTBRIDGE_CONFIG_KEY];
  // The fold leaves a malformed block as declared: the writer refuses it.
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

/** Whether `value` holds nothing: absent, `null`, `''`, or containers of only those. */
export function holdsNothing(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return true;
  if (Array.isArray(value)) return value.length === 0;
  if (isPlainObject(value)) return Object.values(value).every(holdsNothing);
  return false;
}

/** No target in any family and EventBridge delivery off: what the clearing Put leaves. */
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

/**
 * What `DeleteBucketEncryption` leaves: S3's default SSE-S3 (`AES256`), no
 * KMS key, no bucket key. `BlockedEncryptionTypes` is not judged: the
 * default S3 applies there is its own.
 */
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

/**
 * Per property, what the bucket reads back once the update's REMOVAL of it
 * landed (go-to-k/cdkd#8453), or `'sends-nothing'` where a template removal
 * sends nothing (CloudFormation keeps the live value, #7506), so the call
 * itself proves it. Every key `readCurrentState` can report is classified:
 * `s3-unsettled-removal-8453.test.ts` fails on one that is not.
 */
type RemovalVerdict = 'sends-nothing' | ((live: unknown) => boolean);

/** Tuples, not an object literal: `gen-nested-key-coverage` reads a spelled CFn key here as a write. */
export const S3_REMOVAL_VERDICTS: ReadonlyMap<string, RemovalVerdict> = new Map<
  string,
  RemovalVerdict
>([
  ['AbacStatus', (live) => live === undefined || live === ABAC_DISABLED],
  ['AccelerateConfiguration', 'sends-nothing'],
  ['AnalyticsConfigurations', holdsNothing],
  ['BucketEncryption', encryptionAtDefault],
  // A name change replaces the bucket; no in-place update removes it.
  ['BucketName', 'sends-nothing'],
  ['CorsConfiguration', holdsNothing],
  // The removal Puts `STANDARD` (`applyDefaultStorageClassDiff`).
  ['DefaultStorageClass', (live) => live === undefined || live === DEFAULT_STORAGE_CLASS_UNSET],
  ['IntelligentTieringConfigurations', holdsNothing],
  ['InventoryConfigurations', holdsNothing],
  ['LifecycleConfiguration', (live) => isPlainObject(live) && lifecycleReadIsAbsent(live)],
  ['LoggingConfiguration', holdsNothing],
  ['MetadataConfiguration', holdsNothing],
  ['MetricsConfigurations', holdsNothing],
  ['NotificationConfiguration', notificationCleared],
  // The removal Puts the bucket's enablement alone: no default retention.
  ['ObjectLockConfiguration', (live) => isPlainObject(live) && holdsNothing(live['Rule'])],
  ['OwnershipControls', holdsNothing],
  ['PublicAccessBlockConfiguration', 'sends-nothing'],
  ['ReplicationConfiguration', holdsNothing],
  // Proven by the tag comparison before any verdict is asked.
  ['Tags', 'sends-nothing'],
  ['VersioningConfiguration', (live) => isPlainObject(live) && live['Status'] === 'Suspended'],
  ['WebsiteConfiguration', holdsNothing],
]);

/**
 * Whether the writer skips the suspend as `apply-diffs.ts` decides it: the
 * nested `ObjectLockConfiguration.ObjectLockEnabled: Enabled` declared, or
 * the bucket read as locked. The top-level flag alone proves nothing (it
 * reaches S3 only at create, go-to-k/cdkd#5395): the bucket's read decides,
 * and only a read with no Object Lock answer falls back to the flag, as the
 * writer's failed read does.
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
    // The provider never suspends versioning on an Object Lock bucket: it
    // warns and keeps the previous status, so the removal sent nothing.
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

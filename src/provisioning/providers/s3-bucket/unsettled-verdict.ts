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
import { lifecycleSettled } from './lifecycle-baseline.js';
import { isPlainObject } from './shared.js';

/**
 * `false` when AWS holds a notification target the update replaced away:
 * `PutBucketNotificationConfiguration` replaces the whole configuration, so a
 * family the sent configuration omits or empties must read back empty, and
 * EventBridge delivery the update did not enable must read back off.
 * Otherwise no verdict, so the comparator checks what was sent.
 */
function notificationSettled(desired: Record<string, unknown>, live: unknown): boolean | undefined {
  const declared = desired['NotificationConfiguration'];
  if (!isPlainObject(live) || !isPlainObject(declared)) return undefined;
  const sent = effectiveNotificationConfiguration(declared);
  if (!isPlainObject(sent)) return undefined;
  for (const family of NOTIFICATION_LIST_KEYS) {
    const held = live[family];
    if (sent[family] === undefined && Array.isArray(held) && held.length > 0) return false;
  }
  const sentEb = sent[EVENTBRIDGE_CONFIG_KEY];
  // The fold leaves a malformed block as declared: the writer refuses it.
  if (
    sentEb !== undefined &&
    !(isPlainObject(sentEb) && typeof sentEb['EventBridgeEnabled'] === 'boolean')
  ) {
    return undefined;
  }
  const liveEb = live[EVENTBRIDGE_CONFIG_KEY];
  const liveEnabled = isPlainObject(liveEb) && liveEb['EventBridgeEnabled'] === true;
  const sentEnabled = isPlainObject(sentEb) && sentEb['EventBridgeEnabled'] === true;
  if (liveEnabled && !sentEnabled) return false;
  return undefined;
}

export function s3UnsettledValueSettled(
  name: string,
  desired: Record<string, unknown>,
  live: unknown
): boolean | undefined {
  if (name === 'LifecycleConfiguration') return lifecycleSettled(name, desired, live);
  if (name === 'NotificationConfiguration') return notificationSettled(desired, live);
  return undefined;
}

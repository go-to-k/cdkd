/**
 * go-to-k/cdkd#8807: a `drift --revert` of a Cloud Control-routed resource
 * sends the read-back bag, so its properties that did not drift go out with
 * the values AWS has. For a measured key of {@link CC_READ_MODEL_OFF_FEATURE_SETTINGS}
 * the read model is no witness of that value: it keeps the setting after the
 * feature is turned off, and sending it turns the feature back on (measured:
 * reverting a Redshift cluster's maintenance window re-enabled its audit
 * logging, us-east-1). The read model looks the same whether the feature is on
 * or off, so the feature's own API decides: off, the key goes out removed, as
 * a deploy's does (#8800); on, it goes out as read, which keeps it on.
 *
 * Only a key the template does not set (absent, null, or holding nothing) is
 * asked about; a template value that holds a setting is the revert's to keep.
 * One read of the feature's API per such resource, only on this path.
 */
import { DescribeLoggingStatusCommand, RedshiftClient } from '@aws-sdk/client-redshift';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import {
  CC_READ_MODEL_OFF_FEATURE_SETTINGS,
  undeclaredOffFeatureSettingKeys,
} from '../../../provisioning/cc-read-model-omitted-enablers.js';

/** Whether the feature a key configures is on, read from the feature's own API. */
export type OffFeatureLiveState = (physicalId: string, region: string) => Promise<boolean>;

/** The IAM action each type's reader calls, named in the refusal. */
const OFF_FEATURE_READ_ACTION: Readonly<Record<string, string>> = {
  'AWS::Redshift::Cluster': 'redshift:DescribeLoggingStatus',
};

/** One reader per key of {@link CC_READ_MODEL_OFF_FEATURE_SETTINGS}; a test holds the two in step. */
export const OFF_FEATURE_LIVE_STATE: Readonly<
  Record<string, Readonly<Record<string, OffFeatureLiveState>>>
> = {
  'AWS::Redshift::Cluster': {
    LoggingProperties: async (physicalId, region) => {
      const client = new RedshiftClient({ ...ambientClientDefaults(), region });
      try {
        const out = await client.send(
          new DescribeLoggingStatusCommand({ ClusterIdentifier: physicalId })
        );
        if (typeof out.LoggingEnabled !== 'boolean') {
          throw new Error('DescribeLoggingStatus answered without LoggingEnabled');
        }
        return out.LoggingEnabled;
      } finally {
        client.destroy();
      }
    },
  },
};

/** What {@link revertBagWithoutOffFeatureSettings} decided for one revert bag. */
export type OffFeatureRevertBag =
  | {
      readonly kind: 'bag';
      readonly desired: Record<string, unknown>;
      readonly dropped: readonly string[];
    }
  /** The feature's state could not be read: the revert sends no update (`refusal` is the reason, AWS's wire class only). */
  | { readonly kind: 'unreadable'; readonly refusal: string; readonly detail: string };

/**
 * `desired` without each measured key the template does not set whose feature
 * is OFF, and the keys dropped; or, when the feature's state cannot be read,
 * the refusal: sending the key could turn the feature on and dropping it could
 * turn it off, so the revert sends no update. The refusal carries AWS's wire
 * class only ({@link describeAwsFailure}'s `summary`): an access denial's text
 * names the caller's ARN; `detail` (the full message) is for the debug log.
 */
export async function revertBagWithoutOffFeatureSettings(args: {
  readonly resourceType: string;
  readonly physicalId: string;
  readonly region: string;
  readonly desired: Record<string, unknown>;
  readonly template: Record<string, unknown>;
  readonly liveState?: typeof OFF_FEATURE_LIVE_STATE;
}): Promise<OffFeatureRevertBag> {
  const keys = undeclaredOffFeatureSettingKeys(args.resourceType, args.desired, args.template);
  if (keys.length === 0) return { kind: 'bag', desired: args.desired, dropped: [] };
  const readers = (args.liveState ?? OFF_FEATURE_LIVE_STATE)[args.resourceType] ?? {};
  const dropped: string[] = [];
  for (const key of keys) {
    const reader = readers[key];
    let on: boolean;
    try {
      if (reader === undefined) throw new Error('no reader is registered for it');
      on = await reader(args.physicalId, args.region);
    } catch (error) {
      const action = OFF_FEATURE_READ_ACTION[args.resourceType] ?? 'the read';
      return {
        kind: 'unreadable',
        refusal:
          `cdkd could not read whether the feature ${key} configures is on (${describeAwsFailure(error).summary}, ` +
          `${action}), so nothing was sent. Cloud Control's read model keeps ${key} after the feature is turned off: ` +
          `sending it could turn the feature on, and leaving it out could turn it off (go-to-k/cdkd#8807). ` +
          `If access was denied, grant ${action}; then re-run the revert.`,
        detail: describeAwsFailure(error).detail,
      };
    }
    if (!on) dropped.push(key);
  }
  if (dropped.length === 0) return { kind: 'bag', desired: args.desired, dropped };
  const out = { ...args.desired };
  for (const key of dropped) delete out[key];
  return { kind: 'bag', desired: out, dropped };
}

/**
 * The `withheld` entry for each dropped key (go-to-k/cdkd#8807): the revert
 * baseline may hold a drifted value for it that the revert left out on
 * purpose, so the post-revert check reports it as withheld by cdkd, not as an
 * update AWS failed to apply.
 */
export function offFeatureWithheld(dropped: readonly string[]): { path: string; reason: string }[] {
  return dropped.map((path) => ({
    path,
    reason:
      `cdkd left ${path} out because its feature is off and Cloud Control's read model keeps the setting; ` +
      `sending it would turn the feature back on (go-to-k/cdkd#8807). Declare it in the template to set it.`,
  }));
}

/** Every table type has a reader for every key (the test's ratchet reads this). */
export function offFeatureKeysWithoutReader(): string[] {
  return Object.entries(CC_READ_MODEL_OFF_FEATURE_SETTINGS).flatMap(([type, keys]) =>
    keys.filter((k) => OFF_FEATURE_LIVE_STATE[type]?.[k] === undefined).map((k) => `${type}.${k}`)
  );
}

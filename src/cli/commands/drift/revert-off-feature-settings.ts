/**
 * Cloud Control's read model keeps a feature's settings after it is off, and sending them turns it
 * back on; ask the feature's own API.
 */
import { DescribeLoggingStatusCommand, RedshiftClient } from '@aws-sdk/client-redshift';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import {
  CC_READ_MODEL_OFF_FEATURE_SETTINGS,
  undeclaredOffFeatureSettingKeys,
} from '../../../provisioning/cc-read-model-omitted-enablers.js';

export type OffFeatureLiveState = (physicalId: string, region: string) => Promise<boolean>;

const OFF_FEATURE_READ_ACTION: Readonly<Record<string, string>> = {
  'AWS::Redshift::Cluster': 'redshift:DescribeLoggingStatus',
};

/** Must cover every key of `CC_READ_MODEL_OFF_FEATURE_SETTINGS`. */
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

export type OffFeatureRevertBag =
  | {
      readonly kind: 'bag';
      readonly desired: Record<string, unknown>;
      readonly dropped: readonly string[];
    }
  | { readonly kind: 'unreadable'; readonly refusal: string; readonly detail: string };

/**
 * The refusal carries only AWS's wire class (an access denial names the caller's ARN); `detail` is
 * for the debug log.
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

export function offFeatureWithheld(dropped: readonly string[]): { path: string; reason: string }[] {
  return dropped.map((path) => ({
    path,
    reason:
      `cdkd left ${path} out because its feature is off and Cloud Control's read model keeps the setting; ` +
      `sending it would turn the feature back on (go-to-k/cdkd#8807). Declare it in the template to set it.`,
  }));
}

export function offFeatureKeysWithoutReader(): string[] {
  return Object.entries(CC_READ_MODEL_OFF_FEATURE_SETTINGS).flatMap(([type, keys]) =>
    keys.filter((k) => OFF_FEATURE_LIVE_STATE[type]?.[k] === undefined).map((k) => `${type}.${k}`)
  );
}

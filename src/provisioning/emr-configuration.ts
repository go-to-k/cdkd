import type {
  AutoScalingPolicy,
  Configuration,
  InstanceTypeConfig,
  StepConfig,
} from '@aws-sdk/client-emr';

/**
 * CFn -> SDK shape converters for the two `AWS::EMR::*` nested blobs whose CFn
 * key spelling diverges from the `@aws-sdk/client-emr` model (issue #1383).
 *
 * | CFn key                                          | SDK member                     |
 * | ------------------------------------------------ | ------------------------------ |
 * | `Configuration.ConfigurationProperties`           | `Configuration.Properties`     |
 * | `HadoopJarStepConfig.StepProperties`              | `HadoopJarStepConfig.Properties` |
 *
 * Both are plain renames — the VALUE shapes already match (`Record<string,string>`
 * for the former, `KeyValue[]` for the latter, verified against the live CFn
 * registry schema on 2026-08-09). The AWS SDK v3 serializer drops unknown
 * members, so before this conversion every EMR application configuration
 * (spark-defaults / hive-site / yarn-site ...) silently vanished while cdkd
 * reported the deploy as successful.
 *
 * `Configurations` nests into itself, so the rename is applied at EVERY level.
 * Non-object / non-array inputs (an unresolved intrinsic, a malformed template)
 * pass through untouched so this layer never turns a bad template into a
 * confusing crash — AWS surfaces the real validation error instead.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toSdkConfiguration(raw: unknown): Configuration {
  if (!isRecord(raw)) return raw as Configuration;

  const { ConfigurationProperties, Configurations, ...rest } = raw;
  return {
    ...rest,
    ...(ConfigurationProperties !== undefined ? { Properties: ConfigurationProperties } : {}),
    ...(Configurations !== undefined
      ? { Configurations: toSdkConfigurations(Configurations) }
      : {}),
  } as Configuration;
}

/**
 * CFn `Configurations` list -> SDK `Configuration[]`, renaming
 * `ConfigurationProperties` -> `Properties` at every nesting level.
 */
export function toSdkConfigurations(value: unknown): Configuration[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return value as Configuration[];
  return value.map(toSdkConfiguration);
}

/**
 * CFn `Steps` list -> SDK `StepConfig[]`, renaming
 * `HadoopJarStep.StepProperties` -> `HadoopJarStep.Properties`.
 */
export function toSdkStepConfigs(value: unknown): StepConfig[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return value as StepConfig[];

  return value.map((step) => {
    if (!isRecord(step)) return step as StepConfig;
    const hadoopJarStep = step['HadoopJarStep'];
    if (!isRecord(hadoopJarStep) || hadoopJarStep['StepProperties'] === undefined) {
      return step as unknown as StepConfig;
    }
    const { StepProperties, ...restHadoopJarStep } = hadoopJarStep;
    return {
      ...step,
      HadoopJarStep: { ...restHadoopJarStep, Properties: StepProperties },
    } as unknown as StepConfig;
  });
}

/**
 * CFn `InstanceTypeConfigs` list -> SDK `InstanceTypeConfig[]`, converting each
 * element's nested per-instance-type `Configurations`.
 */
export function toSdkInstanceTypeConfigs(value: unknown): InstanceTypeConfig[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return value as InstanceTypeConfig[];

  return value.map((instanceTypeConfig) => {
    if (!isRecord(instanceTypeConfig) || instanceTypeConfig['Configurations'] === undefined) {
      return instanceTypeConfig as InstanceTypeConfig;
    }
    return {
      ...instanceTypeConfig,
      Configurations: toSdkConfigurations(instanceTypeConfig['Configurations']),
    } as InstanceTypeConfig;
  });
}

/**
 * CFn instance-group `AutoScalingPolicy` -> SDK `AutoScalingPolicy`, with each
 * rule's `Action.Market` dropped (go-to-k/cdkd#7912).
 *
 * The CFn schema admits `Rules[].Action.Market` and CloudFormation accepts it,
 * but EMR keeps no such member on an instance group: the live `Action` holds
 * only `SimpleScalingPolicyConfiguration`. Sent, `AddInstanceGroups` refuses
 * the whole group ("Auto Scaling Action parameter MarketType is only required
 * for Instance Fleets."), where CloudFormation creates it. Measured on
 * `AddInstanceGroups` (#7683 batch 8); dropped on every instance-group path
 * that sends a policy (`RunJobFlow`'s instance groups, `AddInstanceGroups`,
 * `PutAutoScalingPolicy`), since the member reaches nothing on any of them.
 *
 * Every other member passes through untouched, and a non-object policy, rule
 * or action (an unresolved intrinsic, a malformed template) passes through as
 * it is, so AWS surfaces its own validation error.
 */
export function toSdkInstanceGroupAutoScalingPolicy(value: unknown): AutoScalingPolicy | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || !Array.isArray(value['Rules'])) return value as AutoScalingPolicy;
  let dropped = false;
  const rules = value['Rules'].map((rule: unknown) => {
    if (!isRecord(rule) || !isRecord(rule['Action']) || !('Market' in rule['Action'])) {
      return rule;
    }
    dropped = true;
    const action = Object.fromEntries(
      Object.entries(rule['Action']).filter(([key]) => key !== 'Market')
    );
    return { ...rule, Action: action };
  });
  // Nothing to drop: the policy itself, so a caller can tell "unchanged" by identity.
  if (!dropped) return value as unknown as AutoScalingPolicy;
  return { ...value, Rules: rules } as AutoScalingPolicy;
}

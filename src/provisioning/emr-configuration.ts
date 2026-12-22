import type {
  AutoScalingPolicy,
  Configuration,
  InstanceTypeConfig,
  StepConfig,
} from '@aws-sdk/client-emr';

/**
 * CFn keys differ from the SDK's (ConfigurationProperties/StepProperties -> Properties), and the
 * SDK silently drops unknown members.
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

export function toSdkConfigurations(value: unknown): Configuration[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return value as Configuration[];
  return value.map(toSdkConfiguration);
}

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

/** CFn accepts Rules[].Action.Market, but EMR refuses it on instance groups, so drop it. */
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
  if (!dropped) return value as unknown as AutoScalingPolicy;
  return { ...value, Rules: rules } as AutoScalingPolicy;
}

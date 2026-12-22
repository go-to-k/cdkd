/**
 * Do not refuse `Logging: {}` or `{Disabled: false}`: CloudFormation accepts them (default log
 * group).
 */

import { ProvisioningError } from '../../utils/error-handler.js';
import { safeMsg } from '../../utils/display-safe.js';
import { coerceCfnInteger, configBooleanRefusal } from '../config-shape.js';
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import { markRefusedBeforeApplying } from '../../deployment/prior-attempt-scope.js';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// cfn-verdict: lambda-microvm-image-shape (dated in scripts/cfn-verdicts.ts, #8006)
function isInteger(value: unknown): boolean {
  return coerceCfnInteger(value) !== undefined;
}

/** Refuse even an unchanged malformed value: CloudFormation validates the whole template. */
export function microvmImageShapeRefusal(properties: Record<string, unknown>): string | undefined {
  const logging = properties['Logging'];
  if (logging != null) {
    if (!isPlainRecord(logging)) return 'Logging must be an object';
    const disabled = configBooleanRefusal(logging, 'Disabled', 'Logging');
    if (disabled !== undefined) return disabled;
    const cloudWatch = logging['CloudWatch'];
    if (cloudWatch != null && !isPlainRecord(cloudWatch)) {
      return 'Logging.CloudWatch must be an object';
    }
    if (isPlainRecord(cloudWatch)) {
      const bad = ['LogGroup', 'LogStream'].find(
        (k) => cloudWatch[k] != null && typeof cloudWatch[k] !== 'string'
      );
      if (bad !== undefined) return `Logging.CloudWatch.${bad} must be a string`;
    }
  }
  const hooks = properties['Hooks'];
  if (hooks != null) {
    if (!isPlainRecord(hooks)) return 'Hooks must be an object';
    for (const key of ['MicrovmHooks', 'MicrovmImageHooks']) {
      if (hooks[key] != null && !isPlainRecord(hooks[key])) return `Hooks.${key} must be an object`;
    }
  }
  for (const key of ['EgressNetworkConnectors', 'AdditionalOsCapabilities']) {
    const list = properties[key];
    if (list == null) continue;
    if (!Array.isArray(list)) return `${key} must be a list`;
    const bad = list.findIndex((v) => typeof v !== 'string');
    if (bad !== -1) return `${key}[${bad}] must be a string`;
  }
  const env = properties['EnvironmentVariables'];
  if (env != null) {
    if (!Array.isArray(env)) return 'EnvironmentVariables must be a list';
    const bad = env.findIndex(
      (e) =>
        !isPlainRecord(e) ||
        (e['Key'] != null && typeof e['Key'] !== 'string') ||
        (e['Value'] != null && typeof e['Value'] !== 'string')
    );
    if (bad !== -1) {
      return `EnvironmentVariables[${bad}] must be an object whose Key and Value are strings`;
    }
  }
  const cpu = properties['CpuConfigurations'];
  if (cpu != null) {
    if (!Array.isArray(cpu)) return 'CpuConfigurations must be a list';
    const bad = cpu.findIndex(
      (c) =>
        !isPlainRecord(c) || (c['Architecture'] != null && typeof c['Architecture'] !== 'string')
    );
    if (bad !== -1) {
      return `CpuConfigurations[${bad}] must be an object whose Architecture is a string`;
    }
  }
  const resources = properties['Resources'];
  if (resources != null) {
    if (!Array.isArray(resources)) return 'Resources must be a list';
    const bad = resources.findIndex(
      (r) =>
        !isPlainRecord(r) ||
        (r['MinimumMemoryInMiB'] != null && !isInteger(r['MinimumMemoryInMiB']))
    );
    if (bad !== -1) {
      return `Resources[${bad}] must be an object whose MinimumMemoryInMiB is an integer`;
    }
  }
  return undefined;
}

export function refuseUnreadableMicrovmImageShape(
  properties: Record<string, unknown>,
  site: {
    logicalId: string;
    resourceType: string;
    physicalId?: string | undefined;
    replayingState?: boolean | undefined;
    warn: (message: string) => void;
  }
): void {
  // cfn-verdict: lambda-microvm-image-shape (dated in scripts/cfn-verdicts.ts, #8006)
  const problem = microvmImageShapeRefusal(properties);
  if (problem === undefined) return;
  const verb = site.physicalId === undefined ? 'create' : 'update';
  if (site.replayingState === true) {
    site.warn(
      safeMsg`MicroVM image ${site.logicalId}: ${problem}; CloudFormation refuses it too. The replayed ${verb} leaves it out.`
    );
    return;
  }
  const error = markNonRetryable(
    new ProvisioningError(
      safeMsg`Cannot ${verb} MicroVM image ${site.logicalId}: ${problem}; CloudFormation refuses it too. Nothing was changed.`,
      site.resourceType,
      site.logicalId,
      site.physicalId
    )
  );
  throw site.physicalId === undefined ? error : markRefusedBeforeApplying(error);
}

import { Option } from 'commander';
import { cliArgParser } from '../arg-parser.js';
import {
  DEFAULT_RESOURCE_WARN_AFTER_MS,
  DEFAULT_RESOURCE_TIMEOUT_MS,
} from '../../deployment/deploy-engine.js';
import { getLogger } from '../../utils/logger.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { TIMEOUT_FLAG_RESOURCE_TYPE } from '../../utils/resource-type-shape.js';
import { commandHole } from '../../utils/pasteable-command.js';

export function parseDuration(value: string): number {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(
      `Invalid duration "${value}": expected <number>s, <number>m, or <number>h (e.g. 30s, 5m, 1h)`
    );
  }
  const match = /^(\d+(?:\.\d+)?)([smh])$/.exec(value.trim());
  if (!match) {
    throw new Error(
      `Invalid duration "${value}": expected <number>s, <number>m, or <number>h (e.g. 30s, 5m, 1h)`
    );
  }
  const num = Number(match[1]);
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error(`Invalid duration "${value}": must be greater than zero`);
  }
  const unit = match[2];
  const multiplier = unit === 's' ? 1_000 : unit === 'm' ? 60_000 : 3_600_000;
  return Math.round(num * multiplier);
}

export interface ResourceTimeoutOption {
  globalMs?: number;
  perTypeMs: Record<string, number>;
}

const RESOURCE_TYPE_REGEX = TIMEOUT_FLAG_RESOURCE_TYPE;

function parseResourceTimeoutToken(flagName: string) {
  return (raw: string, previous: ResourceTimeoutOption | undefined): ResourceTimeoutOption => {
    const acc: ResourceTimeoutOption = previous ?? { perTypeMs: {} };
    if (!acc.perTypeMs) acc.perTypeMs = {};

    const eqIndex = raw.indexOf('=');
    if (eqIndex === -1) {
      acc.globalMs = parseDuration(raw);
      return acc;
    }

    const typePart = raw.substring(0, eqIndex).trim();
    const durationPart = raw.substring(eqIndex + 1).trim();

    if (!RESOURCE_TYPE_REGEX.test(typePart)) {
      throw new Error(
        `Invalid ${flagName} value "${raw}": ` +
          `left-hand side must be a CloudFormation resource type like AWS::Service::Resource ` +
          `(got "${typePart}")`
      );
    }
    if (durationPart.length === 0) {
      throw new Error(
        `Invalid ${flagName} value "${raw}": missing duration after '=' (e.g. ${typePart}=1h)`
      );
    }

    let ms: number;
    try {
      ms = parseDuration(durationPart);
    } catch (err) {
      const inner = describeAwsFailure(err).detail;
      throw new Error(`Invalid ${flagName} value "${raw}": ${inner}`);
    }

    acc.perTypeMs[typePart] = ms;
    return acc;
  };
}

export const resourceTimeoutOptions = [
  new Option(
    '--resource-warn-after <duration_or_type=duration>',
    'Warn when a single resource operation exceeds this wall-clock duration. ' +
      'Repeatable: pass a bare duration (e.g. 5m) to set the global default, or ' +
      'TYPE=DURATION (e.g. AWS::CloudFront::Distribution=10m) for a per-type override.'
  )
    .default(undefined, '5m')
    .argParser(cliArgParser(parseResourceTimeoutToken('--resource-warn-after'))),
  new Option(
    '--resource-timeout <duration_or_type=duration>',
    'Abort a single resource operation that exceeds this wall-clock duration. ' +
      'Repeatable: pass a bare duration (e.g. 30m) to set the global default, or ' +
      'TYPE=DURATION (e.g. AWS::CloudFront::Distribution=1h) for a per-type override. ' +
      'With no value, an operation run through Cloud Control gets the time its resource ' +
      'type states, up to 2h, and a nested stack has no limit of its own. ' +
      'Custom-Resource-heavy stacks may need to raise this above the default 30m ' +
      "(the Custom Resource provider's polling cap is 1h). " +
      'When this is shorter than the 5m --resource-warn-after default, ' +
      '--resource-warn-after is auto-lowered to min(5m, 0.5*timeout) and a ' +
      'warning is logged so the user can override explicitly.'
  )
    .default(undefined, '30m')
    .argParser(cliArgParser(parseResourceTimeoutToken('--resource-timeout'))),
];

function formatMs(ms: number): string {
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
  if (ms % 60_000 === 0) return `${ms / 60_000}m`;
  return `${Math.round(ms / 1_000)}s`;
}

function autoLoweredWarnMs(timeoutMs: number): number {
  return Math.max(1, Math.min(DEFAULT_RESOURCE_WARN_AFTER_MS, Math.floor(timeoutMs / 2)));
}

export function validateResourceTimeouts(opts: {
  resourceWarnAfter?: ResourceTimeoutOption;
  resourceTimeout?: ResourceTimeoutOption;
}): void {
  const timeout = opts.resourceTimeout;

  const globalWarn = opts.resourceWarnAfter?.globalMs;
  const globalTimeout = timeout?.globalMs;

  if (typeof globalWarn === 'number' && typeof globalTimeout === 'number') {
    if (globalWarn >= globalTimeout) {
      throw new Error(
        `--resource-warn-after (${globalWarn}ms) must be less than --resource-timeout (${globalTimeout}ms)`
      );
    }
  } else if (typeof globalTimeout === 'number') {
    if (DEFAULT_RESOURCE_WARN_AFTER_MS >= globalTimeout) {
      const lowered = autoLoweredWarnMs(globalTimeout);
      ensureWarnAfter(opts).globalMs = lowered;
      getLogger().warn(
        `--resource-warn-after defaulted to ${formatMs(lowered)} because --resource-timeout ` +
          `${formatMs(globalTimeout)} is shorter than the ${formatMs(DEFAULT_RESOURCE_WARN_AFTER_MS)} default. ` +
          `Pass --resource-warn-after ${commandHole('duration')} explicitly to override.`
      );
    }
  } else if (typeof globalWarn === 'number' && globalWarn >= DEFAULT_RESOURCE_TIMEOUT_MS) {
    throw new Error(
      `--resource-warn-after (${formatMs(globalWarn)}) must be less than --resource-timeout ` +
        `(default ${formatMs(DEFAULT_RESOURCE_TIMEOUT_MS)}). ` +
        `Pass --resource-timeout ${commandHole('duration')} alongside it to raise the deadline.`
    );
  }

  const warnPerType = opts.resourceWarnAfter?.perTypeMs ?? {};
  const timeoutPerType = timeout?.perTypeMs ?? {};
  const types = new Set<string>([...Object.keys(warnPerType), ...Object.keys(timeoutPerType)]);

  for (const t of types) {
    const explicitPerTypeWarn = warnPerType[t];
    const explicitPerTypeTimeout = timeoutPerType[t];

    const effectiveGlobalWarn = opts.resourceWarnAfter?.globalMs;

    const effectiveWarn =
      explicitPerTypeWarn ?? effectiveGlobalWarn ?? DEFAULT_RESOURCE_WARN_AFTER_MS;
    const effectiveTimeout = explicitPerTypeTimeout ?? globalTimeout ?? DEFAULT_RESOURCE_TIMEOUT_MS;

    if (effectiveWarn < effectiveTimeout) continue;

    if (explicitPerTypeWarn !== undefined && explicitPerTypeTimeout !== undefined) {
      throw new Error(
        `--resource-warn-after for ${t} (${formatMs(explicitPerTypeWarn)}) must be less than ` +
          `--resource-timeout for ${t} (${formatMs(explicitPerTypeTimeout)})`
      );
    }
    if (explicitPerTypeWarn !== undefined) {
      throw new Error(
        `--resource-warn-after for ${t} (${formatMs(explicitPerTypeWarn)}) must be less than ` +
          `--resource-timeout for ${t} (${formatMs(effectiveTimeout)}). ` +
          `Pass --resource-timeout ${t}=${commandHole('duration')} alongside it to raise the deadline.`
      );
    }
    const lowered = autoLoweredWarnMs(effectiveTimeout);
    ensureWarnAfter(opts).perTypeMs[t] = lowered;
    getLogger().warn(
      `--resource-warn-after for ${t} defaulted to ${formatMs(lowered)} because ` +
        `--resource-timeout for ${t} (${formatMs(effectiveTimeout)}) is shorter than ` +
        `the inherited ${formatMs(effectiveWarn)} warn. ` +
        `Pass --resource-warn-after ${t}=${commandHole('duration')} explicitly to override.`
    );
  }
}

function ensureWarnAfter(opts: {
  resourceWarnAfter?: ResourceTimeoutOption;
}): ResourceTimeoutOption {
  if (!opts.resourceWarnAfter) {
    opts.resourceWarnAfter = { perTypeMs: {} };
  }
  if (!opts.resourceWarnAfter.perTypeMs) {
    opts.resourceWarnAfter.perTypeMs = {};
  }
  return opts.resourceWarnAfter;
}

export function effectiveResourceTimeoutMs(
  resourceType: string,
  opt: ResourceTimeoutOption | undefined,
  fallbackMs: number
): number {
  if (opt) {
    const perType = opt.perTypeMs?.[resourceType];
    if (typeof perType === 'number') return perType;
    if (typeof opt.globalMs === 'number') return opt.globalMs;
  }
  return fallbackMs;
}

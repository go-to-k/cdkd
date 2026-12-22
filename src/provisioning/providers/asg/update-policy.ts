/** Keep import-free: the deploy engine imports this and must not load the Auto Scaling SDK client. */

export function ignoresUnmodifiedGroupSize(
  updatePolicy: Readonly<Record<string, unknown>> | undefined
): boolean {
  const scheduled = updatePolicy?.['AutoScalingScheduledAction'];
  if (typeof scheduled !== 'object' || scheduled === null) return false;
  const flag = (scheduled as Record<string, unknown>)['IgnoreUnmodifiedGroupSizeProperties'];
  return flag === true || flag === 'true';
}

export function willReplaceGroup(
  updatePolicy: Readonly<Record<string, unknown>> | undefined
): boolean {
  const replacing = updatePolicy?.['AutoScalingReplacingUpdate'];
  if (typeof replacing !== 'object' || replacing === null) return false;
  const flag = (replacing as Record<string, unknown>)['WillReplace'];
  return flag === true || flag === 'true';
}

export function rollingUpdatePolicy(
  updatePolicy: Readonly<Record<string, unknown>> | undefined
): Readonly<Record<string, unknown>> | undefined {
  const rolling = updatePolicy?.['AutoScalingRollingUpdate'];
  if (typeof rolling !== 'object' || rolling === null || Array.isArray(rolling)) return undefined;
  if (willReplaceGroup(updatePolicy)) return undefined;
  return rolling as Record<string, unknown>;
}

export const REPLACEMENT_TRIGGER_PROPERTIES: readonly string[] = [
  'LaunchConfigurationName',
  'LaunchTemplate',
  'VPCZoneIdentifier',
  'PlacementGroup',
];

export const INSTANCE_REFRESH_TRIGGER_PROPERTIES: readonly string[] = [
  'LaunchTemplate',
  'MixedInstancesPolicy',
  'VPCZoneIdentifier',
  'AvailabilityZones',
  'AvailabilityZoneIds',
  'PlacementGroup',
];

const SET_VALUED = new Set(['VPCZoneIdentifier', 'AvailabilityZones', 'AvailabilityZoneIds']);

export function changedTriggers(
  keys: readonly string[],
  desired: Readonly<Record<string, unknown>>,
  previous: Readonly<Record<string, unknown>>
): string[] {
  return keys.filter((key) =>
    SET_VALUED.has(key)
      ? subnetSetKey(desired[key]) !== subnetSetKey(previous[key])
      : scalarTextKey(desired[key]) !== scalarTextKey(previous[key])
  );
}

function scalarTextKey(value: unknown): string {
  if (value === undefined || value === null) return '';
  return JSON.stringify(canonical(value));
}

function canonical(value: unknown): unknown {
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical((value as Record<string, unknown>)[key])])
    );
  }
  return value;
}

function subnetSetKey(value: unknown): string {
  const ids = Array.isArray(value)
    ? value.map((v) => (typeof v === 'string' ? v.trim() : scalarTextKey(v)))
    : typeof value === 'string'
      ? value.split(',').map((v) => v.trim())
      : value === undefined || value === null
        ? []
        : [scalarTextKey(value)];
  return JSON.stringify([...new Set(ids.filter((id) => id.length > 0))].sort());
}

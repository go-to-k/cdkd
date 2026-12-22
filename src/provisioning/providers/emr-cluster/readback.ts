import type {
  AutoScalingPolicyDescription,
  Configuration,
  EbsBlockDevice,
  InstanceFleet,
  InstanceTypeSpecification,
  KerberosAttributes,
  PlacementGroupConfig,
} from '@aws-sdk/client-emr';
import { defineOwnKey, hasOwnKey } from '../../../utils/own-keys.js';

type Bag = Record<string, unknown>;

const isBag = (value: unknown): value is Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function definedOnly(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(definedOnly);
  if (typeof value !== 'object' || value === null || value instanceof Date) return value;
  return Object.fromEntries(
    Object.entries(value as Bag)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => [k, definedOnly(v)])
  );
}

export function configurationOf(c: Configuration): Bag {
  const out: Bag = {};
  if (c.Classification !== undefined) out['Classification'] = c.Classification;
  if (c.Properties !== undefined) out['ConfigurationProperties'] = { ...c.Properties };
  if (c.Configurations !== undefined && c.Configurations.length > 0) {
    out['Configurations'] = c.Configurations.map(configurationOf);
  }
  return out;
}

export function configurationsOf(list: Configuration[] | undefined): Bag[] | undefined {
  return list !== undefined && list.length > 0 ? list.map(configurationOf) : undefined;
}

export function ebsConfigurationOf(
  devices: EbsBlockDevice[] | undefined,
  ebsOptimized: boolean | undefined
): Bag | undefined {
  const configs: Array<{ VolumeSpecification: Bag; VolumesPerInstance: number }> = [];
  for (const device of devices ?? []) {
    const spec = definedOnly({
      VolumeType: device.VolumeSpecification?.VolumeType,
      SizeInGB: device.VolumeSpecification?.SizeInGB,
      Iops: device.VolumeSpecification?.Iops,
      Throughput: device.VolumeSpecification?.Throughput,
    }) as Bag;
    const last = configs[configs.length - 1];
    if (last !== undefined && JSON.stringify(last.VolumeSpecification) === JSON.stringify(spec)) {
      last.VolumesPerInstance += 1;
    } else {
      configs.push({ VolumeSpecification: spec, VolumesPerInstance: 1 });
    }
  }
  if (configs.length === 0 && ebsOptimized === undefined) return undefined;
  const out: Bag = {};
  if (configs.length > 0) out['EbsBlockDeviceConfigs'] = configs;
  if (ebsOptimized !== undefined) out['EbsOptimized'] = ebsOptimized;
  return out;
}

export function autoScalingPolicyOf(
  policy: AutoScalingPolicyDescription | undefined
): Bag | undefined {
  if (policy === undefined) return undefined;
  return definedOnly({ Constraints: policy.Constraints, Rules: policy.Rules }) as Bag;
}

export function instanceTypeConfigOf(spec: InstanceTypeSpecification): Bag {
  const out: Bag = {};
  if (spec.InstanceType !== undefined) out['InstanceType'] = spec.InstanceType;
  if (spec.WeightedCapacity !== undefined) out['WeightedCapacity'] = spec.WeightedCapacity;
  if (spec.BidPrice !== undefined) out['BidPrice'] = spec.BidPrice;
  if (spec.BidPriceAsPercentageOfOnDemandPrice !== undefined) {
    out['BidPriceAsPercentageOfOnDemandPrice'] = spec.BidPriceAsPercentageOfOnDemandPrice;
  }
  if (spec.CustomAmiId !== undefined) out['CustomAmiId'] = spec.CustomAmiId;
  if (spec.Priority !== undefined) out['Priority'] = spec.Priority;
  const configurations = configurationsOf(spec.Configurations);
  if (configurations !== undefined) out['Configurations'] = configurations;
  const ebs = ebsConfigurationOf(spec.EbsBlockDevices, spec.EbsOptimized);
  if (ebs !== undefined) out['EbsConfiguration'] = ebs;
  return out;
}

export function fleetSubSpecsOf(fleet: InstanceFleet, recorded: unknown): Bag {
  const out: Bag = {};
  if (fleet.InstanceTypeSpecifications !== undefined) {
    const read = fleet.InstanceTypeSpecifications.map(instanceTypeConfigOf);
    const recordedConfigs = isBag(recorded) ? recorded['InstanceTypeConfigs'] : undefined;
    out['InstanceTypeConfigs'] = inRecordedOrder(read, recordedConfigs);
  }
  if (fleet.LaunchSpecifications !== undefined) {
    out['LaunchSpecifications'] = definedOnly(fleet.LaunchSpecifications);
  }
  if (fleet.ResizeSpecifications !== undefined) {
    out['ResizeSpecifications'] = definedOnly(fleet.ResizeSpecifications);
  }
  return out;
}

/** EMR documents no order for its lists, and drift compares lists by position. */
export function inRecordedOrder<T>(
  read: T[],
  recorded: unknown,
  keys: readonly string[] = ['InstanceType'],
  keyOf: (entry: T) => unknown = (entry) => entry
): T[] {
  if (!Array.isArray(recorded)) return read;
  const left = [...read];
  const out: T[] = [];
  for (const entry of recorded as unknown[]) {
    if (!isBag(entry)) continue;
    const i = left.findIndex((r) => {
      const bag = keyOf(r);
      return isBag(bag) && keys.every((k) => bag[k] === entry[k]);
    });
    if (i >= 0) out.push(...left.splice(i, 1));
  }
  return [...out, ...left];
}

/** `KdcAdminPassword` reads back masked and the rest is write-only: read only `Realm`. */
export function kerberosAttributesOf(attributes: KerberosAttributes | undefined): Bag | undefined {
  if (attributes?.Realm === undefined) return undefined;
  return { Realm: attributes.Realm };
}

export function placementGroupConfigsOf(
  groups: PlacementGroupConfig[] | undefined
): Bag[] | undefined {
  if (groups === undefined || groups.length === 0) return undefined;
  return groups.map(
    (g) =>
      definedOnly({ InstanceRole: g.InstanceRole, PlacementStrategy: g.PlacementStrategy }) as Bag
  );
}

export const KERBEROS_UNREAD_PATHS: readonly string[] = [
  'KerberosAttributes.ADDomainJoinPassword',
  'KerberosAttributes.ADDomainJoinUser',
  'KerberosAttributes.CrossRealmTrustPrincipalPassword',
  'KerberosAttributes.KdcAdminPassword',
];

const GROUP_KEYS: ReadonlySet<string> = new Set([
  'MasterInstanceGroup',
  'CoreInstanceGroup',
  'TaskInstanceGroups',
]);
const FLEET_KEYS: ReadonlySet<string> = new Set([
  'MasterInstanceFleet',
  'CoreInstanceFleet',
  'TaskInstanceFleets',
]);

function newlyRead(path: readonly string[]): boolean {
  if (path[0] !== 'Instances') return false;
  if (path.length === 2)
    return path[1] === 'KeepJobFlowAliveWhenNoSteps' || path[1] === 'Placement';
  if (path.length !== 3) return false;
  if (GROUP_KEYS.has(path[1]!)) {
    return ['Configurations', 'EbsConfiguration', 'AutoScalingPolicy'].includes(path[2]!);
  }
  if (FLEET_KEYS.has(path[1]!)) {
    return path[2] === 'InstanceTypeConfigs';
  }
  return false;
}

const endsWith = (path: readonly string[], suffix: readonly string[]): boolean =>
  path.length >= suffix.length &&
  suffix.every((s, i) => path[path.length - suffix.length + i] === s);

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * Fill only members fixed at creation or equal to the default, so other changes stay reported;
 * fleet Launch/ResizeSpecifications fill any value.
 */
function filledDefault(path: readonly string[], value: unknown): boolean {
  const key = path[path.length - 1];
  if (key === 'ConfigurationProperties') {
    return path.includes('Configurations') && sameJson(value, {});
  }
  if (path.length === 2 && path[0] === 'Applications' && key === 'Version') return true;
  if (path.length === 2 && path[0] === 'PlacementGroupConfigs' && key === 'PlacementStrategy') {
    return value === 'SPREAD';
  }
  if (path[0] !== 'Instances' || path.length < 3) return false;
  const rest = path.slice(2);
  if (GROUP_KEYS.has(path[1]!)) {
    if (sameJson(rest, ['Market'])) return value === 'ON_DEMAND';
    if (sameJson(rest, ['EbsConfiguration'])) return true;
    if (sameJson(rest, ['EbsConfiguration', 'EbsOptimized'])) return true;
    if (rest[0] !== 'AutoScalingPolicy' || rest[1] !== 'Rules') return false;
    if (endsWith(rest, ['SimpleScalingPolicyConfiguration', 'AdjustmentType'])) {
      return value === 'CHANGE_IN_CAPACITY';
    }
    if (endsWith(rest, ['SimpleScalingPolicyConfiguration', 'CoolDown'])) return value === 0;
    if (endsWith(rest, ['CloudWatchAlarmDefinition', 'EvaluationPeriods'])) return value === 1;
    if (endsWith(rest, ['CloudWatchAlarmDefinition', 'Namespace'])) {
      return value === 'AWS/ElasticMapReduce';
    }
    if (endsWith(rest, ['CloudWatchAlarmDefinition', 'Statistic'])) return value === 'AVERAGE';
    if (endsWith(rest, ['CloudWatchAlarmDefinition', 'Dimensions'])) {
      return (
        Array.isArray(value) &&
        value.length === 1 &&
        isBag(value[0]) &&
        value[0]['Key'] === 'JobFlowId'
      );
    }
    return false;
  }
  if (FLEET_KEYS.has(path[1]!) && rest.length === 1) {
    if (rest[0] === 'TargetOnDemandCapacity' || rest[0] === 'TargetSpotCapacity')
      return value === 0;
  }
  if (
    FLEET_KEYS.has(path[1]!) &&
    (rest[0] === 'LaunchSpecifications' || rest[0] === 'ResizeSpecifications')
  ) {
    return true;
  }
  if (FLEET_KEYS.has(path[1]!) && rest[0] === 'InstanceTypeConfigs') {
    if (sameJson(rest, ['InstanceTypeConfigs', 'EbsConfiguration'])) return true;
    if (sameJson(rest, ['InstanceTypeConfigs', 'EbsConfiguration', 'EbsOptimized'])) return true;
    if (sameJson(rest, ['InstanceTypeConfigs', 'WeightedCapacity'])) return value === 1;
    if (sameJson(rest, ['InstanceTypeConfigs', 'BidPriceAsPercentageOfOnDemandPrice'])) {
      return value === 100;
    }
  }
  return false;
}

/**
 * A baseline lacking `Instances.KeepJobFlowAliveWhenNoSteps` predates these members; this read
 * always reports it.
 */
export function completeEmrDriftBaseline(baseline: Bag, aws: Bag): Bag {
  const instances = baseline['Instances'];
  const captured = isBag(instances) && hasOwnKey(instances, 'KeepJobFlowAliveWhenNoSteps');
  const heal = (path: readonly string[], value: unknown): boolean =>
    filledDefault(path, value) || (!captured && newlyRead(path));
  return completeAt(baseline, aws, [], heal) as Bag;
}

function completeAt(
  base: unknown,
  live: unknown,
  path: readonly string[],
  heal: (path: readonly string[], value: unknown) => boolean
): unknown {
  if (Array.isArray(base) && Array.isArray(live)) {
    let changed = false;
    const out = base.map((element: unknown, i) => {
      if (i >= live.length) return element;
      const next = completeAt(element, live[i], path, heal);
      if (next !== element) changed = true;
      return next;
    });
    return changed ? out : base;
  }
  if (!isBag(base) || !isBag(live)) return base;
  let out: Bag | undefined;
  for (const [key, liveValue] of Object.entries(live)) {
    const childPath = [...path, key];
    if (!hasOwnKey(base, key) || base[key] === undefined) {
      if (liveValue !== undefined && heal(childPath, liveValue)) {
        out ??= { ...base };
        defineOwnKey(out, key, structuredClone(liveValue));
      }
      continue;
    }
    const next = completeAt(base[key], liveValue, childPath, heal);
    if (next !== base[key]) {
      out ??= { ...base };
      defineOwnKey(out, key, next);
    }
  }
  return out ?? base;
}

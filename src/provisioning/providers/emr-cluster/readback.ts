/**
 * `AWS::EMR::Cluster` drift read-back shapes (go-to-k/cdkd#8448): the members
 * `DescribeCluster` / `ListInstanceGroups` / `ListInstanceFleets` return, in
 * the CloudFormation shape, and the baseline completion that keeps a baseline
 * captured before this read, or a template one, from reporting what AWS
 * filled in.
 *
 * MEASURED (us-east-1, 2026-12-17, one emr-7.14.0 cluster, instance groups):
 * `DescribeCluster` returns `AutoTerminate` (the inverse of
 * `KeepJobFlowAliveWhenNoSteps`), `Ec2InstanceAttributes.RequestedEc2AvailabilityZones`
 * (the requested `Placement.AvailabilityZone`), the cluster `Configurations`
 * (an entry declared with nested `Configurations` only reads back with
 * `Properties: {}`), each application with its resolved `Version`, an empty
 * `PlacementGroups` on a single-master cluster, and `KerberosAttributes` with
 * the `Realm` and a `KdcAdminPassword` of eight `*`; `ListInstanceGroups`
 * returns the group `Configurations` as sent (and as an out-of-band
 * `ModifyInstanceGroups` left them) and one `EbsBlockDevices` entry per
 * volume, with no `EbsOptimized` and no gp3 `Iops` / `Throughput` filled in.
 * An out-of-band `SetKeepJobFlowAliveWhenNoSteps(false)` reads back as
 * `AutoTerminate: true`.
 */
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

/** `value` with every `undefined` member dropped, recursively. */
export function definedOnly(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(definedOnly);
  if (typeof value !== 'object' || value === null || value instanceof Date) return value;
  return Object.fromEntries(
    Object.entries(value as Bag)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => [k, definedOnly(v)])
  );
}

/** An EMR `Configuration` in CFn shape (`Properties` is `ConfigurationProperties` there). */
export function configurationOf(c: Configuration): Bag {
  const out: Bag = {};
  if (c.Classification !== undefined) out['Classification'] = c.Classification;
  if (c.Properties !== undefined) out['ConfigurationProperties'] = { ...c.Properties };
  if (c.Configurations !== undefined && c.Configurations.length > 0) {
    out['Configurations'] = c.Configurations.map(configurationOf);
  }
  return out;
}

/** A `Configurations` list in CFn shape, or `undefined` when EMR reports none. */
export function configurationsOf(list: Configuration[] | undefined): Bag[] | undefined {
  return list !== undefined && list.length > 0 ? list.map(configurationOf) : undefined;
}

/**
 * The per-volume `EbsBlockDevices` folded back into CFn's
 * `EbsBlockDeviceConfigs`: consecutive volumes with an equal
 * `VolumeSpecification` are one entry, counted as `VolumesPerInstance` (how
 * EMR expands a config, measured). `undefined` when EMR reports no volume and
 * no `EbsOptimized`.
 */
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

/** A group's attached auto-scaling policy as CFn's: `Constraints` and `Rules`, the read-only `Status` dropped. */
export function autoScalingPolicyOf(
  policy: AutoScalingPolicyDescription | undefined
): Bag | undefined {
  if (policy === undefined) return undefined;
  return definedOnly({ Constraints: policy.Constraints, Rules: policy.Rules }) as Bag;
}

/** One `InstanceTypeSpecification` as the CFn `InstanceTypeConfig`. */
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

/**
 * A fleet's `InstanceTypeConfigs`, `LaunchSpecifications` and
 * `ResizeSpecifications` in CFn shape (the latter two share CFn's member
 * names). The configs come in `recorded`'s order, matched by `InstanceType`
 * (unique within a fleet), then any it does not hold, in read order: EMR does
 * not document the order it lists them in.
 */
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

/**
 * `read` in `recorded`'s order, each recorded entry matched to the first read
 * entry equal to it on every one of `keys` (`InstanceType`, unique within a
 * fleet, by default), then any the record does not hold, in read order. EMR
 * documents no order for its lists, and a list is compared by position.
 */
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

/**
 * The cluster's `KerberosAttributes` as its `Realm` only. `DescribeCluster`
 * returns the `KdcAdminPassword` as a mask (measured); the schema makes the
 * other members write-only, and none was measured on a read. None is read
 * into a baseline, compared or printed ({@link KERBEROS_UNREAD_PATHS}).
 */
export function kerberosAttributesOf(attributes: KerberosAttributes | undefined): Bag | undefined {
  if (attributes?.Realm === undefined) return undefined;
  return { Realm: attributes.Realm };
}

/** The cluster's `PlacementGroups` as CFn's `PlacementGroupConfigs`, or `undefined` when EMR reports none. */
export function placementGroupConfigsOf(
  groups: PlacementGroupConfig[] | undefined
): Bag[] | undefined {
  if (groups === undefined || groups.length === 0) return undefined;
  return groups.map(
    (g) =>
      definedOnly({ InstanceRole: g.InstanceRole, PlacementStrategy: g.PlacementStrategy }) as Bag
  );
}

/** The `KerberosAttributes` members never read into a baseline: the credentials and the write-only join user. */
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

/**
 * The `Instances` members this read started returning (go-to-k/cdkd#8448), as
 * index-free paths: a baseline captured before lacks them.
 */
function newlyRead(path: readonly string[]): boolean {
  if (path[0] !== 'Instances') return false;
  if (path.length === 2)
    return path[1] === 'KeepJobFlowAliveWhenNoSteps' || path[1] === 'Placement';
  if (path.length !== 3) return false;
  if (GROUP_KEYS.has(path[1]!)) {
    return ['Configurations', 'EbsConfiguration', 'AutoScalingPolicy'].includes(path[2]!);
  }
  if (FLEET_KEYS.has(path[1]!)) {
    // `LaunchSpecifications` / `ResizeSpecifications`: filledDefault, on every baseline.
    return path[2] === 'InstanceTypeConfigs';
  }
  return false;
}

const endsWith = (path: readonly string[], suffix: readonly string[]): boolean =>
  path.length >= suffix.length &&
  suffix.every((s, i) => path[path.length - suffix.length + i] === s);

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * Whether `value` at the index-free `path` is one EMR fills where the template
 * omits it. Each is either fixed at creation (no EMR API changes it, so a
 * baseline lacking it can only be one captured before the read, or the
 * template) or matched by the default VALUE, so an out-of-band change to any
 * other value stays reported.
 *
 *  - `ConfigurationProperties: {}` in any `Configurations` entry (measured:
 *    an entry declared with nested `Configurations` only);
 *  - an application's `Version` (measured; applications are create-only),
 *    and a placement group's documented default `PlacementStrategy: SPREAD`;
 *  - a group's `EbsConfiguration` and its `EbsOptimized` (EMR attaches its
 *    default volumes to an EBS-only instance type; no API changes a group's
 *    volumes), and the same inside a fleet's instance type config, beside the
 *    documented defaults `WeightedCapacity: 1` and
 *    `BidPriceAsPercentageOfOnDemandPrice: 100`;
 *  - an auto-scaling rule's documented defaults (`AdjustmentType`, `CoolDown`,
 *    `EvaluationPeriods`, `Namespace`, `Statistic`, and the one `JobFlowId`
 *    dimension EMR adds);
 *  - a group's `Market: ON_DEMAND` (fixed at creation), a fleet's
 *    `TargetOnDemandCapacity: 0` / `TargetSpotCapacity: 0`, which a task
 *    group or fleet, compared as a whole list element, would otherwise report
 *    against a template that omits them;
 *  - ANY member of a fleet's `LaunchSpecifications` or `ResizeSpecifications`
 *    (or the block) the baseline lacks, matched by no value: EMR picks
 *    per-strategy defaults there and no fleet was measured. The cost: a
 *    `ResizeSpecifications` member added by an out-of-band `ModifyInstanceFleet`
 *    where the capture held none is not reported; a member the capture held
 *    stays compared.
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
 * `baseline` completed from `aws` where it lacks a member the read reports
 * (go-to-k/cdkd#8448), so the comparison and `drift --revert`'s desired bag
 * hold AWS's value there:
 *
 *  - a member EMR fills ({@link filledDefault}), on any baseline: a template
 *    one does not declare it, and an observed one captured it already;
 *  - every member this read started returning ({@link newlyRead}), on a
 *    baseline captured before it. That capture is told apart by its
 *    `Instances` lacking `KeepJobFlowAliveWhenNoSteps`, which this read always
 *    reports (from `AutoTerminate`); a template baseline that does not declare
 *    it takes the same completion, which compares only what it declares, as
 *    CloudFormation's drift does. Once a capture holds the marker, a member it
 *    lacks is one the cluster did not have, and one AWS reports since is drift.
 *
 * Objects are walked by key, lists by position (a task group or fleet past the
 * baseline's length stays whole, so an added one is reported). A top-level
 * key needs none of this: the comparison walks only the baseline's top-level
 * keys. Returns `baseline` by identity when nothing is completed; never
 * mutates either side.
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

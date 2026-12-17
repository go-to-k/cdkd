/**
 * The `AWS::EMR::Cluster` drift pair's own canonical form (go-to-k/cdkd#8448),
 * applied by the provider's `canonicalizeDriftPair` before the baseline is
 * completed from the read (`./readback.ts` `completeEmrDriftBaseline`).
 */
import { toSdkInstanceGroupAutoScalingPolicy } from '../../emr-configuration.js';
import { defineOwnKey, hasOwnKey } from '../../../utils/own-keys.js';
import { inRecordedOrder, KERBEROS_UNREAD_PATHS } from './readback.js';

type Bag = Record<string, unknown>;

const isBag = (value: unknown): value is Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** `bag` with `key` set to `value`, a copy only when it changes. */
function withKey(bag: Bag, key: string, value: unknown): Bag {
  if (bag[key] === value) return bag;
  const out = { ...bag };
  defineOwnKey(out, key, value);
  return out;
}

/**
 * The baseline's `KerberosAttributes` without the members no read returns
 * (the credentials and the write-only join user). The comparison skips them by
 * path, but a `KerberosAttributes` the read does not return at all is reported
 * WHOLE, credentials included; and a member only one side can hold is no
 * drift.
 */
export function withoutUnreadKerberos(baseline: Bag): Bag {
  const kerberos = baseline['KerberosAttributes'];
  if (!isBag(kerberos)) return baseline;
  const members = KERBEROS_UNREAD_PATHS.map((p) => p.split('.')[1]!);
  if (!members.some((m) => hasOwnKey(kerberos, m))) return baseline;
  const kept = Object.fromEntries(Object.entries(kerberos).filter(([k]) => !members.includes(k)));
  return withKey(baseline, 'KerberosAttributes', kept);
}

const GROUP_ROLE_KEYS = ['MasterInstanceGroup', 'CoreInstanceGroup'] as const;

/**
 * `baseline` with each instance group's `AutoScalingPolicy` as cdkd sends it
 * (`toSdkInstanceGroupAutoScalingPolicy`: each rule's `Action.Market` dropped,
 * go-to-k/cdkd#7912), so a template baseline does not report the member EMR
 * keeps none of. By identity when nothing changes.
 */
export function withScalingPoliciesAsSent(baseline: Bag): Bag {
  const instances = baseline['Instances'];
  if (!isBag(instances)) return baseline;
  const asSent = (group: unknown): unknown => {
    if (!isBag(group) || group['AutoScalingPolicy'] === undefined) return group;
    const policy = toSdkInstanceGroupAutoScalingPolicy(group['AutoScalingPolicy']);
    return policy === group['AutoScalingPolicy'] ? group : { ...group, AutoScalingPolicy: policy };
  };
  let next = instances;
  for (const key of GROUP_ROLE_KEYS) next = withKey(next, key, asSent(next[key]));
  const tasks = next['TaskInstanceGroups'];
  if (Array.isArray(tasks)) {
    const sent = tasks.map(asSent);
    if (sent.some((t, i) => t !== tasks[i])) next = withKey(next, 'TaskInstanceGroups', sent);
  }
  return withKey(baseline, 'Instances', next);
}

/**
 * `baseline`'s task groups (by `Name` and `InstanceType`), task fleets (by
 * `Name`) and applications (by `Name`) in the template's order, the order the
 * read lists them in (`readCurrentState`): a baseline captured before the read
 * sorted them holds AWS's order, and a list compares by position.
 */
export function inTemplateOrder(baseline: Bag, properties: Bag | undefined): Bag {
  if (properties === undefined) return baseline;
  const sort = (list: unknown, recorded: unknown, keys: readonly string[]): unknown =>
    Array.isArray(list) ? inRecordedOrder(list as unknown[], recorded, keys) : list;
  let out = withKey(
    baseline,
    'Applications',
    sameOrder(
      baseline['Applications'],
      sort(baseline['Applications'], properties['Applications'], ['Name'])
    )
  );
  const instances = out['Instances'];
  const declared = properties['Instances'];
  if (isBag(instances) && isBag(declared)) {
    let next = withKey(
      instances,
      'TaskInstanceGroups',
      sameOrder(
        instances['TaskInstanceGroups'],
        sort(instances['TaskInstanceGroups'], declared['TaskInstanceGroups'], [
          'Name',
          'InstanceType',
        ])
      )
    );
    next = withKey(
      next,
      'TaskInstanceFleets',
      sameOrder(
        next['TaskInstanceFleets'],
        sort(next['TaskInstanceFleets'], declared['TaskInstanceFleets'], ['Name'])
      )
    );
    out = withKey(out, 'Instances', next);
  }
  return out;
}

/** `sorted`, or `original` itself when the order did not change. */
function sameOrder(original: unknown, sorted: unknown): unknown {
  return Array.isArray(original) &&
    Array.isArray(sorted) &&
    sorted.every((entry, i) => entry === original[i])
    ? original
    : sorted;
}

/**
 * `aws` without the applications the baseline does not name. Applications are
 * create-only, so one the read lists beyond the baseline's is one EMR
 * installed by itself (a cluster that names none reads back `Hadoop`,
 * measured on emr-7.9.0), never one added out of band. One the baseline names
 * that the read lacks stays reported.
 */
export function withoutUnnamedApplications(aws: Bag, baseline: Bag): Bag {
  const read = aws['Applications'];
  const named = baseline['Applications'];
  if (!Array.isArray(read) || !Array.isArray(named)) return aws;
  const names = new Set(named.map((a) => (isBag(a) ? a['Name'] : undefined)));
  const kept = read.filter((a) => isBag(a) && names.has(a['Name']));
  return kept.length === read.length ? aws : withKey(aws, 'Applications', kept);
}

/**
 * `bag` with each `EbsBlockDeviceConfigs` list's neighbouring entries of one
 * `VolumeSpecification` folded into one, their `VolumesPerInstance` summed
 * (1 when absent). EMR reports one device per volume and the read folds
 * neighbouring equal ones, so two declared entries of one spec read back as
 * one; both sides take the same fold.
 */
export function withEbsFolded(bag: Bag): Bag {
  return foldAt(bag) as Bag;
}

function foldAt(value: unknown): unknown {
  if (Array.isArray(value)) {
    const out = value.map(foldAt);
    return out.some((v, i) => v !== value[i]) ? out : value;
  }
  if (!isBag(value)) return value;
  let out = value;
  for (const [key, child] of Object.entries(value)) {
    const next =
      key === 'EbsBlockDeviceConfigs' && Array.isArray(child) ? foldConfigs(child) : foldAt(child);
    out = withKey(out, key, next);
  }
  return out;
}

function foldConfigs(configs: unknown[]): unknown[] {
  const out: unknown[] = [];
  let changed = false;
  for (const entry of configs) {
    const last = out[out.length - 1];
    if (
      isBag(entry) &&
      isBag(last) &&
      JSON.stringify(last['VolumeSpecification']) ===
        JSON.stringify(entry['VolumeSpecification']) &&
      Object.keys(entry).every((k) => k === 'VolumeSpecification' || k === 'VolumesPerInstance') &&
      Object.keys(last).every((k) => k === 'VolumeSpecification' || k === 'VolumesPerInstance')
    ) {
      const count = (b: Bag): number => {
        const n = Number(b['VolumesPerInstance'] ?? 1);
        return Number.isFinite(n) ? n : NaN;
      };
      const sum = count(last) + count(entry);
      if (Number.isNaN(sum)) {
        out.push(entry);
        continue;
      }
      out[out.length - 1] = { ...last, VolumesPerInstance: sum };
      changed = true;
    } else {
      out.push(entry);
    }
  }
  return changed ? out : configs;
}

const SCALED_GROUPS = ['CoreInstanceGroup', 'TaskInstanceGroups'] as const;
const SCALED_FLEETS = ['CoreInstanceFleet', 'TaskInstanceFleets'] as const;
const FLEET_CAPACITIES = ['TargetOnDemandCapacity', 'TargetSpotCapacity'] as const;

const holdsPolicy = (value: unknown): boolean => isBag(value) && Object.keys(value).length > 0;

/**
 * `baseline` with the LIVE size of each core or task group or fleet a scaler
 * of the cluster owns (go-to-k/cdkd#7510's rule, for scalers declared inside
 * the cluster): a group's `InstanceCount` while it holds an
 * `AutoScalingPolicy` on either side, and every core and task group's
 * `InstanceCount` and fleet's target capacities while the cluster holds a
 * `ManagedScalingPolicy` (declared or read). EMR moves them at runtime, so a
 * moved value is no drift, and `drift --revert` sends the live one instead of
 * fighting the scaler. Groups and fleets pair by position (both sides are in
 * the template's order).
 */
export function withScalerOwnedSizes(baseline: Bag, aws: Bag, properties: Bag | undefined): Bag {
  const instances = baseline['Instances'];
  const live = aws['Instances'];
  if (!isBag(instances) || !isBag(live)) return baseline;
  const managed =
    holdsPolicy(aws['ManagedScalingPolicy']) ||
    holdsPolicy(baseline['ManagedScalingPolicy']) ||
    holdsPolicy(properties?.['ManagedScalingPolicy']);
  const take = (base: unknown, read: unknown, keys: readonly string[], owned: boolean): unknown => {
    if (!owned || !isBag(base) || !isBag(read)) return base;
    let out = base;
    for (const key of keys) {
      if (hasOwnKey(read, key) && read[key] !== undefined) out = withKey(out, key, read[key]);
    }
    return out;
  };
  const group = (base: unknown, read: unknown): unknown =>
    take(
      base,
      read,
      ['InstanceCount'],
      managed ||
        (isBag(base) && holdsPolicy(base['AutoScalingPolicy'])) ||
        (isBag(read) && holdsPolicy(read['AutoScalingPolicy']))
    );
  const fleet = (base: unknown, read: unknown): unknown =>
    take(base, read, FLEET_CAPACITIES, managed);
  let next = instances;
  for (const key of SCALED_GROUPS) next = withKey(next, key, each(next[key], live[key], group));
  for (const key of SCALED_FLEETS) next = withKey(next, key, each(next[key], live[key], fleet));
  return withKey(baseline, 'Instances', next);
}

/** `apply` over one value, or over two lists by position. */
function each(base: unknown, read: unknown, apply: (b: unknown, r: unknown) => unknown): unknown {
  if (Array.isArray(base) && Array.isArray(read)) {
    const out = base.map((b, i) => (i < read.length ? apply(b, read[i]) : b));
    return out.some((v, i) => v !== base[i]) ? out : base;
  }
  return apply(base, read);
}

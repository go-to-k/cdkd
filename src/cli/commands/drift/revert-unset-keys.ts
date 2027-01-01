/**
 * A Cloud Control `remove` patch may be ignored or refused, so only a measured reset may unset a
 * key; otherwise refuse the whole resource.
 */
import type { PropertyDrift } from '../../../analyzer/drift-calculator.js';
import { observedMaskedLeavesOf } from '../../../deployment/secret-redaction.js';
import type { ResourceState } from '../../../types/state.js';
import { unsetKeysForRead } from '../../../provisioning/cc-unset-at-capture.js';
import type { ResourceProvider } from '../../../types/resource.js';
import { buildRevertNewProperties, driftAbsentMeansDefaultKeys } from './revert-payload.js';
import {
  narrowRevertRouteTargets,
  routeTargetParams,
} from '../../../provisioning/providers/ec2/network-support.js';
import { revertedRecordMode } from '../../../provisioning/providers/route53/shared.js';
import {
  nonEmptyListOf,
  readListBlock,
} from '../../../provisioning/providers/cloudtrail/shared.js';
import { CC_TOP_LEVEL_REMOVALS } from '../../../provisioning/cc-top-level-removals.js';
import {
  type UnsetRevertRoute,
  type UnsetRevertVerdict,
  measuredUnsetRevertVerdict,
} from '../../../provisioning/unset-revert-verdicts.js';
import { hasOwnKey } from '../../../utils/own-keys.js';
import { settingsOfAnotherMode } from '../../../provisioning/exclusive-modes.js';
import { undeclaredGrantDriftKeys } from '../../../analyzer/drift-undeclared-grants.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import {
  isCfnTagList,
  isPlainRecord,
  isServiceManagedTagKey,
  isTagListKey,
} from './revert-merge.js';

export interface UnsetKeyRevert {
  readonly reset: readonly string[];
  readonly resetByValue?: Readonly<Record<string, unknown>>;
  readonly refused: readonly string[];
  readonly irreversible?: Readonly<Record<string, string>>;
}

export function unsetKeyRevertSplit(
  resourceType: string,
  record: Pick<
    ResourceState,
    | 'observedProperties'
    | 'properties'
    | 'ccUnsetKeysAtCapture'
    | 'observedMaskedLeaves'
    | 'acceptedRemovedKeys'
  >,
  changes: readonly PropertyDrift[],
  awsProperties: Readonly<Record<string, unknown>>,
  route:
    | { ccRead: true }
    | {
        ccRead: false;
        provider: Pick<ResourceProvider, 'getDriftReadbackKeys' | 'getDriftAbsentMeansDefaultKeys'>;
      } = { ccRead: true }
): UnsetKeyRevert {
  const drifted = new Set(changes.map((change) => change.path.split('.', 1)[0]));
  const grants = undeclaredGrantDriftKeys(resourceType, record.properties);
  const baseline = record.observedProperties ?? {};
  const measuredRoute: UnsetRevertRoute = route.ccRead ? 'cc-api' : 'sdk';
  const candidates = unsetKeysForRead(resourceType, record, awsProperties, {
    ccRead: route.ccRead,
    ...(!route.ccRead && { provider: route.provider }),
  }).filter((key) => drifted.has(key) && !grants.includes(key));
  const emptyIrreversible: Record<string, string> = {};
  for (const key of candidates.filter((k) => hasOwnKey(baseline, k))) {
    const verdict = measuredUnsetRevertVerdict(measuredRoute, resourceType, key);
    if (verdict?.verdict === 'irreversible') emptyIrreversible[key] = verdict.reason;
  }
  const keys = candidates.filter((key) => !hasOwnKey(baseline, key));
  if (keys.length === 0) {
    const refusedEmpty = Object.keys(emptyIrreversible).sort();
    return refusedEmpty.length === 0
      ? { reset: [], refused: [] }
      : { reset: [], refused: refusedEmpty, irreversible: emptyIrreversible };
  }
  const resetByValue: Record<string, unknown> = {};
  const irreversible: Record<string, string> = { ...emptyIrreversible };
  const unmeasured: string[] = [];
  const measuredReset: string[] = [];
  for (const key of keys) {
    const verdict = unsetRevertVerdictOf(
      measuredRoute,
      resourceType,
      key,
      route.ccRead ? undefined : route.provider,
      record.properties
    );
    if (verdict?.verdict === 'reset-by-operation') measuredReset.push(key);
    else if (verdict?.verdict === 'reset-by-value') resetByValue[key] = verdict.value;
    else if (verdict?.verdict === 'irreversible') irreversible[key] = verdict.reason;
    else unmeasured.push(key);
  }
  for (const key of [...measuredReset]) {
    const live = awsProperties[key];
    if (!isTagListKey(key)) continue;
    if (isPlainRecord(live)) {
      const reserved = Object.entries(live).filter(([name]) => name.startsWith('aws:'));
      if (reserved.length === 0) continue;
      measuredReset.splice(measuredReset.indexOf(key), 1);
      resetByValue[key] = Object.fromEntries(reserved);
      continue;
    }
    if (!isCfnTagList(live)) continue;
    const kept = live.filter(
      (tag) => typeof tag['Key'] === 'string' && isServiceManagedTagKey(tag['Key'])
    );
    if (kept.length === 0) continue;
    measuredReset.splice(measuredReset.indexOf(key), 1);
    resetByValue[key] = kept;
  }
  // Restoring gp2 also clears the gp3-only Throughput; removing it alone does not. Require the
  // gp3-to-gp2 transition in the actual overlay, not a template default.
  const restoresGp2 =
    route.ccRead &&
    resourceType === 'AWS::EC2::Volume' &&
    hasOwnKey(awsProperties, 'VolumeType') &&
    awsProperties['VolumeType'] === 'gp3' &&
    record.observedProperties !== undefined &&
    hasOwnKey(record.observedProperties, 'VolumeType') &&
    record.observedProperties['VolumeType'] === 'gp2' &&
    !observedMaskedLeavesOf(record)?.some((path) => path[0] === 'VolumeType') &&
    changes.some((change) => change.path === 'VolumeType');
  const displaced = route.ccRead
    ? restoresGp2
      ? ['Throughput']
      : []
    : displacedSdkKeys(resourceType, record, changes, awsProperties, keys);
  const resets = (key: string): boolean => displaced.includes(key);
  const derivedReset = unmeasured.filter(resets);
  return {
    reset: [...measuredReset, ...derivedReset].sort(),
    ...(Object.keys(resetByValue).length > 0 && { resetByValue }),
    refused: [...Object.keys(irreversible), ...unmeasured.filter((key) => !resets(key))].sort(),
    ...(Object.keys(irreversible).length > 0 && { irreversible }),
  };
}

export function unsetRevertVerdictOf(
  route: UnsetRevertRoute,
  resourceType: string,
  key: string,
  provider: Pick<ResourceProvider, 'getDriftAbsentMeansDefaultKeys'> | undefined,
  properties: Record<string, unknown> | undefined
): UnsetRevertVerdict | undefined {
  const measured = measuredUnsetRevertVerdict(route, resourceType, key);
  if (measured !== undefined) return measured;
  if (route === 'cc-api') {
    const row = CC_TOP_LEVEL_REMOVALS.get(resourceType);
    // A shaped row means AWS held nothing in that shape, not that omitting the key clears a value:
    // never a reset here.
    if (
      row !== undefined &&
      hasOwnKey(row, key) &&
      row[key]!.verdict === 'reset' &&
      row[key]!.onlyWhileValue === undefined
    ) {
      return {
        verdict: 'reset-by-operation',
        measuredOn: row[key]!.measuredOn,
        evidence: row[key]!.evidence,
      };
    }
    return undefined;
  }
  if (
    provider !== undefined &&
    driftAbsentMeansDefaultKeys(provider, resourceType, properties ?? {}).includes(key)
  ) {
    return {
      verdict: 'reset-by-operation',
      measuredOn: '-',
      evidence: 'getDriftAbsentMeansDefaultKeys (#5399)',
    };
  }
  return undefined;
}

/**
 * Count only what this revert actually overlays, and leave the live side intact for
 * previousProperties.
 */
function displacedSdkKeys(
  resourceType: string,
  record: Pick<ResourceState, 'observedProperties' | 'properties'>,
  changes: readonly PropertyDrift[],
  aws: Readonly<Record<string, unknown>>,
  keys: readonly string[]
): readonly string[] {
  const observed = record.observedProperties!;
  switch (resourceType) {
    case 'AWS::CloudWatch::Alarm':
      return displacedAlarmKeys(observed, changes);
    case 'AWS::EC2::Route':
    case 'AWS::Route53::RecordSet': {
      const overlay = buildRevertNewProperties(changes, observed, aws);
      const narrowed =
        resourceType === 'AWS::EC2::Route'
          ? narrowSdkRouteRevert(record, changes, overlay, aws)
          : revertedRecordMode(overlay, aws);
      return keys.filter((key) => !hasOwnKey(narrowed, key));
    }
    case 'AWS::EC2::NetworkAclEntry':
    case 'AWS::CloudTrail::Trail': {
      // ReplaceNetworkAclEntry takes one address family; PutEventSelectors takes one nonempty
      // selector list and overwrites the other kind.
      const cidr = resourceType === 'AWS::EC2::NetworkAclEntry';
      const [a, b] = cidr
        ? (['CidrBlock', 'Ipv6CidrBlock'] as const)
        : (['EventSelectors', 'AdvancedEventSelectors'] as const);
      return keys.filter((key) => {
        if (key !== a && key !== b) return false;
        const other = key === a ? b : a;
        if (!changes.some((change) => change.path === other) || !hasOwnKey(observed, other)) {
          return false;
        }
        const value = observed[other];
        return cidr
          ? typeof value === 'string' && value.length > 0 && value !== aws[other]
          : nonEmptyListOf(readListBlock(value, other)) !== undefined;
      });
    }
    default:
      return settingsOfAnotherMode(
        resourceType,
        observed,
        record.properties ?? {},
        aws,
        new Set(changes.map((change) => change.path.split('.', 1)[0]!))
      );
  }
}

/**
 * PutMetricAlarm replaces the whole alarm; a readback placeholder ('', []) is not evidence of a
 * restored choice.
 */
function displacedAlarmKeys(
  observed: Record<string, unknown>,
  changes: readonly PropertyDrift[]
): string[] {
  if (observed['EvaluationCriteria'] !== undefined) return [];
  const changed = (key: string): boolean => changes.some((change) => change.path === key);
  const text = (key: string): boolean =>
    typeof observed[key] === 'string' && observed[key].length > 0;
  const displaced: string[] = [];
  const threshold = Number.isFinite(observed['Threshold']);
  const thresholdId = text('ThresholdMetricId');
  if (threshold !== thresholdId && changed(threshold ? 'Threshold' : 'ThresholdMetricId')) {
    displaced.push(threshold ? 'ThresholdMetricId' : 'Threshold');
  }
  const metrics = observed['Metrics'];
  const math = Array.isArray(metrics) && metrics.length > 0;
  const statistic = text('Statistic');
  const extended = text('ExtendedStatistic');
  if (math) {
    if (changed('Metrics') && !text('MetricName') && !statistic && !extended) {
      displaced.push(
        'MetricName',
        'Dimensions',
        'Namespace',
        'Period',
        'Statistic',
        'ExtendedStatistic',
        'Unit'
      );
    }
  } else if (statistic !== extended) {
    if (changed(statistic ? 'Statistic' : 'ExtendedStatistic')) {
      displaced.push(statistic ? 'ExtendedStatistic' : 'Statistic');
    }
    if (
      changed('MetricName') &&
      text('MetricName') &&
      text('Namespace') &&
      Number.isFinite(observed['Period'])
    ) {
      displaced.push('Metrics');
    }
  }
  return displaced;
}

/**
 * DescribeRouteTables can return both instance and interface for one route target; plan and
 * overlay must pick the same one.
 */
export function narrowSdkRouteRevert(
  record: Pick<ResourceState, 'observedProperties' | 'properties'>,
  changes: readonly PropertyDrift[],
  overlay: Record<string, unknown>,
  aws: Readonly<Record<string, unknown>>
): Record<string, unknown> {
  const observed = record.observedProperties;
  if (observed && hasOwnKey(observed, 'InstanceId') && hasOwnKey(observed, 'NetworkInterfaceId')) {
    const targets = Object.keys(routeTargetParams({}));
    const declared = targets.filter((key) => hasOwnKey(record.properties ?? {}, key));
    const [chosen] = declared;
    if (
      declared.length !== 1 ||
      (chosen !== 'InstanceId' && chosen !== 'NetworkInterfaceId') ||
      targets.filter((key) => hasOwnKey(observed, key)).length !== 2 ||
      typeof observed[chosen] !== 'string' ||
      !observed[chosen] ||
      record.properties[chosen] !== observed[chosen] ||
      overlay[chosen] !== observed[chosen] ||
      !changes.some((change) => change.path === chosen)
    ) {
      return overlay;
    }
    const companion = chosen === 'InstanceId' ? 'NetworkInterfaceId' : 'InstanceId';
    const { [companion]: _echo, ...single } = overlay;
    return narrowRevertRouteTargets(single, aws);
  }
  return narrowRevertRouteTargets(overlay, aws);
}

/** Drops what AWS set for the mode being undone, which no recorded list of unset keys need name. */
export function withoutOtherMode(
  resourceType: string,
  record: Pick<ResourceState, 'observedProperties' | 'properties'>,
  changes: readonly PropertyDrift[],
  overlay: Record<string, unknown>,
  aws: Readonly<Record<string, unknown>>
): Record<string, unknown> {
  const declared = record.properties ?? {};
  const recorded = record.observedProperties ?? {};
  // A snapshot can lack a declared key, which is then restored from the template.
  const baseline = { ...declared, ...recorded };
  const restored = new Set(changes.map((change) => change.path.split('.', 1)[0]!));
  const otherThan = (bag: Record<string, unknown>): string[] =>
    settingsOfAnotherMode(resourceType, bag, declared, aws, restored).filter(
      (key) => !hasOwnKey(bag, key) && !(hasOwnKey(declared, key) && restored.has(key))
    );
  const byRecord = otherThan(recorded);
  const other = byRecord.length > 0 ? byRecord : otherThan(baseline);
  if (other.length === 0) return overlay;
  return Object.fromEntries(Object.entries(overlay).filter(([key]) => !other.includes(key)));
}

export function unsetKeyRevertRefusal(
  keys: readonly string[],
  irreversible: Readonly<Record<string, string>> = {}
): string {
  const unmeasured = keys.filter((key) => !Object.hasOwn(irreversible, key));
  const parts: string[] = [];
  if (unmeasured.length > 0) {
    const one = unmeasured.length === 1;
    parts.push(
      `${unmeasured.join(', ')} ${one ? 'was' : 'were'} not set when cdkd recorded this resource ` +
        `and ${one ? 'is' : 'are'} not in the template, and an update can unset ` +
        `${one ? 'it' : 'them'} only by a removal that is not known to reset ${one ? 'it' : 'them'} ` +
        `(the type may keep the value).`
    );
  }
  for (const key of keys.filter((k) => Object.hasOwn(irreversible, k))) {
    parts.push(
      `${key} was not set when cdkd recorded this resource and cannot be unset again: ${irreversible[key]}.`
    );
  }
  return (
    `${parts.join(' ')} Declare the value you want in the template and deploy, ` +
    `or record the live value with ${proseQuoted(cdkdRemedy('cdkd drift', '--accept'))}.`
  );
}

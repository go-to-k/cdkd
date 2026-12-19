/**
 * `cdkd drift --revert` of a property that was UNSET when the Cloud Control
 * model was captured and is set in AWS now (go-to-k/cdkd#8224,
 * `provisioning/cc-unset-at-capture.ts`).
 *
 * Putting such a property back means UNSETTING it, and the only way a Cloud
 * Control update unsets a top-level property is a `remove` patch, which the
 * type's handler may apply, ignore (keeping the value) or refuse
 * (`provisioning/cc-top-level-removals.ts`). So:
 *
 * - a key whose removal is measured `reset` (AWS clears or defaults it) is
 *   sent ABSENT, and the update removes it, as a template removal does;
 * - any other key (measured kept or refused, or unmeasured) refuses the
 *   resource's revert before the plan's confirmation and before any AWS call.
 *   A removal that may silently keep the value would report a revert that did
 *   not happen. The next step is the user's: declare the value they want in
 *   the template and deploy, or record the live value with `--accept`.
 *
 * A whole-resource refusal, as a create-only revert's (`revert-create-only.ts`):
 * a partial revert of the other properties would still leave drift the run
 * reports as reverted. Updates can also displace an alternate value in
 * the same request that restores the recorded one. Both routes are decided
 * by `runRevert` with no AWS call.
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
import { undeclaredGrantDriftKeys } from '../../../analyzer/drift-undeclared-grants.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { isCfnTagList, isServiceManagedTagKey, isTagListKey } from './revert-merge.js';

/** The unset-at-capture keys of one drifted outcome, by what a revert can do with each. */
export interface UnsetKeyRevert {
  /** Sent absent: the update resets each key or restores its alternate. Sorted. */
  readonly reset: readonly string[];
  /**
   * Sent as the measured value that reads back as unset (go-to-k/cdkd#8280,
   * `reset-by-value` in `provisioning/unset-revert-verdicts.ts`).
   */
  readonly resetByValue?: Readonly<Record<string, unknown>>;
  /** Refuse the resource's revert: no measured reset, or none possible. Sorted. */
  readonly refused: readonly string[];
  /** Of `refused`, each key AWS cannot return to unset, with why (go-to-k/cdkd#8280). */
  readonly irreversible?: Readonly<Record<string, string>>;
}

/**
 * Split the drifted top-level keys of `changes` that {@link unsetKeysForRead}
 * names by whether removing each resets it: on the Cloud Control route a
 * `reset` row of `CC_TOP_LEVEL_REMOVALS`, on an SDK provider's
 * (go-to-k/cdkd#8234) a key its `getDriftAbsentMeansDefaultKeys` names (that
 * hook's contract: its `update()` removal path resets the key) or one
 * displaced by a recorded alternate in the same request. `awsProperties`
 * is the raw read, where detection read the canonicalized one; intersecting
 * with the drifted paths keeps the answer to keys detection reported. Pure.
 */
export function unsetKeyRevertSplit(
  resourceType: string,
  record: Pick<
    ResourceState,
    'observedProperties' | 'properties' | 'ccUnsetKeysAtCapture' | 'observedMaskedLeaves'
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
  // go-to-k/cdkd#6627's IAM grant keys revert member-wise under their own rule.
  const grants = undeclaredGrantDriftKeys(resourceType, record.properties);
  // go-to-k/cdkd#8568: a key the baseline recorded EMPTY is put back by
  // sending that recorded value, as any recorded key is, and the post-revert
  // re-read checks it; only a key the read left out is sent absent, which
  // this split gates. A measured `irreversible` row still refuses either kind
  // here, before any call, rather than failing at AWS.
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
  // go-to-k/cdkd#8280: a measured row decides first.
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
  // A tag list reset by removal keeps its AWS-service-authored entries
  // (`AmazonECSManaged`, `aws:*`), as every tag revert does
  // (docs/cli-drift-accept-revert.md): sent as just those entries instead.
  for (const key of [...measuredReset]) {
    const live = awsProperties[key];
    if (!isTagListKey(key) || !isCfnTagList(live)) continue;
    const kept = live.filter(
      (tag) => typeof tag['Key'] === 'string' && isServiceManagedTagKey(tag['Key'])
    );
    if (kept.length === 0) continue;
    measuredReset.splice(measuredReset.indexOf(key), 1);
    resetByValue[key] = kept;
  }
  // #8388: the Cloud Control update that restores gp2 also removes the
  // gp3-only Throughput. Its removal alone would leave it set on gp3.
  // Require the measured transition in the actual overlay, never infer
  // a gp2 target from a template default or from the live value alone.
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

/**
 * The verdict for reverting `key` of a `resourceType` record unset at capture
 * on `route` (go-to-k/cdkd#8280), or `undefined` (unmeasured: refused). A
 * measured row of `UNSET_REVERT_VERDICTS` first; then a rule measured
 * elsewhere that sending the key absent resets it: a Cloud Control `reset`
 * row of `CC_TOP_LEVEL_REMOVALS`, or a key the SDK provider's
 * `getDriftAbsentMeansDefaultKeys` names for `properties`. Pure.
 */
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
    // #8672: a shaped row records that AWS held nothing in that shape, not
    // that sending the key absent clears a value AWS holds: never a reset here.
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
 * An SDK update that restores one of a set of alternatives also removes the
 * live one (#8266). Only count what this revert will actually overlay: a key
 * in the template alone, or outside the reported changes, proves nothing.
 * Keep the live side intact for the provider's previous-properties argument.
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
      // Ask the same narrowing functions as ReplaceRoute and the record UPSERT.
      const overlay = buildRevertNewProperties(changes, observed, aws);
      const narrowed =
        resourceType === 'AWS::EC2::Route'
          ? narrowSdkRouteRevert(record, changes, overlay, aws)
          : revertedRecordMode(overlay, aws);
      return keys.filter((key) => !hasOwnKey(narrowed, key));
    }
    case 'AWS::EC2::NetworkAclEntry':
    case 'AWS::CloudTrail::Trail': {
      // ReplaceNetworkAclEntry takes one address family. PutEventSelectors
      // takes one nonempty selector list and overwrites the opposite kind.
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
      return [];
  }
}

/** PutMetricAlarm replaces the whole alarm. The three choices are independent:
 * a metric form, the statistic of a single metric and the threshold source.
 * A readback placeholder ('', []) is never evidence of a restored choice.
 * PromQL has its own provider default rules (#5524).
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
 * DescribeRouteTables can return both an instance and its interface for
 * ONE target (#8266). When both must be restored, only a single declared
 * target matching the observation tells us which one ReplaceRoute should
 * receive. Use the same evidence for the plan and for the actual overlay,
 * including older captures without an unset-key list.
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

/** Why the revert of a resource with {@link UnsetKeyRevert.refused} keys is refused. */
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
  // go-to-k/cdkd#8280: a measured verdict that AWS has no unset state.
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

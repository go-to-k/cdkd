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
 * reports as reverted. SDK updates can also displace an alternate value in
 * the same request that restores the recorded one. Both routes are decided
 * by `runRevert` with no AWS call.
 */
import type { PropertyDrift } from '../../../analyzer/drift-calculator.js';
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
import { hasOwnKey } from '../../../utils/own-keys.js';
import { undeclaredGrantDriftKeys } from '../../../analyzer/drift-undeclared-grants.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';

/** The unset-at-capture keys of one drifted outcome, by what a revert can do with each. */
export interface UnsetKeyRevert {
  /** Sent absent: the update resets each key or restores its alternate. Sorted. */
  readonly reset: readonly string[];
  /** Refuse the resource's revert: no measured reset. Sorted. */
  readonly refused: readonly string[];
}

/**
 * Split the drifted top-level keys of `changes` that {@link unsetKeysForRead}
 * names by whether removing each resets it: on the Cloud Control route a
 * `reset` row of `CC_TOP_LEVEL_REMOVALS`, on an SDK provider's
 * (go-to-k/cdkd#8234) a key its `getDriftAbsentMeansDefaultKeys` names (that
 * hook's contract: its `update()` removal path resets the key) or one
 * displaced by a recorded alternate in the same SDK request. `awsProperties`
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
  const keys = unsetKeysForRead(resourceType, record, awsProperties, {
    ccRead: route.ccRead,
    ...(!route.ccRead && { provider: route.provider }),
  }).filter((key) => drifted.has(key) && !grants.includes(key));
  if (keys.length === 0) return { reset: [], refused: [] };
  const displaced = route.ccRead
    ? []
    : displacedSdkKeys(resourceType, record, changes, awsProperties, keys);
  const resets = route.ccRead
    ? (key: string): boolean => {
        const measured = CC_TOP_LEVEL_REMOVALS.get(resourceType);
        return (
          measured !== undefined && hasOwnKey(measured, key) && measured[key]!.verdict === 'reset'
        );
      }
    : (key: string): boolean =>
        displaced.includes(key) ||
        driftAbsentMeansDefaultKeys(route.provider, resourceType, record.properties ?? {}).includes(
          key
        );
  return { reset: keys.filter(resets), refused: keys.filter((key) => !resets(key)) };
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
export function unsetKeyRevertRefusal(keys: readonly string[]): string {
  const one = keys.length === 1;
  return (
    `${keys.join(', ')} ${one ? 'was' : 'were'} not set when cdkd recorded this resource ` +
    `and ${one ? 'is' : 'are'} not in the template, and an update can unset ` +
    `${one ? 'it' : 'them'} only by a removal that is not known to reset ${one ? 'it' : 'them'} ` +
    `(the type may keep the value). Declare the value you want in the template and deploy, ` +
    `or record the live value with ${proseQuoted(cdkdRemedy('cdkd drift', '--accept'))}.`
  );
}

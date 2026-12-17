import { isDeepStrictEqual } from 'node:util';
import { UNREVIEWED_SIBLING_WRITERS } from '../../../provisioning/unreviewed-sibling-writers.generated.js';
import { hasOwnKey, ownValue } from '../../../utils/own-keys.js';
import { isCapturedEmpty } from '../../../provisioning/cc-unset-at-capture.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { DriftedOutcome, StackDriftReport } from './outcome.js';
import { reportHeading, reportResource } from './report.js';

/** One type index per report. Write-ahead state updates only clear attestations. */
export function stackResourceTypes(report: StackDriftReport): ReadonlySet<string> {
  return new Set(Object.values(report.state.resources).map((r) => r.resourceType));
}

/**
 * #8310: an unclassified writer has no reliable parent-id or member matcher.
 * Presence in the same stack suffices, even when its target is masked. Refuse
 * the whole update if it touches a candidate key: a provider can rewrite the
 * whole collection and we cannot safely splice an unidentified member back.
 * Only generated names enter the message, never properties or readback paths.
 */
export function siblingRevertRefusal(
  outcome: Pick<DriftedOutcome, 'resourceType' | 'changes'>,
  types: ReadonlySet<string>,
  write?:
    | { writeOnlyResend: readonly string[] }
    | { previous: Record<string, unknown>; desired: Record<string, unknown> }
): string | undefined {
  const candidates = UNREVIEWED_SIBLING_WRITERS.get(outcome.resourceType);
  if (!candidates) return undefined;
  // diffAt reports arrays as a whole and descends into objects with dots,
  // just as buildRevertNewProperties reads them. Only spec paths use [].
  const changed = new Set(outcome.changes.map((c) => c.path.split('.', 1)[0]));
  // Cloud Control can add a declared write-only key even if it was absent
  // from the readback and only an unrelated property drifted.
  if (write && 'writeOnlyResend' in write) {
    for (const key of write.writeOnlyResend) changed.add(key);
  }
  for (const { child, keys } of candidates) {
    if (!types.has(child)) continue;
    for (const key of keys) {
      if (
        key === '*' ||
        changed.has(key) ||
        (write &&
          'previous' in write &&
          (Object.hasOwn(write.previous, key) !== Object.hasOwn(write.desired, key) ||
            !isDeepStrictEqual(ownValue(write.previous, key), ownValue(write.desired, key))))
      ) {
        const target = key === '*' ? 'this resource' : key;
        return (
          `possible sibling writer ${child} in this stack may manage ${target}. ` +
          'Check ownership and reconcile the live value manually, or use --accept to keep it.'
        );
      }
    }
  }
  return undefined;
}

/**
 * CDK's helper custom resources that write no property of a resource they
 * depend on, so they never own an undeclared key there:
 * `Custom::S3AutoDeleteObjects` / `Custom::ECRAutoDeleteImages` delete
 * contents on stack deletion, `Custom::CDKBucketDeployment` writes objects,
 * `Custom::LogRetention` sets the retention of a log group the template
 * normally does not hold (and has no dependency edge to one it does), and `Custom::S3BucketNotifications` writes only the bucket's
 * `NotificationConfiguration`, which drift never compares undeclared
 * (`UNDECLARED_UNCOMPARED_KEYS`). Any other custom resource is presumed a
 * possible writer.
 */
const NON_WRITING_CUSTOM_RESOURCES: ReadonlySet<string> = new Set([
  'Custom::S3AutoDeleteObjects',
  'Custom::ECRAutoDeleteImages',
  'Custom::CDKBucketDeployment',
  'Custom::LogRetention',
  'Custom::S3BucketNotifications',
]);

/**
 * go-to-k/cdkd#8568: a key the template does not declare and the baseline
 * holds no value for (left out, or recorded empty) is drift once AWS holds one,
 * and `SIBLING_WRITE_PAIRS` names the resource types that write such keys. A
 * custom resource can write any of them (an `AwsCustomResource` calling
 * `PutBucketWebsite`, a Lambda tagging the resource) and no table can list
 * what it does, so the revert of such a key is refused while a custom resource
 * of the stack depends on the resource: it may own the value. Detection still
 * reports it. Only generated names and the record's own keys enter the message.
 */

export function customWriterRevertRefusal(
  outcome: Pick<DriftedOutcome, 'logicalId' | 'changes'>,
  report: Pick<StackDriftReport, 'state'>
): string | undefined {
  const resources = report.state.resources;
  const record = hasOwnKey(resources, outcome.logicalId) ? resources[outcome.logicalId] : undefined;
  const baseline = record?.observedProperties;
  if (record === undefined || baseline === undefined) return undefined;
  const declared = record.properties ?? {};
  const keys = [...new Set(outcome.changes.map((c) => c.path.split('.', 1)[0]!))].filter(
    (key) =>
      !hasOwnKey(declared, key) &&
      (!hasOwnKey(baseline, key) || isCapturedEmpty(ownValue(baseline, key)))
  );
  if (keys.length === 0) return undefined;
  const writer = Object.values(resources).find(
    (r) =>
      (r.resourceType.startsWith('Custom::') ||
        r.resourceType === 'AWS::CloudFormation::CustomResource') &&
      !NON_WRITING_CUSTOM_RESOURCES.has(r.resourceType) &&
      Array.isArray(r.dependencies) &&
      r.dependencies.includes(outcome.logicalId)
  );
  if (writer === undefined) return undefined;
  return (
    `custom resource ${writer.resourceType} in this stack depends on this resource and may manage ` +
    `${keys.sort().join(', ')}, which the template does not declare. ` +
    'Check ownership and reconcile the live value manually, or use --accept to keep it.'
  );
}

export function siblingRevertWarning(
  report: StackDriftReport,
  outcome: DriftedOutcome,
  refusal: string
): string {
  return safeMsg`  ⊘ ${reportHeading(report)} ${reportResource(outcome)}: could not revert — ${refusal}`;
}

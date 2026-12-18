import { isDeepStrictEqual } from 'node:util';
import { UNREVIEWED_SIBLING_WRITERS } from '../../../provisioning/unreviewed-sibling-writers.generated.js';
import { hasOwnKey, ownValue } from '../../../utils/own-keys.js';
import { isCapturedEmpty } from '../../../provisioning/cc-unset-at-capture.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { DriftedOutcome, StackDriftReport } from './outcome.js';
import { reportHeading, reportResource } from './report.js';
import { isWritableParentType } from './cross-stack-writers.js';

/**
 * Whether a record holds a value cdkd cannot read (a `***` mask or a
 * `{{resolve:...}}` reference): it may name any resource, so it counts as
 * naming this one (fails closed).
 */
function holdsRedaction(value: unknown): boolean {
  if (typeof value === 'string') return value === '***' || value.includes('{{resolve:');
  if (Array.isArray(value)) return value.some(holdsRedaction);
  if (typeof value === 'object' && value !== null) return Object.values(value).some(holdsRedaction);
  return false;
}

/** Whether `value` holds `needle` as a string leaf, or inside one (an ARN, a `Fn::Join` result). */
function namesValue(value: unknown, needle: string): boolean {
  if (typeof value === 'string') return value.includes(needle);
  if (Array.isArray(value)) return value.some((v) => namesValue(v, needle));
  if (typeof value === 'object' && value !== null) {
    return Object.values(value).some((v) => namesValue(v, needle));
  }
  return false;
}

/**
 * The ids another stack can name `record` by: its physical id and each ARN it
 * recorded as an attribute. Other attributes (a VPC id, a port) name other
 * resources too, so they are not this one's.
 */
function recordIds(
  record: { physicalId?: unknown; attributes?: Record<string, unknown> } | undefined
): string[] {
  if (record === undefined) return [];
  const arns = Object.values(record.attributes ?? {}).filter(
    (v): v is string => typeof v === 'string' && v.startsWith('arn:')
  );
  const ids = [record.physicalId, ...arns].filter(
    (v): v is string => typeof v === 'string' && v !== ''
  );
  // An ARN or URL id is often named by its last segment (a role, a queue).
  const tails = ids
    .filter((id) => id.startsWith('arn:') || id.includes('://'))
    .map((id) => id.split(/[/:]/).pop() ?? '')
    .filter((tail) => tail.length > 0);
  return [...new Set([...ids, ...tails])];
}

/**
 * go-to-k/cdkd#8605: every record a revert of `logicalId` treats as a possible
 * writer of it: the stack's other records, then the other stacks' writers
 * detection compared with. A revert guard enumerating siblings takes this, so
 * a writer in another stack is never missed by one guard and seen by another.
 */
export function siblingRecordEntries(
  report: Pick<StackDriftReport, 'state' | 'crossStackWriters'>,
  logicalId: string
): Array<[string, WriterRecordLike]> {
  return [
    ...Object.entries(report.state.resources ?? {}).filter(([lid]) => lid !== logicalId),
    ...Object.entries(report.crossStackWriters?.siblings ?? {}),
  ] as Array<[string, WriterRecordLike]>;
}

type WriterRecordLike = {
  resourceType: string;
  physicalId?: string;
  properties?: Record<string, unknown>;
  attributes?: Record<string, unknown>;
};

/** One type index per report. Write-ahead state updates only clear attestations. */
export function stackResourceTypes(report: Pick<StackDriftReport, 'state'>): ReadonlySet<string> {
  return new Set(Object.values(report.state.resources).map((r) => r.resourceType));
}

/**
 * go-to-k/cdkd#8605: the types of the other stacks' records (same bucket and
 * region) whose properties name `logicalId`'s physical id. A writer in another
 * stack has no dependency edge here and reaches the resource only through a
 * literal id, so a record that names it is the cross-stack counterpart of
 * same-stack presence; one that does not cannot write it.
 */
export function otherStackTypesNaming(
  report: Pick<StackDriftReport, 'state' | 'crossStackWriters'>,
  logicalId: string
): ReadonlySet<string> {
  const resources = report.state.resources;
  const record = hasOwnKey(resources, logicalId) ? resources[logicalId] : undefined;
  const ids = recordIds(record);
  if (ids.length === 0) return new Set();
  return new Set(
    Object.values(report.crossStackWriters?.siblings ?? {})
      .filter((r) => holdsRedaction(r.properties) || ids.some((id) => namesValue(r.properties, id)))
      .map((r) => r.resourceType)
  );
}

/**
 * go-to-k/cdkd#8605: a resource of a type some writer can write into, in a
 * stack beside another stack whose record could not be read. That stack may
 * write a member here the revert would remove, so the resource is refused.
 */
export function unreadableWriterRevertRefusal(
  outcome: Pick<DriftedOutcome, 'resourceType'>,
  report: Pick<StackDriftReport, 'crossStackWriters'>
): string | undefined {
  const unreadable = report.crossStackWriters?.unreadableWriterStacks ?? [];
  if (unreadable.length === 0 || !isWritableParentType(outcome.resourceType)) return undefined;
  return (
    `the state of ${unreadable.length} other stack(s) in this region could not be read, ` +
    'and a resource there may manage a member of this resource. ' +
    'Re-run when every stack can be read (any cdkd write to a legacy record with no region ' +
    'migrates it), or use --accept to keep the live value.'
  );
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
    | { previous: Record<string, unknown>; desired: Record<string, unknown> },
  // go-to-k/cdkd#8605: `otherStackTypesNaming` for this resource.
  otherStackTypes: ReadonlySet<string> = new Set()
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
    const where = types.has(child)
      ? 'in this stack'
      : otherStackTypes.has(child)
        ? 'in another stack of this region'
        : undefined;
    if (where === undefined) continue;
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
          `possible sibling writer ${child} ${where} may manage ${target}. ` +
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
  report: Pick<StackDriftReport, 'state' | 'crossStackWriters'>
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
  const isWriterType = (type: string): boolean =>
    (type.startsWith('Custom::') || type === 'AWS::CloudFormation::CustomResource') &&
    !NON_WRITING_CUSTOM_RESOURCES.has(type);
  const writer = Object.values(resources).find(
    (r) =>
      isWriterType(r.resourceType) &&
      Array.isArray(r.dependencies) &&
      r.dependencies.includes(outcome.logicalId)
  );
  // go-to-k/cdkd#8605: a custom resource in another stack has no dependency
  // edge here; it reaches this resource through the physical id its
  // properties name.
  const ids = recordIds(record);
  const crossWriter =
    writer === undefined
      ? Object.values(report.crossStackWriters?.siblings ?? {}).find(
          (r) =>
            isWriterType(r.resourceType) &&
            (holdsRedaction(r.properties) || ids.some((id) => namesValue(r.properties, id)))
        )
      : undefined;
  if (writer === undefined && crossWriter === undefined) return undefined;
  if (writer === undefined) {
    return (
      `custom resource ${crossWriter!.resourceType} in another stack names this resource and may manage ` +
      `${keys.sort().join(', ')}, which the template does not declare. ` +
      'Check ownership and reconcile the live value manually, or use --accept to keep it.'
    );
  }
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

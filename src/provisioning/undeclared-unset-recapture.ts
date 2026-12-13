/**
 * A re-capture never makes another writer's value on an undeclared key part of
 * what drift compares (go-to-k/cdkd#8255, a recurrence of #1498).
 *
 * `cdkd drift` skips an undeclared top-level key the observed baseline
 * captured empty (#1498, {@link isCapturedEmpty}): a sibling resource or an
 * AWS service fills many such keys after the capture (a CodeDeploy deployment
 * group's launch hook on an Auto Scaling group, a capacity provider on an ECS
 * cluster, a `SubnetCidrBlock`'s IPv6 CIDR on a subnet). A later UPDATE of the
 * parent re-reads it, the read returned the other writer's value, and drift
 * then compared it: once that writer was removed, drift reported the value as
 * lost on the parent and `drift --revert` wrote it back.
 *
 * The rule is on provenance, not on which writer it was: cdkd's own write of
 * the parent sends only what the template declares, so an undeclared key that
 * the earlier capture of the SAME resource recorded empty and that now reads
 * set was set by someone else (or by AWS because of the update). Such a key is
 * named in `ResourceState.undeclaredWrittenKeys` and drift does not compare it
 * while the template leaves it undeclared, as before the update.
 * CloudFormation compares only declared properties, so this is parity.
 *
 * An ABSENT earlier key counts only when another resource type writes it onto
 * this one (`siblingWrittenKeys`, the `SIBLING_WRITE_PAIRS` table the #8241
 * population test holds to the spec): an absent key may also be one AWS fills
 * with a default because of the update itself (an SQS queue's
 * `KmsDataKeyReusePeriodSeconds` once a key is declared), which stays compared
 * as read.
 *
 * The baseline itself keeps the value as read: it is also what a rollback
 * restores from (keep-on-removal restores, `CdkdObservedRestore.tla`), so it
 * must stay the truth about AWS. Only the comparison changes.
 *
 * Applied by every capture that replaces an existing baseline of the same
 * resource in place: the deploy's post-update capture (`observed-capture.ts`'s
 * drain) and the rollback's post-revert re-read (`replay-observed-refresh.ts`).
 * An explicit re-read (`cdkd state refresh-observed`, `cdkd drift --accept`)
 * and a first capture (`cdkd import`) leave the record's list as it is.
 */
import type { ResourceState } from '../types/state.js';
import { hasOwnKey, ownValue } from '../utils/own-keys.js';
import { siblingWrittenKeys } from './cc-unset-at-capture.js';

/**
 * A captured value that records nothing: `null`, `undefined`, `[]` or `{}`.
 * The ONE spelling of "captured empty" the drift skip (`drift-calculator.ts`)
 * and the re-capture rule share.
 */
export function isCapturedEmpty(value: unknown): boolean {
  return (
    value === null ||
    value === undefined ||
    (Array.isArray(value) && value.length === 0) ||
    (typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0)
  );
}

/** The earlier record of the resource a capture replaces the baseline of. */
export type PreviousCapture = Pick<
  ResourceState,
  'physicalId' | 'resourceType' | 'provisionedBy' | 'observedProperties' | 'undeclaredWrittenKeys'
>;

/**
 * The undeclared top-level keys of `observed` (a fresh read of `record`'s
 * resource) that hold a value another writer set since `previous` was captured:
 * each key `record` does not declare that reads non-empty and that `previous`
 * recorded empty, or lacked while another resource type writes it onto this
 * one, or already named in its `undeclaredWrittenKeys`. Empty unless
 * `previous` is the same resource read the same way (same physical id, type and
 * route) with a baseline; the caller passes `previous` only for an IN-PLACE
 * write or revert, never a create or replacement. Sorted. Pure.
 */
export function undeclaredWrittenKeysOf(
  observed: Record<string, unknown>,
  record: Pick<ResourceState, 'physicalId' | 'resourceType' | 'provisionedBy' | 'properties'>,
  previous: PreviousCapture | undefined
): string[] {
  const before = previous?.observedProperties;
  if (previous === undefined || before === undefined || !isRecord(before)) return [];
  if (previous.physicalId !== record.physicalId) return [];
  if (previous.resourceType !== record.resourceType) return [];
  if ((previous.provisionedBy ?? 'sdk') !== (record.provisionedBy ?? 'sdk')) return [];
  const declared = isRecord(record.properties) ? record.properties : {};
  const named = Array.isArray(previous.undeclaredWrittenKeys) ? previous.undeclaredWrittenKeys : [];
  const written = siblingWrittenKeys().get(record.resourceType);
  return Object.keys(observed)
    .filter((key) => {
      if (hasOwnKey(declared, key) || isCapturedEmpty(ownValue(observed, key))) return false;
      if (named.includes(key)) return true;
      if (hasOwnKey(before, key)) return isCapturedEmpty(ownValue(before, key));
      return written?.has(key) === true;
    })
    .sort();
}

/**
 * Record `keys` ({@link undeclaredWrittenKeysOf}) on `record`, removing the
 * field when there are none. The one writer of
 * `ResourceState.undeclaredWrittenKeys`. Mutates.
 */
export function stampUndeclaredWrittenKeys(
  record: Pick<ResourceState, 'undeclaredWrittenKeys'>,
  keys: readonly string[]
): void {
  if (keys.length === 0) delete record.undeclaredWrittenKeys;
  else record.undeclaredWrittenKeys = [...keys];
}

/**
 * The keys of `record.undeclaredWrittenKeys` drift must not compare: those the
 * template still does not declare (a key it declares again is compared).
 */
export function undeclaredWrittenDriftKeys(
  record: Pick<ResourceState, 'undeclaredWrittenKeys' | 'properties'>
): string[] {
  const named = Array.isArray(record.undeclaredWrittenKeys) ? record.undeclaredWrittenKeys : [];
  const declared = isRecord(record.properties) ? record.properties : {};
  return named.filter((key) => typeof key === 'string' && !hasOwnKey(declared, key));
}

/**
 * Records a rollback revert's `update()` answered with a REPLACEMENT
 * (`wasReplaced`), even under the same physical id: a new resource, so the
 * restored baseline describes nothing of it and its re-read names nothing.
 * Identity-keyed, never persisted.
 */
const replacedByRevert = new WeakSet<object>();

/** Mark `record` as built from a replacing revert ({@link isReplacedByRevert}). */
export function markReplacedByRevert<T extends object>(record: T): T {
  replacedByRevert.add(record);
  return record;
}

/** Whether `record` was built from a replacing revert. */
export function isReplacedByRevert(record: object): boolean {
  return replacedByRevert.has(record);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

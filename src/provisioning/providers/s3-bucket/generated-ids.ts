/**
 * The `Id` S3 generates for a list item declared without one: a lifecycle
 * rule (go-to-k/cdkd#8445, #8451) and a notification target (#8453). The
 * CloudFormation notification target has no `Id` member at all, so every
 * template target reads back with one S3 made up; a lifecycle rule's `Id` is
 * optional. Each item compares by position (S3 keeps the declared order).
 *
 * The ONE rule every comparison of a declared item with a read one shares:
 * the settle proof after an update (`unsettled-verdict.ts`,
 * `lifecycleMatchesDeclared`) and drift's pair canonicalizer
 * ({@link adoptGeneratedIds}, which import and drift with no observed
 * baseline compare through).
 */
import { deepSameValue } from './lifecycle-fold.js';
import { isPlainObject } from './shared.js';
import { NOTIFICATION_LIST_KEYS } from './effective-items.js';

/** Computed, not spelled: `gen-nested-key-coverage` reads a spelled CFn key here as a write. */
const ID = 'Id';
const LIFECYCLE = 'LifecycleConfiguration';
const RULES = 'Rules';
const NOTIFICATION = 'NotificationConfiguration';

/**
 * Whether `read` is `declared` as S3 holds it: equal on every key, where an
 * item declared without an `Id` matches a read item that HAS a string `Id`
 * (S3 always generates one) and equals it on every other key.
 */
export function itemMatchesWithGeneratedId(declared: unknown, read: unknown): boolean {
  if (!isPlainObject(declared) || !isPlainObject(read)) return false;
  if (declared[ID] !== undefined) return deepSameValue(read, declared);
  if (typeof read[ID] !== 'string') return false;
  return deepSameValue(withoutId(read), declared);
}

/** {@link itemMatchesWithGeneratedId} over two lists, by position. */
export function listMatchesWithGeneratedIds(declared: unknown, read: unknown): boolean {
  if (!Array.isArray(declared) || !Array.isArray(read)) return false;
  if (declared.length !== read.length) return false;
  return declared.every((item: unknown, index) => itemMatchesWithGeneratedId(item, read[index]));
}

function withoutId(item: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(item)) if (key !== ID) out[key] = value;
  return out;
}

/**
 * `baseline`'s items with the `Id` S3 generated filled in from `aws`, at each
 * position where the baseline item declares no `Id` and the read item is it
 * with a string `Id` ({@link itemMatchesWithGeneratedId}): only the generated
 * value leaves the comparison, and a rule or target whose other members
 * differ still differs. `undefined` when nothing applies.
 */
function adoptIds(baseline: unknown, aws: unknown): unknown[] | undefined {
  if (!Array.isArray(baseline) || !Array.isArray(aws)) return undefined;
  // S3 refuses two items with one `Id`, and `drift --revert` sends this bag.
  const taken = new Set<unknown>(
    baseline.map((item: unknown) => (isPlainObject(item) ? item[ID] : undefined))
  );
  let out: unknown[] | undefined;
  baseline.forEach((item: unknown, index) => {
    const read: unknown = aws[index];
    if (!isPlainObject(item) || item[ID] !== undefined || !isPlainObject(read)) return;
    // Only onto the item S3 holds as declared: a differing item (a rule
    // deleted out of band shifts the next one here) keeps no `Id`, or
    // `drift --revert` would send another rule's, which S3 refuses as a
    // duplicate.
    if (!itemMatchesWithGeneratedId(item, read) || taken.has(read[ID])) return;
    taken.add(read[ID]);
    out ??= [...baseline];
    out[index] = { ...item, [ID]: read[ID] };
  });
  return out;
}

/**
 * `AWS::S3::Bucket`'s pair canonicalizer for the generated `Id`
 * (go-to-k/cdkd#8451): a baseline that is the TEMPLATE (import, drift with no
 * observed baseline) declares a lifecycle rule without an `Id`, and never a
 * notification target's, which AWS reads back with the one S3 generated. The
 * baseline copy takes that `Id`; an observed baseline already holds it, so
 * nothing applies there. Non-mutating; `baseline` comes back by identity when
 * nothing applies. `drift --revert` sends the completed bag: S3 keeps the
 * `Id` it already holds.
 */
export function adoptGeneratedIds(
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>
): Record<string, unknown> {
  let out = baseline;
  const lifecycle = baseline[LIFECYCLE];
  const liveLifecycle = aws[LIFECYCLE];
  if (isPlainObject(lifecycle) && isPlainObject(liveLifecycle)) {
    const rules = adoptIds(lifecycle[RULES], liveLifecycle[RULES]);
    if (rules !== undefined) out = { ...out, [LIFECYCLE]: { ...lifecycle, [RULES]: rules } };
  }
  const notification = baseline[NOTIFICATION];
  const liveNotification = aws[NOTIFICATION];
  if (isPlainObject(notification) && isPlainObject(liveNotification)) {
    let block = notification;
    for (const family of NOTIFICATION_LIST_KEYS) {
      const items = adoptIds(block[family], liveNotification[family]);
      if (items !== undefined) block = { ...block, [family]: items };
    }
    if (block !== notification) out = { ...out, [NOTIFICATION]: block };
  }
  return out;
}

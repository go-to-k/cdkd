/**
 * go-to-k/cdkd#8509: the keys an in-place Cloud Control update REMOVED that
 * the read right after it still showed (`ResourceState.ccRemovalShownKeys`).
 *
 * #7099's detector leaves a removal out, since CloudFormation keeps some
 * removed values by design, so a removal AWS applies late (#8098) is recorded
 * applied. Its own capture is the only place that can tell it from a key the
 * template never declared: the previous record declared the key, this one does
 * not, and the read still holds a value. A deploy re-adding such a key
 * confirms it (`update-in-place/pending-removal-readds.ts`). Left out: a
 * measured `kept-cfn-parity` removal (AWS keeps that value for good), a
 * read at the type's schema default (what a resetting removal leaves) and a
 * read at a measured removal's written shape (`showsMeasuredRemovedShape`,
 * go-to-k/cdkd#8797), the same test the late-apply confirmation applies,
 * and a key whose previous value holds read-only members only, which the
 * update drops from both sides, so no `remove` was sent.
 */
import type { ResourceState } from '../../types/state.js';
import { CC_TOP_LEVEL_REMOVALS } from '../../provisioning/cc-top-level-removals.js';
import { TOP_LEVEL_DEFAULTS } from '../../provisioning/top-level-required.generated.js';
import { sameUncutValue } from '../../provisioning/cloud-control/unapplied-update.js';
import {
  holdsOnlyReadOnlyMembers,
  showsMeasuredRemovedShape,
} from '../../provisioning/cc-read-only-removal-proof.js';

/** Whether `value` holds something: not absent, `null`, `''`, `[]` or `{}`. */
function holdsSomething(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return true;
}

/**
 * Sets `target.ccRemovalShownKeys` from its in-place update's `prior` record
 * and the `observed` read, or deletes it when none applies.
 */
export function stampRemovalShownKeys(
  target: ResourceState,
  prior: ResourceState | undefined,
  observed: Readonly<Record<string, unknown>>
): void {
  const before = prior?.properties ?? {};
  const after = target.properties ?? {};
  const kept = CC_TOP_LEVEL_REMOVALS.get(target.resourceType) ?? {};
  // A read at the schema default is what a removal that reset the key leaves.
  const defaults = TOP_LEVEL_DEFAULTS.get(target.resourceType) ?? {};
  const shown = Object.keys(before)
    .filter(
      (name) =>
        before[name] != null &&
        !holdsOnlyReadOnlyMembers(target.resourceType, name, before[name]) &&
        after[name] == null &&
        holdsSomething(observed[name]) &&
        !(Object.hasOwn(defaults, name) && sameUncutValue(defaults[name], observed[name])) &&
        !showsMeasuredRemovedShape(target.resourceType, name, observed[name]) &&
        kept[name]?.verdict !== 'kept-cfn-parity'
    )
    .sort();
  if (shown.length > 0) target.ccRemovalShownKeys = shown;
  else delete target.ccRemovalShownKeys;
}

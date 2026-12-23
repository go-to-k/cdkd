import type { ResourceState } from '../../types/state.js';
import {
  CC_TOP_LEVEL_REMOVALS,
  keepsRemovedValue,
} from '../../provisioning/cc-top-level-removals.js';
import { TOP_LEVEL_DEFAULTS } from '../../provisioning/top-level-required.generated.js';
import { sameUncutValue } from '../../provisioning/cloud-control/unapplied-update.js';
import {
  holdsOnlyReadOnlyMembers,
  showsMeasuredRemovedShape,
} from '../../provisioning/cc-read-only-removal-proof.js';

function holdsSomething(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return true;
}

export function stampRemovalShownKeys(
  target: ResourceState,
  prior: ResourceState | undefined,
  observed: Readonly<Record<string, unknown>>
): void {
  const before = prior?.properties ?? {};
  const after = target.properties ?? {};
  const kept = CC_TOP_LEVEL_REMOVALS.get(target.resourceType) ?? {};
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
        !(kept[name] && keepsRemovedValue(kept[name]))
    )
    .sort();
  if (shown.length > 0) target.ccRemovalShownKeys = shown;
  else delete target.ccRemovalShownKeys;
}

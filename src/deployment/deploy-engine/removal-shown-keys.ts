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

function isBlank(value: unknown): boolean {
  return value === undefined || value === null || value === '';
}

/**
 * An SDK read spells an unset block as a placeholder (`{ Arn: '' }`). Map keys are data
 * (`{ FLAG: '' }`) and list positions shift, so only an object whose every leaf blanks a removed
 * non-empty scalar is one.
 */
function blanksEveryLeaf(removed: unknown, read: unknown): boolean {
  if (isBlank(read)) return !isBlank(removed) && typeof removed !== 'object';
  if (typeof read !== 'object' || Array.isArray(read)) return false;
  const entries = Object.entries(read as Record<string, unknown>);
  return (
    entries.length > 0 &&
    typeof removed === 'object' &&
    removed !== null &&
    !Array.isArray(removed) &&
    entries.every(
      ([key, item]) =>
        Object.hasOwn(removed, key) &&
        blanksEveryLeaf((removed as Record<string, unknown>)[key], item)
    )
  );
}

function stillShows(removed: unknown, read: unknown): boolean {
  return holdsSomething(read) && !blanksEveryLeaf(removed, read);
}

/** A key the prior record sent, this one dropped, and the read still shows not at its default. */
function shownRemovals(
  target: ResourceState,
  prior: ResourceState | undefined,
  observed: Readonly<Record<string, unknown>>,
  more: (name: string) => boolean
): string[] {
  const before = prior?.properties ?? {};
  const after = target.properties ?? {};
  const defaults = TOP_LEVEL_DEFAULTS.get(target.resourceType) ?? {};
  return Object.keys(before)
    .filter(
      (name) =>
        before[name] != null &&
        !holdsOnlyReadOnlyMembers(target.resourceType, name, before[name]) &&
        after[name] == null &&
        stillShows(before[name], observed[name]) &&
        !(Object.hasOwn(defaults, name) && sameUncutValue(defaults[name], observed[name])) &&
        more(name)
    )
    .sort();
}

export function stampRemovalShownKeys(
  target: ResourceState,
  prior: ResourceState | undefined,
  observed: Readonly<Record<string, unknown>>
): void {
  const kept = CC_TOP_LEVEL_REMOVALS.get(target.resourceType) ?? {};
  const shown = shownRemovals(
    target,
    prior,
    observed,
    (name) =>
      !showsMeasuredRemovedShape(target.resourceType, name, observed[name]) &&
      !(kept[name] && keepsRemovedValue(kept[name]))
  );
  if (shown.length > 0) target.ccRemovalShownKeys = shown;
  else delete target.ccRemovalShownKeys;
}

/** The SDK route's twin: the Cloud Control removal rows do not apply there. */
export function stampSdkRemovalShownKeys(
  target: ResourceState,
  prior: ResourceState | undefined,
  observed: Readonly<Record<string, unknown>>
): void {
  const shown = shownRemovals(target, prior, observed, () => true);
  if (shown.length > 0) target.sdkRemovalShownKeys = shown;
  else delete target.sdkRemovalShownKeys;
}

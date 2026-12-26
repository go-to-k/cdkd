import { isDeepStrictEqual } from 'node:util';
import type { ResourceProvider } from '../../types/resource.js';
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

type UnsetSpellingReader =
  | ResourceProvider
  | Pick<ResourceProvider, 'readUnsetSpellings'>
  | undefined;

function holdsSomething(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return true;
}

/** A key the prior record sent, this one dropped, and the read still shows not at its default. */
function shownRemovals(
  target: ResourceState,
  prior: ResourceState | undefined,
  observed: Readonly<Record<string, unknown>>,
  more: (name: string) => boolean,
  reader: UnsetSpellingReader
): string[] {
  const unset = reader?.readUnsetSpellings?.(target.resourceType, observed) ?? {};
  const before = prior?.properties ?? {};
  const after = target.properties ?? {};
  const defaults = TOP_LEVEL_DEFAULTS.get(target.resourceType) ?? {};
  return Object.keys(before)
    .filter(
      (name) =>
        before[name] != null &&
        !holdsOnlyReadOnlyMembers(target.resourceType, name, before[name]) &&
        after[name] == null &&
        holdsSomething(observed[name]) &&
        !(Object.hasOwn(defaults, name) && sameUncutValue(defaults[name], observed[name])) &&
        !(Object.hasOwn(unset, name) && isDeepStrictEqual(unset[name], observed[name])) &&
        more(name)
    )
    .sort();
}

export function stampRemovalShownKeys(
  target: ResourceState,
  prior: ResourceState | undefined,
  observed: Readonly<Record<string, unknown>>,
  reader: UnsetSpellingReader
): void {
  const kept = CC_TOP_LEVEL_REMOVALS.get(target.resourceType) ?? {};
  const shown = shownRemovals(
    target,
    prior,
    observed,
    (name) =>
      !showsMeasuredRemovedShape(target.resourceType, name, observed[name]) &&
      !(kept[name] && keepsRemovedValue(kept[name])),
    reader
  );
  if (shown.length > 0) target.ccRemovalShownKeys = shown;
  else delete target.ccRemovalShownKeys;
}

/** The SDK route's twin: the Cloud Control removal rows do not apply there. */
export function stampSdkRemovalShownKeys(
  target: ResourceState,
  prior: ResourceState | undefined,
  observed: Readonly<Record<string, unknown>>,
  reader: UnsetSpellingReader
): void {
  const shown = shownRemovals(target, prior, observed, () => true, reader);
  if (shown.length > 0) target.sdkRemovalShownKeys = shown;
  else delete target.sdkRemovalShownKeys;
}

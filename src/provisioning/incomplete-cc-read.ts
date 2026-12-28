/**
 * Cloud Control can answer a read with little more than the identifier while the service modifies
 * the resource. Such a model must never be compared, recorded or sent back.
 */
import { getSettledWriteOnlyPropertyPaths } from './write-only-properties.js';
import { neverReadKeysMissingFrom } from './never-read-properties.js';
import { TOP_LEVEL_REQUIRED } from './top-level-required.generated.js';
import { hasOwnKey } from '../utils/own-keys.js';
import { lastGoodBaselineOf, type ReadResource } from './last-good-baseline.js';

type Bag = Readonly<Record<string, unknown>>;

export interface IncompleteReadEvidence {
  /** The record's own baseline. Without one, the check asks `lastGoodBaselineOf` itself. */
  baseline?: Bag | undefined;
  /** Whether Cloud Control made that baseline: another route can return keys this one never does. */
  baselineFromCloudControl?: boolean | undefined;
  properties?: Bag | undefined;
  /** Keys this very read left out because a call failed. */
  unreadKeys?: Iterable<string> | undefined;
}

function at(bag: Bag | undefined, key: string): unknown {
  return bag !== undefined && hasOwnKey(bag, key) ? bag[key] : undefined;
}

/** Whether a value holds a leaf outside the write-only `paths` below it. */
function holdsLeaf(value: unknown, paths: readonly (readonly string[])[]): boolean {
  if (value === undefined || value === null || value === '') return false;
  if (paths.some((path) => path.length === 0)) return false;
  if (typeof value !== 'object') return true;
  const below = (segment: string): (readonly string[])[] =>
    paths.filter((path) => path[0] === segment).map((path) => path.slice(1));
  return Array.isArray(value)
    ? value.some((item) => holdsLeaf(item, below('*')))
    : Object.entries(value).some(([key, item]) => holdsLeaf(item, below(key)));
}

/**
 * The required, readable properties whose absence proves the read incomplete; empty for a whole
 * one. Two proofs:
 * - a baseline Cloud Control made holds the property as a scalar. AWS can empty a list, and a
 *   handler then omits it, but a required scalar cannot be unset;
 * - the model holds the identifier alone, so it compares nothing. With a baseline, lists alone
 *   missing are lists someone emptied.
 * `ccReadModelOmittedKeys` explains neither: such a read teaches it wrong keys.
 */
export async function keysMissingFromIncompleteRead(
  resource: ReadResource,
  model: Bag,
  evidence: IncompleteReadEvidence
): Promise<string[]> {
  const { resourceType } = resource;
  const required = TOP_LEVEL_REQUIRED.get(resourceType);
  if (required === undefined || required.every((key) => (at(model, key) ?? null) !== null)) {
    return [];
  }
  const { properties } = evidence;
  const writeOnly = getSettledWriteOnlyPropertyPaths(resourceType);
  const unread = new Set([
    ...neverReadKeysMissingFrom(resourceType, model),
    ...(evidence.unreadKeys ?? []),
    ...writeOnly.filter((path) => path.length === 1).map(([key]) => key),
  ]);
  const absent = required.filter((key) => (at(model, key) ?? null) === null && !unread.has(key));
  if (absent.length === 0) return [];
  const { baseline, fromCloudControl } = await lastGoodBaselineOf(resource, evidence);
  const readable = (bag: Bag | undefined, key: string): boolean =>
    !unread.has(key) &&
    holdsLeaf(
      at(bag, key),
      writeOnly.filter((path) => path[0] === key).map((path) => path.slice(1))
    );
  const missing = absent.filter((key) => readable(baseline, key) || readable(properties, key));
  if (missing.length === 0) return [];
  if (fromCloudControl) {
    const recorded = missing.filter(
      (key) => readable(baseline, key) && typeof at(baseline, key) !== 'object'
    );
    if (recorded.length > 0) return recorded;
  }
  const { PRIMARY_IDENTIFIER_SNAPSHOT } =
    await import('./primary-identifier-snapshot.generated.js');
  const pointers = PRIMARY_IDENTIFIER_SNAPSHOT.get(resourceType);
  if (pointers === undefined) return [];
  const beyondIdentifier = (bag: Bag | undefined): string[] =>
    Object.keys(bag ?? {}).filter((key) => !pointers.includes(`/properties/${key}`));
  if (beyondIdentifier(model).length > 0) return [];
  if (baseline === undefined) return missing;
  const recorded = beyondIdentifier(baseline).length > 0 ? baseline : properties;
  return beyondIdentifier(recorded).some(
    (key) => readable(recorded, key) && !Array.isArray(at(recorded, key))
  )
    ? missing
    : [];
}

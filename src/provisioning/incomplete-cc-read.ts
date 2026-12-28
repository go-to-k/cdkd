/**
 * Cloud Control can answer a read with little more than the identifier while the service modifies
 * the resource. Such a model must never be compared, recorded or sent back.
 */
import { getSettledWriteOnlyPropertyPaths } from './write-only-properties.js';
import { NEVER_READ_PROPERTIES, neverReadKeysMissingFrom } from './never-read-properties.js';
import { TOP_LEVEL_REQUIRED } from './top-level-required.generated.js';
import { hasOwnKey } from '../utils/own-keys.js';
import type { ResourceState } from '../types/state.js';

type Bag = Readonly<Record<string, unknown>>;

export interface IncompleteReadEvidence {
  /** The baseline an earlier read recorded. */
  baseline?: Bag | undefined;
  /** Whether Cloud Control made that baseline: another route can return keys this one never does. */
  baselineFromCloudControl?: boolean | undefined;
  properties?: Bag | undefined;
  /** Keys left out for a known reason: a failed call, or a model proven to omit them. */
  explained?: Iterable<string> | undefined;
}

function holds(bag: Bag | undefined, key: string): boolean {
  return bag !== undefined && hasOwnKey(bag, key) && bag[key] !== undefined && bag[key] !== null;
}

/** AWS can empty a list and a handler then omits it; a required scalar cannot be unset. */
function holdsScalar(bag: Bag | undefined, key: string): boolean {
  const value = bag !== undefined && hasOwnKey(bag, key) ? bag[key] : undefined;
  return (
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    (typeof value === 'string' && value !== '')
  );
}

/**
 * The required, readable properties whose absence proves the read incomplete; empty for a whole one.
 * A type whose handler never returns a required key is not misread: its baseline lacks the key too,
 * and its other properties are in the model.
 */
export async function keysMissingFromIncompleteRead(
  resourceType: string,
  model: Bag,
  evidence: IncompleteReadEvidence = {}
): Promise<string[]> {
  const required = TOP_LEVEL_REQUIRED.get(resourceType);
  if (required === undefined || required.every((key) => holds(model, key))) return [];
  const { baseline, properties } = evidence;
  const unreadable = new Set([
    ...getSettledWriteOnlyPropertyPaths(resourceType).map((path) => path[0]),
    ...(Object.hasOwn(NEVER_READ_PROPERTIES, resourceType)
      ? NEVER_READ_PROPERTIES[resourceType]!
      : []),
    ...neverReadKeysMissingFrom(resourceType, model),
    ...(evidence.explained ?? []),
  ]);
  const missing = required.filter((key) => !holds(model, key) && !unreadable.has(key));
  if (missing.length === 0) return [];
  if (evidence.baselineFromCloudControl === true) {
    const recorded = missing.filter((key) => holdsScalar(baseline, key));
    if (recorded.length > 0) return recorded;
  }
  if (baseline !== undefined && !missing.some((key) => holds(baseline, key))) return [];
  if (baseline === undefined && properties !== undefined) {
    if (!missing.some((key) => holds(properties, key))) return [];
  }
  return (await isIdentifierOnly(resourceType, model)) ? missing : [];
}

async function isIdentifierOnly(resourceType: string, model: Bag): Promise<boolean> {
  const { PRIMARY_IDENTIFIER_SNAPSHOT } =
    await import('./primary-identifier-snapshot.generated.js');
  const pointers = PRIMARY_IDENTIFIER_SNAPSHOT.get(resourceType);
  if (pointers === undefined) return false;
  return Object.keys(model).every((key) => pointers.includes(`/properties/${key}`));
}

/**
 * A record an earlier version gave such a read as its baseline counts as one never captured. Only a
 * later read that returns the missing key proves it: a handler may always answer that little.
 */
export async function withoutIncompleteBaseline(
  record: ResourceState,
  live: Bag
): Promise<ResourceState> {
  const { observedProperties, ccUnsetKeysAtCapture: _unset, ...rest } = record;
  if (observedProperties === undefined || record.provisionedBy !== 'cc-api') return record;
  const missing = await keysMissingFromIncompleteRead(record.resourceType, observedProperties, {
    properties: record.properties,
  });
  if (!missing.some((key) => holds(live, key))) return record;
  delete rest.observedMaskedLeaves;
  delete rest.ccReadModelOmittedKeys;
  delete rest.unreadKeysAtCapture;
  return { ...rest, observedCaptureMissed: true };
}

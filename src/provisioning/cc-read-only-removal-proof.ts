/**
 * go-to-k/cdkd#8797: a Cloud Control `remove /<Property>` also removes every
 * read-only member AWS holds under it, and Cloud Control refuses any patch
 * that changes a read-only path (`Invalid patch update: readOnlyProperties
 * [/properties/Networking/MonthlyTransfer/GbPerMonthAllocated] cannot be
 * updated`). A MEASURED removal of such a property is delivered by its
 * `CC_TOP_LEVEL_REMOVALS` row: kept by CloudFormation, it names no op
 * (`omitRemoval`); reset, it is written as the measured shape
 * (`REMOVED_OBJECT_CARRY`). No shape follows from the schema alone: `{}`
 * plus the read-only members failed or diverged from CloudFormation on five
 * of six measured blocks.
 *
 * An UNMEASURED one is refused before any AWS call only on PROOF that Cloud
 * Control will reject it: the record's observed model (the read after
 * cdkd's own write) holds a value at one of the property's read-only member
 * paths. Without that proof the `remove` goes out as before, since AWS may
 * hold no such member. A member under an array (`*`) is not checked: the
 * measured rows with only such members were applied by Cloud Control.
 */
import { isDeepStrictEqual } from 'node:util';
import { READ_ONLY_PATHS_SNAPSHOT } from './read-only-snapshot.generated.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from './write-only-snapshot.generated.js';
import { removedObjectEntries } from './cc-nested-create-only-patch.js';
import { dropDeclaredReadOnlyPaths } from './cc-declared-read-only-paths.js';
import type { CcRemovalMeasurement } from './cc-top-level-removals.js';
import type { ResourceState } from '../types/state.js';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The read-only member paths (below the property, outside arrays) of a
 * top-level `property` of `resourceType`, from the committed snapshot. Empty
 * when the property is itself read-only or holds no such member.
 */
export function readOnlyMembersUnder(resourceType: string, property: string): string[][] {
  const paths = Object.hasOwn(Object.prototype, resourceType)
    ? undefined
    : READ_ONLY_PATHS_SNAPSHOT.get(resourceType);
  if (paths === undefined) return [];
  if (paths.some((path) => path.length === 1 && path[0] === property)) return [];
  return paths
    .filter((path) => path.length > 1 && path[0] === property && !path.includes('*'))
    .map((path) => path.slice(1));
}

/** Every read-only path of `resourceType`, dotted, as the update drops declared ones. */
function dottedReadOnlyPaths(resourceType: string): string[] {
  if (Object.hasOwn(Object.prototype, resourceType)) return [];
  return (READ_ONLY_PATHS_SNAPSHOT.get(resourceType) ?? []).map((path) => path.join('.'));
}

/**
 * `value` of `property` without its read-only members, as the update drops
 * them from both sides of the patch (`dropDeclaredReadOnlyPaths`), or
 * `undefined` when nothing else is left.
 */
function writablePart(resourceType: string, property: string, value: unknown): unknown {
  const bag: Record<string, unknown> = { [property]: value };
  dropDeclaredReadOnlyPaths([bag], dottedReadOnlyPaths(resourceType));
  return bag[property];
}

/**
 * Whether `value` of top-level `property` holds read-only members only: the
 * update drops them from both sides, so a removal of it sends no `remove`.
 */
export function holdsOnlyReadOnlyMembers(
  resourceType: string,
  property: string,
  value: unknown
): boolean {
  return value != null && writablePart(resourceType, property, value) === undefined;
}

/** The value at `path` under `root`, through plain objects only. */
function valueAt(root: unknown, path: readonly string[]): unknown {
  let node = root;
  for (const segment of path) {
    if (!isPlainObject(node) || !Object.hasOwn(node, segment)) return undefined;
    node = node[segment];
  }
  return node;
}

/**
 * The value-independent half of {@link readOnlyRemovalNeedsProof}: `property`
 * has a read-only member, no measured removed shape, and is not write-only.
 * Asked before a value is known (a removal whose value only AWS holds).
 */
export function readOnlyRemovalMayNeedProof(resourceType: string, property: string): boolean {
  if (readOnlyMembersUnder(resourceType, property).length === 0) return false;
  if (Object.hasOwn(removedObjectEntries(resourceType), property)) return false;
  // A write-only key is dropped from the previous side, so no `remove` is
  // sent; the write-only ledger decides it (`cc-write-only-removals.ts`).
  return !WRITE_ONLY_PATHS_SNAPSHOT.get(resourceType)?.some((path) => path[0] === property);
}

/**
 * Whether a removal of `property` holding `recorded` sends a `remove` that
 * could drag a read-only member: the static half of
 * {@link provenReadOnlyRemovalRefusal}, before any read model is asked
 * (go-to-k/cdkd#8811 asks it before reading AWS back).
 */
export function readOnlyRemovalNeedsProof(
  resourceType: string,
  property: string,
  recorded: unknown
): boolean {
  if (!readOnlyRemovalMayNeedProof(resourceType, property)) return false;
  // A recorded value holding only read-only members leaves both sides of the
  // patch with them, so no `remove` is sent either.
  return writablePart(resourceType, property, recorded) !== undefined;
}

/**
 * The refusal of an unmeasured removal of `property` whose read-only member
 * the record's observed model proves AWS holds, or `undefined`. A property
 * {@link removedObjectEntries} writes as a measured shape is never refused.
 * The caller decides that the property is unmeasured, removed and routed
 * through Cloud Control.
 */
export function provenReadOnlyRemovalRefusal(
  resourceType: string,
  property: string,
  record: Pick<ResourceState, 'observedProperties' | 'properties'>
): CcRemovalMeasurement | undefined {
  return readOnlyRemovalRefusalOn(
    resourceType,
    property,
    record.properties?.[property],
    record.observedProperties
  );
}

/**
 * {@link provenReadOnlyRemovalRefusal} on a recorded value and a read model
 * given apart: a rollback proves it on AWS's read-back (go-to-k/cdkd#8811),
 * which is never written into a record's `observedProperties`.
 */
export function readOnlyRemovalRefusalOn(
  resourceType: string,
  property: string,
  recorded: unknown,
  observed: Record<string, unknown> | undefined
): CcRemovalMeasurement | undefined {
  if (!readOnlyRemovalNeedsProof(resourceType, property, recorded)) return undefined;
  if (observed === undefined || !Object.hasOwn(observed, property)) return undefined;
  const member = readOnlyMembersUnder(resourceType, property).find((path) => {
    const value = valueAt(observed[property], path);
    return value !== undefined && value !== null;
  });
  if (member === undefined) return undefined;
  const memberName = [property, ...member].join('.');
  return {
    verdict: 'refuse-cc-cannot',
    // The class's evidence (#8797's measurement), not a measurement of this pair.
    measuredOn: '2026-12-21',
    evidence: '#8797',
    onlyViaCloudControl: true,
    cause:
      `Cloud Control would also remove the read-only ${memberName} AWS holds, which it refuses, ` +
      `and cdkd has not measured what CloudFormation does with this removal`,
    nextStep:
      `keep ${property} in the template, or report the removal at ` +
      `https://github.com/go-to-k/cdkd/issues so it can be measured`,
  };
}

/**
 * Whether the read model's `live` value of a REMOVED top-level `name` is the
 * state a measured removal leaves (#8797): its {@link removedObjectEntries}
 * defaults plus nothing but read-only members, which the removal carries.
 * The late-apply confirmation (`cloud-control/late-apply-settle.ts`) and
 * `ccRemovalShownKeys` read it as removed; any other value is the old one. A
 * read may omit an empty member the shape writes (`Disks: []`), so a member
 * holding nothing counts as absent on both sides.
 */
export function showsMeasuredRemovedShape(
  resourceType: string,
  name: string,
  live: unknown
): boolean {
  const entries = removedObjectEntries(resourceType);
  if (!Object.hasOwn(entries, name) || !isPlainObject(live)) return false;
  return isDeepStrictEqual(
    withoutEmptyMembers(writablePart(resourceType, name, live) ?? {}),
    withoutEmptyMembers(entries[name])
  );
}

/** `value` without the members holding nothing (`[]`, `{}`, `null`), at any depth. */
function withoutEmptyMembers(value: unknown): unknown {
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, member] of Object.entries(value)) {
    const kept = withoutEmptyMembers(member);
    const empty =
      kept === null ||
      kept === undefined ||
      (Array.isArray(kept) && kept.length === 0) ||
      (isPlainObject(kept) && Object.keys(kept).length === 0);
    if (!empty) out[key] = kept;
  }
  return out;
}

/**
 * The warning row of an unmeasured removal of a block with read-only members
 * whose value is a secret (go-to-k/cdkd#8811): cdkd never reads it back, so
 * whether AWS holds such a member is unknown.
 */
export function uncheckedReadOnlyRemoval(property: string): CcRemovalMeasurement {
  return {
    verdict: 'refuse-cc-cannot',
    // The class's evidence (#8797's measurement), not a measurement of this pair.
    measuredOn: '2026-12-21',
    evidence: '#8797',
    onlyViaCloudControl: true,
    cause:
      `${property} may hold read-only members, whose removal Cloud Control refuses, and cdkd ` +
      `does not read a secret value back to check`,
    nextStep: `keep ${property} in the template`,
  };
}

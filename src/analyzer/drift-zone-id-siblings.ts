/**
 * go-to-k/cdkd#8711: a nested object naming one Availability Zone twice, by
 * name and by zone id (`AvailabilityZone` / `AvailabilityZoneId`), is read
 * back by AWS with BOTH members when the template declares one. The two are
 * one value in two spellings (an account maps each zone name to one zone id),
 * so the spelling the template does not declare is not configuration: it
 * leaves the object on both comparison sides, and the declared spelling alone
 * decides. A standby zone moved out of band changes the declared spelling too,
 * so it stays drift.
 *
 * Where: every nested position the registry schema gives both members
 * (`zone-id-sibling-paths.generated.ts`), never decided by the shape of one
 * read. Only an object holding BOTH members loses one; when the template
 * declares neither (a comparison of two reads) the zone id goes. Decided per
 * LIST, as `drift-array-element-members.ts` decides a read-only member
 * (go-to-k/cdkd#8077): the elements of an unordered list cannot be paired
 * before the sort, so a spelling any element declares stays compared in every
 * element. Top-level members are left alone: the comparator walks the
 * baseline's top-level keys only.
 *
 * Synchronous and offline; pure, returning `bag` itself when nothing changes.
 */
import { ZONE_ID_SIBLING_PATHS } from '../provisioning/zone-id-sibling-paths.generated.js';
import { hasPlainPrototype } from '../utils/own-keys.js';

/**
 * `bag` without the zone spelling `declared` (the template's properties) does
 * not declare, at each of `resourceType`'s zone-pair positions (see the module
 * header).
 */
export function stripZoneIdSiblings(
  bag: Record<string, unknown>,
  resourceType: string,
  declared: unknown
): Record<string, unknown> {
  let out = bag;
  for (const [path, name, id] of ZONE_ID_SIBLING_PATHS.get(resourceType) ?? []) {
    const declaredAt = declared === undefined || declared === null ? [] : [declared];
    out = stripAt(out, path, 0, declaredAt, name, id) as Record<string, unknown>;
  }
  return out;
}

/**
 * `node` with the undeclared spelling removed from every container `path`
 * reaches. `declaredAt` holds the template's values at the same position (`*`:
 * every element of every declared list there).
 */
function stripAt(
  node: unknown,
  path: readonly string[],
  index: number,
  declaredAt: readonly unknown[],
  name: string,
  id: string
): unknown {
  const segment = path[index];
  if (segment === undefined) return withoutUndeclaredSpelling(node, declaredAt, name, id);
  if (segment === '*') {
    if (!Array.isArray(node)) return node;
    const elements = declaredAt.flatMap((d) => (Array.isArray(d) ? (d as unknown[]) : []));
    let changed = false;
    const next = node.map((element: unknown) => {
      const stripped = stripAt(element, path, index + 1, elements, name, id);
      if (stripped !== element) changed = true;
      return stripped;
    });
    return changed ? next : node;
  }
  if (!isPlainObject(node) || !Object.hasOwn(node, segment)) return node;
  const below = declaredAt.flatMap((d) =>
    isPlainObject(d) && Object.hasOwn(d, segment) ? [d[segment]] : []
  );
  const child = stripAt(node[segment], path, index + 1, below, name, id);
  if (child === node[segment]) return node;
  return { ...node, [segment]: child };
}

/** `container` without the spelling no `declared` object holds, when it holds both. */
function withoutUndeclaredSpelling(
  container: unknown,
  declared: readonly unknown[],
  name: string,
  id: string
): unknown {
  if (!isPlainObject(container) || !holds(container, name) || !holds(container, id)) {
    return container;
  }
  const declares = (member: string): boolean =>
    declared.some((d) => isPlainObject(d) && holds(d, member));
  let drop: string | undefined;
  if (!declares(id)) drop = id;
  else if (!declares(name)) drop = name;
  if (drop === undefined) return container;
  const next = { ...container };
  delete next[drop];
  return next;
}

function holds(object: Record<string, unknown>, member: string): boolean {
  return Object.hasOwn(object, member) && object[member] !== undefined && object[member] !== null;
}

/** A plain object (a non-plain one, a `Date`, is left by identity, #3121). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' && value !== null && !Array.isArray(value) && hasPlainPrototype(value)
  );
}

import { ZONE_ID_SIBLING_PATHS } from '../provisioning/zone-id-sibling-paths.generated.js';
import { hasPlainPrototype } from '../utils/own-keys.js';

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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' && value !== null && !Array.isArray(value) && hasPlainPrototype(value)
  );
}

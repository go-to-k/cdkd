/**
 * Must stay import-free: the .mjs schema producer loads it under type stripping. Paths are dotted
 * and array-transparent.
 */

/** Must match the fixture producer's path cap. */
export const MAX_CLOSED_OBJECT_DEPTH = 12;

type SchemaNode = Record<string, unknown>;

const COMBINATORS = ['oneOf', 'anyOf', 'allOf'] as const;

function isKeyFree(arm: unknown): boolean {
  if (!isNode(arm)) return false;
  if (arm['$ref'] !== undefined || isNode(arm['properties'])) return false;
  if (arm['additionalProperties'] === false) return false;
  if (COMBINATORS.some((key) => Array.isArray(arm[key]))) return false;
  const type = arm['type'];
  if (type === undefined) return true;
  return (Array.isArray(type) ? type : [type]).includes('object');
}

function isNode(value: unknown): value is SchemaNode {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function extractClosedObjectMembers(schema: unknown): Record<string, string[]> | undefined {
  if (!isNode(schema) || !isNode(schema['properties'])) return undefined;
  const definitions = isNode(schema['definitions']) ? schema['definitions'] : {};
  const closed = new Map<string, Set<string>>();
  const open = new Set<string>();
  const maps = new Set<string>();

  const walk = (node: unknown, path: string, depth: number, ancestors: ReadonlySet<string>) => {
    if (!isNode(node) || depth > MAX_CLOSED_OBJECT_DEPTH) return;
    const ref = node['$ref'];
    if (ref !== undefined) {
      const name =
        typeof ref === 'string' && ref.startsWith('#/definitions/')
          ? ref.slice('#/definitions/'.length)
          : undefined;
      if (name !== undefined && isNode(definitions[name]) && !ancestors.has(name)) {
        walk(definitions[name], path, depth, new Set([...ancestors, name]));
      } else {
        open.add(path);
        maps.add(path);
      }
    }
    const type = node['type'];
    const types = Array.isArray(type) ? type : [type];
    const props = node['properties'];
    const pattern = node['patternProperties'];
    const additional = node['additionalProperties'];
    if (isNode(props)) {
      if (additional === false && pattern === undefined) {
        const members = closed.get(path) ?? new Set<string>();
        for (const key of Object.keys(props)) members.add(key);
        closed.set(path, members);
      } else {
        open.add(path);
      }
      for (const [key, sub] of Object.entries(props)) {
        walk(sub, path === '' ? key : `${path}.${key}`, depth + 1, ancestors);
      }
    } else if (
      pattern !== undefined ||
      (additional !== undefined && additional !== false) ||
      (types.includes('object') && !COMBINATORS.some((key) => Array.isArray(node[key])))
    ) {
      open.add(path);
      maps.add(path);
    }
    if (isNode(node['items'])) walk(node['items'], path, depth, ancestors);
    if (Array.isArray(node['items'])) {
      for (const item of node['items']) walk(item, path, depth, ancestors);
    }
    const ownClosed = isNode(props) && additional === false && pattern === undefined;
    for (const key of COMBINATORS) {
      const arms = node[key];
      if (!Array.isArray(arms)) continue;
      for (const arm of arms) {
        if (!ownClosed && isKeyFree(arm)) {
          open.add(path);
          maps.add(path);
        }
        walk(arm, path, depth, ancestors);
      }
    }
  };

  for (const [key, sub] of Object.entries(schema['properties'])) walk(sub, key, 1, new Set());

  const out: Record<string, string[]> = {};
  const underMap = (path: string) => [...maps].some((m) => path === m || path.startsWith(`${m}.`));
  for (const path of [...closed.keys()].sort()) {
    if (open.has(path) || underMap(path)) continue;
    out[path] = [...closed.get(path)!].sort();
  }
  return out;
}

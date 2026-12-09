/**
 * The ONE parse of a registry schema into its CLOSED nested objects: per
 * property path, the member names an object there may carry (issue
 * [#7944](https://github.com/go-to-k/cdkd/issues/7944)).
 *
 * Shared by the fixture producer (`scripts/refresh-cfn-schemas.mjs`, whose
 * `closedObjectMembers` section `scripts/gen-closed-object-members.ts` ships
 * into the runtime) and the live confirmation of the nested undeclared-member
 * pre-flight (`nested-undeclared-properties.ts`, parsing a `DescribeType`
 * schema), so the snapshot and the live answer cannot disagree on one schema.
 * An import-free LEAF, so the `.mjs` producer can load it under Node's type
 * stripping.
 *
 * ## What counts as closed
 *
 * A node (after `$ref` resolution) is CLOSED when it declares `properties`,
 * sets `additionalProperties: false`, and has no `patternProperties`: only its
 * own members are valid keys. Anything else that can hold an object at a path
 * is OPEN, and an open occurrence wins over a closed one at the same path:
 *
 * - `additionalProperties` absent, `true` or a schema (a map), or
 *   `patternProperties` (a map keyed by pattern);
 * - an object with no `properties` (free-form JSON, e.g. a policy document);
 * - a node whose `oneOf` / `anyOf` / `allOf` arms carry `properties` of their
 *   own that the node does not (an arm is only registered at the same path;
 *   an open arm opens the path, closed arms add their members);
 * - anything at or below a path where a map or free-form object can sit.
 *
 * Paths are dotted and ARRAY-TRANSPARENT (`RecordSets.AliasTarget`, the
 * elements of `RecordSets` being the objects checked), like
 * `nestedRequired`. The walk never descends into a map's values: their keys
 * are data, not member names. Top-level properties are not listed (the
 * top-level check reads `properties`). The cycle guard is per branch and the
 * depth is capped, so a member deeper than the cap is never checked.
 */

/** Deepest path the walk records, matching the fixture producer's path cap. */
export const MAX_CLOSED_OBJECT_DEPTH = 12;

type SchemaNode = Record<string, unknown>;

const COMBINATORS = ['oneOf', 'anyOf', 'allOf'] as const;

function isNode(value: unknown): value is SchemaNode {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Per array-transparent path, the members a closed object there may carry,
 * sorted; open paths are omitted. `undefined` when `schema` has no
 * `properties` object.
 */
export function extractClosedObjectMembers(schema: unknown): Record<string, string[]> | undefined {
  if (!isNode(schema) || !isNode(schema['properties'])) return undefined;
  const definitions = isNode(schema['definitions']) ? schema['definitions'] : {};
  const closed = new Map<string, Set<string>>();
  const open = new Set<string>();
  /** Paths where a map or free-form object can sit: nothing at or below is checked. */
  const maps = new Set<string>();

  const walk = (node: unknown, path: string, depth: number, ancestors: ReadonlySet<string>) => {
    if (!isNode(node) || depth > MAX_CLOSED_OBJECT_DEPTH) return;
    const ref = node['$ref'];
    if (typeof ref === 'string' && ref.startsWith('#/definitions/')) {
      const name = ref.slice('#/definitions/'.length);
      if (!ancestors.has(name)) {
        walk(definitions[name], path, depth, new Set([...ancestors, name]));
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
      // An object with no member list: free-form or a map. Its values are
      // never walked: a map's keys are data. A struct another occurrence
      // (a `oneOf` arm) puts here is not checked either, below it included:
      // a value matching the map arm is valid whatever its keys. A typed
      // object whose members come only from its combinator arms is no map:
      // the arms decide.
      open.add(path);
      maps.add(path);
    }
    if (isNode(node['items'])) walk(node['items'], path, depth, ancestors);
    if (Array.isArray(node['items'])) {
      for (const item of node['items']) walk(item, path, depth, ancestors);
    }
    for (const key of COMBINATORS) {
      const arms = node[key];
      if (Array.isArray(arms)) for (const arm of arms) walk(arm, path, depth, ancestors);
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

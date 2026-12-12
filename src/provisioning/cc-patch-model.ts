import type { JsonPatchOp } from './json-patch-generator.js';

/**
 * Pure helpers over a Cloud Control update: a patch's JSON pointers, the
 * request model Cloud Control builds (the patch applied to its read model), and
 * a member guard over the type's registry schema. Shared by the empty-member
 * pass and retry (`cc-model-validation-empty-key-retry.ts`, go-to-k/cdkd#8078)
 * and the named-member retry (`cc-named-member-retry.ts`, go-to-k/cdkd#8165).
 */

export type Json = Record<string, unknown>;

export function isPlainObject(value: unknown): value is Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function parsePointer(path: string): string[] | undefined {
  if (path === '') return [];
  if (!path.startsWith('/')) return undefined;
  return path
    .slice(1)
    .split('/')
    .map((t) => t.replace(/~1/g, '/').replace(/~0/g, '~'));
}

export function toPointer(tokens: readonly string[]): string {
  return tokens.map((t) => `/${t.replace(/~/g, '~0').replace(/\//g, '~1')}`).join('');
}

/**
 * The model Cloud Control validated: `patch` applied to a copy of `live`.
 * Supports `add` / `replace` / `remove` on object members and array indices;
 * `undefined` when an op's parent is missing or an index is out of range (the
 * refusal is then not explainable from the request, so nothing is retried).
 */
export function appliedModel(live: Json, patch: readonly JsonPatchOp[]): Json | undefined {
  const root = structuredClone(live);
  for (const op of patch) {
    const tokens = parsePointer(op.path);
    if (tokens === undefined || tokens.length === 0) return undefined;
    if (op.op !== 'add' && op.op !== 'replace' && op.op !== 'remove') return undefined;
    let parent: unknown = root;
    for (const token of tokens.slice(0, -1)) {
      if (Array.isArray(parent) && /^\d+$/.test(token)) parent = parent[Number(token)];
      else if (isPlainObject(parent) && Object.hasOwn(parent, token)) parent = parent[token];
      else return undefined;
    }
    const last = tokens[tokens.length - 1]!;
    const value = structuredClone(op.value);
    if (Array.isArray(parent)) {
      const index = last === '-' && op.op === 'add' ? parent.length : Number(last);
      if (!/^\d+$/.test(last) && last !== '-') return undefined;
      if (index > parent.length || (op.op !== 'add' && index >= parent.length)) return undefined;
      if (op.op === 'add') parent.splice(index, 0, value);
      else if (op.op === 'replace') parent[index] = value;
      else parent.splice(index, 1);
    } else if (isPlainObject(parent)) {
      // A member op is applied even where the read model lacks the member:
      // Cloud Control got as far as validating the request, so its model
      // held what it needed; only the refused member's value is decided on.
      if (op.op === 'remove') delete parent[last];
      else parent[last] = value;
    } else {
      return undefined;
    }
  }
  return root;
}

export const isPrefix = (a: readonly string[], b: readonly string[]): boolean =>
  a.length <= b.length && a.every((t, i) => t === b[i]);

/**
 * The value at `tokens` in `root`, through object members AND array indices;
 * `undefined` when the path does not exist, `null` when an ancestor is a
 * scalar (something is declared there, just not this shape).
 */
export function valueAtIndexed(root: unknown, tokens: readonly string[]): unknown {
  let node = root;
  for (const token of tokens) {
    if (node === undefined) return undefined;
    if (Array.isArray(node)) {
      node = /^\d+$/.test(token) ? node[Number(token)] : undefined;
    } else if (isPlainObject(node)) {
      node = Object.hasOwn(node, token) ? node[token] : undefined;
    } else {
      return null;
    }
  }
  return node;
}

/** A schema path (`*` = any array index) and a model path, one a prefix of the other. */
export function schemaPathOverlaps(schema: readonly string[], at: readonly string[]): boolean {
  const n = Math.min(schema.length, at.length);
  for (let i = 0; i < n; i++) {
    const s = schema[i]!;
    if (s !== at[i] && !(s === '*' && /^\d+$/.test(at[i]!))) return false;
  }
  return true;
}

/**
 * A member guard over a registry schema: whether the member at a model path
 * (array indices as digits) is one the schema NAMES as an optional member:
 *
 * - every step resolves through `properties` (and `$ref` / `items`): a member
 *   of a MAP (`patternProperties` / `additionalProperties`) is a user's entry,
 *   and a path the schema does not spell (a combinator, an unknown key) is
 *   left alone; an array element is never a member;
 * - its parent does not list it as `required`;
 * - with `leafTypes`, its schema type is one of them;
 * - it is not at, above or below a `createOnlyProperties` /
 *   `readOnlyProperties` pointer (`*` for any index), nor one of `immutable`.
 */
export function schemaMemberGuard(
  schema: unknown,
  immutable: ReadonlyArray<readonly string[]> = [],
  leafTypes?: readonly string[]
): (tokens: readonly string[]) => boolean {
  const root = isPlainObject(schema) ? schema : {};
  const definitions = isPlainObject(root['definitions']) ? root['definitions'] : {};
  const pointers = (key: string): string[][] =>
    (Array.isArray(root[key]) ? (root[key] as unknown[]) : [])
      .filter((p): p is string => typeof p === 'string' && p.startsWith('/properties/'))
      .map((p) => parsePointer(p.slice('/properties'.length))!);
  const guarded: ReadonlyArray<readonly string[]> = [
    ...pointers('createOnlyProperties'),
    ...pointers('readOnlyProperties'),
    ...immutable,
  ];
  const resolve = (node: unknown): unknown => {
    for (let hops = 0; hops < 32 && isPlainObject(node); hops++) {
      const ref = node['$ref'];
      if (typeof ref !== 'string' || !ref.startsWith('#/definitions/')) return node;
      node = definitions[ref.slice('#/definitions/'.length)];
    }
    return node;
  };
  const isType = (node: unknown, type: string): boolean =>
    isPlainObject(node) &&
    (node['type'] === type || (Array.isArray(node['type']) && node['type'].includes(type)));
  return (tokens) => {
    if (tokens.length === 0 || guarded.some((p) => schemaPathOverlaps(p, tokens))) return false;
    let node: unknown = { properties: root['properties'], required: root['required'] };
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (!isPlainObject(node)) return false;
      if (/^\d+$/.test(token) && isType(node, 'array')) {
        if (i === tokens.length - 1) return false; // an element, never a member
        node = resolve(node['items']);
        continue;
      }
      const properties = node['properties'];
      if (!isPlainObject(properties) || !Object.hasOwn(properties, token)) return false;
      if (i === tokens.length - 1) {
        const required = Array.isArray(node['required']) && node['required'].includes(token);
        const leaf = resolve(properties[token]);
        return !required && (leafTypes === undefined || leafTypes.some((t) => isType(leaf, t)));
      }
      node = resolve(properties[token]);
    }
    return false;
  };
}

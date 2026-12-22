import type { JsonPatchOp } from './json-patch-generator.js';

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
      // A member op applies even where the read model lacks the member: Cloud Control already
      // validated the request.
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

/** Returns null when an ancestor is a scalar, undefined when the path is absent. */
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

export function schemaPathOverlaps(schema: readonly string[], at: readonly string[]): boolean {
  const n = Math.min(schema.length, at.length);
  for (let i = 0; i < n; i++) {
    const s = schema[i]!;
    if (s !== at[i] && !(s === '*' && /^\d+$/.test(at[i]!))) return false;
  }
  return true;
}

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
        if (i === tokens.length - 1) return false;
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

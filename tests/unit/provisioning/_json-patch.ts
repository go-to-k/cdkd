/** RFC 6902 `add`, `remove`, `replace` and `test`, as strict as Cloud Control. */
import { isDeepStrictEqual } from 'node:util';

export type Op = { op: string; path: string; value?: unknown };

export function applyPatch(model: unknown, ops: readonly Op[]): unknown {
  const root = structuredClone(model);
  for (const { op, path, value } of ops) {
    const tokens = path
      .slice(1)
      .split('/')
      .map((t) => t.replace(/~1/g, '/').replace(/~0/g, '~'));
    const last = tokens.pop()!;
    const parent = tokens.reduce<any>((node, token) => {
      if (node === null || typeof node !== 'object' || !Object.hasOwn(node, token))
        throw new Error(`no such parent: ${path}`);
      return node[token];
    }, root);
    if (op !== 'add' && !Object.hasOwn(parent, last)) throw new Error(`no such path: ${path}`);
    if (op === 'test') {
      if (!isDeepStrictEqual(parent[last], value)) throw new Error('[TEST Operation] value mismatch');
    } else if (!Array.isArray(parent)) {
      if (op === 'remove') delete parent[last];
      else parent[last] = structuredClone(value);
    } else {
      const index = last === '-' ? parent.length : Number(last);
      if (index > parent.length) throw new Error(`out of range: ${path}`);
      if (op === 'remove') parent.splice(index, 1);
      else parent.splice(index, op === 'add' ? 0 : 1, structuredClone(value));
    }
  }
  return root;
}

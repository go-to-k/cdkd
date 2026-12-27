const splits = new WeakMap<object, boolean>();

/** Is or holds an `Fn::Split`: what it cuts from a secret can be below the floor. Fails closed. */
export function holdsSplit(node: unknown, depth = 0): boolean {
  if (node === null || typeof node !== 'object') return false;
  if (depth > 64) return true;
  const known = splits.get(node);
  if (known !== undefined) return known;
  const found = Array.isArray(node)
    ? node.some((item) => holdsSplit(item, depth + 1))
    : Object.hasOwn(node, 'Fn::Split') ||
      Object.values(node as Record<string, unknown>).some((value) => holdsSplit(value, depth + 1));
  splits.set(node, found);
  return found;
}

const cutNodes = new WeakSet<object>();

/** Set by the resolver when a node's resolution cut a value holding a secret. */
export function noteSecretCut(node: object): void {
  cutNodes.add(node);
}

/** Is or holds a node whose resolution cut a secret. */
export function holdsSecretCut(node: unknown, depth = 0): boolean {
  if (node === null || typeof node !== 'object') return false;
  if (depth > 64) return true;
  if (cutNodes.has(node)) return true;
  return Array.isArray(node)
    ? node.some((item) => holdsSecretCut(item, depth + 1))
    : Object.values(node as Record<string, unknown>).some((value) =>
        holdsSecretCut(value, depth + 1)
      );
}

const characterSplits = new WeakMap<object, boolean>();
const anySplits = new WeakMap<object, boolean>();

function holdsSplitWhere(
  node: unknown,
  memo: WeakMap<object, boolean>,
  matches: (delimiter: unknown) => boolean,
  depth: number
): boolean {
  if (node === null || typeof node !== 'object') return false;
  if (depth > 64) return true;
  const known = memo.get(node);
  if (known !== undefined) return known;
  let found: boolean;
  if (Array.isArray(node)) {
    found = node.some((item) => holdsSplitWhere(item, memo, matches, depth + 1));
  } else {
    const record = node as Record<string, unknown>;
    const split = Object.hasOwn(record, 'Fn::Split') ? record['Fn::Split'] : undefined;
    found =
      (Array.isArray(split) && matches(split[0])) ||
      Object.values(record).some((value) => holdsSplitWhere(value, memo, matches, depth + 1));
  }
  memo.set(node, found);
  return found;
}

/**
 * Is or holds an `Fn::Split` by `""`: its pieces are single characters no value scan can mask.
 * Fails closed past the depth cap.
 */
export function holdsCharacterSplit(node: unknown): boolean {
  // Fail closed: a non-string delimiter such as `[]` stringifies to `""` in the resolver.
  return holdsSplitWhere(
    node,
    characterSplits,
    (delimiter) => typeof delimiter !== 'string' || delimiter === '',
    0
  );
}

/** Is or holds any `Fn::Split`: a piece below the floor can leave the stack only by name. */
export function holdsSplit(node: unknown): boolean {
  return holdsSplitWhere(node, anySplits, () => true, 0);
}

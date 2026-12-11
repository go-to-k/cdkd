/**
 * Keep a READ-ONLY value a template declares out of a Cloud Control update
 * patch (go-to-k/cdkd#8048).
 *
 * A schema can mark a member of a writable top-level property read-only (an
 * `AWS::CloudFront::Function`'s `FunctionMetadata.FunctionARN`), and a
 * template may still declare it. CloudFormation ignores a read-only value in a
 * template (go-to-k/cdkd#3713): adding, changing or removing it changes
 * nothing in AWS. Cloud Control refuses any patch that touches a read-only
 * path (`Invalid patch update: readOnlyProperties [/properties/...] cannot be
 * updated`), so removing `FunctionMetadata` failed the deploy. Dropping each
 * read-only path from BOTH sides before the patch is generated means no op
 * names one, which is CloudFormation's outcome.
 *
 * An object left empty only because its read-only members were dropped is
 * dropped too, so a property whose every member is read-only produces no op;
 * an object the template declared empty stays. A pointer through an array is
 * not a dotted path ({@link readOnlyPathsFromSegments}), so it is not handled.
 *
 * A read-only member AWS holds under a writable object the template does NOT
 * declare it in is a different case: the whole-object carry in
 * `cc-nested-create-only-patch.ts` (go-to-k/cdkd#6553) completes such an op
 * from the live model.
 */

/**
 * Drop every dotted read-only path in `readOnlyPaths` from each bag, in place
 * at the TOP level only: a nested value is replaced by a pruned copy, never
 * mutated, since it may be shared with the caller's bag. Returns whether any
 * bag changed. `undefined` paths (an unresolved schema) change nothing.
 */
export function dropDeclaredReadOnlyPaths(
  bags: ReadonlyArray<Record<string, unknown>>,
  readOnlyPaths: readonly string[] | undefined
): boolean {
  if (readOnlyPaths === undefined || readOnlyPaths.length === 0) return false;
  let changed = false;
  for (const bag of bags) {
    for (const path of readOnlyPaths as readonly string[]) {
      const segments: string[] = path.split('.');
      const head = segments[0]!;
      if (!Object.hasOwn(bag, head)) continue;
      if (segments.length === 1) {
        delete bag[head];
        changed = true;
        continue;
      }
      const pruned = withoutPath(bag[head], segments.slice(1));
      if (pruned === bag[head]) continue;
      changed = true;
      if (pruned === EMPTIED) delete bag[head];
      else bag[head] = pruned;
    }
  }
  return changed;
}

/** Marks an object emptied by the drop, which its parent then drops too. */
const EMPTIED: unique symbol = Symbol('emptied');

/**
 * `value` without the member at `segments`: the same reference when it holds
 * none, {@link EMPTIED} when dropping it left the object empty, else a copy.
 */
function withoutPath(value: unknown, segments: readonly string[]): unknown {
  if (!isPlainObject(value)) return value;
  const [key, ...rest] = segments as [string, ...string[]];
  if (!Object.hasOwn(value, key)) return value;
  const inner = rest.length === 0 ? EMPTIED : withoutPath(value[key], rest);
  if (inner === value[key]) return value;
  const copy: Record<string, unknown> = { ...value };
  if (inner === EMPTIED) delete copy[key];
  else copy[key] = inner;
  return Object.keys(copy).length === 0 ? EMPTIED : copy;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

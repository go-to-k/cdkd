import type { JsonPatchOp } from './json-patch-generator.js';
import { isPlainObject, parsePointer, toPointer, valueAtIndexed } from './cc-patch-model.js';

/**
 * go-to-k/cdkd#8579: the up-front undeclared-empty removals
 * (`withUndeclaredEmptyMembersRemoved`, go-to-k/cdkd#8078) must never leave
 * the object that holds them EMPTY.
 *
 * Removing every member of an object turns it into `{}`, and an empty map's
 * PRESENCE can switch a feature on: a Redshift cluster with logging off reads
 * back `LoggingProperties: {"LogExports": []}`, and an update sending
 * `LoggingProperties: {}` made the handler call `EnableLogging` with no
 * bucket ("No S3 bucket has been specified"), so every update of such a
 * cluster failed, while CloudFormation's request, which never declares
 * `LoggingProperties`, left logging alone (measured us-east-1). Keeping the
 * object as the read model holds it is the request Cloud Control's own read
 * produced, which the handler sees as unchanged.
 *
 * The rule is the provenance of the object, never a list of types: a removal
 * is dropped when, with the rest of `removals` applied, the object holding it
 * (below the root) would be left with no member. `sent` is the request model
 * the removals were computed from (the patch applied to the read model);
 * every removal is a path into it.
 */
export function withoutParentEmptyingRemovals(
  sent: Record<string, unknown>,
  removals: readonly JsonPatchOp[]
): JsonPatchOp[] {
  const byParent = new Map<string, { size: number; ops: JsonPatchOp[] }>();
  for (const op of removals) {
    const tokens = parsePointer(op.path);
    // A top-level member's holder is the request itself, never emptied this way.
    if (tokens === undefined || tokens.length < 2) continue;
    const parentTokens = tokens.slice(0, -1);
    const parent = valueAtIndexed(sent, parentTokens);
    if (!isPlainObject(parent)) continue;
    const key = toPointer(parentTokens);
    const entry = byParent.get(key) ?? { size: Object.keys(parent).length, ops: [] };
    entry.ops.push(op);
    byParent.set(key, entry);
  }
  const dropped = new Set<JsonPatchOp>();
  for (const { size, ops } of byParent.values()) {
    if (new Set(ops.map((op) => op.path)).size >= size) ops.forEach((op) => dropped.add(op));
  }
  return removals.filter((op) => !dropped.has(op));
}

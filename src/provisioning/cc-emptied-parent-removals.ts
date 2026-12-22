import type { JsonPatchOp } from './json-patch-generator.js';
import { isPlainObject, parsePointer, toPointer, valueAtIndexed } from './cc-patch-model.js';

/**
 * Removals must not leave their holder `{}`: an empty map's presence can switch a feature on
 * (Redshift LoggingProperties).
 */
export function withoutParentEmptyingRemovals(
  sent: Record<string, unknown>,
  removals: readonly JsonPatchOp[]
): JsonPatchOp[] {
  const byParent = new Map<string, { size: number; ops: JsonPatchOp[] }>();
  for (const op of removals) {
    const tokens = parsePointer(op.path);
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

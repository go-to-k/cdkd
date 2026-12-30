import type { PropertyChange, ResourceChange } from '../../types/state.js';

export function replacingByRow(
  changes: ReadonlyMap<string, ResourceChange>
): ReadonlyMap<PropertyChange, boolean> {
  return new Map(
    [...changes.values()].flatMap((change) =>
      (change.propertyChanges ?? []).map((pc) => [pc, pc.requiresReplacement] as const)
    )
  );
}

export function markUnmeasuredMoves(
  changes: ReadonlyMap<string, ResourceChange>,
  settled: ReadonlyMap<PropertyChange, boolean>
): void {
  for (const change of changes.values()) {
    for (const pc of change.propertyChanges ?? []) {
      const replaced = settled.get(pc);
      if (replaced === undefined) pc.unmeasuredMove = 'row';
      else if (pc.requiresReplacement && !replaced) pc.unmeasuredMove = 'ceiling';
    }
  }
}

export function hasUnmeasuredMove(change: ResourceChange): boolean {
  return change.propertyChanges?.some((pc) => pc.unmeasuredMove !== undefined) === true;
}

/** The plan as the settled attributes alone make it. */
export function withoutUnmeasuredMoves(
  changes: ReadonlyMap<string, ResourceChange>
): Map<string, ResourceChange> {
  const out = new Map<string, ResourceChange>();
  for (const [logicalId, change] of changes) {
    const rows = change.propertyChanges ?? [];
    if (!hasUnmeasuredMove(change)) {
      out.set(logicalId, change);
      continue;
    }
    const propertyChanges = rows
      .filter((pc) => pc.unmeasuredMove !== 'row')
      .map((pc) => (pc.unmeasuredMove === 'ceiling' ? { ...pc, requiresReplacement: false } : pc));
    const only =
      propertyChanges.length === 0 &&
      (change.attributeChanges?.length ?? 0) === 0 &&
      change.nestedChildHeal !== true &&
      change.nestedStackTagsChanged !== true;
    out.set(logicalId, { ...change, propertyChanges, ...(only && { changeType: 'NO_CHANGE' }) });
  }
  return out;
}

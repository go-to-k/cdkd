import type { DriftOutcome } from './outcome.js';
import { refusedChangePaths } from './revert-unapplied-mark.js';
import type { RevertedResource } from './revert-verify.js';

/**
 * One row per resource that other reverts can move: its own if it was reverted as well. A key that
 * already drifted there, or a resource drift did not compare, is reported on its own.
 */
export function withMovedResources(
  reverted: readonly RevertedResource[],
  outcomes: readonly DriftOutcome[]
): RevertedResource[] {
  const movers = new Map<string, { by: RevertedResource; key: string; logicalIds: string[] }>();
  for (const by of reverted) {
    if (by.moves === undefined) continue;
    const { logicalId, key } = by.moves;
    const known = movers.get(logicalId);
    if (known !== undefined) {
      known.logicalIds.push(by.logicalId);
      continue;
    }
    const before = outcomes.find((o) => o.logicalId === logicalId);
    const moved =
      before?.kind === 'clean' ||
      (before?.kind === 'drifted' &&
        ![...before.changes.map((c) => c.path), ...refusedChangePaths(before)].some(
          (p) => p.split('.', 1)[0] === key
        ));
    if (moved) movers.set(logicalId, { by, key, logicalIds: [by.logicalId] });
  }
  const movedByOf = (logicalId: string): Pick<RevertedResource, 'movedBy'> => {
    const { key, logicalIds } = movers.get(logicalId)!;
    return { movedBy: { key, logicalIds: [...logicalIds].sort() } };
  };
  const rows = reverted.map((r) =>
    movers.has(r.logicalId) ? { ...r, ...movedByOf(r.logicalId) } : r
  );
  const own = new Set(reverted.map((r) => r.logicalId));
  for (const [logicalId, { by }] of movers) {
    if (own.has(logicalId)) continue;
    const resourceType = outcomes.find((o) => o.logicalId === logicalId)!.resourceType;
    rows.push({
      stackName: by.stackName,
      region: by.region,
      logicalId,
      resourceType,
      paths: [],
      driftedBefore: [],
      differsFromSent: () => [],
      ...movedByOf(logicalId),
    });
  }
  return rows;
}

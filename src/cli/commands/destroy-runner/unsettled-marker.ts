import { shouldRetainResource, type DestroyUnsettledMarker } from '../../../types/state.js';
import type { ResourceState } from '../../../types/state.js';
import { destroyUnsettledMarker, type DestroySuspects } from '../../../state/destroy-unsettled.js';

/** What this run's deletes have done so far, by logical id. */
export interface DeleteProgress {
  inFlight: Set<string>;
  settled: Set<string>;
  /** Failed deletes AWS may still carry out (a deadline stop): the record stays suspect. */
  notGone: Set<string>;
}

export function newDeleteProgress(): DeleteProgress {
  return { inFlight: new Set(), settled: new Set(), notGone: new Set() };
}

export function holdsDeletableRecord(resources: Record<string, ResourceState>): boolean {
  return Object.values(resources).some(
    (r) => typeof r === 'object' && r !== null && !shouldRetainResource(r.deletionPolicy)
  );
}

/**
 * The records that may name a resource a delete removed: one in flight, one AWS may still
 * delete, and one an earlier interrupted destroy left suspect that this run did not settle.
 * `since` starts the deploy's settle window, so it is when the marker is written.
 */
export function destroyMarkerNow(
  since: number,
  prior: DestroySuspects,
  remaining: Record<string, ResourceState>,
  progress: DeleteProgress
): DestroyUnsettledMarker | undefined {
  const ids: string[] = [];
  for (const [id, record] of Object.entries(remaining)) {
    if (progress.inFlight.has(id) || progress.notGone.has(id)) {
      ids.push(id);
      continue;
    }
    if (prior === undefined || progress.settled.has(id)) continue;
    if (
      typeof record === 'object' &&
      record !== null &&
      shouldRetainResource(record.deletionPolicy)
    ) {
      continue;
    }
    if (prior === 'all' || prior.has(id)) ids.push(id);
  }
  return ids.length === 0 ? undefined : destroyUnsettledMarker(since, ids);
}

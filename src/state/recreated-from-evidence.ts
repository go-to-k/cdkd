import type { ResourceState } from '../types/state.js';

/**
 * `recreatedFrom` vouches only for the copy it names (`to`): a record that moved to another copy,
 * or holds a malformed value, drops it (#9435).
 */
export function withoutStaleRecreatedFrom(record: ResourceState): ResourceState {
  const evidence: unknown = record.recreatedFrom;
  if (evidence === undefined) return record;
  if (
    evidence !== null &&
    typeof evidence === 'object' &&
    typeof (evidence as { from?: unknown }).from === 'string' &&
    (evidence as { to?: unknown }).to === record.physicalId
  ) {
    return record;
  }
  const { recreatedFrom: _stale, ...rest } = record;
  return rest;
}

function mapRecords(
  resources: Record<string, ResourceState>,
  each: (record: ResourceState) => ResourceState
): Record<string, ResourceState> {
  if (resources === null || typeof resources !== 'object' || Array.isArray(resources))
    return resources;
  let changed = false;
  const out: Record<string, ResourceState> = {};
  for (const [logicalId, record] of Object.entries(resources)) {
    const next =
      record !== null && typeof record === 'object' && 'recreatedFrom' in record
        ? each(record)
        : record;
    if (next !== record) changed = true;
    out[logicalId] = next;
  }
  return changed ? out : resources;
}

/** Every state save: evidence for a copy the record no longer names is gone. */
export function withoutStaleEvidence(
  resources: Record<string, ResourceState>
): Record<string, ResourceState> {
  return mapRecords(resources, withoutStaleRecreatedFrom);
}

/** A successful deploy supersedes every journal segment the evidence could serve. */
export function withoutRecreatedEvidence(
  resources: Record<string, ResourceState>
): Record<string, ResourceState> {
  return mapRecords(resources, (record) => {
    const { recreatedFrom: _done, ...rest } = record;
    return rest;
  });
}

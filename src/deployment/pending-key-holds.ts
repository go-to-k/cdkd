import type { ResourceState, StackState, SupersededResourceRecord } from '../types/state.js';
import { credentialHoldFor } from './rollback-executor/credential-hold.js';
import { startedCredentialReaders } from './credential-rotation-marks.js';
import { heldAndCurrentKeyIds, isHeldRow } from './held-current-keys.js';
import type { CompletedOperation } from './rollback-executor/types.js';

/**
 * The hold rows a rollback of `ops` saves before its first step, one per rotated key a started
 * reader may hold that is still its row's current record. A state recording a key both as current
 * and as held says a rollback began and its result was never saved.
 */
export function pendingHoldRows(
  ops: readonly CompletedOperation[],
  resources: Record<string, ResourceState>,
  outputsPublished = false
): SupersededResourceRecord[] {
  const rows: SupersededResourceRecord[] = [];
  for (const op of ops) {
    const readers = startedCredentialReaders(op, outputsPublished);
    const record = Object.hasOwn(resources, op.logicalId) ? resources[op.logicalId] : undefined;
    if (readers.length === 0 || record === undefined) continue;
    if (record.physicalId !== op.physicalId || record.resourceType !== op.resourceType) continue;
    if (rows.some((row) => row.state.physicalId === record.physicalId)) continue;
    rows.push({
      logicalId: op.logicalId,
      supersededAt: Date.now(),
      state: record,
      heldForCredentialReaders: credentialHoldFor(readers, ops, resources)!,
    });
  }
  return rows;
}

/** `state` with `rows` added; a held row of the same key in `state` stands for it. */
export function withPendingHolds<T extends Pick<StackState, 'supersededResources'>>(
  state: T,
  rows: readonly SupersededResourceRecord[]
): T {
  const own = Array.isArray(state.supersededResources) ? state.supersededResources : [];
  const held = new Set(own.filter(isHeldRow).map((row) => row.state?.physicalId));
  const added = rows.filter((row) => !held.has(row.state.physicalId));
  return added.length === 0 ? state : { ...state, supersededResources: [...own, ...added] };
}

/** Takes the pending holds an earlier rollback of `ops` left out of `state`, in place. */
export function takePendingHolds(
  state: Pick<StackState, 'resources' | 'supersededResources'>,
  ops: readonly CompletedOperation[]
): void {
  const pending = heldAndCurrentKeyIds(state);
  if (pending.size === 0) return;
  const mine = new Set(ops.map((op) => op.physicalId).filter((id) => pending.has(id as string)));
  const left = state.supersededResources!.filter(
    (row) => !(isHeldRow(row) && mine.has(row.state?.physicalId))
  );
  if (left.length === 0) delete state.supersededResources;
  else state.supersededResources = left;
}

/** The keys `state` holds for readers that are no row's current record: a saved rollback's. */
export function settledHeldKeyIds(
  state: Pick<StackState, 'resources' | 'supersededResources'>
): Set<string> {
  const pending = heldAndCurrentKeyIds(state);
  const ids = new Set<string>();
  for (const row of Array.isArray(state.supersededResources) ? state.supersededResources : []) {
    const id: unknown = isHeldRow(row) ? row.state?.physicalId : undefined;
    if (typeof id === 'string' && !pending.has(id)) ids.add(id);
  }
  return ids;
}

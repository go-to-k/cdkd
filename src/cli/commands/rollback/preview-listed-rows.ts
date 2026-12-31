import type { RevisionMoves } from '../../../deployment/rollback-executor/revision-readers.js';
import {
  dropHeldSuperseded,
  supersededResourcesOf,
} from '../../../deployment/superseded-resources.js';
import type { ResourceState, SupersededResourceRecord } from '../../../types/state.js';

/** By child, the listed copies as its revert grows them across parent segments. */
const CHILD_LISTED = new WeakMap<RevisionMoves, SupersededResourceRecord[]>();

export function childListed(
  rows: readonly SupersededResourceRecord[] | undefined,
  moves: RevisionMoves,
  records: Record<string, ResourceState>
): SupersededResourceRecord[] {
  let listed = CHILD_LISTED.get(moves);
  if (listed === undefined) CHILD_LISTED.set(moves, (listed = rowsAtStart(rows, records)));
  return listed;
}

export function rowsAtStart(
  rows: readonly SupersededResourceRecord[] | undefined,
  records: Record<string, ResourceState>
): SupersededResourceRecord[] {
  const host = { supersededResources: [...(rows ?? [])] };
  dropHeldSuperseded(host, records);
  return supersededResourcesOf(host);
}

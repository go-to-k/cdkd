import type { ResourceState, SupersededResourceRecord } from '../../types/state.js';
import { sameSupersededEntry, supersededHolderOf } from '../superseded-resources.js';

/**
 * The logical ids whose copy listed in `supersededResources`, and held by no record, records a
 * dependency on `targetId`: the next deploy deletes that copy, which may need the target.
 */
export function listedCopyReaders(
  targetId: string,
  listed: readonly SupersededResourceRecord[],
  stateResources: Record<string, ResourceState>
): string[] {
  const readers = listed.filter(
    (row) =>
      row.logicalId !== targetId &&
      Array.isArray(row.state.dependencies) &&
      row.state.dependencies.includes(targetId) &&
      supersededHolderOf(row, stateResources) === undefined
  );
  return [...new Set(readers.map((row) => row.logicalId))].sort();
}

/** The entries a replay sees listed: `loaded` plus what it recorded, less what it settled. */
export class ListedCopies {
  private readonly recorded: SupersededResourceRecord[] = [];
  private readonly settled: SupersededResourceRecord[] = [];
  private readonly live: (() => readonly SupersededResourceRecord[]) | undefined;
  private readonly loaded: readonly SupersededResourceRecord[];

  constructor(
    live: (() => readonly SupersededResourceRecord[]) | undefined,
    loaded: readonly SupersededResourceRecord[]
  ) {
    this.live = live;
    this.loaded = loaded;
  }

  noteRecorded(entry: SupersededResourceRecord): void {
    this.recorded.push(entry);
    const at = this.settled.findIndex((row) => sameSupersededEntry(row, entry));
    if (at >= 0) this.settled.splice(at, 1);
  }

  noteSettled(entry: SupersededResourceRecord): void {
    this.settled.push(entry);
  }

  rows(): readonly SupersededResourceRecord[] {
    if (this.live !== undefined) return this.live();
    return [...this.loaded, ...this.recorded].filter(
      (row) => !this.settled.some((gone) => sameSupersededEntry(gone, row))
    );
  }
}

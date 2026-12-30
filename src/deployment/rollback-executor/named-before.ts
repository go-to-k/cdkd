import {
  namesCopy,
  opNamedIds,
  sharedIds,
  tombstonesOf,
  withoutReusedCopies,
  withoutSharedCopies,
} from '../../state/reused-copy-ids.js';
import type { RestoredMoves, RollbackJournalSegment } from '../../types/rollback-journal.js';

type Moves = ReadonlyMap<string, ReadonlyMap<string, string>>;

interface Named {
  /** The names of the segments loaded before the current one, and the current one's. */
  before: Set<string>;
  current: Set<string>;
  /** By copy id: the links to it this run holds, as `logicalId \0 from`, and whether it made them. */
  incoming: Map<string, { source: string; logicalId: string; inRun: boolean }[]>;
  /** Copy ids two sources claimed: no link to one vouches (#9445). */
  shared: Set<string>;
  /** Record ids an op of this run met that no evidence explains. */
  unexplained: Set<string>;
  distrusted?: boolean;
}

/** By run. */
const NAMED = new WeakMap<Moves, Named>();

function namedOf(moves: Moves): Named {
  let named = NAMED.get(moves);
  if (named === undefined) {
    named = {
      before: new Set(),
      current: new Set(),
      incoming: new Map(),
      shared: new Set(),
      unexplained: new Set(),
    };
    NAMED.set(moves, named);
  }
  return named;
}

/**
 * Segments load newest first. Returns the segment's saved evidence without the links a newer
 * segment's op voids by naming their copy, or a newer re-create under the same id (#9445), and
 * makes its own names bind the older ones.
 */
export function loadSegmentNames(
  moves: Moves,
  segment: Pick<RollbackJournalSegment, 'operations' | 'failedOperations' | 'recreatedCopies'>
): RestoredMoves | undefined {
  const named = namedOf(moves);
  // The journal's tombstones bind every segment, whichever one the replay loads first (#9741).
  for (const [id, owner] of Object.entries(tombstonesOf(segment) ?? {})) {
    named.before.add(`${owner}\0${id}`);
    if (owner === '') named.shared.add(id);
  }
  for (const id of named.current) named.before.add(id);
  named.current = opNamedIds(segment);
  const unvoided = withoutReusedCopies(segment.recreatedCopies, named.before);
  // A copy two of this segment's links name vouches for no older link either.
  for (const id of sharedIds([unvoided])) {
    named.current.add(`\0${id}`);
    named.shared.add(id);
  }
  const links = withoutSharedCopies(unvoided);
  if (links === undefined) return links;
  const out: RestoredMoves = {};
  for (const [logicalId, pairs] of Object.entries(links)) {
    const kept = Object.entries(pairs).filter(([from, to]) =>
      claim(named, logicalId, from, to, false)
    );
    if (kept.length > 0) out[logicalId] = Object.fromEntries(kept);
  }
  return out;
}

/**
 * Another source for a copy id a link already names: the id holds another copy, so neither link
 * vouches, unless both are this run's own for one logical id (a revert landing on the copy its
 * re-create made).
 */
function claim(named: Named, logicalId: string, from: string, to: string, inRun: boolean): boolean {
  // A copy re-created under its own id is no other source.
  if (from === to) return true;
  const source = `${logicalId}\0${from}`;
  const held = named.incoming.get(to) ?? [];
  if (held.some((h) => h.source === source)) return true;
  if (named.shared.has(to)) return false;
  if (held.some((h) => !(h.inRun && inRun && h.logicalId === logicalId))) {
    named.shared.add(to);
    return false;
  }
  named.incoming.set(to, [...held, { source, logicalId, inRun }]);
  return true;
}

/**
 * Whether a re-create of this run may vouch for `to`: no segment newer than the one replaying
 * voids it, and no newer link already names another copy under it. Records the link if so.
 */
export function claimRecreatedCopy(
  moves: Moves,
  logicalId: string,
  from: string,
  to: string
): boolean {
  const named = namedOf(moves);
  return !namesCopy(named.before, logicalId, to) && claim(named, logicalId, from, to, true);
}

/** After a journal write that threw (its outcome unknown), no carried link vouches (#9741). */
export function distrustCarried(moves: Moves): void {
  namedOf(moves).distrusted = true;
}

export function carriedDistrusted(moves: Moves): boolean {
  return NAMED.get(moves)?.distrusted === true;
}

/** Whether two sources of this run claimed `copyId`. */
export function sharedCopy(moves: Moves, copyId: string): boolean {
  return NAMED.get(moves)?.shared.has(copyId) === true;
}

/**
 * An op skipped because the record holds an id no evidence explains (a lost evidence write, a
 * reused id): no older link to that id vouches, in this run and, through the pop or drop that
 * removes the segment, on disk (#9445).
 */
export function noteUnexplained(moves: Moves, physicalId: string): void {
  const named = namedOf(moves);
  named.current.add(`\0${physicalId}`);
  named.shared.add(physicalId);
  named.unexplained.add(physicalId);
}

/** The ids no link of this run vouches for: unexplained, or claimed by two sources. */
export function unexplainedIds(moves: Moves | undefined): string[] {
  const named = moves === undefined ? undefined : NAMED.get(moves);
  return named === undefined ? [] : [...new Set([...named.unexplained, ...named.shared])];
}

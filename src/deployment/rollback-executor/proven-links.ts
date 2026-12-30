import { safeMoveKey, type ProvenCopies, type ProvenLink } from '../../types/rollback-journal.js';
import type { LinksFrom } from './proven-copies.js';

type RevisionMoves = Map<string, ReadonlyMap<string, string>>;

type ProvenMap = Map<string, Map<string, ProvenLink>>;

/** This run's links, minted with the record's token; and those an earlier run saved. */
const PROVEN_OWNED = new WeakMap<ReadonlyMap<string, ReadonlyMap<string, string>>, ProvenMap>();
const PROVEN_CARRIED = new WeakMap<ReadonlyMap<string, ReadonlyMap<string, string>>, ProvenMap>();

function provenOf(
  table: WeakMap<ReadonlyMap<string, ReadonlyMap<string, string>>, ProvenMap>,
  moves: ReadonlyMap<string, ReadonlyMap<string, string>>
): ProvenMap {
  let map = table.get(moves);
  if (map === undefined) {
    map = new Map();
    table.set(moves, map);
  }
  return map;
}

/**
 * Load a segment's `provenCopies`. Its `recreatedCopies`, written by a cdkd before #9741, carry no
 * token and prove nothing: an op they would move skips with a warning.
 */
export function addProvenCopies(moves: RevisionMoves, proven: ProvenCopies | undefined): void {
  const carried = provenOf(PROVEN_CARRIED, moves);
  for (const [logicalId, links] of Object.entries(proven ?? {})) {
    if (!safeMoveKey(logicalId)) continue;
    const into = carried.get(logicalId) ?? new Map<string, ProvenLink>();
    for (const [from, link] of Object.entries(links)) {
      if (safeMoveKey(from)) into.set(from, { ...link });
    }
    carried.set(logicalId, into);
  }
}

/** An older cdkd's `recreatedCopies`: named in a warning, never trusted. */
const LEGACY = new WeakMap<ReadonlyMap<string, ReadonlyMap<string, string>>, RevisionMoves>();

export function provenOfLegacy(
  moves: ReadonlyMap<string, ReadonlyMap<string, string>>
): RevisionMoves {
  let legacy = LEGACY.get(moves);
  if (legacy === undefined) {
    legacy = new Map();
    LEGACY.set(moves, legacy);
  }
  return legacy;
}

export function legacyLinksFromOf(
  moves: ReadonlyMap<string, ReadonlyMap<string, string>>,
  logicalId: string
): LinksFrom {
  const pairs = LEGACY.get(moves)?.get(logicalId);
  return (fromId) => {
    const to = pairs?.get(fromId);
    return to === undefined ? [] : [{ to, token: '' }];
  };
}

export function linksFromOf(
  moves: ReadonlyMap<string, ReadonlyMap<string, string>>,
  logicalId: string
): LinksFrom {
  const owned = PROVEN_OWNED.get(moves)?.get(logicalId);
  const carried = PROVEN_CARRIED.get(moves)?.get(logicalId);
  return (fromId) =>
    [owned?.get(fromId), carried?.get(fromId)].filter(
      (link): link is ProvenLink => link !== undefined
    );
}

export function ownedProvenOf(moves: ReadonlyMap<string, ReadonlyMap<string, string>>): ProvenMap {
  return provenOf(PROVEN_OWNED, moves);
}

/** The journal's parser refuses an unsafe key or an empty target. */
export function savableProven(proven: ProvenMap): ProvenCopies {
  const out: ProvenCopies = {};
  for (const [logicalId, links] of proven) {
    if (!safeMoveKey(logicalId)) continue;
    const kept = [...links].filter(([from, link]) => safeMoveKey(from) && link.to !== '');
    if (kept.length > 0) out[logicalId] = Object.fromEntries(kept);
  }
  return out;
}

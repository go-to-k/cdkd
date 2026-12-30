import type { RestoredMoves, RollbackJournalSegment } from '../types/rollback-journal.js';

type JournalOp = RollbackJournalSegment['operations'][number];

/**
 * Re-create evidence names a copy by physical id, and ids recur (fixed names, same-id
 * replacements). A copy an op of a segment newer than the re-creating one puts under that id, or
 * that another logical id's op names, may be that deploy's own resource, so the evidence for it is
 * void (#9445). An in-place op of the same logical id on that id, or its delete, acts on the copy
 * itself and voids nothing. Each name is `owner \0 id`: an empty owner voids every link to `id`.
 */
export function opNamedIds(
  segment: Pick<RollbackJournalSegment, 'operations' | 'failedOperations' | 'recreatedCopies'>
): Set<string> {
  const names = new Set<string>();
  const add = (owner: string, id: unknown): void => {
    if (typeof id === 'string' && id !== '') names.add(`${owner}\0${id}`);
  };
  for (const op of segment.operations) {
    add(op.logicalId, op.previousState?.physicalId);
    add(op.changeType === 'DELETE' || onSameCopy(op) ? op.logicalId : '', op.physicalId);
  }
  // What a failed op left under its id is not known: only its delete stays on the copy, and an
  // old id this segment's rollback re-created elsewhere (its link from that id) left the chain.
  for (const op of segment.failedOperations ?? []) {
    const owner = op.changeType === 'DELETE' ? op.logicalId : '';
    const restored = (id: unknown): boolean =>
      typeof id === 'string' && Object.hasOwn(segment.recreatedCopies?.[op.logicalId] ?? {}, id);
    for (const id of [op.previousState?.physicalId, op.physicalId]) {
      add(restored(id) ? op.logicalId : owner, id);
    }
  }
  return names;
}

function onSameCopy(op: JournalOp): boolean {
  return (
    op.changeType === 'UPDATE' &&
    op.wasReplaced === false &&
    op.oldDeletedBeforeCreate !== true &&
    op.previousState?.physicalId === op.physicalId &&
    op.previousState?.resourceType === op.resourceType
  );
}

/** Whether `named` voids the link of `logicalId` to `copyId`. */
export function namesCopy(named: ReadonlySet<string>, logicalId: string, copyId: string): boolean {
  const tail = `\0${copyId}`;
  if (named.has(tail)) return true;
  for (const name of named) {
    if (name.endsWith(tail) && name !== `${logicalId}${tail}`) return true;
  }
  return false;
}

/** The links whose re-created copy `named` does not void. */
export function withoutReusedCopies(
  recreated: RestoredMoves | undefined,
  named: ReadonlySet<string>
): RestoredMoves | undefined {
  if (recreated === undefined || named.size === 0) return recreated;
  const out: RestoredMoves = {};
  for (const [logicalId, pairs] of Object.entries(recreated)) {
    const kept = Object.entries(pairs).filter(([, to]) => !namesCopy(named, logicalId, to));
    if (kept.length > 0) out[logicalId] = Object.fromEntries(kept);
  }
  return out;
}

/**
 * The journal's grow-only tombstones (#9741): copy id -> the logical id whose own links to it stay
 * (`''`: none). A void is added in the PUT that removes the op justifying it and never removed
 * while the journal exists, so a write whose outcome is unknown can drop evidence but never bring
 * a voided link back.
 */
export type Tombstones = Record<string, string>;

/** Adds `names` (`owner \0 id`): two owners for one id void every logical id's link to it. */
export function addTombstones(tombstones: Tombstones, names: Iterable<string>): boolean {
  let added = false;
  for (const name of names) {
    const cut = name.indexOf('\0');
    const [owner, id] = [name.slice(0, cut), name.slice(cut + 1)];
    if (id === '' || id === '__proto__') continue;
    const was = Object.hasOwn(tombstones, id) ? tombstones[id] : undefined;
    const next = was === undefined || was === owner ? owner : '';
    if (was !== next) {
      tombstones[id] = next;
      added = true;
    }
  }
  return added;
}

export function tombstoneNames(tombstones: Tombstones | undefined): Set<string> {
  return new Set(Object.entries(tombstones ?? {}).map(([id, owner]) => `${owner}\0${id}`));
}

const TOMBSTONES = Symbol('tombstones');
type Marked = { [TOMBSTONES]?: Tombstones };

/**
 * Strips every segment's links a tombstone voids and marks the segments with the set, so a replay
 * that loads any of them seeds it whatever it reads first. The mark is not serialized.
 */
export function applyTombstones(
  segments: readonly RollbackJournalSegment[],
  tombstones: Tombstones | undefined
): void {
  if (tombstones === undefined || Object.keys(tombstones).length === 0) return;
  const named = tombstoneNames(tombstones);
  for (const segment of segments) {
    const links = withoutReusedCopies(segment.recreatedCopies, named);
    if (links === undefined || Object.keys(links).length === 0) delete segment.recreatedCopies;
    else segment.recreatedCopies = links;
    (segment as Marked)[TOMBSTONES] = tombstones;
  }
}

/** The tombstones the segment's journal held when it was loaded. */
export function tombstonesOf(segment: object): Tombstones | undefined {
  return (segment as Marked)[TOMBSTONES];
}

/** The copy ids two sources link to, across `sets`. */
export function sharedIds(sets: readonly (RestoredMoves | undefined)[]): string[] {
  const sources = new Map<string, Set<string>>();
  for (const recreated of sets) {
    for (const [logicalId, pairs] of Object.entries(recreated ?? {})) {
      for (const [from, to] of Object.entries(pairs)) {
        sources.set(to, (sources.get(to) ?? new Set()).add(`${logicalId}\0${from}`));
      }
    }
  }
  return [...sources].filter(([, from]) => from.size > 1).map(([to]) => to);
}

export function withoutSharedCopies(
  recreated: RestoredMoves | undefined
): RestoredMoves | undefined {
  if (recreated === undefined) return recreated;
  const sources = new Map<string, Set<string>>();
  for (const [logicalId, pairs] of Object.entries(recreated)) {
    for (const [from, to] of Object.entries(pairs)) {
      sources.set(to, (sources.get(to) ?? new Set()).add(`${logicalId}\0${from}`));
    }
  }
  const out: RestoredMoves = {};
  for (const [logicalId, pairs] of Object.entries(recreated)) {
    const kept = Object.entries(pairs).filter(([, to]) => sources.get(to)!.size === 1);
    if (kept.length > 0) out[logicalId] = Object.fromEntries(kept);
  }
  return out;
}

interface SegmentEvidence {
  key: string;
  /** The segment's ops (as JSON) and links before the write. */
  ops: string[];
  failed: string[];
  recreatedCopies: RestoredMoves | undefined;
  /** Names the write's caller adds as voided. */
  extra: Set<string>;
}

const segmentKeyOf = (segment: Pick<RollbackJournalSegment, 'timestamp' | 'runId'>): string =>
  `${segment.timestamp}:${segment.runId ?? ''}`;

function mergedLinks(...sources: (RestoredMoves | undefined)[]): RestoredMoves {
  const out: RestoredMoves = {};
  for (const source of sources) {
    for (const [logicalId, pairs] of Object.entries(source ?? {})) {
      out[logicalId] = { ...out[logicalId], ...pairs };
    }
  }
  return out;
}

function linkKeys(recreated: RestoredMoves | undefined): string[] {
  return Object.values(recreated ?? {}).flatMap((pairs) =>
    Object.entries(pairs).map(([from, to]) => JSON.stringify([from, to]))
  );
}

/** Taken before a journal write; `voidReusedEvidence` reads it after the write's changes. */
export function evidenceBefore(
  segments: readonly RollbackJournalSegment[]
): readonly SegmentEvidence[] {
  return segments.map((segment) => ({
    key: segmentKeyOf(segment),
    ops: segment.operations.map((op) => JSON.stringify(op)),
    failed: (segment.failedOperations ?? []).map((op) => JSON.stringify(op)),
    recreatedCopies: segment.recreatedCopies,
    extra: new Set(),
  }));
}

/** `ids` as names that void every logical id's link to them. */
export function unexplainedNames(ids: Iterable<string> | undefined): Set<string> {
  return new Set([...(ids ?? [])].map((id) => `\0${id}`));
}

/** The write voids every link to `ids`, in every segment. */
export function voidsOnRemoval(
  before: readonly SegmentEvidence[],
  indexes: readonly number[],
  ids: Iterable<string>
): void {
  for (const id of ids) {
    for (const i of indexes) before[i]?.extra.add(`\0${id}`);
  }
}

/**
 * Whatever the write did (pop, drop, strip, reduce, rewrite), the names it voids (#9445, #9741):
 * those of every op it removed, but its own segment's re-created copies; the ids its caller found
 * unexplained; and a copy id two sources link to, before or after the write.
 */
export function voidReusedEvidence(
  before: readonly SegmentEvidence[],
  after: readonly RollbackJournalSegment[]
): string[] {
  const matched: (RollbackJournalSegment | undefined)[] = [];
  let p = 0;
  for (const entry of before) {
    const segment = after[p];
    if (segment !== undefined && segmentKeyOf(segment) === entry.key) {
      matched.push(segment);
      p++;
    } else matched.push(undefined);
  }
  // The write's own re-created copies (carried down in this write) are the run's: a removed op
  // naming one is the op that copy reverses, left to the load.
  const had = new Set(before.flatMap((entry) => linkKeys(entry.recreatedCopies)));
  const added = new Set(
    after.flatMap((segment) =>
      Object.values(segment.recreatedCopies ?? {}).flatMap((pairs) =>
        Object.entries(pairs).flatMap(([from, to]) =>
          had.has(JSON.stringify([from, to])) ? [] : [to]
        )
      )
    )
  );
  const names = new Set<string>();
  before.forEach((entry, j) => {
    const now = matched[j];
    const kept = new Set((now?.operations ?? []).map((op) => JSON.stringify(op)));
    const keptFailed = new Set((now?.failedOperations ?? []).map((op) => JSON.stringify(op)));
    const links = mergedLinks(entry.recreatedCopies, now?.recreatedCopies);
    const removed = {
      operations: entry.ops.filter((op) => !kept.has(op)).map((op) => JSON.parse(op)),
      failedOperations: entry.failed
        .filter((op) => !keptFailed.has(op))
        .map((op) => JSON.parse(op)),
      recreatedCopies: links,
    };
    const own = new Set([
      ...added,
      ...Object.values(links).flatMap((pairs) => Object.values(pairs)),
    ]);
    for (const name of opNamedIds(removed)) {
      if (!own.has(name.slice(name.indexOf('\0') + 1))) names.add(name);
    }
    for (const name of entry.extra) names.add(name);
  });
  const shared = sharedIds([
    ...before.map((entry) => entry.recreatedCopies),
    ...after.map((segment) => segment.recreatedCopies),
  ]);
  for (const name of unexplainedNames(shared)) names.add(name);
  // Only an id some link names needs a tombstone: one that voids nothing would turn the journal
  // into version 2 for no reason.
  const linked = new Set(
    [
      ...before.map((entry) => entry.recreatedCopies),
      ...after.map((s) => s.recreatedCopies),
    ].flatMap((links) => Object.values(links ?? {}).flatMap((pairs) => Object.values(pairs)))
  );
  return [...names].filter((name) => linked.has(name.slice(name.indexOf('\0') + 1)));
}

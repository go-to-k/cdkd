import type { ResourceState, StackState } from '../../types/state.js';
import {
  safeMoveKey,
  type HeldCopies,
  sameHeldCopies,
  type RollbackJournalSegment,
} from '../../types/rollback-journal.js';
import { type CompletedOperation, type FailedOperation } from './types.js';
import { TAKEN_AWAY_MOVED_ATTRS } from '../../analyzer/diff-calculator/moved-attr-lifetime.js';
import { CREATE_ONLY_PATHS_SNAPSHOT } from '../../provisioning/create-only-snapshot.generated.js';
import {
  createOnlyChangeRequiresReplacement,
  withSpecReplacementPaths,
} from '../../provisioning/create-only-properties.js';
import { deepEqual, isReplacementOp, type ReplayMoves } from './plan/classify.js';
import {
  mentionsMask,
  mentionsMaskedIdSegment,
  recordedSecrecyOf,
  type RecordedSecrecySource,
} from '../secret-redaction/recorded-secrecy.js';
import { importableOutputKeys } from '../../types/state.js';
import { asIsMessage, displaySafe, safeMsg } from '../../utils/display-safe.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { regeneratedSecretsSoFar } from './regenerated-scope.js';

const ROLLBACK_MOVED_ATTRS: Readonly<Record<string, ReadonlySet<string>>> = TAKEN_AWAY_MOVED_ATTRS;

const BARE_NUMBER = /^[0-9]+$/;

export type RevisionMoves = Map<string, ReadonlyMap<string, string>>;

function revisionValues(
  resourceType: string,
  record: RecordedSecrecySource | undefined
): Map<string, string> {
  const out = new Map<string, string>();
  if (!Object.hasOwn(ROLLBACK_MOVED_ATTRS, resourceType)) return out;
  const attributes = record?.attributes;
  if (attributes === null || typeof attributes !== 'object') return out;
  for (const attr of ROLLBACK_MOVED_ATTRS[resourceType]!) {
    const value = Object.hasOwn(attributes, attr)
      ? (attributes as Record<string, unknown>)[attr]
      : undefined;
    // A masked or unresolved value is no token: it would rewrite every masked leaf of a reader.
    if (
      typeof value === 'string' &&
      value !== '' &&
      !BARE_NUMBER.test(value) &&
      recordedSecrecyOf(record, { field: 'attributes', key: attr }) === 'clear'
    ) {
      out.set(attr, value);
    }
  }
  return out;
}

/** Attributes AWS returns as one `|`-joined list, with the one naming each entry in its order. */
const JOINED_LIST_NAMES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'AWS::ServiceCatalog::CloudFormationProduct': {
    ProvisioningArtifactIds: 'ProvisioningArtifactNames',
  },
};

/** The moves of the single entries, for a reader that took one with `Fn::Select`. */
function entryMoves(
  resourceType: string,
  attr: string,
  from: RecordedSecrecySource | undefined,
  to: RecordedSecrecySource | undefined
): Array<readonly [string, string]> {
  if (!Object.hasOwn(JOINED_LIST_NAMES, resourceType)) return [];
  const names = JOINED_LIST_NAMES[resourceType]![attr];
  if (names === undefined) return [];
  const entries = (record: RecordedSecrecySource | undefined): Map<string, string> => {
    const bag = record?.attributes as Record<string, unknown> | undefined;
    const [ids, labels] = [bag?.[attr], bag?.[names]].map((v) =>
      typeof v === 'string' ? v.split('|') : []
    );
    const paired = new Map(labels!.map((label, i) => [label, ids![i]!] as const));
    return labels!.length === ids!.length && paired.size === ids!.length ? paired : new Map();
  };
  const [before, after] = [entries(from), entries(to)];
  const kept = new Set(after.values());
  const known = new Set(before.values());
  const gone = [...before].filter(([, id]) => !kept.has(id));
  const fresh = [...after].filter(([, id]) => !known.has(id));
  return gone.flatMap(([name, id]) => {
    const next = after.get(name) ?? (gone.length === 1 && fresh.length === 1 ? fresh[0]![1] : '');
    return next === '' ? [] : [[id, next] as const];
  });
}

function oldRevisionValues(op: CompletedOperation): string[] {
  if (op.changeType !== 'UPDATE' || op.previousState === undefined) return [];
  return [...revisionValues(op.resourceType, op.previousState).values()];
}

export function revertMayMoveRevision(op: CompletedOperation): boolean {
  return oldRevisionValues(op).length > 0;
}

const ALNUM = /[A-Za-z0-9]/;
const JOINER = /[.\-_]/;

function occurrences(text: string, value: string): number[] {
  const out: number[] = [];
  for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + 1)) {
    const b1 = at > 0 ? text[at - 1]! : '';
    const b2 = at > 1 ? text[at - 2]! : '';
    const end = at + value.length;
    const a1 = text[end] ?? '';
    const a2 = text[end + 1] ?? '';
    const continuesBefore = ALNUM.test(b1) || (JOINER.test(b1) && ALNUM.test(b2));
    const continuesAfter = ALNUM.test(a1) || (JOINER.test(a1) && ALNUM.test(a2));
    if (!continuesBefore && !continuesAfter) out.push(at);
  }
  return out;
}

function holdsValue(value: unknown, values: readonly string[]): boolean {
  if (typeof value === 'string') return values.some((v) => occurrences(value, v).length > 0);
  if (Array.isArray(value)) return value.some((item) => holdsValue(item, values));
  if (value !== null && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some((item) => holdsValue(item, values));
  }
  return false;
}

/**
 * One pass, leftmost-longest: pairwise replace would rewrite a name inside an ARN before the ARN's
 * own pair matched.
 */
function substituteString(text: string, moves: ReadonlyMap<string, string>): string {
  const hits: { at: number; end: number; to: string }[] = [];
  for (const from of moves.keys()) {
    const at = occurrences(text, from);
    if (at.length === 0) continue;
    const to = finalTarget(from, moves);
    for (const index of at) hits.push({ at: index, end: index + from.length, to });
  }
  if (hits.length === 0) return text;
  hits.sort((a, b) => a.at - b.at || b.end - a.end);
  let out = '';
  let cursor = 0;
  for (const hit of hits) {
    if (hit.at < cursor) continue;
    out += text.slice(cursor, hit.at) + hit.to;
    cursor = hit.end;
  }
  return out + text.slice(cursor);
}

function finalTarget(from: string, moves: ReadonlyMap<string, string>): string {
  let value = from;
  for (const [f, t] of moves) if (value === f) value = t;
  return value;
}

export function substituteRevisions<T>(value: T, moves: ReadonlyMap<string, string>): T {
  if (moves.size === 0) return value;
  if (typeof value === 'string') return substituteString(value, moves) as T;
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((item: unknown) => {
      const next = substituteRevisions(item, moves);
      if (next !== item) changed = true;
      return next;
    });
    return (changed ? out : value) as T;
  }
  if (value !== null && typeof value === 'object') {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const next = substituteRevisions(item, moves);
      if (next !== item) changed = true;
      out[key] = next;
    }
    return (changed ? out : value) as T;
  }
  return value;
}

function dependsOn(record: { dependencies?: unknown } | undefined, logicalId: string): boolean {
  return Array.isArray(record?.dependencies) && record.dependencies.includes(logicalId);
}

export function forwardRevisionValues(
  op: CompletedOperation,
  stateResources: Record<string, ResourceState>
): Map<string, string> {
  const record = Object.hasOwn(stateResources, op.logicalId)
    ? stateResources[op.logicalId]
    : undefined;
  return revisionValues(op.resourceType, record);
}

export function noteRevisionMove(
  moves: RevisionMoves,
  op: CompletedOperation,
  stateResources: Record<string, ResourceState>,
  forward?: ReadonlyMap<string, string>
): void {
  if (op.changeType !== 'UPDATE' || op.previousState === undefined) return;
  const before = revisionValues(op.resourceType, op.previousState);
  if (before.size === 0) return;
  const after = forwardRevisionValues(op, stateResources);
  const pairs = new Map<string, string>();
  for (const [attr, from] of before) {
    const to = after.get(attr);
    if (to === undefined || to === from) continue;
    pairs.set(from, to);
    const fwd = forward?.get(attr);
    if (fwd !== undefined && fwd !== from && fwd !== to) pairs.set(fwd, to);
    const now = stateResources[op.logicalId];
    for (const [old, next] of entryMoves(op.resourceType, attr, op.previousState, now)) {
      pairs.set(old, next);
    }
  }
  if (pairs.size > 0) moves.set(op.logicalId, pairs);
}

const DISTINCTIVE = /[0-9:/._-]/;
function movableToken(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 6 &&
    DISTINCTIVE.test(value) &&
    !BARE_NUMBER.test(value) &&
    !mentionsMask(value) &&
    !mentionsMaskedIdSegment(value)
  );
}

export function namesMovableToken(text: string, value: string): boolean {
  return movableToken(value) && occurrences(text, value).length > 0;
}

export type ReversalMove = 'none' | 'moved' | 'unmatchable';

export function noteReversalMove(
  moves: RevisionMoves,
  op: CompletedOperation,
  stateResources: Record<string, ResourceState>,
  forward: ResourceState | undefined
): ReversalMove {
  if (!isReplacementOp(op) || op.previousState === undefined) return 'none';
  const after = Object.hasOwn(stateResources, op.logicalId)
    ? stateResources[op.logicalId]
    : undefined;
  const oldId = op.previousState.physicalId;
  if (after === undefined || typeof after.physicalId !== 'string') return 'none';
  // Same id as the failed deploy's copy: the reversal has not settled yet (e.g. a rename queued
  // for cleanup).
  if (forward !== undefined && after.physicalId === forward.physicalId) return 'none';
  if (
    after.physicalId === oldId &&
    (forward === undefined || forward.physicalId === after.physicalId)
  ) {
    return 'none';
  }
  const pairs = new Map<string, string>();
  let unmatchable = false;
  const add = (from: unknown, to: unknown): void => {
    if (from === undefined || from === to) return;
    if (!movableToken(from) || !movableToken(to)) {
      unmatchable = true;
      return;
    }
    pairs.set(from, to);
  };
  add(oldId, after.physicalId);
  if (forward !== undefined && forward.physicalId !== after.physicalId) {
    add(forward.physicalId, after.physicalId);
  }
  const attrsOf = (r: RecordedSecrecySource | undefined): Record<string, unknown> =>
    r?.attributes !== null && typeof r?.attributes === 'object'
      ? (r.attributes as Record<string, unknown>)
      : {};
  const nowAttrs = attrsOf(after);
  for (const source of [op.previousState, forward]) {
    for (const [key, value] of Object.entries(attrsOf(source))) {
      if (typeof value !== 'string' || !value.startsWith('arn:')) continue;
      const now = nowAttrs[key];
      if (value === now) continue;
      if (
        typeof now !== 'string' ||
        recordedSecrecyOf(source, { field: 'attributes', key }) !== 'clear' ||
        recordedSecrecyOf(after, { field: 'attributes', key }) !== 'clear'
      ) {
        unmatchable = true;
        continue;
      }
      add(value, now);
    }
  }
  if (pairs.size > 0) {
    const merged = new Map(moves.get(op.logicalId) ?? []);
    for (const [from, to] of pairs) merged.set(from, to);
    moves.set(op.logicalId, merged);
  }
  return unmatchable ? 'unmatchable' : pairs.size > 0 ? 'moved' : 'none';
}

export interface ReaderRepoint {
  logicalId: string;
  record: ResourceState;
}

export function readersToRepoint(
  stateResources: Record<string, ResourceState>,
  upstreams: ReadonlySet<string>,
  moves: RevisionMoves,
  pending: ReadonlySet<string>,
  orphanLogicalIds: ReadonlySet<string>,
  leftForRerun: ReadonlySet<string> = new Set()
): { repoint: ReaderRepoint[]; ambiguous: string[]; nested: string[] } {
  const out = { repoint: [] as ReaderRepoint[], ambiguous: [] as string[], nested: [] as string[] };
  const reversals = [...upstreams]
    .map((id) => [id, [...(moves.get(id)?.keys() ?? [])]] as const)
    .filter(([, olds]) => olds.length > 0);
  if (reversals.length === 0) return out;
  for (const [logicalId, record] of Object.entries(stateResources)) {
    if (pending.has(logicalId) || leftForRerun.has(logicalId) || orphanLogicalIds.has(logicalId)) {
      continue;
    }
    if (record === null || typeof record !== 'object') continue;
    const props: unknown = record.properties;
    const held = reversals.filter(
      ([, olds]) => holdsValue(props, olds) || holdsValue(record.observedProperties, olds)
    );
    if (held.length === 0) continue;
    if (
      props === null ||
      typeof props !== 'object' ||
      Array.isArray(props) ||
      held.some(([upstream]) => !dependsOn(record, upstream))
    ) {
      out.ambiguous.push(logicalId);
      continue;
    }
    if ((record.dependencies as unknown[]).some((dep) => pending.has(dep as string))) continue;
    if (record.resourceType === 'AWS::CloudFormation::Stack') {
      out.nested.push(logicalId);
      continue;
    }
    const pairs = movesFor(record, moves);
    const properties = keepCreateOnly(record.resourceType, record.properties, pairs);
    if (properties === record.properties) continue;
    const observed = keepCreateOnly(record.resourceType, record.observedProperties, pairs);
    out.repoint.push({
      logicalId,
      record: {
        ...record,
        properties,
        ...(observed !== undefined && { observedProperties: observed }),
      },
    });
  }
  out.repoint.sort((a, b) => a.logicalId.localeCompare(b.logicalId));
  out.ambiguous.sort();
  out.nested.sort();
  return out;
}

export function revisionMovesOfReRecords(
  before: Record<string, ResourceState>,
  reRecorded: ReadonlyMap<string, { attributes: Record<string, unknown> | undefined }>
): RevisionMoves {
  const moves: RevisionMoves = new Map();
  for (const [logicalId, identity] of reRecorded) {
    const record = Object.hasOwn(before, logicalId) ? before[logicalId] : undefined;
    if (record === undefined) continue;
    const from = revisionValues(record.resourceType, record);
    const to = revisionValues(record.resourceType, {
      attributes: identity.attributes,
      noEchoAttributeNames: record.noEchoAttributeNames,
    });
    const pairs = new Map<string, string>();
    for (const [attr, old] of from) {
      const next = to.get(attr);
      if (next === undefined || next === old) continue;
      pairs.set(old, next);
      for (const [entry, moved] of entryMoves(record.resourceType, attr, record, identity)) {
        pairs.set(entry, moved);
      }
    }
    if (pairs.size > 0) moves.set(logicalId, pairs);
  }
  return moves;
}

function movesFor(
  record: { dependencies?: unknown } | undefined,
  moves: RevisionMoves
): Map<string, string> {
  const out = new Map<string, string>();
  if (!Array.isArray(record?.dependencies)) return out;
  for (const id of record.dependencies) {
    if (typeof id !== 'string') continue;
    for (const [from, to] of moves.get(id) ?? []) out.set(from, to);
  }
  return out;
}

/**
 * By logical id, the copies a re-create of this run made from an op's id. In memory only, beside
 * the re-point moves: a held or refused reversal moves its readers, never ownership (#9435).
 */
const OWNED = new WeakMap<ReadonlyMap<string, ReadonlyMap<string, string>>, RevisionMoves>();

const KNOWN = new WeakMap<ReadonlyMap<string, ReadonlyMap<string, string>>, Set<string>>();

function runSet(
  table: WeakMap<ReadonlyMap<string, ReadonlyMap<string, string>>, Set<string>>,
  moves: ReadonlyMap<string, ReadonlyMap<string, string>>
): Set<string> {
  let set = table.get(moves);
  if (set === undefined) {
    set = new Set();
    table.set(moves, set);
  }
  return set;
}

/** A live copy this run let go or kept outside the record: no re-create made it (#9435). */
export function noteKnownCopy(
  moves: ReadonlyMap<string, ReadonlyMap<string, string>> | undefined,
  physicalId: unknown
): void {
  if (moves !== undefined && typeof physicalId === 'string' && physicalId !== '') {
    runSet(KNOWN, moves).add(physicalId);
  }
}

export function ownedMovesOf(
  moves: ReadonlyMap<string, ReadonlyMap<string, string>>
): RevisionMoves {
  let owned = OWNED.get(moves);
  if (owned === undefined) {
    owned = new Map();
    OWNED.set(moves, owned);
  }
  return owned;
}

/**
 * Call with a re-create's own result, when it succeeds. An id the run already knew (the copy it
 * replaces, a move target, another record's or a listed copy) is no copy this create made: a
 * name-idempotent create can return one.
 */
export function noteRecreatedCopy(
  moves: RevisionMoves,
  stateResources: Record<string, ResourceState>,
  recreated: { logicalId: string; fromId: unknown; createdId: unknown; replacedId: unknown },
  listedIds: Iterable<string>
): void {
  const { logicalId, fromId, createdId, replacedId } = recreated;
  if (typeof fromId !== 'string' || typeof createdId !== 'string') return;
  if (createdId === replacedId) return;
  if ([...moves.values()].some((pairs) => [...pairs.values()].includes(createdId))) return;
  if ([...listedIds].includes(createdId) || runSet(KNOWN, moves).has(createdId)) return;
  const recorded = Object.entries(stateResources).some(
    ([id, other]) => id !== logicalId && other?.physicalId === createdId
  );
  if (recorded) return;
  const owned = ownedMovesOf(moves);
  owned.set(logicalId, new Map([...(owned.get(logicalId) ?? []), [fromId, createdId]]));
}

/** Re-create evidence an earlier run of the rollback saved in the journal: read, never noted. */
const CARRIED = new WeakMap<ReadonlyMap<string, ReadonlyMap<string, string>>, RevisionMoves>();

const FLUSHED = new WeakMap<ReadonlyMap<string, ReadonlyMap<string, string>>, string>();

function carriedMovesOf(moves: ReadonlyMap<string, ReadonlyMap<string, string>>): RevisionMoves {
  let carried = CARRIED.get(moves);
  if (carried === undefined) {
    carried = new Map();
    CARRIED.set(moves, carried);
  }
  return carried;
}

/** Load a segment's `recreatedCopies`: copies a reversal that ran made, by logical id. */
export function addRecreatedCopies(
  moves: RevisionMoves,
  recreated: Record<string, Record<string, string>> | undefined
): void {
  addRestoredMoves(carriedMovesOf(moves), recreated);
}

/** By logical id, the copies a newer segment's op left in the record: no op takes one as its own. */
const HELD = new WeakMap<
  ReadonlyMap<string, ReadonlyMap<string, string>>,
  Map<string, Set<string>>
>();
/** What this run's replay of the current segment left, for the caller to carry onto the older one. */
const LEFT = new WeakMap<ReadonlyMap<string, ReadonlyMap<string, string>>, HeldCopies>();

function heldOf(moves: ReadonlyMap<string, ReadonlyMap<string, string>>): Map<string, Set<string>> {
  let held = HELD.get(moves);
  if (held === undefined) {
    held = new Map();
    HELD.set(moves, held);
  }
  return held;
}

function addHeld(
  moves: ReadonlyMap<string, ReadonlyMap<string, string>>,
  copies: HeldCopies
): void {
  const held = heldOf(moves);
  for (const [logicalId, ids] of Object.entries(copies)) {
    held.set(logicalId, new Set([...(held.get(logicalId) ?? []), ...ids]));
  }
}

type LoadedSegment = Pick<
  RollbackJournalSegment,
  | 'timestamp'
  | 'operations'
  | 'failedOperations'
  | 'restoredMoves'
  | 'recreatedCopies'
  | 'heldCopies'
  | 'leftCopies'
  | 'runId'
>;

/**
 * By logical id, the copies CREATE and replacement ops left in the record. An op `notUndone` says
 * its replay did not undo (held, kept, failed, skipped) left whatever copy the record holds, its
 * re-created new copy too; any other leaves its new copy where the record still holds it under a
 * changed id. A same-id replacement undone put the old copy back under that id: nothing left.
 */
export function leftNewCopies(
  operations: readonly (CompletedOperation | FailedOperation)[],
  records: Record<string, ResourceState>,
  notUndone: (op: CompletedOperation | FailedOperation) => boolean
): HeldCopies {
  const out: HeldCopies = Object.create(null) as HeldCopies;
  for (const op of operations) {
    const id = op.physicalId;
    if (typeof id !== 'string' || id === '' || !safeMoveKey(op.logicalId)) continue;
    if (
      op.changeType === 'UPDATE'
        ? !isReplacementOp(op as CompletedOperation)
        : op.changeType !== 'CREATE'
    ) {
      continue;
    }
    const record = Object.hasOwn(records, op.logicalId) ? records[op.logicalId] : undefined;
    const recorded = record?.physicalId;
    if (typeof recorded !== 'string' || recorded === '') continue;
    const left =
      notUndone(op) ||
      (recorded === id && (op.changeType === 'CREATE' || op.previousState?.physicalId !== id));
    if (left) out[op.logicalId] = [...new Set([...(out[op.logicalId] ?? []), recorded])];
  }
  return out;
}

export function isHeldCopy(
  moves: ReadonlyMap<string, ReadonlyMap<string, string>>,
  logicalId: string,
  physicalId: unknown
): boolean {
  return (
    typeof physicalId === 'string' && HELD.get(moves)?.get(logicalId)?.has(physicalId) === true
  );
}

/** Called by a segment's replay with what it left; the copies bind every older op from now on. */
export function noteLeftCopies(
  moves: ReadonlyMap<string, ReadonlyMap<string, string>>,
  left: HeldCopies
): void {
  if (Object.keys(left).length === 0) return;
  addHeld(moves, left);
  LEFT.set(moves, Object.assign(Object.create(null) as HeldCopies, LEFT.get(moves), left));
}

/** Whether a replay noted copies it left that no pop or drop has taken yet. */
export function hasLeftCopies(moves: ReadonlyMap<string, ReadonlyMap<string, string>>): boolean {
  return LEFT.has(moves);
}

/**
 * What the segment just replayed left, failed ops included (one not replayed leaves its copy), to
 * mark on the older segment in the write that removes it. Clears the pending set.
 */
export function takeLeftCopies(
  moves: ReadonlyMap<string, ReadonlyMap<string, string>>,
  segment: Pick<RollbackJournalSegment, 'failedOperations'>,
  records: Record<string, ResourceState>
): HeldCopies {
  // A failed op's own outcome is not known here: by its new copy's changed id only.
  const failed = leftNewCopies(segment.failedOperations ?? [], records, () => false);
  addHeld(moves, failed);
  const out: HeldCopies = Object.assign(Object.create(null) as HeldCopies, LEFT.get(moves));
  for (const [logicalId, ids] of Object.entries(failed)) {
    out[logicalId] = [...new Set([...(out[logicalId] ?? []), ...ids])];
  }
  LEFT.delete(moves);
  return out;
}

function segmentKey(segment: JournalSegmentKey): JournalSegmentKey {
  return {
    timestamp: segment.timestamp,
    ...(typeof segment.runId === 'string' && { runId: segment.runId }),
  };
}

export function heldCopiesUnsavedLine(errorText: string): string {
  return safeMsg`Could not save to the rollback journal which copies this rollback left as a newer deploy made them: ${asIsMessage(errorText)}. The rollback stops here and keeps the journal; re-run it once the state bucket accepts writes.`;
}

/** What a newer segment's replay carried onto this one, or saved on it before an interrupt. */
export function loadSegmentMoves(moves: RevisionMoves, segment: LoadedSegment): void {
  addRestoredMoves(moves, segment.restoredMoves);
  addRecreatedCopies(moves, segment.recreatedCopies);
  addHeld(moves, segment.heldCopies ?? {});
}

/**
 * A nested child's segments of newer parent runs that this run does not replay (the parent popped
 * them before an interrupt): their evidence binds the older ones, and so does every new copy of
 * theirs the record still holds, since their ops never ran here.
 */
export function loadNewerSegmentMoves(
  moves: RevisionMoves,
  all: readonly LoadedSegment[],
  replayed: readonly LoadedSegment[],
  records: Record<string, ResourceState>,
  /** The plan's: a segment it already planned in this preview, whose outcome it cannot know. */
  plannedEarlier: (segment: LoadedSegment) => boolean = () => false
): void {
  const newestReplayed = Math.max(...replayed.map((segment) => all.indexOf(segment)));
  for (let i = all.length - 1; i > newestReplayed; i--) {
    const segment = all[i]!;
    if (replayed.includes(segment)) continue;
    loadSegmentMoves(moves, segment);
    // The plan's own earlier planning wins over a `leftCopies` an earlier run saved; a segment
    // with neither never ran here, and only it is derived.
    addHeld(
      moves,
      (plannedEarlier(segment) ? {} : undefined) ??
        segment.leftCopies ??
        // Its ops never ran here: a copy is theirs only where the record holds their new id.
        leftNewCopies(
          [...segment.operations, ...(segment.failedOperations ?? [])],
          records,
          (op) => records[op.logicalId]?.physicalId === op.physicalId
        )
    );
  }
}

const FLUSHING = new WeakMap<ReadonlyMap<string, ReadonlyMap<string, string>>, Promise<void>>();

/**
 * Save this run's evidence to the journal when it changed since the last save. Call before the
 * state save that records a re-created copy, so a re-run after an interrupt still knows it; saves
 * run one at a time. A failed save warns: the re-run then skips that copy instead of acting on it.
 */
export function saveRecreatedCopies(
  moves: ReadonlyMap<string, ReadonlyMap<string, string>>,
  save: (recreated: Record<string, Record<string, string>>) => Promise<void>,
  onError: (error: unknown) => void
): Promise<void> {
  const next = (FLUSHING.get(moves) ?? Promise.resolve()).then(async () => {
    const owned = savableMoves(movesRecord(ownedMovesOf(moves)));
    if (Object.keys(owned).length === 0) return;
    const text = JSON.stringify(owned);
    if (FLUSHED.get(moves) === text) return;
    try {
      await save(owned);
      FLUSHED.set(moves, text);
    } catch (error) {
      onError(error);
    }
  });
  FLUSHING.set(moves, next);
  return next;
}

export function recreatedCopiesUnsavedLine(errorText: string): string {
  return safeMsg`Could not save to the rollback journal which copies this rollback re-created: ${asIsMessage(errorText)}. If the rollback stops before it finishes, a re-run cannot tell that it re-created them, and skips them with a warning.`;
}

export interface RollbackEvidenceWriter {
  addRollbackJournalEvidence(
    stackName: string,
    region: string,
    evidence: {
      recreatedCopies?: Record<string, Record<string, string>>;
      heldCopies?: HeldCopies;
      leftCopies?: HeldCopies;
    },
    segment?: JournalSegmentKey
  ): Promise<void>;
}

/** A journal segment by its timestamp, and its run where it has one. */
export interface JournalSegmentKey {
  timestamp: number;
  runId?: string;
}

/**
 * Each driver's step save calls `save()` before its state save. `replaying` names the segment the
 * evidence goes on, by timestamp; given the segment itself (a journal driver's), it loads it too.
 */
export function recreatedCopiesSaver(
  backend: RollbackEvidenceWriter,
  stackName: string,
  region: string,
  logger: { warn(line: string): void },
  /** A nested child's state saver: once it declines a save, nothing more is saved here either. */
  state: { declined(): boolean } = { declined: () => false }
): {
  /** `loadNewerSegmentMoves` for the segments about to replay. */
  loadNewer(
    moves: RevisionMoves,
    all: readonly LoadedSegment[],
    replayed: readonly LoadedSegment[],
    records: Record<string, ResourceState>
  ): void;
  replaying(
    moves: ReadonlyMap<string, ReadonlyMap<string, string>>,
    target: JournalSegmentKey | LoadedSegment
  ): void;
  save(): Promise<void>;
  /**
   * A nested child's segments are dropped, not popped: save what `segment` left on it as
   * `leftCopies`, which the drop marks on the older segment. `false`: not saved, so the caller keeps
   * the segment (a re-run replays it again) rather than lose the marks.
   */
  markLeft(
    moves: RevisionMoves,
    segment: LoadedSegment,
    records: Record<string, ResourceState>
  ): Promise<boolean>;
  /**
   * Pop `segment`, carrying the moves, the regenerated secrets and what it left in the record to the
   * older segment in the pop's own write, so a re-run after an interrupt still knows them.
   */
  pop(
    popper: JournalPopper,
    moves: RevisionMoves,
    segment: LoadedSegment,
    records: Record<string, ResourceState>
  ): Promise<void>;
} {
  let at:
    | { moves: ReadonlyMap<string, ReadonlyMap<string, string>>; key: JournalSegmentKey }
    | undefined;
  return {
    replaying: (moves, target) => {
      // A journal driver's moves are its own mutable map; the automatic rollback loads nothing.
      if ('operations' in target) loadSegmentMoves(moves as RevisionMoves, target);
      at = { moves, key: segmentKey(target) };
    },
    loadNewer: (moves, all, replayed, records) =>
      loadNewerSegmentMoves(moves, all, replayed, records),
    save: async () => {
      if (at === undefined || state.declined()) return;
      const { moves, key } = at;
      await saveRecreatedCopies(
        moves,
        (recreatedCopies) =>
          backend.addRollbackJournalEvidence(stackName, region, { recreatedCopies }, key),
        (error) =>
          logger.warn(recreatedCopiesUnsavedLine(displaySafe(describeAwsFailure(error).detail)))
      );
    },
    markLeft: async (moves, segment, records) => {
      if (state.declined()) return true;
      const leftCopies = takeLeftCopies(moves, segment, records);
      // An absent `leftCopies` says the segment never ran here: `{}` is written to say it did.
      const saved = segment.leftCopies;
      if (saved !== undefined && sameHeldCopies(leftCopies, saved)) return true;
      try {
        await backend.addRollbackJournalEvidence(
          stackName,
          region,
          { leftCopies },
          segmentKey(segment)
        );
        return true;
      } catch (error) {
        logger.warn(heldCopiesUnsavedLine(displaySafe(describeAwsFailure(error).detail)));
        return false;
      }
    },
    pop: async (popper, moves, segment, records) => {
      const left = takeLeftCopies(moves, segment, records);
      await popper.popRollbackJournalSegment(
        stackName,
        region,
        movesRecord(moves),
        regeneratedSecretsSoFar(),
        ...(Object.keys(left).length > 0 ? [left] : [])
      );
    },
  };
}

export interface JournalPopper {
  popRollbackJournalSegment(
    stack: string,
    region: string,
    moves?: Record<string, Record<string, string>>,
    regeneratedSecrets?: Iterable<string>,
    heldCopies?: HeldCopies
  ): Promise<number>;
}

/** A self-link is no evidence, and the journal's parser refuses an unsafe key. */
function savableMoves(
  record: Record<string, Record<string, string>>
): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  for (const [logicalId, pairs] of Object.entries(record)) {
    if (!safeMoveKey(logicalId)) continue;
    const kept = Object.entries(pairs).filter(
      ([from, to]) => from !== to && safeMoveKey(from) && to !== ''
    );
    if (kept.length > 0) out[logicalId] = Object.fromEntries(kept);
  }
  return out;
}

/** Each link is one reversal that ran, so a chain of them stays this logical id's lineage. */
function recreatedLineageHas(
  moves: ReadonlyMap<string, ReadonlyMap<string, string>>,
  logicalId: string,
  fromId: string,
  copyId: string
): boolean {
  if (HELD.get(moves)?.get(logicalId)?.has(copyId) === true) return false;
  const owned = ownedMovesOf(moves).get(logicalId);
  const carried = carriedMovesOf(moves).get(logicalId);
  const seen = new Set<string>([fromId]);
  const frontier = [fromId];
  while (frontier.length > 0) {
    const id = frontier.pop()!;
    for (const next of [owned?.get(id), carried?.get(id)]) {
      if (next === undefined || seen.has(next)) continue;
      if (next === copyId) return true;
      seen.add(next);
      frontier.push(next);
    }
  }
  return false;
}

export function replayMovesOf(
  moves: RevisionMoves,
  listedIds: () => Iterable<string> = () => []
): ReplayMoves {
  return {
    ownedTo: (logicalId, id) => ownedMovesOf(moves).get(logicalId)?.get(id),
    recreatedFrom: (logicalId, fromId, copyId) =>
      recreatedLineageHas(moves, logicalId, fromId, copyId),
    heldCopy: (logicalId, physicalId) => isHeldCopy(moves, logicalId, physicalId),
    noteRecreated: (stateResources, recreated) =>
      noteRecreatedCopy(moves, stateResources, recreated, listedIds()),
    noteOwned: (logicalId, from, to) => {
      const owned = ownedMovesOf(moves);
      owned.set(logicalId, new Map([...(owned.get(logicalId) ?? []), [from, to]]));
    },
    noteKnown: (physicalId) => noteKnownCopy(moves, physicalId),
    withMoves: (record) => withMovedDependencyValues(record, record.properties, moves),
  };
}

export function withMovedDependencyValues<T>(
  record: { dependencies?: unknown },
  bag: T,
  moves: RevisionMoves
): T {
  if (moves.size === 0) return bag;
  return substituteRevisions(bag, movesFor(record, moves));
}

/**
 * An in-place revert cannot change a create-only property, so keep its old value rather than
 * record what AWS lacks.
 */
function keepCreateOnly<T>(resourceType: string, bag: T, pairs: ReadonlyMap<string, string>): T {
  const substituted = substituteRevisions(bag, pairs);
  if (substituted === bag || bag === null || typeof bag !== 'object' || Array.isArray(bag)) {
    return substituted;
  }
  const paths = withSpecReplacementPaths(
    resourceType,
    CREATE_ONLY_PATHS_SNAPSHOT.get(resourceType) ?? []
  );
  if (paths.length === 0) return substituted;
  const before = bag as Record<string, unknown>;
  const after = { ...(substituted as Record<string, unknown>) };
  let kept = false;
  for (const key of Object.keys(after)) {
    if (after[key] === before[key]) continue;
    if (createOnlyChangeRequiresReplacement(paths, key, before[key], after[key], deepEqual)) {
      after[key] = before[key];
      kept = true;
    }
  }
  if (!kept) return substituted;
  return (Object.keys(after).every((key) => after[key] === before[key]) ? bag : after) as T;
}

export function withRevisionReaderProperties(
  op: CompletedOperation,
  moves: RevisionMoves
): CompletedOperation {
  if (moves.size === 0 || op.changeType === 'CREATE' || op.previousState === undefined) return op;
  const pairs = movesFor(op.previousState, moves);
  if (pairs.size === 0) return op;
  const inPlace = op.changeType === 'UPDATE' && !isReplacementOp(op);
  const properties = inPlace
    ? keepCreateOnly(op.resourceType, op.previousState.properties, pairs)
    : substituteRevisions(op.previousState.properties, pairs);
  const observed = inPlace
    ? keepCreateOnly(op.resourceType, op.previousState.observedProperties, pairs)
    : substituteRevisions(op.previousState.observedProperties, pairs);
  if (
    properties === op.previousState.properties &&
    observed === op.previousState.observedProperties
  ) {
    return op;
  }
  const substituted: CompletedOperation = {
    ...op,
    previousState: {
      ...op.previousState,
      properties,
      ...(observed !== undefined && { observedProperties: observed }),
    },
  };
  journaledPrevious.set(substituted, op.previousState);
  return substituted;
}

const journaledPrevious = new WeakMap<CompletedOperation, ResourceState>();

/**
 * An arm that writes nothing to AWS must record this, so the reader sweep still sees the moved
 * values and updates AWS.
 */
export function journaledPreviousState(op: CompletedOperation): ResourceState | undefined {
  return journaledPrevious.get(op) ?? op.previousState;
}

const heldRecords = new WeakMap<CompletedOperation, ResourceState>();

/** `op` sends a reader's record with moved values; `held` is the record before they moved. */
export function noteHeldRecord(op: CompletedOperation, held: ResourceState | undefined): void {
  if (held !== undefined) heldRecords.set(op, held);
}

/** The record whose content the versions before the deploy have. */
export function heldRecordOf(op: CompletedOperation): ResourceState | undefined {
  return heldRecords.get(op) ?? journaledPreviousState(op);
}

export function readersLeftOnOldRevision(
  stateResources: Record<string, ResourceState>,
  moves: ReadonlyMap<string, ReadonlyMap<string, string>>
): string[] {
  const out: string[] = [];
  for (const [logicalId, record] of Object.entries(stateResources)) {
    if (moves.has(logicalId) || record === undefined) continue;
    const olds: string[] = [];
    for (const [upstream, pairs] of moves) {
      if (dependsOn(record, upstream)) olds.push(...pairs.keys());
    }
    if (olds.length > 0 && holdsValue(record.properties, olds)) {
      out.push(logicalId);
    }
  }
  return out.sort();
}

function allRevisionMoves(
  moves: ReadonlyMap<string, ReadonlyMap<string, string>> | undefined
): Map<string, string> {
  const out = new Map<string, string>();
  for (const pairs of moves?.values() ?? []) for (const [from, to] of pairs) out.set(from, to);
  return out;
}

export function outputsAfterRevisionMoves(
  outputs: StackState['outputs'],
  moves: ReadonlyMap<string, ReadonlyMap<string, string>> | undefined
): StackState['outputs'] {
  return substituteRevisions(outputs, allRevisionMoves(moves));
}

const warnedExports = new WeakMap<object, Set<string>>();

export function movedOutputs(
  state: Pick<StackState, 'outputs' | 'exportNames'>,
  moves: ReadonlyMap<string, ReadonlyMap<string, string>> | undefined,
  stackName: string,
  logger: { warn(line: string): void },
  by: 'rollback' | 'revert'
): StackState['outputs'] {
  const after = outputsAfterRevisionMoves(state.outputs, moves);
  if (after === state.outputs || moves === undefined) return after;
  let warned = warnedExports.get(moves);
  if (warned === undefined) warnedExports.set(moves, (warned = new Set()));
  if (state.exportNames === undefined) return after;
  for (const name of importableOutputKeys(state)) {
    if (warned.has(name) || after[name] === state.outputs[name]) continue;
    warned.add(name);
    if (mentionsMask(name)) continue;
    logger.warn(
      safeMsg`${stackName}: the ${by} moved export ${name} to the current physical id, revision or address; stacks importing it keep the previous one until they are redeployed.`
    );
  }
  return after;
}

export function movesRecord(
  moves: ReadonlyMap<string, ReadonlyMap<string, string>>
): Record<string, Record<string, string>> {
  return Object.fromEntries([...moves].map(([id, pairs]) => [id, Object.fromEntries(pairs)]));
}

export function addRestoredMoves(
  moves: RevisionMoves,
  restored: Record<string, Record<string, string>> | undefined
): void {
  for (const [logicalId, pairs] of Object.entries(restored ?? {})) {
    moves.set(logicalId, new Map([...(moves.get(logicalId) ?? []), ...Object.entries(pairs)]));
  }
}

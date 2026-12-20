import type { ResourceState, StackState } from '../../types/state.js';
import { type CompletedOperation } from './types.js';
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
import { safeMsg } from '../../utils/display-safe.js';

/**
 * go-to-k/cdkd#7292: the readers of a revision an in-place revert moves.
 *
 * A Cloud Control update of an `AWS::Batch::JobDefinition` registers a new
 * revision and deregisters the one it replaced, so its revert does the same:
 * the record ends on a THIRD revision, and the one the pre-deploy state names
 * is INACTIVE. A reader (an IAM policy on `jobDefinitionArn`, a parameter, a
 * state machine) restored from its old record goes back to that INACTIVE
 * revision. CloudFormation's rollback leaves every reader on the revision the
 * job definition's rollback ends on, so the replay reverts such a reader
 * after the job definition and sends it the revision the revert recorded.
 *
 * An EC2 instance's stop / start revert gives it a new public address the
 * same way, and the old one is released. A DynamoDB table's stream revert
 * (go-to-k/cdkd#7673) mints a new stream ARN, and AWS disables the old stream.
 *
 * Decided by provenance: a reader is an op whose OLD record depends on the
 * upstream and holds the upstream's old recorded value of a
 * {@link ROLLBACK_MOVED_ATTRS} attribute (a job definition's `Ref` is the same
 * ARN). The substitution maps exactly that old value to the one the revert
 * recorded, in memory: the journal keeps what the deploy wrote.
 */

/**
 * The attributes an in-place revert can move to a value AWS did not hold
 * before, while AWS takes the old one away: a deregistered job definition
 * revision, a released public address, a disabled DynamoDB stream
 * (go-to-k/cdkd#7673). Derived from the lifetime every in-place
 * derived-attribute row carries (`moved-attr-lifetime.ts`), never a hand list
 * a type can be missing from. Each value is matched as a whole token.
 */
const ROLLBACK_MOVED_ATTRS: Readonly<Record<string, ReadonlySet<string>>> = TAKEN_AWAY_MOVED_ATTRS;

/**
 * A bare number (a port) is no token to match: a reader may hold the same
 * digits for anything. Bound: its readers are neither moved nor named.
 */
const BARE_NUMBER = /^[0-9]+$/;

/** Upstream logical id -> (old recorded value -> the value its revert recorded). */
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
    // Only a value the record holds in the clear: a masked or unresolved one
    // (or a NoEcho attribute) is no token to match, and would rewrite every
    // masked leaf of a reader (a NoEcho value's `***`).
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

/** The values `op`'s revert may move: its old record's, for such a type's UPDATE. */
function oldRevisionValues(op: CompletedOperation): string[] {
  if (op.changeType !== 'UPDATE' || op.previousState === undefined) return [];
  return [...revisionValues(op.resourceType, op.previousState).values()];
}

/** Can `op`'s revert move a value its readers hold (such a type's UPDATE)? */
export function revertMayMoveRevision(op: CompletedOperation): boolean {
  return oldRevisionValues(op).length > 0;
}

const ALNUM = /[A-Za-z0-9]/;
const JOINER = /[.\-_]/;

/**
 * Every index where `value` occurs in `text` as a whole value: not inside a
 * longer token (`...:3` is not `...:30`, `1.2.3.4` is not `11.2.3.4` nor
 * `1.2.3.4.5`). A `.`, `-` or `_` continues the token only when an
 * alphanumeric follows it outward (a sentence's closing `.` does not).
 */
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

/** Does a string LEAF of `value` (never a key) hold one of `values`? */
function holdsValue(value: unknown, values: readonly string[]): boolean {
  if (typeof value === 'string') return values.some((v) => occurrences(value, v).length > 0);
  if (Array.isArray(value)) return value.some((item) => holdsValue(item, values));
  if (value !== null && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some((item) => holdsValue(item, values));
  }
  return false;
}

/**
 * go-to-k/cdkd#8768: ONE pass over the original text, the leftmost match
 * first and the longest at a position, never pair after pair. A pair whose
 * `from` sits inside another's (a name inside its ARN,
 * `connection/<name>/<uuid>`) would otherwise rewrite the longer value
 * before its own pair matched, joining the new name to the old uuid. A map
 * gathers the moves of several rollbacks (`addRestoredMoves`: B -> B' then
 * B' -> A'), so each value goes to where the pairs, in their order, take it
 * as a WHOLE value ({@link finalTarget}); a token inside a replacement is
 * never matched again.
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

/** `from` taken through every pair, in insertion order, that names its current value. */
function finalTarget(from: string, moves: ReadonlyMap<string, string>): string {
  let value = from;
  for (const [f, t] of moves) if (value === f) value = t;
  return value;
}

/**
 * `value` with each moved revision replaced, the SAME object back when
 * nothing matched (no copy on the everyday path).
 */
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

/**
 * The values `op`'s record holds before its revert runs (the failed deploy's
 * forward values), for {@link noteRevisionMove}.
 */
export function forwardRevisionValues(
  op: CompletedOperation,
  stateResources: Record<string, ResourceState>
): Map<string, string> {
  const record = Object.hasOwn(stateResources, op.logicalId)
    ? stateResources[op.logicalId]
    : undefined;
  return revisionValues(op.resourceType, record);
}

/**
 * After `op` completed: the revision values its record moved off, each to
 * the one it holds now. Nothing for any other type, or a value it kept.
 * `forward` (the record's values before the revert) adds the failed deploy's
 * value too, which AWS took away as well: a reader whose own revert failed
 * still holds it.
 */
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
  }
  if (pairs.size > 0) moves.set(op.logicalId, pairs);
}

/**
 * go-to-k/cdkd#7723: a physical id or ARN distinctive enough to be matched as
 * a whole token in a reader's record: long enough, never a bare number, and
 * held in the clear. A short plain word (an API stage `prod`) could be any
 * reader's unrelated value, so it moves nothing and its readers are named.
 */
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

/**
 * go-to-k/cdkd#7747: whether `text` names `value` as a whole token, and
 * `value` is distinctive enough to be an id ({@link movableToken}): a short or
 * common literal (`default`, a bare number) never matches.
 */
export function namesMovableToken(text: string, value: string): boolean {
  return movableToken(value) && occurrences(text, value).length > 0;
}

/** The outcome of {@link noteReversalMove}, for the replay to act on. */
export type ReversalMove = 'none' | 'moved' | 'unmatchable';

/**
 * go-to-k/cdkd#7723: after a reversal of a replacement (`op`) completed, the
 * values its re-created (or re-adopted) copy moved its readers' references
 * off: the old record's physical id and the failed deploy's new copy's
 * (`forward`, the record before the reversal), each to the id the record
 * holds now, and likewise each ARN attribute. Nothing when the id came back
 * unchanged (a name-based id, #5064 / #5096). `unmatchable` when it changed
 * but a value is not distinctive enough to substitute safely
 * ({@link movableToken}): the replay names the readers instead of guessing.
 * The class of #7292 (a revert's moved revision): one moves map serves both.
 */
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
  // The record still names the failed deploy's copy: this op's reversal has
  // not settled it (a rename an in-place update queues for the cleanup pass,
  // #6120), so nothing moved yet.
  if (forward !== undefined && after.physicalId === forward.physicalId) return 'none';
  // Back under the old id (a re-adopted old copy, a name-based re-create):
  // only a reader left on the failed deploy's copy has anything to move.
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
  // ARN attributes (`Fn::GetAtt X.Arn`) moved with the id; any other
  // attribute is no token to match.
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

/** A reader {@link readersToRepoint} found with no op of its own in the replay. */
export interface ReaderRepoint {
  logicalId: string;
  /** Its record with the moved values replaced: what the re-point sends and records. */
  record: ResourceState;
}

/**
 * go-to-k/cdkd#7723: the records that still reference a value a reversal in
 * `upstreams` moved, and that can be moved now: a reader the failed deploy
 * never reached, left on the deleted old copy; one whose op ran without
 * writing its configuration (a re-adopted old copy, a failed revert left on
 * the failed deploy's copy). A record whose own op is still to run
 * (`pending`) is skipped: its revert is sent the moved values
 * (`withRevisionReaderProperties`), or it is checked again once its op ran;
 * one whose op failed or was skipped (`leftForRerun`) is left for the re-run
 * that reverts it, as the replay reports it.
 * So is one that depends on a record whose op is still to run: a reversal
 * that op runs may move another of its references, and an update now would
 * name a copy AWS no longer holds. Each comes back with every moved value of
 * its dependencies replaced, for the replay to send as an in-place update; a
 * create-only reference is kept (it cannot move in place), and the reader is
 * named by {@link readersLeftOnOldRevision} after the replay.
 *
 * Fail-closed: a record that holds a moved value without listing the
 * reversal among its dependencies (or lists none, or whose properties are no
 * object) is `ambiguous`, and a nested stack's record `nested` (its update
 * would re-deploy the child stack, whose own readers the next deploy
 * re-resolves): both only named, never updated on a guess.
 */
export function readersToRepoint(
  stateResources: Record<string, ResourceState>,
  upstreams: ReadonlySet<string>,
  moves: RevisionMoves,
  pending: ReadonlySet<string>,
  orphanLogicalIds: ReadonlySet<string>,
  /** Records whose own op failed or was skipped: left for the re-run that reverts them. */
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

/**
 * `cdkd drift --revert`: the revisions each revert's re-recorded attributes
 * moved, from the records it replaced (`before`).
 */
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
      if (next !== undefined && next !== old) pairs.set(old, next);
    }
    if (pairs.size > 0) moves.set(logicalId, pairs);
  }
  return moves;
}

/** The moves of the upstreams `record` depends on, merged. */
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
 * go-to-k/cdkd#7746: what the replay's moves say, for the classifier: a
 * record's properties with the moved ids applied, where an id moved to, and
 * whether an id is one something moved to.
 */
export function replayMovesOf(moves: RevisionMoves): ReplayMoves {
  return {
    withMoves: (record) => withMovedDependencyValues(record, record.properties, moves),
    movedTo: (id) => {
      for (const pairs of moves.values()) {
        const to = pairs.get(id);
        if (to !== undefined) return to;
      }
      return undefined;
    },
    isMoveTarget: (id) => [...moves.values()].some((pairs) => [...pairs.values()].includes(id)),
  };
}

/**
 * go-to-k/cdkd#7725: the properties a re-create of `record` (a deleted old
 * copy, from a failed delete-first replacement's journaled record) sends:
 * every value a reversal of one of its dependencies moved, replaced by the id
 * the rollback restored. A create, so a create-only reference moves too.
 */
export function withMovedDependencyValues<T>(
  record: { dependencies?: unknown },
  bag: T,
  moves: RevisionMoves
): T {
  if (moves.size === 0) return bag;
  return substituteRevisions(bag, movesFor(record, moves));
}

/**
 * go-to-k/cdkd#7673: `bag` substituted, but for every top-level key where the
 * substitution would change a create-only path of `resourceType`. An
 * in-place revert cannot move such a value (an event source mapping's
 * `EventSourceArn` on a moved DynamoDB stream: UpdateEventSourceMapping does
 * not take it), so sending it would record a value AWS does not hold. The
 * key keeps its old value, and the reader is named as left behind. Read from
 * the committed snapshot (plus the measured spec-replacement paths): no
 * lookup on the replay path. Bound: a reader type the snapshot lacks has no
 * known create-only path, so every key of it is substituted, as before #7673.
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

/**
 * `op` with its old record's moved revisions replaced by what their reverts
 * recorded, for the replay to send and record; `op` itself when its old
 * record depends on no moved upstream or holds none of its old values.
 */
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

/** The old record each substituted copy was made from (go-to-k/cdkd#7746). */
const journaledPrevious = new WeakMap<CompletedOperation, ResourceState>();

/**
 * go-to-k/cdkd#7746: `op`'s old record as journaled, before
 * {@link withRevisionReaderProperties} replaced its moved values. An arm that
 * writes no configuration to AWS (a re-adopt) records this one, so the reader
 * sweep sees the moved values it still holds and updates AWS with them, rather
 * than state recording ids AWS was never sent.
 */
export function journaledPreviousState(op: CompletedOperation): ResourceState | undefined {
  return journaledPrevious.get(op) ?? op.previousState;
}

/**
 * The records that still hold a revision a revert moved off, among the ones
 * that depend on it: a reader the replay could not move after the revert, or
 * one this rollback did not revert (a failed update, one the deploy never
 * reached). A deploy re-resolves each against the recorded revision.
 */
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

/** Every moved revision, whichever upstream moved it. */
function allRevisionMoves(
  moves: ReadonlyMap<string, ReadonlyMap<string, string>> | undefined
): Map<string, string> {
  const out = new Map<string, string>();
  for (const pairs of moves?.values() ?? []) for (const [from, to] of pairs) out.set(from, to);
  return out;
}

/**
 * The stack's recorded outputs with each moved revision replaced: an output
 * of `jobDefinitionArn` (and its export alias) names the revision the revert
 * recorded, as the next deploy would publish it, so an export in use is not
 * read as changed against a revision AWS no longer holds active.
 */
export function outputsAfterRevisionMoves(
  outputs: StackState['outputs'],
  moves: ReadonlyMap<string, ReadonlyMap<string, string>> | undefined
): StackState['outputs'] {
  return substituteRevisions(outputs, allRevisionMoves(moves));
}

/** The export names each moves map has already warned about (once per name). */
const warnedExports = new WeakMap<object, Set<string>>();

/**
 * {@link outputsAfterRevisionMoves} for a save of `state`, warning once per
 * moved EXPORT that a stack importing it keeps the previous value until it is
 * redeployed: the producer cannot reach a consumer's record (no consumer scan
 * runs here, so none is named). Only the export's name is printed, never a
 * value, and a name holding a mask is not printed at all.
 */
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
  // Only a record that lists its exports: a legacy one reads every output as
  // one, and a plain output has no importer to warn about.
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

/**
 * go-to-k/cdkd#7746: `moves` as the journal stores them (a segment's
 * `restoredMoves`): logical id -> { from: to }.
 */
export function movesRecord(
  moves: ReadonlyMap<string, ReadonlyMap<string, string>>
): Record<string, Record<string, string>> {
  return Object.fromEntries([...moves].map(([id, pairs]) => [id, Object.fromEntries(pairs)]));
}

/** go-to-k/cdkd#7746: add a segment's journaled `restoredMoves` to `moves`. */
export function addRestoredMoves(
  moves: RevisionMoves,
  restored: Record<string, Record<string, string>> | undefined
): void {
  for (const [logicalId, pairs] of Object.entries(restored ?? {})) {
    moves.set(logicalId, new Map([...(moves.get(logicalId) ?? []), ...Object.entries(pairs)]));
  }
}

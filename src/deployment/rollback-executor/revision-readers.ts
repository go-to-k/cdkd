import type { ResourceState, StackState } from '../../types/state.js';
import { type CompletedOperation } from './types.js';
import { HAND_IN_PLACE_UPDATE_REVISION_ATTRS } from '../../analyzer/diff-calculator/shared.js';
import { isStandaloneInlinePolicyType } from '../inline-policy-claims.js';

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
 * Decided by provenance: a reader is an op whose OLD record depends on the
 * job definition and holds the job definition's old recorded revision value
 * (`HAND_IN_PLACE_UPDATE_REVISION_ATTRS`, its `Ref` included, which is the
 * same ARN). The substitution maps exactly that old value to the one the
 * revert recorded, in memory: the journal keeps what the deploy wrote.
 */

/** Upstream logical id -> (old recorded revision value -> the value its revert recorded). */
export type RevisionMoves = Map<string, ReadonlyMap<string, string>>;

function revisionValues(
  resourceType: string,
  attributes: Record<string, unknown> | undefined
): Map<string, string> {
  const out = new Map<string, string>();
  if (!Object.hasOwn(HAND_IN_PLACE_UPDATE_REVISION_ATTRS, resourceType)) return out;
  for (const attr of HAND_IN_PLACE_UPDATE_REVISION_ATTRS[resourceType]!) {
    const value =
      attributes !== undefined && Object.hasOwn(attributes, attr) ? attributes[attr] : undefined;
    if (typeof value === 'string' && value !== '') out.set(attr, value);
  }
  return out;
}

/** The revision values `op`'s revert may move: its old record's, for a revision type's UPDATE. */
function oldRevisionValues(op: CompletedOperation): string[] {
  if (op.changeType !== 'UPDATE' || op.previousState === undefined) return [];
  return [...revisionValues(op.resourceType, op.previousState.attributes).values()];
}

/** Can `op`'s revert move a revision its readers hold (a revision type's UPDATE)? */
export function revertMayMoveRevision(op: CompletedOperation): boolean {
  return oldRevisionValues(op).length > 0;
}

const CONTINUES = /[A-Za-z0-9]/;

/**
 * Every index where `value` occurs in `text` as a whole value: not inside a
 * longer token (`...:3` is not `...:30`).
 */
function occurrences(text: string, value: string): number[] {
  const out: number[] = [];
  for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + 1)) {
    const before = at > 0 ? text[at - 1]! : '';
    const after = text[at + value.length] ?? '';
    if (!CONTINUES.test(before) && !CONTINUES.test(after)) out.push(at);
  }
  return out;
}

function holdsValue(text: string, values: readonly string[]): boolean {
  return values.some((value) => occurrences(text, value).length > 0);
}

function substituteString(text: string, moves: ReadonlyMap<string, string>): string {
  let out = text;
  for (const [from, to] of moves) {
    const at = occurrences(out, from);
    if (at.length === 0) continue;
    let next = '';
    let cursor = 0;
    for (const index of at) {
      next += out.slice(cursor, index) + to;
      cursor = index + from.length;
    }
    out = next + out.slice(cursor);
  }
  return out;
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
 * Step 1's order with every op whose OLD record reads the revision of an
 * earlier-completed revision type's revert moved to just after that revert.
 * The limits mirror `orderAfterRegeneratedSecrets`: never past an op that
 * depends on the moved one, nor past a standalone inline policy (#4821);
 * processed latest-first and repeated until nothing moves, bounded. An op it
 * cannot move keeps its slot and its old value (`readersLeftOnOldRevision`
 * names it after the replay).
 */
export function orderAfterRevisionReverts(
  ops: readonly CompletedOperation[],
  stateResources: Record<string, ResourceState>
): CompletedOperation[] {
  const out = [...ops];
  const upstreams = new Map<string, string[]>();
  for (const op of ops) {
    const values = oldRevisionValues(op);
    if (values.length > 0) upstreams.set(op.logicalId, values);
  }
  if (upstreams.size === 0) return out;
  for (let pass = 0; pass < out.length; pass++) {
    let moved = false;
    for (const op of [...out].reverse()) {
      if (op.changeType === 'CREATE' || op.previousState === undefined) continue;
      const text = JSON.stringify(op.previousState.properties ?? {});
      const deps = new Set(
        (Array.isArray(op.previousState.dependencies) ? op.previousState.dependencies : []).filter(
          (id): id is string =>
            typeof id === 'string' &&
            id !== op.logicalId &&
            upstreams.has(id) &&
            holdsValue(text, upstreams.get(id)!)
        )
      );
      if (deps.size === 0) continue;
      const from = out.indexOf(op);
      let last = -1;
      out.forEach((other, at) => {
        if (other !== op && deps.has(other.logicalId)) last = at;
      });
      if (last <= from) continue;
      const between = out.slice(from + 1, last + 1);
      if (
        between.some(
          (other) =>
            isStandaloneInlinePolicyType(other.resourceType) ||
            dependsOn(other.previousState, op.logicalId) ||
            dependsOn(stateResources[other.logicalId], op.logicalId)
        )
      ) {
        continue;
      }
      out.splice(from, 1);
      out.splice(last, 0, op);
      moved = true;
    }
    if (!moved) break;
  }
  return out;
}

/**
 * After `op` completed: the revision values its record moved off, each to
 * the one it holds now. Nothing for any other type, or a value it kept.
 */
export function noteRevisionMove(
  moves: RevisionMoves,
  op: CompletedOperation,
  stateResources: Record<string, ResourceState>
): void {
  if (op.changeType !== 'UPDATE' || op.previousState === undefined) return;
  const before = revisionValues(op.resourceType, op.previousState.attributes);
  if (before.size === 0) return;
  const record = Object.hasOwn(stateResources, op.logicalId)
    ? stateResources[op.logicalId]
    : undefined;
  const after = revisionValues(op.resourceType, record?.attributes);
  const pairs = new Map<string, string>();
  for (const [attr, from] of before) {
    const to = after.get(attr);
    if (to !== undefined && to !== from) pairs.set(from, to);
  }
  if (pairs.size > 0) moves.set(op.logicalId, pairs);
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
    const from = revisionValues(record.resourceType, record.attributes);
    const to = revisionValues(record.resourceType, identity.attributes);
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
  const properties = substituteRevisions(op.previousState.properties, pairs);
  const observed = substituteRevisions(op.previousState.observedProperties, pairs);
  if (
    properties === op.previousState.properties &&
    observed === op.previousState.observedProperties
  ) {
    return op;
  }
  return {
    ...op,
    previousState: {
      ...op.previousState,
      properties,
      ...(observed !== undefined && { observedProperties: observed }),
    },
  };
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
    if (olds.length > 0 && holdsValue(JSON.stringify(record.properties ?? {}), olds)) {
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

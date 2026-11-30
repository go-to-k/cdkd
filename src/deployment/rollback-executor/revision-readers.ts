import type { ResourceState, StackState } from '../../types/state.js';
import { type CompletedOperation } from './types.js';
import {
  HAND_IN_PLACE_UPDATE_DERIVED_ATTRS,
  HAND_IN_PLACE_UPDATE_REVISION_ATTRS,
} from '../../analyzer/diff-calculator/shared.js';
import { isStandaloneInlinePolicyType } from '../inline-policy-claims.js';
import { isReplacementOp } from './plan/classify.js';
import { opReach, type OpReach } from './plan/op-reach.js';
import {
  mentionsMask,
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
 * same way, and the old one is released.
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
 * revision, a released public address. Each value is a distinctive string, so
 * it is matched as a whole token. Left out on purpose: a launch template's or
 * an AgentCore runtime's version number (the old version stays usable, and a
 * short integer is no token to match), operational statuses, and the
 * generated Cloud Control rows (timestamps).
 */
const ROLLBACK_MOVED_ATTRS: Readonly<Record<string, ReadonlySet<string>>> = Object.freeze({
  ...HAND_IN_PLACE_UPDATE_REVISION_ATTRS,
  'AWS::EC2::Instance': HAND_IN_PLACE_UPDATE_DERIVED_ATTRS['AWS::EC2::Instance']!,
});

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
 * The limits ({@link blocksMove}, shared with `orderAfterRegeneratedSecrets`):
 * never past an op that depends on the moved one, nor past a replacement the
 * moved one depends on, nor past a standalone inline policy (#4821);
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
  const reach = opReach(ops, stateResources);
  for (let pass = 0; pass < out.length; pass++) {
    let moved = false;
    for (const op of [...out].reverse()) {
      if (op.changeType === 'CREATE' || op.previousState === undefined) continue;
      const props = op.previousState.properties;
      const deps = new Set(
        (Array.isArray(op.previousState.dependencies) ? op.previousState.dependencies : []).filter(
          (id): id is string =>
            typeof id === 'string' &&
            id !== op.logicalId &&
            upstreams.has(id) &&
            holdsValue(props, upstreams.get(id)!)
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
      if (blocksMove(between, op, deps, reach)) continue;
      out.splice(from, 1);
      out.splice(last, 0, op);
      moved = true;
    }
    if (!moved) break;
  }
  return out;
}

/**
 * Whether `op` may not move past `between` to after the upstreams it waits
 * for (`upstreams`): a standalone inline policy (#4821), an op depending on
 * `op`, or a REPLACEMENT op `op` itself depends on (old or current record)
 * other than those upstreams: its reversal deletes the new copy at its slot
 * while the moved reader still names it. An in-place dependency keeps its id,
 * so reverting it before its reader is harmless and does not stop the move.
 * Both dependencies are read through `reach`, which walks records no op
 * changed (go-to-k/cdkd#7377): a direct-only read misses an op depending on
 * `op` through an unchanged record. Shared with
 * `orderAfterRegeneratedSecrets` (go-to-k/cdkd#7292, the same mechanism).
 */
export function blocksMove(
  between: readonly CompletedOperation[],
  op: CompletedOperation,
  upstreams: ReadonlySet<string>,
  reach: OpReach
): boolean {
  return between.some(
    (other) =>
      isStandaloneInlinePolicyType(other.resourceType) ||
      reach(other.logicalId).has(op.logicalId) ||
      (!upstreams.has(other.logicalId) &&
        isReplacementOp(other) &&
        reach(op.logicalId).has(other.logicalId))
  );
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
      safeMsg`${stackName}: the ${by} moved export ${name} to the current revision or address; stacks importing it keep the previous one until they are redeployed.`
    );
  }
  return after;
}

/**
 * Class closure for go-to-k/cdkd#9446 (with #7725, #7726, #9435): a rolled-back CREATE or
 * replacement takes a record on another physical id for its own copy only on evidence that a
 * reversal which RAN re-created that copy from the op's id, for the same logical id, in this run
 * (`noteOwned` / `noteRecreated`) or in an earlier one the journal records (`recreatedLinks`,
 * chained) whose identity the record carries (#9741). A link with no identity, a stale one,
 * or a record with no identity is none; so is a re-point move (a held reversal notes one), equal properties, or a re-create for
 * another logical id, from another id or of another copy is none. Walks CREATE and replacement ops
 * against records on the op's id, its previous id and a third copy, over every evidence mode,
 * property bag, deletion policy and retain flag, through the real `replayMovesOf` view.
 */
import { beforeAll, describe, it, expect } from 'vite-plus/test';
import { classifyRollbackOp } from '../../../src/deployment/rollback-executor/plan.js';
import { withRecreatedId } from '../../../src/deployment/rollback-executor/plan/classify.js';
import {
  addRecreatedCopies,
  noteLeftCopies,
  replayMovesOf,
  type RevisionMoves,
} from '../../../src/deployment/rollback-executor/revision-readers.js';
import type {
  CompletedOperation,
  RollbackActionKind,
} from '../../../src/deployment/rollback-executor/types.js';
import type { ResourceState } from '../../../src/types/state.js';

const TYPE = 'AWS::IAM::Role';
const arn = (name: string) => `role-${name}`;
const IDENTITY = 'AROAEXAMPLE1';
const MID_IDENTITY = 'AROAEXAMPLEM';
const OP_ID = arn('op');
const PREV_ID = arn('prev');
const THIRD_ID = arn('third');
const MID_ID = arn('mid');

const ACTS_ON_RECORD: ReadonlySet<RollbackActionKind> = new Set([
  'delete',
  'delete-with-final-snapshot',
  'orphan-retain',
  'reverse-replacement',
  'reverse-replacement-readopt',
]);

type Shape = 'create' | 'create-first' | 'delete-first';
const SHAPES: readonly Shape[] = ['create', 'create-first', 'delete-first'];
const PREVIOUS = { DisplayName: 'v1' };
const FORWARD = { DisplayName: 'v2' };
const LATER = { DisplayName: 'v3' };

/**
 * Where the record's copy came from. `owned` / `carried` / `chained`: a reversal that ran made it
 * from `from` for T (in this run; saved by an earlier one; through an intermediate copy).
 * `repoint`: only re-point moves from both ids to it, as a held reversal notes. `other-logical` /
 * `other-copy`: evidence for another logical id, or of another copy.
 */
type Mode =
  | 'none'
  | 'repoint'
  | 'owned'
  | 'carried'
  | 'chained'
  | 'carried-legacy'
  | 'carried-stale'
  | 'carried-unread'
  | 'chain-broken'
  | 'other-logical'
  | 'other-copy'
  | 'held';
const MODES: readonly Mode[] = [
  'none',
  'repoint',
  'owned',
  'carried',
  'chained',
  'carried-legacy',
  'carried-stale',
  'carried-unread',
  'chain-broken',
  'other-logical',
  'other-copy',
  'held',
];
const EVIDENCE: ReadonlySet<Mode> = new Set(['owned', 'carried', 'chained']);

function rec(
  physicalId: string,
  properties: Record<string, unknown>,
  deletionPolicy?: 'Retain' | 'Delete' | 'Snapshot'
): ResourceState {
  return {
    physicalId,
    resourceType: TYPE,
    properties,
    attributes: {},
    dependencies: [],
    provisionedBy: 'sdk',
    ...(deletionPolicy !== undefined && { deletionPolicy }),
  };
}

function opOf(shape: Shape, retained: boolean): CompletedOperation {
  if (shape === 'create') {
    return {
      logicalId: 'T',
      changeType: 'CREATE',
      resourceType: TYPE,
      provisionedBy: 'sdk',
      physicalId: OP_ID,
      properties: FORWARD,
    };
  }
  return {
    logicalId: 'T',
    changeType: 'UPDATE',
    resourceType: TYPE,
    provisionedBy: 'sdk',
    physicalId: OP_ID,
    properties: FORWARD,
    previousState: rec(PREV_ID, PREVIOUS, 'Delete'),
    wasReplaced: true,
    oldResourceRetained: retained,
    ...(shape === 'delete-first' && { oldDeletedBeforeCreate: true }),
  };
}

async function viewOf(
  mode: Mode,
  from: string,
  recordId: string,
  op: CompletedOperation,
  state: Record<string, ResourceState>
) {
  const moves: RevisionMoves = new Map();
  const view = replayMovesOf(moves);
  const carry = (to: string, identity?: string, replacedIdentity?: string): void =>
    addRecreatedCopies(
      moves,
      { T: { [from]: to } },
      {
        T: [
          {
            from,
            to,
            ...(identity !== undefined && { identity }),
            ...(replacedIdentity !== undefined && { replacedIdentity }),
          },
        ],
      }
    );
  const answer = mode === 'carried-stale' ? 'AROAEXAMPLE2' : IDENTITY;
  switch (mode) {
    case 'repoint':
      moves.set('T', new Map([[OP_ID, recordId], [PREV_ID, recordId]]));
      break;
    case 'owned':
      view.noteOwned!('T', from, recordId);
      break;
    case 'carried':
    case 'carried-stale':
    case 'carried-unread':
      carry(recordId, IDENTITY);
      break;
    case 'carried-legacy':
      addRecreatedCopies(moves, { T: { [from]: recordId } });
      break;
    case 'chained':
    case 'chain-broken':
      carry(MID_ID, MID_IDENTITY);
      addRecreatedCopies(moves, undefined, {
        T: [
          {
            from: MID_ID,
            to: recordId,
            identity: IDENTITY,
            replacedIdentity: mode === 'chained' ? MID_IDENTITY : 'AROAEXAMPLE3',
          },
        ],
      });
      break;
    case 'other-logical':
      view.noteOwned!('X', from, recordId);
      addRecreatedCopies(moves, { X: { [from]: recordId } });
      break;
    case 'other-copy':
      view.noteOwned!('T', from, MID_ID);
      break;
    // A newer segment left the record's copy in place (ids recur): evidence for it changes nothing.
    case 'held':
      view.noteOwned!('T', from, recordId);
      noteLeftCopies(moves, { T: [recordId] });
      break;
    default:
      break;
  }
  // The identity the record carries; `carried-unread`: none.
  state['T'] = {
    ...state['T']!,
    attributes: mode === 'carried-unread' ? {} : { RoleId: answer },
  };
  void op;
  return view;
}

interface Case {
  label: string;
  shape: Shape;
  mode: Mode;
  /** The id the evidence names as the copy's origin. */
  from: string;
  op: CompletedOperation;
  current: ResourceState;
  action: RollbackActionKind;
}

async function* cases(): AsyncGenerator<Case> {
  for (const shape of SHAPES) {
    for (const recordId of [OP_ID, PREV_ID, THIRD_ID]) {
      for (const mode of MODES) {
        for (const from of [OP_ID, PREV_ID]) {
          for (const props of [PREVIOUS, FORWARD, LATER]) {
            for (const policy of [undefined, 'Retain', 'Snapshot', 'Delete'] as const) {
              for (const retained of [false, true]) {
                if (shape === 'create' && (retained || from === PREV_ID)) continue;
                const current = rec(recordId, props, policy);
                const state = { T: current };
                const view = await viewOf(mode, from, recordId, opOf(shape, retained), state);
                const op = withRecreatedId(opOf(shape, retained), state, view);
                yield {
                  label: `${shape} record=${recordId} mode=${mode} from=${from} props=${String(props['DisplayName'])} policy=${policy ?? '-'} retained=${retained}`,
                  shape,
                  mode,
                  from,
                  op: opOf(shape, retained),
                  current,
                  action: classifyRollbackOp(op, state, new Set(), view),
                };
              }
            }
          }
        }
      }
    }
  }
}

const all: Case[] = [];
beforeAll(async () => {
  for await (const c of cases()) all.push(c);
});
const count = (pred: (c: Case) => boolean): number => all.filter(pred).length;
const evidenced = (c: Case): boolean => EVIDENCE.has(c.mode);
const held = (c: Case): boolean => c.mode === 'held';
const third = (c: Case): boolean => c.current.physicalId === THIRD_ID;

describe('a CREATE or replacement takes another copy for its own only on re-create evidence (#9446 class)', () => {
  it('no acting arm meets a third copy no reversal that ran re-created from the op’s new id', () => {
    const violations = all
      .filter((c) => third(c) && ACTS_ON_RECORD.has(c.action))
      .filter((c) => !(evidenced(c) && c.from === OP_ID))
      .map((c) => `${c.label} -> ${c.action}`);
    expect(violations).toEqual([]);
  });

  it('a copy a newer segment left in the record is skipped by every arm, its own id included', () => {
    const acted = all.filter((c) => held(c) && c.action !== 'skip-mismatch').map((c) => `${c.label} -> ${c.action}`);
    expect(acted).toEqual([]);
    expect(count((c) => held(c) && c.current.physicalId === OP_ID)).toBeGreaterThanOrEqual(4);
  });

  it('a replacement reads a third copy as done only when a reversal that ran re-created it from its old id', () => {
    const done = all
      .filter((c) => c.shape !== 'create' && third(c) && c.action === 'skip-already-done')
      .filter((c) => !(evidenced(c) && c.from === PREV_ID))
      .map((c) => c.label);
    expect(done).toEqual([]);
  });

  it('a third copy without evidence is skipped as another attempt’s, never acted on', () => {
    const acted = all
      .filter((c) => third(c) && !evidenced(c))
      .filter((c) => c.action !== 'skip-mismatch')
      .map((c) => `${c.label} -> ${c.action}`);
    expect(acted).toEqual([]);
  });

  it('a third copy re-created from the new id with the op’s new properties is still reversed or deleted', () => {
    const missed = all
      .filter(
        (c) =>
          third(c) &&
          evidenced(c) &&
          c.from === OP_ID &&
          c.current.properties['DisplayName'] === FORWARD.DisplayName &&
          c.current.deletionPolicy !== 'Retain'
      )
      .filter((c) => !ACTS_ON_RECORD.has(c.action))
      .map((c) => `${c.label} -> ${c.action}`);
    expect(missed).toEqual([]);
  });

  it('reaches every arm under every evidence mode and every kind of non-evidence', () => {
    for (const mode of EVIDENCE) {
      expect(
        count((c) => c.mode === mode && third(c) && c.shape === 'create' && c.action === 'delete'),
        `${mode} create delete`
      ).toBeGreaterThanOrEqual(1);
      for (const shape of ['create-first', 'delete-first'] as const) {
        expect(
          count((c) => c.mode === mode && third(c) && c.shape === shape && c.action === 'reverse-replacement'),
          `${mode} ${shape} reverse`
        ).toBeGreaterThanOrEqual(1);
        // An earlier run's copy is never taken as already done: nothing would check AWS (#9741).
        const done = count(
          (c) => c.mode === mode && third(c) && c.shape === shape && c.action === 'skip-already-done'
        );
        if (mode === 'owned') expect(done, `${mode} ${shape} done`).toBeGreaterThanOrEqual(1);
        else expect(done, `${mode} ${shape} done`).toBe(0);
      }
    }
    for (const mode of [
      'none',
      'repoint',
      'carried-legacy',
      'carried-stale',
      'carried-unread',
      'chain-broken',
      'other-logical',
      'other-copy',
    ] as const) {
      for (const shape of SHAPES) {
        expect(
          count((c) => c.mode === mode && third(c) && c.shape === shape && c.action === 'skip-mismatch'),
          `${mode} ${shape}`
        ).toBeGreaterThanOrEqual(4);
      }
    }
    // Equal properties alone: the third copy holds the op's previous (or new) bag, no evidence.
    for (const props of [PREVIOUS, FORWARD]) {
      expect(
        count(
          (c) =>
            c.mode === 'repoint' &&
            third(c) &&
            c.current.properties['DisplayName'] === props.DisplayName &&
            c.action === 'skip-mismatch'
        ),
        `equal ${props.DisplayName}`
      ).toBeGreaterThanOrEqual(4);
    }
  });
});

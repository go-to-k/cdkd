/**
 * go-to-k/cdkd#7723: a rollback that reverses a replacement and brings the old
 * copy back under a NEW physical id (an AWS-generated one) moves every reader
 * of it onto that id, through the moves map #7292's revision readers use. The
 * replay itself is driven end to end, on both rollback drivers, by
 * `deploy-traits-properties.test.ts`; these pin the two pure halves: which
 * values a reversal moved (`noteReversalMove`) and which readers move, are
 * named, or are left alone (`readersToRepoint`).
 */
import { describe, it, expect } from 'vite-plus/test';
import {
  noteReversalMove,
  readersToRepoint,
  type RevisionMoves,
} from '../../../src/deployment/rollback-executor/revision-readers.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor/types.js';
import type { ResourceState } from '../../../src/types/state.js';

const ASSOC = 'AWS::EC2::SubnetRouteTableAssociation';
const READER = 'AWS::AppSync::Resolver';
const OLD = 'rtbassoc-0000000000000old';
const FWD = 'rtbassoc-0000000000000fwd';
const NEW = 'rtbassoc-0000000000000new';
const ARN = (id: string): string => `arn:aws:ec2:us-east-1:123456789012:association/${id}`;

function rec(
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  dependencies?: string[],
  attributes: Record<string, unknown> = {}
): ResourceState {
  return {
    physicalId,
    resourceType,
    properties,
    attributes,
    ...(dependencies !== undefined && { dependencies }),
  } as ResourceState;
}

/** The reversal of P's delete-first replacement: the record held OLD, the deploy made FWD. */
const reversal: CompletedOperation = {
  logicalId: 'P',
  changeType: 'UPDATE',
  resourceType: ASSOC,
  physicalId: FWD,
  previousState: rec(OLD, ASSOC, { SubnetId: 'subnet-1' }, [], { Arn: ARN(OLD) }),
  oldDeletedBeforeCreate: true,
} as CompletedOperation;
const forward = rec(FWD, ASSOC, { SubnetId: 'subnet-1' }, [], { Arn: ARN(FWD) });

describe('noteReversalMove (#7723)', () => {
  it('moves the old and the forward id (and ARN) onto the re-created id', () => {
    const moves: RevisionMoves = new Map();
    const state = { P: rec(NEW, ASSOC, { SubnetId: 'subnet-1' }, [], { Arn: ARN(NEW) }) };
    expect(noteReversalMove(moves, reversal, state, forward)).toBe('moved');
    expect([...moves.get('P')!]).toEqual([
      [OLD, NEW],
      [FWD, NEW],
      [ARN(OLD), ARN(NEW)],
      [ARN(FWD), ARN(NEW)],
    ]);
  });

  it('moves nothing when the old copy came back under its own id', () => {
    const moves: RevisionMoves = new Map();
    const state = { P: rec(OLD, ASSOC, {}, [], { Arn: ARN(OLD) }) };
    expect(noteReversalMove(moves, reversal, state, undefined)).toBe('none');
    expect(moves.size).toBe(0);
  });

  it('a re-adopted old copy moves the readers left on the forward copy back to it', () => {
    const moves: RevisionMoves = new Map();
    const state = { P: rec(OLD, ASSOC, {}, [], { Arn: ARN(OLD) }) };
    expect(noteReversalMove(moves, reversal, state, forward)).toBe('moved');
    expect(moves.get('P')!.get(FWD)).toBe(OLD);
  });

  it('a failed delete-first reversal keeps its readers on the live forward copy', () => {
    const moves: RevisionMoves = new Map();
    // The record still holds the forward copy: the old one is gone.
    expect(noteReversalMove(moves, reversal, { P: forward }, undefined)).toBe('moved');
    expect(moves.get('P')!.get(OLD)).toBe(FWD);
  });

  it('a short or masked id is unmatchable: nothing is substituted on a guess', () => {
    const short: CompletedOperation = {
      ...reversal,
      physicalId: 'prod2',
      previousState: rec('prod', ASSOC, {}, []),
    };
    const moves: RevisionMoves = new Map();
    expect(noteReversalMove(moves, short, { P: rec('prod3', ASSOC, {}, []) }, undefined)).toBe(
      'unmatchable'
    );
    expect(moves.size).toBe(0);
    const masked: CompletedOperation = { ...reversal, previousState: rec('***', ASSOC, {}, []) };
    expect(noteReversalMove(new Map(), masked, { P: rec(NEW, ASSOC, {}, []) }, undefined)).toBe(
      'unmatchable'
    );
  });

  it('an in-place op is no reversal', () => {
    const inPlace = { ...reversal, physicalId: OLD, oldDeletedBeforeCreate: undefined };
    expect(noteReversalMove(new Map(), inPlace, { P: rec(NEW, ASSOC, {}, []) }, undefined)).toBe(
      'none'
    );
  });
});

describe('readersToRepoint (#7723)', () => {
  const moves: RevisionMoves = new Map([
    ['P', new Map([[OLD, NEW], [ARN(OLD), ARN(NEW)]])],
  ]);
  const upstreams = new Set(['P']);

  it('re-points a reader of the moved copy, by id and by ARN, and leaves the rest', () => {
    const state = {
      P: rec(NEW, ASSOC, {}, []),
      Reader: rec('r-1', READER, { Target: OLD, Policy: { Resource: ARN(OLD) } }, ['P']),
      // A reader of the reader: names Reader's id, which never moved.
      ReaderOfReader: rec('r-2', READER, { Target: 'r-1' }, ['Reader']),
      Unrelated: rec('u-1', READER, { Target: 'something-else' }, []),
    };
    const out = readersToRepoint(state, upstreams, moves, new Set(), new Set());
    expect(out.ambiguous).toEqual([]);
    expect(out.nested).toEqual([]);
    expect(out.repoint.map((r) => r.logicalId)).toEqual(['Reader']);
    expect(out.repoint[0]!.record.properties).toEqual({
      Target: NEW,
      Policy: { Resource: ARN(NEW) },
    });
    // The record in state is untouched until the update records it.
    expect(state.Reader.properties['Target']).toBe(OLD);
  });

  it('skips a reader whose op is still to run, and one depending on a pending op', () => {
    const state = {
      P: rec(NEW, ASSOC, {}, []),
      Own: rec('r-1', READER, { Target: OLD }, ['P']),
      Waits: rec('r-2', READER, { Target: OLD, Other: 'q' }, ['P', 'Q']),
      Q: rec('q-1', ASSOC, {}, []),
    };
    const out = readersToRepoint(state, upstreams, moves, new Set(['Own', 'Q']), new Set());
    expect(out.repoint).toEqual([]);
  });

  it('names (never updates) a holder without the dependency, and a nested stack', () => {
    const state = {
      P: rec(NEW, ASSOC, {}, []),
      NoDep: rec('r-1', READER, { Target: OLD }, ['X']),
      NoDeps: rec('r-2', READER, { Target: OLD }),
      Child: rec('arn:stack/child', 'AWS::CloudFormation::Stack', { Parameters: { P: OLD } }, ['P']),
    };
    const out = readersToRepoint(state, upstreams, moves, new Set(), new Set());
    expect(out.repoint).toEqual([]);
    expect(out.ambiguous).toEqual(['NoDep', 'NoDeps']);
    expect(out.nested).toEqual(['Child']);
  });

  it('an orphaned record is left alone', () => {
    const state = { P: rec(NEW, ASSOC, {}, []), Gone: rec('r-1', READER, { Target: OLD }, ['P']) };
    const out = readersToRepoint(state, upstreams, moves, new Set(), new Set(['Gone']));
    expect(out).toEqual({ repoint: [], ambiguous: [], nested: [] });
  });

  it('a create-only reference is kept (it cannot move in place): nothing to send', () => {
    // An event source mapping's EventSourceArn is create-only.
    const state = {
      P: rec(NEW, ASSOC, {}, []),
      Esm: rec('esm-1', 'AWS::Lambda::EventSourceMapping', { EventSourceArn: ARN(OLD) }, ['P']),
    };
    const out = readersToRepoint(state, upstreams, moves, new Set(), new Set());
    expect(out.repoint).toEqual([]);
  });
});

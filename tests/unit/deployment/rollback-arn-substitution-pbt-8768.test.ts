/**
 * go-to-k/cdkd#8768: a reversal that re-creates the old copy under a new
 * name moves its readers by its id AND its ARN. An `AWS::Events::Connection`
 * ARN holds the name followed by an AWS-minted uuid, so the id pair matched
 * inside the old ARN first and the reader got the new name joined to the
 * deleted copy's uuid. The property below walks the class: any moves map
 * whose values contain one another, in any insertion order.
 */
import { describe, it, expect } from 'vite-plus/test';
import fc from 'fast-check';
import {
  noteReversalMove,
  readersToRepoint,
  substituteRevisions,
  type RevisionMoves,
} from '../../../src/deployment/rollback-executor/revision-readers.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor/types.js';
import type { ResourceState } from '../../../src/types/state.js';

const CONN = 'AWS::Events::Connection';
const DEST = 'AWS::Events::ApiDestination';
const PREFIX = 'arn:aws:events:us-east-1:123456789012:connection/';
const OLD = '7eDqofg27s8goXhIkrQrFtCGC-Cq2ilSgkyjYL';
const FWD = 'CdkdBughuntr020231899-conn-v3';
const NEW = '3IFnkxjObQYEtRGo0AWd6qdoS-qyfm8e8yti0p';
const OLD_UUID = 'e66fe925-ad07-45aa-8f24-db6511ec5f1a';
const FWD_UUID = '68c618b9-c7b2-4066-891e-d3f313d547e8';
const NEW_UUID = 'dd3f6e09-68de-4756-9734-50b6961a59af';

function rec(
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  dependencies: string[] = [],
  attributes: Record<string, unknown> = {}
): ResourceState {
  return { physicalId, resourceType, properties, attributes, dependencies } as ResourceState;
}
const connAttrs = (name: string, uuid: string): Record<string, unknown> => ({
  Arn: `${PREFIX}${name}/${uuid}`,
  ArnForPolicy: `${PREFIX}${name}`,
});

describe('a re-created Connection moves its readers to its own ARN (#8768)', () => {
  it('sends the reader the re-created ARN, never the new name with the old uuid', () => {
    const reversal = {
      logicalId: 'Conn',
      changeType: 'UPDATE',
      resourceType: CONN,
      physicalId: FWD,
      previousState: rec(OLD, CONN, {}, [], connAttrs(OLD, OLD_UUID)),
    } as CompletedOperation;
    const forward = rec(FWD, CONN, { Name: FWD }, [], connAttrs(FWD, FWD_UUID));
    const state = {
      Conn: rec(NEW, CONN, {}, [], connAttrs(NEW, NEW_UUID)),
      Dest: rec('dest-1', DEST, { ConnectionArn: `${PREFIX}${OLD}/${OLD_UUID}` }, ['Conn']),
    };
    const moves: RevisionMoves = new Map();
    expect(noteReversalMove(moves, reversal, state, forward)).toBe('moved');
    const out = readersToRepoint(state, new Set(['Conn']), moves, new Set(), new Set());
    expect(out.repoint.map((r) => r.logicalId)).toEqual(['Dest']);
    expect(out.repoint[0]!.record.properties).toEqual({
      ConnectionArn: `${PREFIX}${NEW}/${NEW_UUID}`,
    });
    // A reader left on the failed deploy's copy moves the same way.
    const fromForward = substituteRevisions(`${PREFIX}${FWD}/${FWD_UUID}`, moves.get('Conn')!);
    expect(fromForward).toBe(`${PREFIX}${NEW}/${NEW_UUID}`);
    // ...and a bare name or a policy ARN still moves on its own pair.
    expect(substituteRevisions(OLD, moves.get('Conn')!)).toBe(NEW);
    expect(substituteRevisions(`${PREFIX}${OLD}`, moves.get('Conn')!)).toBe(`${PREFIX}${NEW}`);
  });
});

/** A token `occurrences` treats as whole: alphanumerics, no joiner at either end. */
const token = fc.stringMatching(/^[A-Za-z0-9]{6,12}$/);

describe('substituteRevisions over nested values (#8768, class)', () => {
  it('maps each moved value to its own target whatever the pairs insertion order', () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(token, { minLength: 6, maxLength: 6 }),
        fc.array(fc.nat(), { minLength: 4, maxLength: 4 }),
        fc.constantFrom('/', ':', ' '),
        (t, order, sep) => {
          const [oldName, newName, oldTail, newTail, head, other] = t as [
            string,
            string,
            string,
            string,
            string,
            string,
          ];
          // Four pairs whose `from` values nest: name < head+name < head+name+tail.
          const pairs: [string, string][] = [
            [oldName, newName],
            [`${head}${sep}${oldName}`, `${head}${sep}${newName}`],
            [
              `${head}${sep}${oldName}${sep}${oldTail}`,
              `${head}${sep}${newName}${sep}${newTail}`,
            ],
            [other, `${other}x`],
          ];
          const shuffled = pairs
            .map((p, i) => ({ p, k: order[i]! }))
            .sort((a, b) => a.k - b.k)
            .map(({ p }) => p);
          const moves = new Map(shuffled);
          for (const [from, to] of pairs) {
            expect(substituteRevisions(from, moves)).toBe(to);
            // Embedded in a reader's longer value, between separators.
            expect(substituteRevisions(`pre ${from} post`, moves)).toBe(`pre ${to} post`);
            expect(substituteRevisions({ a: [from] }, moves)).toEqual({ a: [to] });
          }
          // Two rollbacks' moves in one map (B -> B', then B' -> A') compose,
          // whole value by whole value, for the ARN as for the name.
          const later = new Map([...moves, [newName, other], [pairs[2]![1], `${other}-arn`]]);
          expect(substituteRevisions(oldName, later)).toBe(other);
          expect(substituteRevisions(pairs[2]![0], later)).toBe(`${other}-arn`);
          // A token inside a replacement is never matched again.
          expect(substituteRevisions(pairs[1]![0], later)).toBe(pairs[1]![1]);
        }
      )
    );
  });

  /** `origin/main`'s pair-after-pair substitution, transcribed (#8768's subject). */
  function pairAfterPair(text: string, moves: ReadonlyMap<string, string>): string {
    let out = text;
    for (const [from, to] of moves) out = out.split(from).join(to);
    return out;
  }

  it('matches the pair-after-pair substitution wherever no moved value holds another', () => {
    // Fixed-length tokens: none contains another, so the old order was safe
    // and the new one must agree with it, chains and cycles included.
    const fixed = fc.stringMatching(/^[A-Za-z0-9]{8}$/);
    fc.assert(
      fc.property(
        fc.uniqueArray(fixed, { minLength: 2, maxLength: 6 }),
        fc.array(fc.tuple(fc.nat(), fc.nat()), { minLength: 1, maxLength: 8 }),
        fc.array(fc.nat(), { minLength: 1, maxLength: 8 }),
        (tokens, rawPairs, picks) => {
          const moves = new Map<string, string>();
          for (const [f, t] of rawPairs) {
            const from = tokens[f % tokens.length]!;
            const to = tokens[t % tokens.length]!;
            if (from !== to && !moves.has(from)) moves.set(from, to);
          }
          const text = picks.map((p) => tokens[p % tokens.length]!).join(' / ');
          expect(substituteRevisions(text, moves)).toBe(pairAfterPair(text, moves));
        }
      )
    );
  });

  it('returns the same object when nothing matched', () => {
    const bag = { a: ['keep'], b: 'also-keep' };
    expect(substituteRevisions(bag, new Map([['absent-value', 'x']]))).toBe(bag);
  });
});

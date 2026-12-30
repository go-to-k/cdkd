/**
 * go-to-k/cdkd#9399: the end-of-replay pass names each copy the failed deploy made that stays
 * listed while it reads a replacement's new copy the replay deleted, and nothing else.
 */
import { describe, it, expect } from 'vite-plus/test';
import {
  listedReadersOfDeletedCopies,
  replacementNewCopies,
} from '../../../src/deployment/rollback-executor/listed-copy-readers.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';
import type { ResourceState, SupersededResourceRecord } from '../../../src/types/state.js';

const TYPE = 'AWS::SNS::Topic';
const rec = (physicalId: string, dependencies: string[] = [], extra: Partial<ResourceState> = {}) =>
  ({ physicalId, resourceType: TYPE, properties: {}, attributes: {}, dependencies, provisionedBy: 'sdk', ...extra }) as ResourceState;
const replaced = (logicalId: string, prefix: string): CompletedOperation => ({
  logicalId,
  changeType: 'UPDATE',
  resourceType: TYPE,
  provisionedBy: 'sdk',
  physicalId: `${prefix}-new`,
  previousState: rec(`${prefix}-old`),
});
const row = (logicalId: string, state: ResourceState): SupersededResourceRecord => ({
  logicalId,
  supersededAt: 1,
  state,
});

/** T replaced, then L replaced reading it; the replay took T back to its old copy. */
function scene(ops = [replaced('T', 't'), replaced('L', 'l')], tNew = rec('t-new')) {
  const start = { T: tNew, L: rec('l-new', ['T']) };
  const copies = replacementNewCopies(ops, start, new Set());
  const after: Record<string, ResourceState> = { T: rec('t-old'), L: rec('l-old', ['T']) };
  return { ops, copies, after };
}

describe('listedReadersOfDeletedCopies (#9399)', () => {
  it('names a listed copy reading a new copy no record or entry names', () => {
    const { ops, copies, after } = scene();
    expect(listedReadersOfDeletedCopies(ops, copies, [row('L', rec('l-new', ['T']))], after)).toEqual([
      ['L', 'T'],
    ]);
  });

  it('not when the target new copy is still listed or still the record', () => {
    const { ops, copies, after } = scene();
    const listed = [row('L', rec('l-new', ['T'])), row('T', rec('t-new'))];
    expect(listedReadersOfDeletedCopies(ops, copies, listed, after)).toEqual([]);
    expect(
      listedReadersOfDeletedCopies(ops, copies, [row('L', rec('l-new', ['T']))], { ...after, T: rec('t-new') })
    ).toEqual([]);
  });

  it('not for a copy made before the target was replaced: it read the old copy', () => {
    const { copies, after } = scene();
    const ops = [replaced('L', 'l'), replaced('T', 't')];
    expect(listedReadersOfDeletedCopies(ops, copies, [row('L', rec('l-new', ['T']))], after)).toEqual([]);
  });

  it('not for a copy a record holds, nor a kept credential row', () => {
    const { ops, copies, after } = scene();
    const held = { ...after, L: rec('l-new', ['T']) };
    expect(listedReadersOfDeletedCopies(ops, copies, [row('L', rec('l-new', ['T']))], held)).toEqual([]);
    const credential = { ...row('L', rec('l-new', ['T'])), heldForCredentialReaders: { holders: [] } };
    expect(listedReadersOfDeletedCopies(ops, copies, [credential], after)).toEqual([]);
  });

  it('names a listed copy waiting for a record of another type that has its id', () => {
    const { ops, copies, after } = scene();
    const held = { ...after, P: { ...rec('l-new'), resourceType: 'AWS::Test::Policy' } };
    expect(listedReadersOfDeletedCopies(ops, copies, [row('L', rec('l-new', ['T']))], held)).toEqual([
      ['L', 'T'],
    ]);
  });

  it('not for a row the failed deploy did not make', () => {
    const { ops, copies, after } = scene();
    expect(listedReadersOfDeletedCopies(ops, copies, [row('L', rec('l-earlier', ['T']))], after)).toEqual([]);
  });

  it('not for a new copy UpdateReplacePolicy: Retain leaves in AWS', () => {
    const { ops, copies, after } = scene(undefined, rec('t-new', [], { updateReplacePolicy: 'Retain' }));
    expect([...copies.keys()]).toEqual(['L']);
    expect(listedReadersOfDeletedCopies(ops, copies, [row('L', rec('l-new', ['T']))], after)).toEqual([]);
  });

  it('names a reader of a new copy under Retain that CloudFormation updated in place (#9433)', () => {
    const ops = [{ ...replaced('T', 't'), cfnUpdatesInPlace: true as const }, replaced('L', 'l')];
    const { copies, after } = scene(ops, rec('t-new', [], { updateReplacePolicy: 'Retain' }));
    expect([...copies.keys()].sort()).toEqual(['L', 'T']);
    expect(copies.get('T')?.updateReplacePolicy).toBe('Retain');
    expect(listedReadersOfDeletedCopies(ops, copies, [row('L', rec('l-new', ['T']))], after)).toEqual([
      ['L', 'T'],
    ]);
  });

  it('names a reader of a new copy a newer segment re-created under another id', () => {
    const moves = {
      withMoves: (record: ResourceState) => record.properties,
      recreatedFrom: (logicalId: string, from: string, record: ResourceState) =>
        logicalId === 'T' && from === 't-new' && record.physicalId === 't-moved',
    };
    const ops = [{ ...replaced('T', 't'), properties: { Side: 'b' } }, replaced('L', 'l')];
    const start = { T: rec('t-moved', [], { properties: { Side: 'b' } }), L: rec('l-new', ['T']) };
    expect([...replacementNewCopies(ops, start, new Set()).keys()]).toEqual(['L']);
    const copies = replacementNewCopies(ops, start, new Set(), moves);
    expect(copies.get('T')?.physicalId).toBe('t-moved');
    const after: Record<string, ResourceState> = { T: rec('t-old'), L: rec('l-old', ['T']) };
    expect(listedReadersOfDeletedCopies(ops, copies, [row('L', rec('l-new', ['T']))], after)).toEqual([
      ['L', 'T'],
    ]);
  });

  it('not for a record that names neither copy, nor one already taken back', () => {
    const ops = [replaced('T', 't'), replaced('L', 'l')];
    const start = { T: rec('t-other'), L: rec('l-old', ['T']) };
    expect([...replacementNewCopies(ops, start, new Set()).keys()]).toEqual([]);
  });
});

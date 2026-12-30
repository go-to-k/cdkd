/**
 * A newer segment's record that is exactly this older segment's own forward result, which this
 * replay's own action undoes (#9767), reads nothing the newer deploy made while no other copy of its
 * id is live. A skip, a failed op or a copy a newer op left in the record proves nothing.
 */
import { describe, expect, it } from 'vite-plus/test';
import {
  copiesBeside,
  newerReaderHit,
  newerReaderRefusal,
  type ListedCopy,
} from '../../../src/deployment/rollback-executor/newer-readers-preflight.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';
import {
  loadSegmentMoves,
  type RevisionMoves,
} from '../../../src/deployment/rollback-executor/revision-readers.js';
import type { ResourceState } from '../../../src/types/state.js';
import {
  leftLiveReadersOf,
  runStartOf,
} from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';

const TOPIC = 'AWS::SNS::Topic';
const SUB = 'AWS::SNS::Subscription';
const rec = (physicalId: string, extra: Partial<ResourceState> = {}): ResourceState => ({
  physicalId,
  resourceType: TOPIC,
  properties: { TopicName: physicalId },
  attributes: {},
  dependencies: [],
  ...extra,
});
const subRec = (physicalId: string, topic: string, extra: Partial<ResourceState> = {}) =>
  rec(physicalId, {
    resourceType: SUB,
    properties: { TopicArn: topic },
    dependencies: ['Topic'],
    ...extra,
  });
/** This segment replaced the topic (t-0 -> t-1) and the subscription reading it (s-0 -> s-1). */
const ops: CompletedOperation[] = [
  {
    logicalId: 'Topic',
    changeType: 'UPDATE',
    resourceType: TOPIC,
    physicalId: 't-1',
    properties: { TopicName: 't-1' },
    previousState: rec('t-0'),
    wasReplaced: true,
    oldResourceRetained: false,
  },
  {
    logicalId: 'Sub',
    changeType: 'UPDATE',
    resourceType: SUB,
    physicalId: 's-1',
    properties: { TopicArn: 't-1' },
    previousState: subRec('s-0', 't-0'),
    wasReplaced: true,
    oldResourceRetained: false,
  },
];
// As this segment's deploy left them: what the newer rollback put back.
const forward = (): Record<string, ResourceState> => ({
  Topic: rec('t-1'),
  Sub: subRec('s-1', 't-1'),
});

const hit = (
  state: Record<string, ResourceState>,
  listedCopies: ListedCopy[] = [],
  operations = ops,
  extra: { moves?: RevisionMoves; failedOperations?: never[]; orphans?: string[]; newerIds?: string[] } = {}
) =>
  newerReaderHit({
    operations,
    failedOperations: extra.failedOperations ?? [],
    stateResources: state,
    newerIds: new Set(extra.newerIds ?? ['Sub']),
    orphanLogicalIds: new Set(extra.orphans),
    moves: extra.moves ?? new Map(),
    listedCopies,
  });

describe('newerReaderHit: a record as this segment left it (#9767)', () => {
  it('is no newer reader', () => {
    expect(hit(forward())).toBeUndefined();
  });

  it('leaves the old copy this segment takes back out of the other copies', () => {
    expect(hit(forward(), [{ logicalId: 'Sub', state: subRec('s-0', 't-0') }])).toBeUndefined();
    expect(hit(forward(), [{ logicalId: 'Sub', state: subRec('s-1', 't-1') }])).toBeUndefined();
  });

  // As a Lambda permission's statement id, shared by permissions on two functions.
  it.each([
    ['the record', subRec('s-1', 't-9')],
    ['the old copy it takes back', subRec('s-0', 't-9')],
    ['the old copy, of another type', { ...subRec('s-0', 't-0'), resourceType: TOPIC }],
  ])('is a newer reader where a listed row names the id of %s for another resource', (_label, state) => {
    expect(hit(forward(), [{ logicalId: 'Sub', state }])).toEqual({ reader: 'Sub', target: 'Topic' });
  });

  it('is a newer reader where an --orphan reader holds it back', () => {
    const held = newerReaderHit({
      operations: ops,
      failedOperations: [],
      stateResources: forward(),
      newerIds: new Set(['Sub']),
      orphanLogicalIds: new Set(),
      moves: new Map(),
      orphanedReaders: new Map([['Reader', new Set(['Sub'])]]),
    });
    expect(held).toEqual({ reader: 'Sub', target: 'Topic' });
  });

  describe('where --orphan holds back the undo behind a replacement it leaves (#9401), the record stays this segment\'s own', () => {
    const QUEUE = 'AWS::SQS::Queue';
    const queueOp: CompletedOperation = {
      logicalId: 'Queue',
      changeType: 'UPDATE',
      resourceType: QUEUE,
      physicalId: 'q-1',
      properties: { QueueName: 'q-1' },
      previousState: rec('q-0', { resourceType: QUEUE, properties: { QueueName: 'q-0' } }),
      wasReplaced: true,
      oldResourceRetained: false,
    };
    const queueInPlace: CompletedOperation = {
      ...queueOp,
      physicalId: 'q-0',
      properties: { QueueName: 'q-0', DelaySeconds: 1 },
      wasReplaced: undefined,
      oldResourceRetained: undefined,
    } as CompletedOperation;
    const topicOp: CompletedOperation = {
      logicalId: 'Topic',
      changeType: 'UPDATE',
      resourceType: TOPIC,
      physicalId: 't-1',
      properties: { TopicName: 't-1', DisplayName: 'new' },
      previousState: rec('t-1'),
    };
    const readsBoth = { dependencies: ['Topic', 'Queue'] };
    const subInPlace: CompletedOperation = {
      logicalId: 'Sub',
      changeType: 'UPDATE',
      resourceType: SUB,
      physicalId: 's-1',
      properties: { TopicArn: 't-1', Endpoint: 'q-1' },
      previousState: subRec('s-1', 't-1', readsBoth),
    };
    const subReplaced: CompletedOperation = {
      ...subInPlace,
      previousState: subRec('s-0', 't-1', readsBoth),
      wasReplaced: true,
      oldResourceRetained: false,
    };
    const state = (queue: string) => ({
      Topic: rec('t-1', { properties: { TopicName: 't-1', DisplayName: 'new' } }),
      Queue: rec(queue, { resourceType: QUEUE, properties: { QueueName: queue } }),
      Sub: subRec('s-1', 't-1', { properties: { TopicArn: 't-1', Endpoint: 'q-1' }, ...readsBoth }),
    });

    it.each([
      ['its revert', subInPlace],
      ['its reversal', subReplaced],
      ['its re-adopting reversal', { ...subReplaced, oldResourceRetained: true }],
    ])('is no newer reader where the run holds back %s', (_label, subOp) => {
      expect(hit(state('q-1'), [], [topicOp, queueOp, subOp], { orphans: ['Queue'] })).toBeUndefined();
    });

    it('is no newer reader where a reversal held behind the --orphaned id holds back its revert in turn', () => {
      const midOp: CompletedOperation = {
        logicalId: 'Mid',
        changeType: 'UPDATE',
        resourceType: QUEUE,
        physicalId: 'm-1',
        properties: { QueueName: 'm-1' },
        previousState: rec('m-0', { resourceType: QUEUE, properties: { QueueName: 'm-0' }, dependencies: ['Queue'] }),
        wasReplaced: true,
        oldResourceRetained: false,
      };
      const readsMid = { dependencies: ['Topic', 'Mid'] };
      const sub: CompletedOperation = { ...subInPlace, previousState: subRec('s-1', 't-1', readsMid) };
      const world = {
        ...state('q-1'),
        Mid: rec('m-1', { resourceType: QUEUE, properties: { QueueName: 'm-1' }, dependencies: ['Queue'] }),
        Sub: subRec('s-1', 't-1', { properties: { TopicArn: 't-1', Endpoint: 'q-1' }, ...readsMid }),
      };
      expect(hit(world, [], [topicOp, queueOp, midOp, sub], { orphans: ['Queue'] })).toBeUndefined();
      expect(hit(world, [], [topicOp, queueOp, midOp, sub])).toBeUndefined();
    });

    it('is no newer reader where the --orphaned id was updated in place, which holds nothing back', () => {
      expect(hit(state('q-0'), [], [topicOp, queueInPlace, subReplaced], { orphans: ['Queue'] })).toBeUndefined();
    });
  });


  it.each<[string, () => Record<string, ResourceState>, ListedCopy[]?]>([
    ['the newer deploy left other properties', () => ({ ...forward(), Sub: subRec('s-1', 't-2') })],
    ['the record names another copy', () => ({ ...forward(), Sub: subRec('s-2', 't-1') })],
    [
      'the record is of another type',
      () => ({ ...forward(), Sub: { ...subRec('s-1', 't-1'), resourceType: TOPIC } }),
    ],
    [
      'state masks a value of the record',
      () => ({ ...forward(), Sub: subRec('s-1', 't-1', { properties: { TopicArn: '****' } }) }),
    ],
    [
      'a value of the record is unsettled',
      () => ({ ...forward(), Sub: subRec('s-1', 't-1', { unsettledProperties: ['TopicArn'] }) }),
    ],
    ['state lists another copy of its id', forward, [{ logicalId: 'Sub', state: { physicalId: 's-2' } }]],
  ])('is a newer reader where %s', (_label, state, listed) => {
    expect(hit(state(), listed)).toEqual({ reader: 'Sub', target: 'Topic' });
  });

  it('is a newer reader where what it reads is a record a newer deploy left otherwise', () => {
    // This segment changed only the topic's policy; a newer deploy's value is still on it, which the
    // subscription, held, would read while this segment reverts the topic.
    const topicPolicy: CompletedOperation = {
      logicalId: 'Topic',
      changeType: 'UPDATE',
      resourceType: TOPIC,
      physicalId: 't-1',
      properties: { TopicName: 't-1' },
      previousState: rec('t-1', { deletionPolicy: 'Retain' }),
    };
    const state = { ...forward(), Topic: rec('t-1', { properties: { TopicName: 't-1', DisplayName: 'r1' } }) };
    expect(hit(state, [], [topicPolicy, ops[1]!], { newerIds: ['Sub', 'Topic'] })).toEqual({
      reader: 'Sub',
      target: 'Topic',
    });
    expect(hit(forward(), [], [topicPolicy, ops[1]!], { newerIds: ['Sub', 'Topic'] })).toBeUndefined();
  });

  it('is a newer reader where what it reads has a value not settled', () => {
    const topicPolicy: CompletedOperation = {
      logicalId: 'Topic',
      changeType: 'UPDATE',
      resourceType: TOPIC,
      physicalId: 't-1',
      properties: { TopicName: 't-1' },
      previousState: rec('t-1', { deletionPolicy: 'Retain' }),
    };
    const state = { ...forward(), Topic: rec('t-1', { unsettledProperties: ['TopicName'] }) };
    expect(hit(state, [], [topicPolicy, ops[1]!])).toEqual({ reader: 'Sub', target: 'Topic' });
    expect(hit(forward(), [], [topicPolicy, ops[1]!])).toBeUndefined();
  });

  it('is a newer reader where what it reads has a failed op here', () => {
    const topicPolicy: CompletedOperation = {
      logicalId: 'Topic',
      changeType: 'UPDATE',
      resourceType: TOPIC,
      physicalId: 't-1',
      properties: { TopicName: 't-1' },
      previousState: rec('t-1', { deletionPolicy: 'Retain' }),
    };
    const failed = [
      { logicalId: 'Topic', changeType: 'UPDATE', resourceType: TOPIC, physicalId: 't-1', previousState: rec('t-1'), attemptedProperties: { TopicName: 't-1', DisplayName: 'x' } },
    ] as never[];
    expect(hit(forward(), [], [topicPolicy, ops[1]!], { failedOperations: failed })).toEqual({
      reader: 'Sub',
      target: 'Topic',
    });
  });

  describe('past an acting dependency, through what nothing here changes', () => {
    // Sub reads Topic (acting, as this segment left it), which reads Fn (no op here), which reads
    // Param (acting): main refuses at Topic, so the walk follows Fn on to Param.
    const PARAM = 'AWS::SSM::Parameter';
    const FN = 'AWS::Lambda::Function';
    const topicOp: CompletedOperation = {
      logicalId: 'Topic',
      changeType: 'UPDATE',
      resourceType: TOPIC,
      physicalId: 't-1',
      properties: { TopicName: 't-1' },
      previousState: rec('t-1', { dependencies: ['Fn'], deletionPolicy: 'Retain' }),
    };
    const paramOp: CompletedOperation = {
      logicalId: 'Param',
      changeType: 'UPDATE',
      resourceType: PARAM,
      physicalId: 'p-1',
      properties: { Name: 'p-1' },
      previousState: rec('p-1', { resourceType: PARAM, properties: { Name: 'p-1' }, deletionPolicy: 'Retain' }),
    };
    const world = (param: Partial<ResourceState>) => ({
      Sub: subRec('s-1', 't-1'),
      Topic: rec('t-1', { dependencies: ['Fn'] }),
      Fn: rec('f-1', { resourceType: FN, properties: { FunctionName: 'f-1' }, dependencies: ['Param'] }),
      Param: rec('p-1', { resourceType: PARAM, properties: { Name: 'p-1' }, ...param }),
    });
    const run = (param: Partial<ResourceState>, newerIds = ['Sub', 'Topic', 'Param']) =>
      hit(world(param), [], [topicOp, paramOp, ops[1]!], { newerIds });

    it('is a newer reader where Param carries a newer deploy\'s value', () => {
      expect(run({ properties: { Name: 'p-1', Value: 'r1' } })).toEqual({ reader: 'Sub', target: 'Param', through: true });
    });

    it('is a newer reader where a value of Param is not settled', () => {
      expect(run({ unsettledProperties: ['Name'] }, ['Sub', 'Topic'])).toEqual({ reader: 'Sub', target: 'Param', through: true });
    });

    it('is no newer reader where Param is as this segment left it', () => {
      expect(run({})).toBeUndefined();
    });
  });

  describe('closed over everything a forward record reads', () => {
    const PARAM = 'AWS::SSM::Parameter';
    const FN = 'AWS::Lambda::Function';
    const topicOp = (deps: string[]): CompletedOperation => ({
      logicalId: 'Topic',
      changeType: 'UPDATE',
      resourceType: TOPIC,
      physicalId: 't-1',
      properties: { TopicName: 't-1' },
      previousState: rec('t-1', { dependencies: deps, deletionPolicy: 'Retain' }),
    });
    const paramOp: CompletedOperation = {
      logicalId: 'Param',
      changeType: 'UPDATE',
      resourceType: PARAM,
      physicalId: 'p-1',
      properties: { Name: 'p-1' },
      previousState: rec('p-1', { resourceType: PARAM, properties: { Name: 'p-1' }, deletionPolicy: 'Retain' }),
    };
    const fn = (id: string, deps: string[], extra: Partial<ResourceState> = {}) =>
      rec(id, { resourceType: FN, properties: { FunctionName: id }, dependencies: deps, ...extra });
    const param = (extra: Partial<ResourceState> = {}) =>
      rec('p-1', { resourceType: PARAM, properties: { Name: 'p-1' }, ...extra });
    const sub = (deps: string[]) => subRec('s-1', 't-1', { dependencies: deps });

    it('is a newer reader where the chain passes another newer record', () => {
      // Sub -> Topic -> C -> B (a newer record, walked from itself) -> D -> Param (not settled).
      const state = {
        Sub: sub(['Topic']),
        Topic: rec('t-1', { dependencies: ['C'] }),
        C: fn('c-1', ['B']),
        B: fn('b-1', ['D']),
        D: fn('d-1', ['Param']),
        Param: param({ unsettledProperties: ['Name'] }),
      };
      // B, walked itself, reaches Param first.
      expect(hit(state, [], [topicOp(['C']), paramOp, ops[1]!], { newerIds: ['Sub', 'Topic', 'B'] })).toEqual({
        reader: 'B',
        target: 'Param',
        through: true,
      });
    });

    it('is a newer reader where it reads through a record nothing here changes, beside one it does', () => {
      // Sub -> Topic (acted on, as this segment left it), and Sub -> Fn (no op) -> Param (not settled).
      const state = {
        Sub: sub(['Topic', 'Fn']),
        Topic: rec('t-1'),
        Fn: fn('f-1', ['Param']),
        Param: param({ unsettledProperties: ['Name'] }),
      };
      expect(hit(state, [], [topicOp([]), paramOp, ops[1]!], { newerIds: ['Sub', 'Topic'] })).toEqual({
        reader: 'Sub',
        target: 'Param',
        through: true,
      });
    });

    it('is a newer reader where the chain passes another forward record', () => {
      // Sub -> Topic (a forward record too: replaced here, as this segment left it, newer) -> Fn (no op)
      // -> Param, which this segment changes and which carries a newer deploy's value.
      const state = {
        Sub: sub(['Topic']),
        Topic: rec('t-1', { dependencies: ['Fn'] }),
        Fn: fn('f-1', ['Param']),
        Param: param({ properties: { Name: 'p-1', Value: 'r1' } }),
      };
      const found = hit(state, [], [ops[0]!, paramOp, ops[1]!], { newerIds: ['Sub', 'Topic', 'Param'] });
      expect(found).toEqual({ reader: 'Sub', target: 'Param', through: true });
      expect(newerReaderRefusal(found!, 'S', false).message).toContain(
        'Sub, which a newer deploy wrote and its rollback left in state, depends on Param through what it reads, which'
      );
    });

    it('refuses for a newer record it reads that nothing here changes, by that record\'s own check', () => {
      // Sub -> Fn: a newer deploy's value, no op here, and Fn reads Param, which this segment changes.
      // Sub's own walk passes Param (as this segment left it); Fn, walked from itself as on main, is
      // no forward record, so its direct read of Param refuses.
      const state = {
        Sub: sub(['Topic', 'Fn']),
        Topic: rec('t-1'),
        Fn: fn('f-1', ['Param'], { properties: { FunctionName: 'f-1', Timeout: 15 } }),
        Param: param(),
      };
      const operations = [topicOp([]), paramOp, ops[1]!];
      expect(hit(state, [], operations, { newerIds: ['Sub', 'Topic', 'Fn'] })).toEqual({ reader: 'Fn', target: 'Param' });
      // Not a reader of what nothing here changes, as on main.
      expect(hit(state, [], [topicOp([]), ops[1]!], { newerIds: ['Sub', 'Topic', 'Fn'] })).toBeUndefined();
    });
  });

  describe('over the whole segment, as main refuses it anywhere', () => {
    const PARAM = 'AWS::SSM::Parameter';
    const FN = 'AWS::Lambda::Function';
    const replaced = (id: string): CompletedOperation => ({
      logicalId: id.toUpperCase(),
      changeType: 'UPDATE',
      resourceType: TOPIC,
      physicalId: `${id}-1`,
      properties: { TopicName: `${id}-1` },
      previousState: rec(`${id}-0`),
      wasReplaced: true,
      oldResourceRetained: false,
    });
    const policyOnly = (logicalId: string, pid: string): CompletedOperation => ({
      logicalId,
      changeType: 'UPDATE',
      resourceType: PARAM,
      physicalId: pid,
      properties: { Name: pid },
      previousState: rec(pid, { resourceType: PARAM, properties: { Name: pid }, deletionPolicy: 'Retain' }),
    });
    const param = (pid: string, extra: Partial<ResourceState> = {}) =>
      rec(pid, { resourceType: PARAM, properties: { Name: pid }, ...extra });
    const fn = (id: string, deps: string[]) =>
      rec(id, { resourceType: FN, properties: { FunctionName: id }, dependencies: deps });
    // A (forward) reads P, which this segment changes: main refuses the segment there.
    const base = {
      A: rec('a-1', { dependencies: ['P'] }),
      P: param('p-1'),
      C: fn('c-1', ['A', 'B']),
      B: param('b-1', { properties: { Name: 'b-1', Value: 'r1' } }),
    };
    const operations = [replaced('a'), policyOnly('P', 'p-1'), policyOnly('B', 'b-1')];

    it('is a newer reader where another forward record reads, through what nothing here changes, a record a newer deploy left', () => {
      const state = { ...base, T: rec('t-1', { dependencies: ['C'] }) };
      expect(hit(state, [], [...operations, replaced('t')], { newerIds: ['A', 'T', 'B'] })).toEqual({
        reader: 'T',
        target: 'B',
        through: true,
      });
    });

    it('is a newer reader where a newer record with no op here reads it so', () => {
      const state = { ...base, X: fn('x-1', ['C']) };
      expect(hit(state, [], operations, { newerIds: ['A', 'X', 'B'] })).toEqual({
        reader: 'X',
        target: 'B',
        through: true,
      });
    });

    it('is no newer reader where main refuses nowhere, whatever is read further', () => {
      const state = { ...base, A: rec('a-1'), X: fn('x-1', ['C']) };
      expect(hit(state, [], operations, { newerIds: ['A', 'X', 'B'] })).toBeUndefined();
    });
  });

  it('ends on records as this segment left them that read each other', () => {
    const a: CompletedOperation = {
      logicalId: 'Topic',
      changeType: 'UPDATE',
      resourceType: TOPIC,
      physicalId: 't-1',
      properties: { TopicName: 't-1' },
      previousState: rec('t-1', { dependencies: ['Other'], deletionPolicy: 'Retain' }),
    };
    const b: CompletedOperation = {
      ...a,
      logicalId: 'Other',
      physicalId: 'o-1',
      properties: { TopicName: 'o-1' },
      previousState: rec('o-1', { dependencies: ['Topic'], deletionPolicy: 'Retain' }),
    };
    const state = {
      Sub: subRec('s-1', 't-1'),
      Topic: rec('t-1', { dependencies: ['Other'] }),
      Other: rec('o-1', { dependencies: ['Topic'] }),
    };
    expect(hit(state, [], [a, b, ops[1]!])).toBeUndefined();
  });

  it('walks no further than the walk does from what it reads that this segment leaves', () => {
    // Topic is as this segment left it and nothing here changes it; what Topic reads is the older
    // deploy's ordering to serve, as for any record.
    const PARAM = 'AWS::SSM::Parameter';
    const topicSame: CompletedOperation = {
      logicalId: 'Topic',
      changeType: 'UPDATE',
      resourceType: TOPIC,
      physicalId: 't-1',
      properties: { TopicName: 't-1' },
      previousState: rec('t-1', { dependencies: ['Param'] }),
    };
    const paramOp: CompletedOperation = {
      logicalId: 'Param',
      changeType: 'UPDATE',
      resourceType: PARAM,
      physicalId: 'p-1',
      properties: { Name: 'p-1', Value: 'r1' },
      previousState: rec('p-1', { resourceType: PARAM, properties: { Name: 'p-1', Value: 'r0' } }),
    };
    const state = {
      ...forward(),
      Topic: rec('t-1', { dependencies: ['Param'] }),
      Param: rec('p-1', { resourceType: PARAM, properties: { Name: 'p-1', Value: 'r1' }, unsettledProperties: ['Value'] }),
    };
    expect(hit(state, [], [topicSame, paramOp, ops[1]!])).toBeUndefined();
  });

  it('is a newer reader where what it reads reads a record a newer deploy left otherwise', () => {
    // Sub reads Topic, which reads Param: this segment changed only their policies, and Param still
    // carries a newer deploy's value, which this segment reverts.
    const PARAM = 'AWS::SSM::Parameter';
    const policyOnly = (logicalId: string, type: string, pid: string, deps: string[]): CompletedOperation => ({
      logicalId,
      changeType: 'UPDATE',
      resourceType: type,
      physicalId: pid,
      properties: { Name: pid },
      previousState: rec(pid, { resourceType: type, properties: { Name: pid }, dependencies: deps, deletionPolicy: 'Retain' }),
    });
    const topicOp = policyOnly('Topic', TOPIC, 't-1', ['Param']);
    const paramOp = policyOnly('Param', PARAM, 'p-1', []);
    const world = (value: string) => ({
      Sub: subRec('s-1', 't-1'),
      Topic: rec('t-1', { properties: { Name: 't-1' }, dependencies: ['Param'] }),
      Param: rec('p-1', { resourceType: PARAM, properties: { Name: 'p-1', ...(value !== '' && { Value: value }) } }),
    });
    const newerIds = ['Sub', 'Topic', 'Param'];
    expect(hit(world('r1'), [], [topicOp, paramOp, ops[1]!], { newerIds })).toEqual({
      reader: 'Sub',
      target: 'Param',
      through: true,
    });
    expect(hit(world(''), [], [topicOp, paramOp, ops[1]!], { newerIds })).toBeUndefined();
  });

  it('is a newer reader where a listed row of its id names no copy', () => {
    const created = [ops[0]!, { ...ops[1]!, changeType: 'CREATE', previousState: undefined } as CompletedOperation];
    expect(hit(forward(), [{ logicalId: 'Sub', state: {} }], created)).toEqual({ reader: 'Sub', target: 'Topic' });
  });

  it('is no newer reader where this segment created it and its rollback deletes it', () => {
    const created = [ops[0]!, { ...ops[1]!, changeType: 'CREATE', previousState: undefined } as CompletedOperation];
    expect(hit(forward(), [], created)).toBeUndefined();
  });

  it('is no newer reader where this segment created it and its rollback deletes it with a final snapshot', () => {
    const DB = 'AWS::RDS::DBInstance';
    const created = [
      ops[0]!,
      { ...ops[1]!, resourceType: DB, changeType: 'CREATE', previousState: undefined } as CompletedOperation,
    ];
    const state = { ...forward(), Sub: { ...subRec('s-1', 't-1'), resourceType: DB } };
    expect(hit(state, [], created)).toBeUndefined();
  });

  it('is a newer reader where this segment has no op on its id', () => {
    expect(hit(forward(), [], [ops[0]!])).toEqual({ reader: 'Sub', target: 'Topic' });
  });

  it("is a newer reader where this replay skips its op: a newer op left the record's copy (held)", () => {
    const moves: RevisionMoves = new Map();
    loadSegmentMoves(moves, { heldCopies: { Sub: ['s-1'] } } as never);
    expect(hit(forward(), [], ops, { moves })).toEqual({ reader: 'Sub', target: 'Topic' });
  });

  it('is a newer reader where its old copy, taken back otherwise, is one a newer op left (held)', () => {
    const moves: RevisionMoves = new Map();
    loadSegmentMoves(moves, { heldCopies: { Sub: ['s-0'] } } as never);
    expect(
      hit(forward(), [{ logicalId: 'Sub', state: subRec('s-0', 't-0') }], ops, { moves })
    ).toEqual({ reader: 'Sub', target: 'Topic' });
  });

  it('is a newer reader where this replay leaves its record as it is (--orphan)', () => {
    expect(hit(forward(), [], ops, { orphans: ['Sub'] })).toEqual({ reader: 'Sub', target: 'Topic' });
  });

  it('is a newer reader where this segment also failed an op on its id', () => {
    const failed = { logicalId: 'Sub', changeType: 'CREATE', resourceType: SUB } as never;
    expect(hit(forward(), [], ops, { failedOperations: [failed] })).toEqual({
      reader: 'Sub',
      target: 'Topic',
    });
  });

  it("counts the journal's left-live copies, a failure's copies, the plan's and the listed as other copies", () => {
    const copy = { logicalId: 'Sub', physicalId: 's-2', resourceType: SUB };
    const at = { timestamp: 1 };
    const of = (beside: { listedCopies: ListedCopy[] }) => hit(forward(), beside.listedCopies);
    expect(of(copiesBeside(undefined, { segments: [{ ...at, leftLiveCopies: [copy] }] }, at))).toBeDefined();
    expect(
      of(
        copiesBeside(
          undefined,
          {
            segments: [
              {
                ...at,
                leftLiveReads: [{ logicalId: 'Topic', physicalId: 't-1', readers: ['Sub'], leftBy: [copy] }],
              },
            ],
          },
          at
        )
      )
    ).toBeDefined();
    expect(of(copiesBeside(undefined, { segments: [] }, at, [copy]))).toBeDefined();
    expect(
      of(copiesBeside(undefined, { segments: [] }, at, [], [{ logicalId: 'Sub', state: { physicalId: 's-2' } }]))
    ).toBeDefined();
    const run = { supersededResources: [{ logicalId: 'Sub', state: { physicalId: 's-2' } }] };
    expect(of(copiesBeside(run, { segments: [] }, at))).toBeDefined();
    const left = {};
    leftLiveReadersOf(left).push({ logicalId: 'Sub', record: subRec('s-2', 't-1') } as never);
    expect(of(copiesBeside(left, { segments: [] }, at))).toBeDefined();
    const fresh = {};
    expect(of(copiesBeside(fresh, { segments: [] }, at))).toBeUndefined();
    // Read without starting the run's registry, whose start dates the rows listed before it.
    expect(runStartOf(fresh)).toBeUndefined();
    expect(of(copiesBeside(undefined, { segments: [] }, at))).toBeUndefined();
  });
});

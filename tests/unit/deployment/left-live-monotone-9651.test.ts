/**
 * go-to-k/cdkd#9651: the registry's two relations are monotone, so a case nobody listed holds
 * instead of deleting. A copy is the AWS resource (type, physical id, id scope), never the row
 * that noted it; a copy reads only what its own record's dependencies say, and a copy no record
 * names reads anything. A record from before a deploy reads none of the copies that deploy made.
 * Only a removal the delete confirmed stamps the new copy deleted.
 *
 * UnknownReads, ResourceIdentity (CdkdMovedIdCleanup.tla) -> every describe below.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  confirmGone,
  registryHolders,
  type DeleteRegistry,
  type GatedDeleteKind,
} from '../../../src/deployment/rollback-executor/delete-gate.js';
import {
  noteLeftLive,
  type LeftLiveReader,
} from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import { seedMayBeLive } from '../../../src/deployment/rollback-executor/left-live-seed.js';
import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { segmentCleanupOptions } from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import type { ReversalFact } from '../../../src/deployment/rollback-executor/reversal-stamp.js';
import type { FailedOperation } from '../../../src/deployment/rollback-executor/types.js';
import type { ResourceState } from '../../../src/types/state.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const SSM = 'AWS::SSM::Parameter';
const STAGE = 'AWS::ApiGateway::Stage';

const rec = (
  physicalId: string,
  properties: Record<string, unknown> = {},
  dependencies: string[] = [],
  resourceType = SSM
): ResourceState => ({ physicalId, resourceType, properties, attributes: {}, dependencies, provisionedBy: 'sdk' });

const COPY_KINDS: GatedDeleteKind[] = ['new-copy', 'readopt', 'created', 'recreate-leftover', 'failed-create'];
const ALL_KINDS: GatedDeleteKind[] = [...COPY_KINDS, 'moved-off', 'in-update-old'];

const held = (kind: GatedDeleteKind, registry: DeleteRegistry, logicalId = 'T', physicalId = 't-1'): string[] =>
  registryHolders(
    {
      kind,
      logicalId,
      physicalId,
      resourceType: SSM,
      ...((kind === 'moved-off' || kind === 'in-update-old') && { record: { physicalId, attributes: {} } }),
    },
    registry
  ).leftLive.slice();

describe('a copy no record names reads anything (#9651)', () => {
  it('a completed CREATE whose record never landed holds every delete of another logical id', () => {
    const queue = { leftLiveReaders: [] as LeftLiveReader[] };
    // Its bag names nothing of T's: no needle could have found the read.
    seedMayBeLive(queue, {}, {
      completed: [{ logicalId: 'C', changeType: 'CREATE', resourceType: SSM, physicalId: 'c-1', properties: { V: 'x' } }],
    });
    for (const kind of ALL_KINDS) {
      expect(held(kind, { ...queue, pending: [] }), kind).toEqual(['C']);
    }
    // Never its own copy.
    expect(held('created', { ...queue, pending: [] }, 'C', 'c-1')).toEqual([]);
  });

  it('a failed CREATE with no record holds; one whose record landed reads only that record', () => {
    const failed: FailedOperation = {
      logicalId: 'C',
      changeType: 'CREATE',
      resourceType: SSM,
      provisionedBy: 'sdk',
      physicalId: 'c-1',
      attemptedProperties: {},
    };
    const bare = { leftLiveReaders: [] as LeftLiveReader[] };
    seedMayBeLive(bare, {}, { failed: [failed] });
    expect(held('new-copy', { ...bare, pending: [] })).toEqual(['C']);
    const recorded = { leftLiveReaders: [] as LeftLiveReader[] };
    seedMayBeLive(recorded, { C: rec('c-1', {}, ['U']) }, { failed: [failed] });
    expect(held('new-copy', { ...recorded, pending: [] })).toEqual([]);
    expect(held('new-copy', { ...recorded, pending: [] }, 'U', 'u-1')).toEqual(['C']);
  });

  it('a seeded copy reads what its record depends on, however its bag spells the target', () => {
    // A short attribute (`q1`) is no identifier any needle accepted; the dependency is the fact.
    const registry: DeleteRegistry = {
      leftLiveReaders: [{ logicalId: 'L', seeded: true, record: rec('l-1', { Url: 'q1' }, ['T']) }],
      pending: [],
    };
    for (const kind of COPY_KINDS) expect(held(kind, registry), kind).toEqual(['L']);
  });

  it('a failed UPDATE that kept the id but changed the type is a copy of its own', () => {
    const failed: FailedOperation = {
      logicalId: 'X',
      changeType: 'UPDATE',
      resourceType: 'AWS::SQS::Queue',
      provisionedBy: 'sdk',
      physicalId: 'same-name',
      previousState: rec('same-name', {}, [], 'AWS::SNS::Topic'),
      attemptedProperties: {},
    };
    const queue = { leftLiveReaders: [] as LeftLiveReader[] };
    seedMayBeLive(queue, {}, { failed: [failed] });
    expect(queue.leftLiveReaders).toEqual([
      expect.objectContaining({ logicalId: 'X', readsUnknown: true, record: expect.objectContaining({ resourceType: 'AWS::SQS::Queue' }) }),
    ]);
    // An in-place update's copy is the previous record's resource: nothing new to seed.
    const inPlace = { leftLiveReaders: [] as LeftLiveReader[] };
    seedMayBeLive(inPlace, {}, { failed: [{ ...failed, resourceType: 'AWS::SNS::Topic' }] });
    expect(inPlace.leftLiveReaders).toEqual([]);
  });
});

describe('a copy is the AWS resource, not the row that noted it (#9651)', () => {
  const stage = (api: string, deps: string[] = []): ResourceState =>
    rec('prod', { RestApiId: api, StageName: 'prod' }, deps, STAGE);

  it('two stages of one logical id on two APIs stay two entries, and one delete retires only its own', () => {
    const leftLive: LeftLiveReader[] = [];
    noteLeftLive(leftLive, [
      { logicalId: 'S', record: stage('api-a', ['A']) },
      { logicalId: 'S', record: stage('api-b', ['B']) },
    ]);
    expect(leftLive).toHaveLength(2);
    confirmGone({ leftLiveReaders: leftLive, pending: [] }, stage('api-a'));
    expect(leftLive.map((r) => r.record.properties['RestApiId'])).toEqual(['api-b']);
  });

  it('a delete of a resource retires every entry naming it, under any logical id', () => {
    const registry: DeleteRegistry = {
      leftLiveReaders: [
        { logicalId: 'X', seeded: true, record: rec('shared', {}, ['T']) },
        { logicalId: 'H', seeded: true, record: rec('shared', {}, ['T']) },
        { logicalId: 'K', seeded: true, record: rec('kept', {}, ['T']) },
      ],
      pending: [],
    };
    confirmGone(registry, rec('shared'));
    expect(registry.leftLiveReaders.map((r) => r.logicalId)).toEqual(['K']);
  });

  it('a copy reading a logical id whose record names the target resource reads the target', () => {
    // A and B are two logical ids of one resource: deleting B's copy deletes what L reads through A.
    const registry: DeleteRegistry = {
      leftLiveReaders: [{ logicalId: 'L', record: rec('l-1', {}, ['A']) }],
      pending: [],
      records: { A: rec('shared') },
    };
    for (const kind of COPY_KINDS) expect(held(kind, registry, 'B', 'shared'), kind).toEqual(['L']);
  });

  it('a copy never reads its own resource, under another logical id either', () => {
    // X's old copy is the name H took: H's delete removes that copy, it does not read it.
    const registry: DeleteRegistry = {
      leftLiveReaders: [
        { logicalId: 'X', seeded: true, record: rec('topic-old', { TopicName: 'topic-old' }, ['H']) },
        { logicalId: 'Y', seeded: true, readsUnknown: true, record: rec('topic-old') },
      ],
      pending: [],
    };
    for (const kind of COPY_KINDS) expect(held(kind, registry, 'H', 'topic-old'), kind).toEqual([]);
  });

  it("another logical id's record of the same resource does not record the copy", () => {
    const registry: DeleteRegistry = {
      leftLiveReaders: [{ logicalId: 'L', record: rec('shared', {}, ['T']) }],
      pending: [],
      records: { P: rec('shared') },
    };
    expect(held('new-copy', registry)).toEqual(['L']);
    registry.records = { L: rec('shared') };
    expect(held('new-copy', registry)).toEqual([]);
  });
});

describe('a record from before a deploy reads none of the copies it made (#9651)', () => {
  const replaceOp = (id: string, oldId: string, newId: string, deps: string[]): CompletedOperation => ({
    logicalId: id,
    changeType: 'UPDATE',
    resourceType: SSM,
    provisionedBy: 'sdk',
    physicalId: newId,
    properties: {},
    previousState: rec(oldId, {}, deps),
    wasReplaced: true,
    oldResourceRetained: true,
  });

  it("a retained old copy does not hold the delete of the dependency's new copy, but does hold one of the same name", () => {
    for (const sameName of [false, true]) {
      const queue = { leftLiveReaders: [] as LeftLiveReader[] };
      const r0 = replaceOp('R0', 'r0-old', sameName ? 'r0-old' : 'r0-new', []);
      const r1 = replaceOp('R1', 'r1-old', 'r1-new', ['R0']);
      const state = { R0: rec(r0.physicalId!), R1: rec('r1-new', {}, ['R0']) };
      seedMayBeLive(queue, state, { completed: [r0, r1] });
      // R1's state record names its new copy, so only the old one could hold.
      expect(held('new-copy', { ...queue, pending: [], records: state }, 'R0', r0.physicalId!), String(sameName)).toEqual(
        sameName ? ['R1'] : []
      );
    }
  });
});

describe('only a confirmed removal stamps the new copy deleted (#9651)', () => {
  let answer: unknown;
  let ctx: RollbackExecutorContext;
  beforeEach(() => {
    const provider = {
      create: vi.fn(async () => ({ physicalId: 'x-old', attributes: {} })),
      update: vi.fn(async (_l: string, physicalId: string) => ({ physicalId, wasReplaced: false })),
      delete: vi.fn(async () => answer),
      readCurrentState: vi.fn(async (physicalId: string) => ({ physicalId })),
    };
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), setLevel: vi.fn(), child: () => logger };
    ctx = {
      region: 'us-east-1',
      logger: logger as unknown as RollbackExecutorContext['logger'],
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) } as unknown as RollbackExecutorContext['providerRegistry'],
      recordEvent: vi.fn(),
    };
  });

  for (const [form, extra] of [
    ['re-created', {}],
    ['deleted first', { oldDeletedBeforeCreate: true }],
    ['re-adopted', { oldResourceRetained: true }],
  ] as const) {
    for (const [label, given, stamped] of [
      ['deleted', undefined, true],
      ['deleted, a part left in place', { outcome: 'deleted', leftInPlace: 'its statement stays' }, false],
      ['handed over', { outcome: 'deleted', handedOver: true }, false],
    ] as const) {
      it(`${form}, its new copy ${label}: ${stamped ? 'stamped' : 'not stamped'}`, async () => {
        answer = given;
        const op: CompletedOperation = {
          logicalId: 'X',
          changeType: 'UPDATE',
          resourceType: SSM,
          provisionedBy: 'sdk',
          physicalId: 'x-new',
          properties: { Value: 'b' },
          previousState: rec('x-old', { Value: 'a' }),
          wasReplaced: true,
          oldResourceRetained: false,
          ...extra,
        };
        const facts: ReversalFact[] = [];
        await replayRollback([op], { X: rec('x-new', { Value: 'b' }) }, 'S', ctx, {
          ...segmentCleanupOptions(true, {}),
          afterOp: async () => undefined,
          recordReversal: async (o, fact) => {
            facts.push(fact);
            o.reversal = fact;
            return true;
          },
        });
        expect(facts.length).toBeGreaterThan(0);
        expect(facts.some((f) => f.newCopyDeleted !== undefined)).toBe(stamped);
      });
    }
  }
});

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
  gatedDeleteSend,
  onCopyRemoved,
  registryHolders,
  type DeleteRegistry,
  type GatedDeleteKind,
} from '../../../src/deployment/rollback-executor/delete-gate.js';
import {
  aliasesOf,
  leftLiveReadsOf,
  movedIdReaders,
  noteRetainedCreate,
  noteLeftLive,
  type LeftLiveReader,
} from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import { journaledReads } from '../../../src/deployment/deploy-engine/execute/helpers.js';
import { deleteMarkedRecreate } from '../../../src/deployment/rollback-executor/replay-reverse-replacement/failures.js';
import { markCreatedBeforeFailure } from '../../../src/provisioning/auxiliary-failure.js';
import { equalIdScopeHidden } from '../../../src/deployment/type-change-guard.js';
import { madeThisCopy, seedMayBeLive } from '../../../src/deployment/rollback-executor/left-live-seed.js';
import {
  replayFailedOperations,
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import {
  leftLiveReadersOf,
  newMovedIdCleanupQueue,
  runMovedIdCleanups,
  segmentCleanupOptions,
} from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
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
    // An in-place update's copy is its record's resource: seeded as that record, which records it,
    // so it holds nothing, whatever scope the attempt sent or with no attempted bag at all.
    const inPlaceState = { X: rec('same-name', {}, [], 'AWS::SNS::Topic') };
    const inPlace = { leftLiveReaders: [] as LeftLiveReader[] };
    seedMayBeLive(inPlace, inPlaceState, { failed: [{ ...failed, resourceType: 'AWS::SNS::Topic' }] });
    expect(held('new-copy', { ...inPlace, pending: [], records: inPlaceState }, 'U', 'u-1')).toEqual([]);
    const prevPermission = rec('perm-1', { FunctionName: 'fn-old' }, ['Fn'], 'AWS::Lambda::Permission');
    const permission = (attempted?: Record<string, unknown>): FailedOperation => ({
      logicalId: 'P',
      changeType: 'UPDATE',
      resourceType: 'AWS::Lambda::Permission',
      provisionedBy: 'sdk',
      physicalId: 'perm-1',
      previousState: prevPermission,
      reads: ['Fn'],
      ...(attempted !== undefined && { attemptedProperties: attempted }),
    });
    const permissionState = { P: prevPermission };
    for (const attempted of [{ FunctionName: 'fn-old', Action: 'x' }, undefined]) {
      const queue = { leftLiveReaders: [] as LeftLiveReader[] };
      seedMayBeLive(queue, permissionState, { failed: [permission(attempted)] });
      expect(held('new-copy', { ...queue, pending: [], records: permissionState }, 'Fn', 'fn-new')).toEqual([]);
    }
    // An attempt that proves another scope under the same id is a copy its replacement made.
    const moved = { leftLiveReaders: [] as LeftLiveReader[] };
    seedMayBeLive(moved, permissionState, { failed: [permission({ FunctionName: 'fn-new' })] });
    expect(held('new-copy', { ...moved, pending: [], records: permissionState }, 'Fn', 'fn-new')).toEqual(['P']);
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
    confirmGone({ leftLiveReaders: leftLive, pending: [] }, 'S', stage('api-a'));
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
    confirmGone(registry, 'X', rec('shared'));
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
      records: { P: rec('shared', {}, ['T']) },
    };
    expect(held('new-copy', registry)).toEqual(['L']);
    // Its own logical id's record, carrying its reads, records it.
    registry.records = { L: rec('shared', {}, ['T']) };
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

describe('a copy no record names reads what its op journaled (#9651)', () => {
  it('the engine journals an op\'s template dependencies, and nothing for a resource it lacks', () => {
    const template = {
      Resources: {
        A: { Type: SSM, Properties: { Value: 'a' } },
        B: { Type: SSM, Properties: { Value: { Ref: 'A' } }, DependsOn: ['C'] },
        C: { Type: SSM, Properties: { Value: 'c' } },
      },
    };
    expect(journaledReads(template as never, 'B').reads?.slice().sort()).toEqual(['A', 'C']);
    expect(journaledReads(template as never, 'A')).toEqual({ reads: [] });
    expect(journaledReads(template as never, 'Z')).toEqual({});
  });

  it('marks a read only a DependsOn names as ordering; a value read through Fn::Base64 stays a read', () => {
    const template = {
      Resources: {
        A: { Type: SSM, Properties: { Value: 'a' } },
        H: { Type: SSM, Properties: { Value: 'h' } },
        G: { Type: SSM, Properties: { Value: { 'Fn::Base64': { Ref: 'A' } } }, DependsOn: ['A', 'H', 'Missing'] },
      },
    };
    const journaled = journaledReads(template as never, 'G');
    expect(journaled.reads?.slice().sort()).toEqual(['A', 'H']);
    expect(journaled.orderingOnly).toEqual(['H']);
    expect(journaledReads(template as never, 'A')).not.toHaveProperty('orderingOnly');
  });

  for (const [label, reads, holds] of [
    ['journaled reads', ['U'], ['U']],
    ['no journaled reads (an older journal)', undefined, ['U', 'V']],
    ['malformed journaled reads', [1], ['U', 'V']],
  ] as const) {
    it(`a completed CREATE whose record never landed, with ${label}, holds only what that says`, () => {
      const queue = { leftLiveReaders: [] as LeftLiveReader[] };
      seedMayBeLive(queue, {}, {
        completed: [
          {
            logicalId: 'C',
            changeType: 'CREATE',
            resourceType: SSM,
            physicalId: 'c-1',
            properties: {},
            ...(reads !== undefined && { reads: reads as unknown as string[] }),
          },
        ],
      });
      const holding = ['U', 'V'].filter((id) => held('created', { ...queue, pending: [] }, id, `${id}-1`).includes('C'));
      expect(holding).toEqual([...holds]);
    });
  }

  it('a new copy whose delete left a part behind re-seeds with the reads its op journaled', () => {
    const queue = { leftLiveReaders: [] as LeftLiveReader[] };
    seedMayBeLive(queue, { X: rec('x-old') }, {
      completed: [
        {
          logicalId: 'X',
          changeType: 'UPDATE',
          resourceType: SSM,
          physicalId: 'x-new',
          properties: {},
          previousState: rec('x-old'),
          wasReplaced: true,
          oldResourceRetained: false,
          reads: ['U'],
          reversal: { newCopy: 'deleted', newCopyId: 'x-new', oldCopy: 'recreated' },
        },
      ],
    });
    const registry = { ...queue, pending: [], records: { X: rec('x-old') } };
    expect(held('created', registry, 'U', 'u-1')).toEqual(['X']);
    expect(held('created', registry, 'V', 'v-1')).toEqual([]);
  });

  it('a replaced copy whose record a later segment moved to a third copy is not seeded', () => {
    const queue = { leftLiveReaders: [] as LeftLiveReader[] };
    seedMayBeLive(queue, { X: rec('x-2') }, {
      completed: [
        {
          logicalId: 'X',
          changeType: 'UPDATE',
          resourceType: SSM,
          physicalId: 'x-1',
          properties: {},
          previousState: rec('x-0'),
          wasReplaced: true,
          oldResourceRetained: false,
        },
      ],
    });
    expect(queue.leftLiveReaders).toEqual([]);
  });

  it('an id a custom resource moved off is seeded while its record names a third id (#9656)', () => {
    // A stopped pass reverted K from k-2 to k-3 and saved state before its cleanup sent k-2 a Delete.
    const queue = { leftLiveReaders: [] as LeftLiveReader[] };
    const cr = (id: string): ResourceState => ({
      physicalId: id,
      resourceType: 'Custom::Thing',
      properties: { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:h', Name: id },
      attributes: {},
      dependencies: ['X'],
    });
    seedMayBeLive(queue, { K: cr('k-3') }, {
      completed: [
        {
          logicalId: 'K',
          changeType: 'UPDATE',
          resourceType: 'Custom::Thing',
          physicalId: 'k-2',
          properties: cr('k-2').properties,
          previousState: cr('k-1'),
          wasReplaced: true,
          oldPhysicalIdLeftForCleanup: true,
          reads: ['X'],
        },
      ],
    });
    const registry = { ...queue, pending: [], records: { K: cr('k-3') } };
    expect(queue.leftLiveReaders.map((r) => r.record.physicalId)).toContain('k-2');
    expect(held('new-copy', registry, 'X', '/x-2')).toEqual(['K']);
  });
});

describe('failed ops of one segment are no readers of each other (#9651)', () => {
  let calls: string[];
  let ctx: RollbackExecutorContext;
  beforeEach(() => {
    calls = [];
    const provider = {
      create: vi.fn(async () => ({ physicalId: 'x-old', attributes: {} })),
      update: vi.fn(async (_l: string, physicalId: string) => ({ physicalId, wasReplaced: false })),
      delete: vi.fn(async (logicalId: string, physicalId: string) => void calls.push(`delete ${logicalId} ${physicalId}`)),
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

  const failedCreate = (id: string): FailedOperation => ({
    logicalId: id,
    changeType: 'CREATE',
    resourceType: 'AWS::SQS::Queue',
    provisionedBy: 'sdk',
    physicalId: `${id.toLowerCase()}-1`,
    physicalIdRecoveredFromError: true,
    attemptedProperties: {},
  });

  it('two failed CREATEs with no record, from an older journal, are both deleted', async () => {
    await replayFailedOperations([failedCreate('A'), failedCreate('B')], {}, 'S', ctx, segmentCleanupOptions(true, {}));
    expect(calls.sort()).toEqual(['delete A a-1', 'delete B b-1']);
  });

  it("a failed in-place UPDATE's resource is still read by a record from before the deploy", () => {
    const queue = { leftLiveReaders: [] as LeftLiveReader[] };
    const inPlace: FailedOperation = {
      logicalId: 'X',
      changeType: 'UPDATE',
      resourceType: SSM,
      provisionedBy: 'sdk',
      physicalId: 'x-1',
      previousState: rec('x-1'),
      attemptedProperties: {},
    };
    const y: CompletedOperation = {
      logicalId: 'Y',
      changeType: 'UPDATE',
      resourceType: SSM,
      provisionedBy: 'sdk',
      physicalId: 'y-new',
      properties: {},
      previousState: rec('y-old', {}, ['X']),
      wasReplaced: true,
      oldResourceRetained: true,
    };
    const state = { Y: rec('y-new', {}, ['X']) };
    seedMayBeLive(queue, state, { failed: [inPlace] });
    seedMayBeLive(queue, state, { completed: [y], alongside: [inPlace] });
    const registry = { ...queue, pending: [], records: state };
    for (const kind of [...COPY_KINDS, 'in-update-old'] as const) {
      expect(held(kind, registry, 'X', 'x-1'), kind).toEqual(['Y']);
    }
  });

  it('a failed CREATE beside a failed replacement UPDATE whose new copy has no record: both go', () => {
    const queue = { leftLiveReaders: [] as LeftLiveReader[] };
    const update: FailedOperation = {
      logicalId: 'X',
      changeType: 'UPDATE',
      resourceType: SSM,
      provisionedBy: 'sdk',
      physicalId: 'x-new',
      previousState: rec('x-old'),
      attemptedProperties: {},
    };
    seedMayBeLive(queue, { X: rec('x-old') }, { failed: [failedCreate('A'), update] });
    const registry = { ...queue, pending: [], records: { X: rec('x-old') } };
    expect(registryHolders({ kind: 'failed-create', logicalId: 'A', physicalId: 'a-1', resourceType: 'AWS::SQS::Queue' }, registry).leftLive).toEqual([]);
    expect(held('new-copy', registry, 'X', 'x-new')).toEqual([]);
    // Still a reader of a completed op's copy, which it may name.
    expect(held('new-copy', registry, 'U', 'u-1')).toEqual(['A', 'X']);
  });
});

describe('the registry widens on a merge, and only a proven identity narrows it (#9651)', () => {
  const stage = (api: unknown, deps: string[] = []): ResourceState =>
    rec('prod', { StageName: 'prod', ...(api !== undefined && { RestApiId: api }) }, deps, STAGE);

  it('a second note of one copy widens it: unknown reads, dependencies, and only the shared namesNone', () => {
    const leftLive: LeftLiveReader[] = [];
    noteLeftLive(leftLive, [
      { logicalId: 'L', seeded: true, record: rec('l-1', {}, ['A']), namesNone: [rec('a-new'), rec('b-new')] },
    ]);
    noteLeftLive(leftLive, [
      { logicalId: 'L', seeded: true, readsUnknown: true, record: rec('l-1', {}, ['B']), namesNone: [rec('a-new')] },
    ]);
    expect(leftLive).toHaveLength(1);
    expect(leftLive[0]!.readsUnknown).toBe(true);
    expect(leftLive[0]!.record.dependencies).toEqual(['A', 'B']);
    expect(leftLive[0]!.namesNone?.map((c) => c.physicalId)).toEqual(['a-new']);
    noteLeftLive(leftLive, [{ logicalId: 'L', record: rec('l-1') }]);
    expect(leftLive[0]!.namesNone).toBeUndefined();
  });

  it('a stage note with no recorded API stays apart from a known one, and only the known one goes', () => {
    const leftLive: LeftLiveReader[] = [];
    noteLeftLive(leftLive, [
      { logicalId: 'S', record: stage(undefined, ['A']) },
      { logicalId: 'S', record: stage('api-a', ['B']) },
    ]);
    expect(leftLive).toHaveLength(2);
    confirmGone({ leftLiveReaders: leftLive, pending: [] }, 'S', stage('api-a'));
    expect(leftLive.map((r) => r.record.dependencies)).toEqual([['A']]);
    // A masked API is never proven the deleted one, so its entry stays (the accepted over-hold).
    const masked: LeftLiveReader[] = [{ logicalId: 'S', record: stage('***', ['A']) }];
    confirmGone({ leftLiveReaders: masked, pending: [] }, 'S', stage('***'));
    expect(masked).toHaveLength(1);
  });

  it("a listed row of another logical id does not record a copy", () => {
    const listedAs = (logicalId: string): DeleteRegistry => ({
      leftLiveReaders: [{ logicalId: 'L', record: rec('shared', {}, ['T']) }],
      pending: [],
      listedCopies: () => [{ logicalId, supersededAt: 0, state: rec('shared', {}, ['T']) }],
    });
    expect(held('new-copy', listedAs('P'))).toEqual(['L']);
    expect(held('new-copy', listedAs('L'))).toEqual([]);
  });

  it('a listed row naming the target makes its logical id an alias a copy reads through', () => {
    const registry: DeleteRegistry = {
      leftLiveReaders: [{ logicalId: 'L', record: rec('l-1', {}, ['A']) }],
      pending: [],
      listedCopies: () => [{ logicalId: 'A', supersededAt: 0, state: rec('shared') }],
    };
    expect(held('new-copy', registry, 'B', 'shared')).toEqual(['L']);
  });

  it('a copy left live holds a moved-off id it depends on, however its bag spells it', () => {
    // A `Select(0, Split('|', Ref Res))` leaves only part of the id in the bag.
    const leftLive: LeftLiveReader[] = [{ logicalId: 'K', record: rec('k-1', { Bucket: 'name' }, ['Res']) }];
    expect(movedIdReaders('Res', { physicalId: 'name|2', attributes: {} }, {}, [], leftLive)).toEqual(['K']);
  });

  it('a copy no record names saves a read of every resource id for a re-run', () => {
    const state: Record<string, ResourceState> = { Res: rec('name-2', { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:h' }, [], 'Custom::Thing') };
    const reads = leftLiveReadsOf([{ logicalId: 'C', readsUnknown: true, record: rec('c-1') }], state);
    expect(reads).toEqual([
      { logicalId: 'C', physicalId: 'c-1', readers: [], leftBy: [{ logicalId: 'C', physicalId: 'c-1', resourceType: SSM, readsUnknown: true }] },
      { logicalId: 'Res', physicalId: 'name-2', readers: ['C'], leftBy: [{ logicalId: 'C', physicalId: 'c-1', resourceType: SSM }] },
    ]);
  });
});

describe('round 7: peers, scopes and moved-off aliases (#9651)', () => {
  it("a completed copy with no record is no reader of a failed op's copy of its segment", () => {
    const failed: FailedOperation = {
      logicalId: 'A',
      changeType: 'CREATE',
      resourceType: SSM,
      provisionedBy: 'sdk',
      physicalId: 'a-1',
      attemptedProperties: {},
    };
    const created: CompletedOperation = { logicalId: 'C', changeType: 'CREATE', resourceType: SSM, physicalId: 'c-1', properties: {} };
    for (const [alongside, want] of [[[failed], []], [[], ['C']]] as const) {
      const queue = { leftLiveReaders: [] as LeftLiveReader[] };
      seedMayBeLive(queue, {}, { completed: [created], alongside });
      expect(held('failed-create', { ...queue, pending: [] }, 'A', 'a-1')).toEqual([...want]);
    }
  });

  it('a failed delete-first UPDATE under the old id is a copy its replacement made', () => {
    const queue = { leftLiveReaders: [] as LeftLiveReader[] };
    seedMayBeLive(queue, {}, {
      failed: [
        {
          logicalId: 'X',
          changeType: 'UPDATE',
          resourceType: SSM,
          provisionedBy: 'sdk',
          physicalId: 'same',
          previousState: rec('same'),
          oldDeletedBeforeCreate: true,
          attemptedProperties: {},
          reads: ['U'],
        },
      ],
    });
    expect(held('new-copy', { ...queue, pending: [] }, 'U', 'u-1')).toEqual(['X']);
  });

  it('a rollback with no failures deletes an ingress rule whose source has no readable scope, and its group', async () => {
    const calls: string[] = [];
    const provider = {
      delete: vi.fn(async (logicalId: string, physicalId: string) => void calls.push(`delete ${logicalId} ${physicalId}`)),
    };
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), setLevel: vi.fn(), child: () => logger };
    const ctx = {
      region: 'us-east-1',
      logger,
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
      recordEvent: vi.fn(),
    } as unknown as RollbackExecutorContext;
    const ingress = { GroupId: 'sg-1', SourceSecurityGroupName: 'legacy', IpProtocol: 'tcp' };
    const state: Record<string, ResourceState> = {
      G: rec('sg-1', {}, [], 'AWS::EC2::SecurityGroup'),
      I: rec('sgr-1', ingress, ['G'], 'AWS::EC2::SecurityGroupIngress'),
    };
    await replayRollback(
      [
        { logicalId: 'G', changeType: 'CREATE', resourceType: 'AWS::EC2::SecurityGroup', provisionedBy: 'sdk', physicalId: 'sg-1', properties: {}, reads: [] },
        { logicalId: 'I', changeType: 'CREATE', resourceType: 'AWS::EC2::SecurityGroupIngress', provisionedBy: 'sdk', physicalId: 'sgr-1', properties: ingress, reads: ['G'] },
      ],
      state,
      'S',
      ctx,
      segmentCleanupOptions(true, {})
    );
    expect(calls.sort()).toEqual(['delete G sg-1', 'delete I sgr-1']);
  });

  it('a moved-off delete is held through an alias, by a listed row by dependency, and never by the target itself', () => {
    const moved = { physicalId: 'shared', attributes: {}, resourceType: SSM, properties: {} };
    const registry: DeleteRegistry = {
      leftLiveReaders: [
        { logicalId: 'L', record: rec('l-1', {}, ['A']) },
        { logicalId: 'Y', seeded: true, readsUnknown: true, record: rec('shared') },
      ],
      pending: [],
      listedCopies: () => [{ logicalId: 'A', supersededAt: 0, state: rec('shared') }],
    };
    const aliases = aliasesOf(registry, { ...moved, logicalId: 'B' });
    expect(movedIdReaders('B', moved, {}, [], registry.leftLiveReaders, aliases)).toEqual(['L']);
    const listed = [{ logicalId: 'K', supersededAt: 0, state: rec('k-1', { Bucket: 'part' }, ['B']) }];
    expect(movedIdReaders('B', moved, {}, listed, [])).toEqual(['K']);
  });

  it('a Retain-kept failed CREATE with no record marks the seeded copy of its route as kept by policy', () => {
    const op: FailedOperation = {
      logicalId: 'C',
      changeType: 'CREATE',
      resourceType: 'AWS::Glue::Connection',
      provisionedBy: 'cc-api',
      physicalId: '1|conn',
      attemptedProperties: { CatalogId: '1', ConnectionInput: { Name: 'conn' } },
    };
    const queue = { leftLiveReaders: [] as LeftLiveReader[] };
    seedMayBeLive(queue, {}, { failed: [op] });
    noteRetainedCreate(queue.leftLiveReaders, op, undefined);
    expect(queue.leftLiveReaders.filter((r) => r.attempt === undefined)).toEqual([
      expect.objectContaining({ logicalId: 'C', byPolicy: true }),
    ]);
  });
});

describe('round 8: provenance and identity edges (#9651)', () => {
  it("a failed delete-first replacement's copy reads its journaled reads beside the old record's", () => {
    const queue = { leftLiveReaders: [] as LeftLiveReader[] };
    const state = { X: rec('same', { Value: 'old' }, ['Old']) };
    seedMayBeLive(queue, state, {
      failed: [
        {
          logicalId: 'X',
          changeType: 'UPDATE',
          resourceType: SSM,
          provisionedBy: 'sdk',
          physicalId: 'same',
          previousState: rec('same', { Value: 'old' }, ['Old']),
          oldDeletedBeforeCreate: true,
          attemptedProperties: { Value: 'new' },
          reads: ['U'],
        },
      ],
    });
    const registry = { ...queue, pending: [], records: state };
    expect(held('created', registry, 'U', 'u-1')).toEqual(['X']);
    expect(held('created', registry, 'Old', 'old-1')).toEqual(['X']);
  });

  it('two masked stages of one id are never proven one resource', () => {
    const leftLive: LeftLiveReader[] = [];
    const masked = (deps: string[]): ResourceState => rec('prod', { RestApiId: '***', StageName: 'prod' }, deps, STAGE);
    noteLeftLive(leftLive, [
      { logicalId: 'S', record: masked(['F1']) },
      { logicalId: 'S', record: masked(['F2']) },
    ]);
    confirmGone({ leftLiveReaders: leftLive, pending: [] }, 'S', masked([]));
    expect(leftLive.length).toBeGreaterThan(0);
  });

  it('a row listed before this run holds a moved-off id only by naming it; one listed since, by dependency', () => {
    const moved = { physicalId: 'name-2', attributes: {}, resourceType: SSM, properties: {} };
    const row = (supersededAt: number) => [{ logicalId: 'L', supersededAt, state: rec('l-1', { Up: 'name-1' }, ['Res']) }];
    expect(movedIdReaders('Res', moved, {}, row(100), [], undefined, 200)).toEqual([]);
    expect(movedIdReaders('Res', moved, {}, row(300), [], undefined, 200)).toEqual(['L']);
  });

  it('a moved-off delete through the gate is held by a copy reading another logical id naming it', () => {
    const registry: DeleteRegistry = {
      leftLiveReaders: [{ logicalId: 'L', record: rec('l-1', {}, ['A']) }],
      pending: [],
      records: { A: rec('shared') },
    };
    for (const kind of ['moved-off', 'in-update-old'] as const) {
      expect(held(kind, registry, 'B', 'shared'), kind).toEqual(['L']);
    }
  });

  it("the completed replay hands its segment's failed ops to the seed: a created copy left live is no reader of theirs", async () => {
    const failed: FailedOperation = {
      logicalId: 'A',
      changeType: 'CREATE',
      resourceType: SSM,
      provisionedBy: 'sdk',
      physicalId: 'a-1',
      attemptedProperties: {},
    };
    const provider = {
      delete: vi.fn(async () => {
        throw new Error('AccessDenied: not allowed');
      }),
    };
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), setLevel: vi.fn(), child: () => logger };
    const ctx = {
      region: 'us-east-1',
      logger,
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
      recordEvent: vi.fn(),
    } as unknown as RollbackExecutorContext;
    const host = {};
    await replayRollback(
      [{ logicalId: 'C', changeType: 'CREATE', resourceType: SSM, provisionedBy: 'sdk', physicalId: 'c-1', properties: {} }],
      {},
      'S',
      ctx,
      { ...segmentCleanupOptions(true, host), failedOperations: [failed] }
    ).catch(() => undefined);
    const registry = { leftLiveReaders: leftLiveReadersOf(host), pending: [] };
    expect(registry.leftLiveReaders.map((r) => r.logicalId)).toContain('C');
    expect(registryHolders({ kind: 'failed-create', logicalId: 'A', physicalId: 'a-1', resourceType: SSM }, registry).leftLive).toEqual([]);
  });
});

describe('round 9: a copy whose reads are unknown is never recorded (#9651)', () => {
  it('an older journal\'s failed delete-first copy under its dead record still holds', () => {
    const queue = { leftLiveReaders: [] as LeftLiveReader[] };
    const state = { A: rec('a-same', { Value: 'old' }, ['Q']), T: rec('t-1') };
    seedMayBeLive(queue, state, {
      failed: [
        {
          logicalId: 'A',
          changeType: 'UPDATE',
          resourceType: SSM,
          provisionedBy: 'sdk',
          physicalId: 'a-same',
          previousState: rec('a-same', { Value: 'old' }, ['Q']),
          oldDeletedBeforeCreate: true,
          attemptedProperties: { Value: 'new' },
        },
      ],
    });
    expect(held('created', { ...queue, pending: [], records: state }, 'T', 't-1')).toEqual(['A']);
  });
});

describe('round 9: unproven scopes stay apart (#9651)', () => {
  const stage = (api: string, deps: string[] = []): ResourceState =>
    rec('prod', { RestApiId: api, StageName: 'prod' }, deps, STAGE);

  it("a copy whose journal masks its stage's API is its logical id's recorded stage, and never takes another's bag", () => {
    const queue = { leftLiveReaders: [] as LeftLiveReader[] };
    const state = { S: stage('api-1', ['T']) };
    seedMayBeLive(queue, state, {
      completed: [{ logicalId: 'S', changeType: 'CREATE', resourceType: STAGE, physicalId: 'prod', properties: { RestApiId: '***', StageName: 'prod' }, reads: ['T'] }],
    });
    expect(queue.leftLiveReaders.map((r) => r.record)).toEqual([state.S]);
  });

  it('a second note of an identical masked copy widens it rather than being dropped', () => {
    const leftLive: LeftLiveReader[] = [];
    noteLeftLive(leftLive, [{ logicalId: 'S', seeded: true, record: stage('***', ['T']) }]);
    noteLeftLive(leftLive, [{ logicalId: 'S', seeded: true, readsUnknown: true, record: stage('***', ['T']) }]);
    expect(leftLive).toHaveLength(1);
    expect(leftLive[0]!.readsUnknown).toBe(true);
  });
});

describe('round 9: the cleanup reads aliases, and empty bags prove nothing (#9651)', () => {
  it('the cleanup keeps a moved-off id a copy left live reads through another logical id', async () => {
    const del = vi.fn(async () => undefined);
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), setLevel: vi.fn(), child: () => logger };
    const ctx = { region: 'us-east-1', logger, recordEvent: vi.fn() } as unknown as RollbackExecutorContext;
    const queue = newMovedIdCleanupQueue({ leftLiveReaders: [{ logicalId: 'L', record: rec('l-1', {}, ['A']) }] });
    // A type whose id is the resource's own: a custom resource's id is its handler's, never an alias.
    const sent = rec('name-2', { Name: 'name-2' });
    queue.records = { A: { ...sent } };
    queue.pending.push({
      logicalId: 'Res',
      sent,
      provider: { delete: del } as never,
      provisionedBy: 'sdk',
      superseded: undefined,
      secrets: {} as never,
      mask: (t: string) => t,
    } as never);
    const result = { failures: 0, warnings: 0, skipped: 0, interrupted: false, orphaned: [], rolledBackCreates: [] };
    await runMovedIdCleanups(queue, { stateResources: {}, stackName: 'S', ctx, result: result as never, afterOp: undefined, interrupted: false });
    expect(del).not.toHaveBeenCalled();
    // The cleanup's own check names the reader, before the gate would refuse the send.
    expect(logger.warn.mock.calls.map((c) => String(c[0])).some((l) => l.includes('L still reads it'))).toBe(true);
  });

  it('two notes of one logical id with empty equal-id bags are one copy reading both', () => {
    const empty = (deps: string[]): ResourceState => rec('prod', {}, deps, STAGE);
    const leftLive: LeftLiveReader[] = [];
    noteLeftLive(leftLive, [
      { logicalId: 'S', record: empty(['A']) },
      { logicalId: 'S', record: empty(['B']) },
    ]);
    expect(leftLive).toHaveLength(1);
    expect(leftLive[0]!.record.dependencies).toEqual(['A', 'B']);
  });

  it('a stage with a masked description but a readable API is still its own record', () => {
    const bag = { RestApiId: 'api-1', StageName: 'prod', Description: '***' };
    const leftLive: LeftLiveReader[] = [{ logicalId: 'S', record: rec('prod', bag, ['T'], STAGE) }];
    confirmGone({ leftLiveReaders: leftLive, pending: [] }, 'S', rec('prod', bag, [], STAGE));
    expect(leftLive).toEqual([]);
  });
});

describe('round 10: a masked scope is hidden wherever it is recorded (#9651)', () => {
  it('names a masked source group, a masked rule source and a masked connection as hidden', () => {
    const ingress = 'AWS::EC2::SecurityGroupIngress';
    expect(equalIdScopeHidden(ingress, { SourceSecurityGroupName: '***' })).toBe(true);
    expect(equalIdScopeHidden(ingress, { CidrIp: '***', SourceSecurityGroupId: 'sg-1' })).toBe(true);
    expect(equalIdScopeHidden(ingress, { SourceSecurityGroupName: 'legacy' })).toBe(false);
    expect(equalIdScopeHidden('AWS::Glue::Connection', { CatalogId: '1', ConnectionInput: { Name: '***' } })).toBe(true);
    expect(equalIdScopeHidden(STAGE, { RestApiId: 'api-1', Description: '***' })).toBe(false);
  });
});

describe('structural: a copy is its logical id\'s id and type, and a merge only adds readers (#9651)', () => {
  const stage = (api: string | undefined, deps: string[] = [], extra: Record<string, unknown> = {}): ResourceState =>
    rec('prod', { StageName: 'prod', ...(api !== undefined && { RestApiId: api }), ...extra }, deps, STAGE);
  const createOp = (properties: Record<string, unknown>, reads?: string[]): CompletedOperation => ({
    logicalId: 'S',
    changeType: 'CREATE',
    resourceType: STAGE,
    physicalId: 'prod',
    properties,
    ...(reads !== undefined && { reads }),
  });

  it('a copy beside its own record is seeded as that record, whatever bag its journal holds', () => {
    for (const [bag, reads] of [[{}, ['T']], [{ RestApiId: '***', StageName: 'prod' }, undefined]] as const) {
      const state = { S: stage('api-1', ['T']) };
      const queue = { leftLiveReaders: [] as LeftLiveReader[] };
      seedMayBeLive(queue, state, { completed: [createOp(bag, reads as string[] | undefined)] });
      expect(queue.leftLiveReaders.map((r) => r.record)).toEqual([state.S]);
      expect(queue.leftLiveReaders[0]!.record).toBe(state.S);
    }
  });

  it("a failed in-place stage UPDATE over a masked API is its record's resource; what it sent is its attempt's", () => {
    const prev = stage('***', ['Old']);
    const state = { S: prev };
    const queue = { leftLiveReaders: [] as LeftLiveReader[] };
    seedMayBeLive(queue, state, {
      failed: [{ logicalId: 'S', changeType: 'UPDATE', resourceType: STAGE, provisionedBy: 'sdk', physicalId: 'prod', previousState: prev, attemptedProperties: { RestApiId: '***', StageName: 'prod' }, reads: ['New'] }],
    });
    const registry = { ...queue, pending: [], records: state };
    expect(held('created', registry, 'New', 'new-1')).toEqual([]);
    // Its masked API never proves the record its own (the accepted trade-off): it keeps what the
    // record reads.
    expect(held('created', registry, 'Old', 'old-1')).toEqual(['S']);
  });


  it("a completed delete-first replacement under the same id beside the dead record still reads what it journaled", () => {
    const dead = rec('x', { Value: 'old' }, ['Old']);
    const state = { X: dead };
    const queue = { leftLiveReaders: [] as LeftLiveReader[] };
    seedMayBeLive(queue, state, {
      completed: [{ logicalId: 'X', changeType: 'UPDATE', resourceType: SSM, physicalId: 'x', properties: { Value: 'new' }, previousState: dead, wasReplaced: true, oldResourceRetained: false, oldDeletedBeforeCreate: true, reads: ['U'] }],
    });
    expect(held('created', { ...queue, pending: [], records: state }, 'U', 'u-1')).toEqual(['X']);
  });

  it('a second note of a masked copy keeps only the exclusions both notes make, and drops `seeded`', () => {
    const leftLive: LeftLiveReader[] = [];
    noteLeftLive(leftLive, [{ logicalId: 'X', seeded: true, record: stage('***', ['R']), namesNone: [rec('r-new')] }]);
    noteLeftLive(leftLive, [{ logicalId: 'X', record: stage('***', ['R']) }]);
    expect(leftLive).toHaveLength(1);
    expect(leftLive[0]!.namesNone).toBeUndefined();
    expect(leftLive[0]!.seeded).toBeUndefined();
    expect(held('new-copy', { leftLiveReaders: leftLive, pending: [] }, 'R', 'r-new')).toEqual(['X']);
  });

  it('a copy noted left live by a failure is not made a policy copy by a later policy note', () => {
    const leftLive: LeftLiveReader[] = [];
    noteLeftLive(leftLive, [{ logicalId: 'L', record: rec('l-1', {}, ['T']) }]);
    noteLeftLive(leftLive, [{ logicalId: 'L', record: rec('l-1', {}, ['T']), byPolicy: true }]);
    expect(held('new-copy', { leftLiveReaders: leftLive, pending: [] })).toEqual(['L']);
  });

  it('an empty schedule bag under another logical id may be the target, so a copy reads through it', () => {
    const schedule = (props: Record<string, unknown>): ResourceState => rec('s-1', props, [], 'AWS::Scheduler::Schedule');
    const registry: DeleteRegistry = {
      leftLiveReaders: [{ logicalId: 'L', record: rec('l-1', {}, ['A']) }],
      pending: [],
      records: { A: schedule({}) },
    };
    const target = { kind: 'new-copy' as const, logicalId: 'B', physicalId: 's-1', resourceType: 'AWS::Scheduler::Schedule', properties: { GroupName: 'g' } };
    expect(registryHolders(target, registry).leftLive).toEqual(['L']);
  });

  for (const source of [{ SourceSecurityGroupId: 'sg-src' }, { SourceSecurityGroupName: 'legacy' }]) {
  it(`a failed re-create's leftover a record may hold (${Object.keys(source)[0]}) is registered and never deleted`, async () => {
    const del = vi.fn(async () => undefined);
    const queue = { leftLiveReaders: [] as LeftLiveReader[], pending: [] };
    // Another logical id's record of the same rule, proven or not: the leftover is still this copy's.
    const ingress = { GroupId: 'sg-1', ...source, IpProtocol: 'tcp' };
    const error = markCreatedBeforeFailure(new Error('boom'), 'I', 'AWS::EC2::SecurityGroupIngress', 'sgr-1');
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const deleted = await deleteMarkedRecreate(error, {
      op: { logicalId: 'I', changeType: 'UPDATE', resourceType: 'AWS::EC2::SecurityGroupIngress', physicalId: 'sgr-2', previousState: rec('sgr-0', ingress, ['G'], 'AWS::EC2::SecurityGroupIngress') },
      oldType: 'AWS::EC2::SecurityGroupIngress',
      provider: { delete: del },
      properties: ingress,
      deletionPolicy: undefined,
      stateResources: { Other: rec('sgr-1', ingress, [], 'AWS::EC2::SecurityGroupIngress') },
      region: 'us-east-1',
      logger,
      mask: (t: string) => t,
      isInterrupted: () => false,
      ctx: { region: 'us-east-1', logger },
      secrets: {},
      movedIdCleanups: queue,
    } as never);
    expect(deleted).toBe(false);
    expect(del).not.toHaveBeenCalled();
    expect(queue.leftLiveReaders.map((r) => [r.logicalId, r.record.physicalId])).toEqual([['I', 'sgr-1']]);
  });
  }

});

describe('round 11: an empty bag proves nothing, and an in-place copy is its record (#9651)', () => {
  const stage = (api: string | undefined, deps: string[] = []): ResourceState =>
    rec('prod', { StageName: 'prod', ...(api !== undefined && { RestApiId: api }) }, deps, STAGE);

  it("a delete answered for an empty bag never lets go a copy whose scope is recorded", () => {
    const leftLive: LeftLiveReader[] = [{ logicalId: 'S', seeded: true, record: stage('api-a', ['DA']) }];
    confirmGone({ leftLiveReaders: leftLive, pending: [] }, 'S', { physicalId: 'prod', resourceType: STAGE, properties: {} });
    expect(leftLive).toHaveLength(1);
  });

  it('a policy note of an empty bag does not make a scoped seeded copy a policy copy', () => {
    const leftLive: LeftLiveReader[] = [{ logicalId: 'S', seeded: true, record: stage('api-a', ['DA']) }];
    noteLeftLive(leftLive, [{ logicalId: 'S', record: rec('prod', {}, [], STAGE), byPolicy: true }]);
    expect(held('created', { leftLiveReaders: leftLive, pending: [] }, 'DA', 'da-1')).toEqual(['S']);
  });

  it('a failed in-place UPDATE wired to a created resource lets the rollback delete it', async () => {
    const calls: string[] = [];
    const provider = {
      update: vi.fn(async (_l: string, physicalId: string) => ({ physicalId, wasReplaced: false })),
      delete: vi.fn(async (logicalId: string, physicalId: string) => void calls.push(`delete ${logicalId} ${physicalId}`)),
      readCurrentState: vi.fn(async (physicalId: string) => ({ physicalId })),
    };
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), setLevel: vi.fn(), child: () => logger };
    const ctx = {
      region: 'us-east-1',
      logger,
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
      recordEvent: vi.fn(),
    } as unknown as RollbackExecutorContext;
    const state: Record<string, ResourceState> = { X: rec('x-1', { Value: 'a' }), Z: rec('z-1') };
    const opts = segmentCleanupOptions(true, {});
    await replayFailedOperations(
      [{ logicalId: 'X', changeType: 'UPDATE', resourceType: SSM, provisionedBy: 'sdk', physicalId: 'x-1', previousState: rec('x-1', { Value: 'a' }), attemptedProperties: { Value: 'z-1' }, acceptedWrite: true, reads: ['Z'] }],
      state,
      'S',
      ctx,
      { ...opts, revertFailed: true } as never
    ).catch(() => undefined);
    await replayRollback(
      [{ logicalId: 'Z', changeType: 'CREATE', resourceType: SSM, provisionedBy: 'sdk', physicalId: 'z-1', properties: {}, reads: [] }],
      state,
      'S',
      ctx,
      opts
    );
    expect(calls).toContain('delete Z z-1');
  });
});

describe('a copy is kept by a policy only while every note says so (#9651)', () => {
  for (const order of ['failure then policy', 'policy then failure'] as const) {
    it(`${order}: it holds a new copy's delete`, () => {
      const failure: LeftLiveReader = { logicalId: 'L', record: rec('l-1', {}, ['T']) };
      const policy: LeftLiveReader = { logicalId: 'L', record: rec('l-1', {}, ['T']), byPolicy: true };
      const leftLive: LeftLiveReader[] = [];
      for (const note of order === 'failure then policy' ? [failure, policy] : [policy, failure]) noteLeftLive(leftLive, [{ ...note }]);
      expect(held('new-copy', { leftLiveReaders: leftLive, pending: [] })).toEqual(['L']);
    });
  }

  it('a seed then a policy note, in either order, is a policy copy', () => {
    for (const notes of [
      [{ seeded: true as const }, { byPolicy: true as const }],
      [{ byPolicy: true as const }, { seeded: true as const }],
    ]) {
      const leftLive: LeftLiveReader[] = [];
      for (const extra of notes) noteLeftLive(leftLive, [{ logicalId: 'L', record: rec('l-1', {}, ['T']), ...extra }]);
      expect(held('new-copy', { leftLiveReaders: leftLive, pending: [] })).toEqual([]);
    }
  });
});

describe('across logical ids only a proven scope counts (#9651)', () => {
  const INGRESS = 'AWS::EC2::SecurityGroupIngress';
  const rule = (name: string, deps: string[] = []): ResourceState =>
    rec('sgr-1', { GroupId: 'sg-1', SourceSecurityGroupName: name }, deps, INGRESS);
  const target = (name: string) => ({ kind: 'new-copy' as const, logicalId: 'S', physicalId: 'sgr-1', resourceType: INGRESS, properties: rule(name).properties });

  it("another logical id's copy of the same id with another source is not let go", () => {
    const registry: DeleteRegistry = { leftLiveReaders: [{ logicalId: 'O', record: rule('other', ['B']) }], pending: [] };
    confirmGone(registry, 'S', rule('legacy'));
    expect(registry.leftLiveReaders).toHaveLength(1);
  });

  it("another logical id's copy of the same id, not proven the target, still reads it", () => {
    const registry: DeleteRegistry = { leftLiveReaders: [{ logicalId: 'O', record: rule('other', ['S']) }], pending: [] };
    expect(registryHolders(target('legacy'), registry).leftLive).toEqual(['O']);
  });

  it('a merge keeps an exclusion only when both notes prove the same excluded copy', () => {
    const leftLive: LeftLiveReader[] = [];
    noteLeftLive(leftLive, [{ logicalId: 'L', record: rec('l-1', {}, ['S']), namesNone: [rule('legacy')] }]);
    noteLeftLive(leftLive, [{ logicalId: 'L', record: rec('l-1', {}, ['S']), namesNone: [rule('other')] }]);
    expect(registryHolders(target('legacy'), { leftLiveReaders: leftLive, pending: [] }).leftLive).toEqual(['L']);
  });
});

describe("a custom resource's id is its handler's (#9651)", () => {
  it("one handler's custom resource of the same id under another logical id is no alias either", () => {
    const registry: DeleteRegistry = {
      leftLiveReaders: [{ logicalId: 'C', record: rec('c-1', {}, ['B']) }],
      pending: [],
      records: { B: rec('same', { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:h:live' }, [], 'Custom::Thing') },
    };
    const target = { kind: 'created' as const, logicalId: 'A', physicalId: 'same', resourceType: 'Custom::Thing', properties: { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:h' } };
    expect(registryHolders(target, registry).leftLive).toEqual([]);
  });


  it('another handler\'s custom resource of the same id is no alias of the target', () => {
    const registry: DeleteRegistry = {
      leftLiveReaders: [{ logicalId: 'C', record: rec('c-1', {}, ['B']) }],
      pending: [],
      records: { B: rec('same', { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:b' }, [], 'Custom::Thing') },
    };
    const target = { kind: 'created' as const, logicalId: 'A', physicalId: 'same', resourceType: 'Custom::Thing', properties: { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:a' } };
    expect(registryHolders(target, registry).leftLive).toEqual([]);
  });

  const cr = (token: string, deps: string[] = []): ResourceState =>
    rec('same', { ServiceToken: token }, deps, 'Custom::Thing');

  it('another logical id\'s custom resource of the same id still reads the target, and is not let go', () => {
    const registry: DeleteRegistry = { leftLiveReaders: [{ logicalId: 'R2', record: cr('arn:aws:lambda:us-east-1:123456789012:function:b', ['R1']) }], pending: [] };
    const target = { kind: 'new-copy' as const, logicalId: 'R1', physicalId: 'same', resourceType: 'Custom::Thing', properties: cr('arn:aws:lambda:us-east-1:123456789012:function:a').properties };
    expect(registryHolders(target, registry).leftLive).toEqual(['R2']);
    confirmGone(registry, 'R1', cr('arn:aws:lambda:us-east-1:123456789012:function:a'));
    expect(registry.leftLiveReaders).toHaveLength(1);
  });
});

describe('round 12 test gaps (#9651)', () => {
  it("an older journal's copy beside a record it is not proven to be reads anything", () => {
    const state = { S: rec('prod', { RestApiId: 'api-1', StageName: 'prod' }, [], STAGE) };
    const queue = { leftLiveReaders: [] as LeftLiveReader[] };
    seedMayBeLive(queue, state, {
      completed: [{ logicalId: 'S', changeType: 'CREATE', resourceType: STAGE, physicalId: 'prod', properties: {} }],
    });
    expect(held('created', { ...queue, pending: [], records: state }, 'U', 'u-1')).toEqual(['S']);
  });

  it("a failed re-create's leftover is not deleted while a schedule record with an empty bag may hold its id", async () => {
    const SCHEDULE = 'AWS::Scheduler::Schedule';
    const del = vi.fn(async () => undefined);
    const queue = { leftLiveReaders: [] as LeftLiveReader[], pending: [] };
    const error = markCreatedBeforeFailure(new Error('boom'), 'S', SCHEDULE, 'sched');
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const deleted = await deleteMarkedRecreate(error, {
      op: { logicalId: 'S', changeType: 'UPDATE', resourceType: SCHEDULE, physicalId: 'sched2', previousState: rec('sched', { GroupName: 'g' }, [], SCHEDULE) },
      oldType: SCHEDULE,
      provider: { delete: del },
      properties: { GroupName: 'g' },
      deletionPolicy: undefined,
      // An empty bag reads as the default group, yet it may be any group's fallback.
      stateResources: { Other: rec('sched', {}, [], SCHEDULE) },
      region: 'us-east-1',
      logger,
      mask: (t: string) => t,
      isInterrupted: () => false,
      ctx: { region: 'us-east-1', logger },
      secrets: {},
      movedIdCleanups: queue,
    } as never);
    expect(deleted).toBe(false);
    expect(del).not.toHaveBeenCalled();
  });
});

describe('round 13: a failed in-place UPDATE that sent nothing is its record (#9651)', () => {
  it('a stage UPDATE that failed before sending lets the rollback delete what the new template made it read', async () => {
    const calls: string[] = [];
    const provider = {
      update: vi.fn(async (_l: string, physicalId: string) => ({ physicalId, wasReplaced: false })),
      delete: vi.fn(async (logicalId: string, physicalId: string) => void calls.push(`delete ${logicalId} ${physicalId}`)),
      readCurrentState: vi.fn(async (physicalId: string) => ({ physicalId })),
    };
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), setLevel: vi.fn(), child: () => logger };
    const ctx = {
      region: 'us-east-1',
      logger,
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
      recordEvent: vi.fn(),
    } as unknown as RollbackExecutorContext;
    const stageRecord = rec('prod', { RestApiId: 'api-1', StageName: 'prod' }, [], STAGE);
    const state: Record<string, ResourceState> = { X: stageRecord, Z: rec('z-1') };
    const opts = segmentCleanupOptions(true, {});
    await replayFailedOperations(
      [{ logicalId: 'X', changeType: 'UPDATE', resourceType: STAGE, provisionedBy: 'sdk', physicalId: 'prod', previousState: stageRecord, reads: ['Z'] }],
      state,
      'S',
      ctx,
      opts
    ).catch(() => undefined);
    await replayRollback(
      [{ logicalId: 'Z', changeType: 'CREATE', resourceType: SSM, provisionedBy: 'sdk', physicalId: 'z-1', properties: {}, reads: [] }],
      state,
      'S',
      ctx,
      opts
    );
    expect(calls).toContain('delete Z z-1');
  });
});

describe('final round test gaps (#9651)', () => {
  it("a failed CREATE beside a record not proven its copy keeps what it journaled", () => {
    const state = { S: rec('prod', { RestApiId: 'api-1', StageName: 'prod' }, [], STAGE) };
    const queue = { leftLiveReaders: [] as LeftLiveReader[] };
    seedMayBeLive(queue, state, {
      failed: [{ logicalId: 'S', changeType: 'CREATE', resourceType: STAGE, provisionedBy: 'sdk', physicalId: 'prod', reads: ['U'] }],
    });
    expect(held('created', { ...queue, pending: [], records: state }, 'U', 'u-1')).toEqual(['S']);
  });

  it('two notes of one custom resource through one function, by alias and bare, are one copy', () => {
    const cr = (token: string, deps: string[]): ResourceState => rec('same', { ServiceToken: token }, deps, 'Custom::Thing');
    const leftLive: LeftLiveReader[] = [];
    noteLeftLive(leftLive, [
      { logicalId: 'C', record: cr('arn:aws:lambda:us-east-1:123456789012:function:h', ['A']) },
      { logicalId: 'C', record: cr('arn:aws:lambda:us-east-1:123456789012:function:h:live', ['B']) },
    ]);
    expect(leftLive).toHaveLength(1);
    expect(leftLive[0]!.record.dependencies).toEqual(['A', 'B']);
  });
});

describe('a copy a stopped pass deleted is no copy left live on the re-run (#9651)', () => {
  const CR = 'Custom::Thing';
  const created = {
    logicalId: 'P',
    changeType: 'CREATE' as const,
    resourceType: SSM,
    provisionedBy: 'sdk' as const,
    physicalId: 'p-1',
    properties: {},
    reads: ['T'],
  };
  const movedOff = {
    logicalId: 'Res',
    changeType: 'UPDATE' as const,
    resourceType: CR,
    provisionedBy: 'sdk' as const,
    physicalId: 'name-7',
    properties: { Name: 'name-7' },
    previousState: rec('name-2', { Name: 'name-2' }, [], CR),
    wasReplaced: true,
    oldPhysicalIdLeftForCleanup: true as const,
    reads: ['T'],
  };
  const seeded = (op: object, records: Record<string, ResourceState>): string[] => {
    const queue = { leftLiveReaders: [] as LeftLiveReader[] };
    seedMayBeLive(queue, records, { completed: [op as never] });
    return queue.leftLiveReaders.map((r) => `${r.logicalId} ${r.record.physicalId}`);
  };

  it('a created copy no record names is seeded unless the journal says its delete landed', () => {
    expect(seeded(created, {})).toEqual(['P p-1']);
    expect(seeded({ ...created, copyDeleted: true }, {})).toEqual([]);
  });

  it('an id a revert moved off is seeded unless the journal says its delete landed', () => {
    const records = { Res: rec('name-2', { Name: 'name-2' }, [], CR) };
    expect(seeded(movedOff, records)).toEqual(['Res name-7']);
    expect(seeded({ ...movedOff, copyDeleted: true }, records)).toEqual([]);
  });

  it('a gated delete that removed the copy tells the listeners until they unsubscribe; a gone read does not', async () => {
    const registry: DeleteRegistry = { leftLiveReaders: [], pending: [] };
    const removed: string[] = [];
    const off = onCopyRemoved(registry, (logicalId, copy) => removed.push(`${logicalId} ${copy.physicalId}`));
    const send = (logicalId: string, physicalId: string) =>
      gatedDeleteSend({
        target: { kind: 'created', logicalId, physicalId, resourceType: SSM },
        registry,
        provider: { delete: vi.fn(async () => undefined) } as never,
        resourceType: SSM,
        properties: {},
        context: {},
        printing: { ctx: {}, op: { logicalId }, secrets: new Map() } as never,
        retry: { logger: { debug: vi.fn(), warn: vi.fn() } as never, isInterrupted: undefined, mask: (t: string) => t },
      })();
    confirmGone(registry, 'Q', { physicalId: 'q-1', resourceType: SSM, properties: {} });
    await send('P', 'p-1');
    expect(removed).toEqual(['P p-1']);
    off();
    await send('R', 'r-1');
    expect(removed).toEqual(['P p-1']);
  });

  it("a removed copy is a create's or a moved-off id's, its scope proven; a replacement's is its reversal's", () => {
    const stage = (api: string) => ({ physicalId: 'prod', resourceType: STAGE, properties: { RestApiId: api, StageName: 'prod' } });
    const created = { logicalId: 'S', changeType: 'CREATE' as const, resourceType: STAGE, physicalId: 'prod', properties: { RestApiId: 'a', StageName: 'prod' } };
    expect(madeThisCopy(created, stage('a'))).toBe(true);
    expect(madeThisCopy(created, stage('b'))).toBe(false);
    const sameId = {
      ...created,
      changeType: 'UPDATE' as const,
      previousState: rec('prod', { RestApiId: 'b', StageName: 'prod' }, [], STAGE),
      oldDeletedBeforeCreate: true,
      wasReplaced: true,
    };
    expect(madeThisCopy(sameId, stage('a'))).toBe(false);
    expect(madeThisCopy(movedOff, { physicalId: 'name-7', resourceType: CR, properties: { Name: 'name-7' } })).toBe(true);
  });
});

describe('the kept line names an earlier pass only for the id its saved read names (#9651)', () => {
  const run = async (savedTarget: string): Promise<string[]> => {
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), setLevel: vi.fn(), child: () => logger };
    const ctx = { region: 'us-east-1', logger, recordEvent: vi.fn() } as unknown as RollbackExecutorContext;
    const CR = 'Custom::Thing';
    const queue = newMovedIdCleanupQueue({
      leftLiveReaders: [
        { logicalId: 'N', seeded: true, record: rec('n-1', {}, ['Res', 'Other']) },
        {
          logicalId: 'N',
          saved: true,
          record: { physicalId: '', resourceType: '', properties: { reads: savedTarget === 'Res' ? 'name-2' : 'other-1' }, dependencies: [savedTarget] },
        },
      ],
    });
    queue.pending.push({
      logicalId: 'Res',
      sent: rec('name-2', { Name: 'name-2' }, [], CR),
      provider: { delete: vi.fn(async () => undefined) } as never,
      provisionedBy: 'sdk',
      superseded: undefined,
      secrets: {} as never,
      mask: (t: string) => t,
    } as never);
    const result = { failures: 0, warnings: 0, skipped: 0, interrupted: false, orphaned: [], rolledBackCreates: [] };
    await runMovedIdCleanups(queue, { stateResources: {}, stackName: 'S', ctx, result: result as never, afterOp: undefined, interrupted: false });
    return logger.warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('moved off (name-2)'));
  };

  it('a saved read of this id: the earlier pass left it', async () => {
    const lines = await run('Res');
    expect(lines.some((l) => l.includes('an earlier, stopped pass of this rollback left N in AWS'))).toBe(true);
    expect(lines.some((l) => l.includes('N still reads it'))).toBe(false);
  });

  it("a saved read of another id says nothing of this one's reader", async () => {
    const lines = await run('Other');
    expect(lines.some((l) => l.includes('N still reads it'))).toBe(true);
    expect(lines.some((l) => l.includes('earlier, stopped pass'))).toBe(false);
  });
});

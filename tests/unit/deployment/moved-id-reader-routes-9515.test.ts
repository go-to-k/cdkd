/**
 * go-to-k/cdkd#9515: every route by which a reader reaches a rollback feeds the moved-id cleanup,
 * so the id a custom resource's revert moved off is deleted only once no live resource names it.
 * Generated over (driver) x (reader route): the top-level `cdkd rollback` (one queue per segment,
 * shared by its failed-op and completed-op passes), a nested child's segment without failed ops
 * (the completed-op replay builds its own queue), the automatic rollback (its failed-op passes run
 * their own queues over the run's notes), and a re-run after an interrupt between segments.
 *
 * NoReaderOnDeletedId (CdkdMovedIdCleanup.tla) -> every `keep` row.
 * NoNeedlessKeep (CdkdMovedIdCleanup.tla) -> every `delete` row.
 */

import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  replayRollback,
  replayFailedOperations,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import {
  attemptReader,
  leftLiveReadersOf,
  leftLiveReadsOf,
  segmentCleanupOptions,
} from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import {
  leftLiveReadsWriter,
  withLeftLiveReads,
} from '../../../src/deployment/rollback-executor/left-live-reads.js';
import { failedOpsSetter } from '../../../src/cli/commands/rollback/deferred-readers.js';
import { recreatedCopiesSaver } from '../../../src/deployment/rollback-executor/revision-readers.js';
import { carryEvidence } from '../../../src/state/s3-state-backend/rollback-journal.js';
import type { RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import type { ResourceUpdateResult } from '../../../src/types/resource.js';
import { rollbackStepSaves } from '../../../src/deployment/deploy-engine/execute/rollback-step-save.js';
import { rollbackStepHooks } from '../../../src/deployment/deploy-engine/rollback/step-saves.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const CR = 'Custom::Thing';
const SSM = 'AWS::SSM::Parameter';
const TOKEN = 'arn:aws:lambda:us-east-1:123456789012:function:handler';
const OLD_PROPS = { ServiceToken: TOKEN, Name: 'name-1' };
const NEW_PROPS = { ServiceToken: TOKEN, Name: 'name-2' };

const printed = { warn: [] as string[] };
const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn((m: unknown) => printed.warn.push(String(m))),
  error: vi.fn(),
  setLevel: vi.fn(),
  child: () => logger,
} as unknown as RollbackExecutorContext['logger'];

function record(
  physicalId: string,
  properties: Record<string, unknown>,
  extra: Partial<ResourceState> = {}
): ResourceState {
  return {
    physicalId,
    resourceType: CR,
    properties,
    attributes: {},
    dependencies: [],
    provisionedBy: 'sdk',
    ...extra,
  };
}

const ssm = (id: string, value: string, extra: Partial<ResourceState> = {}): ResourceState =>
  record(id, { Type: 'String', Value: value }, { resourceType: SSM, dependencies: ['Res'], ...extra });

/** `Res` moved from name-1 to name-2 in the failed deploy. */
const movedOp: CompletedOperation = {
  logicalId: 'Res',
  changeType: 'UPDATE',
  resourceType: CR,
  provisionedBy: 'sdk',
  physicalId: 'name-2',
  properties: NEW_PROPS,
  previousState: record('name-1', OLD_PROPS),
  previousResourceType: CR,
  oldResourceRetained: false,
  oldDeletedBeforeCreate: false,
  wasReplaced: true,
  oldPhysicalIdLeftForCleanup: true,
};

/** `M`'s UPDATE onto name-2 failed after AWS may have taken it: its record is the old one. */
const failedReaderUpdate: FailedOperation = {
  logicalId: 'M',
  changeType: 'UPDATE',
  resourceType: SSM,
  provisionedBy: 'sdk',
  physicalId: '/app/m',
  previousState: ssm('/app/m', 'name-1'),
  attemptedProperties: { Type: 'String', Value: 'name-2' },
  acceptedWrite: true,
};

/** A custom resource reading Res whose failed update AWS took; its own id moves on the revert. */
const failedCustomReader: FailedOperation = {
  logicalId: 'D',
  changeType: 'UPDATE',
  resourceType: CR,
  provisionedBy: 'sdk',
  physicalId: 'dep-1',
  previousState: record(
    'dep-1',
    { ServiceToken: TOKEN, Up: 'name-1' },
    { dependencies: ['Res'], updateReplacePolicy: 'Retain' }
  ),
  attemptedProperties: { ServiceToken: TOKEN, Up: 'name-2' },
  acceptedWrite: true,
};

/** `N`'s CREATE, reading name-2, failed after AWS made it; `DeletionPolicy: Retain`. */
const retainedCreate = (recorded: boolean): FailedOperation => ({
  logicalId: 'N',
  changeType: 'CREATE',
  resourceType: SSM,
  provisionedBy: 'sdk',
  physicalId: '/app/n',
  attemptedProperties: { Type: 'String', Value: 'name-2' },
  deletionPolicy: 'Retain',
  ...(!recorded && { physicalIdRecoveredFromError: true }),
});

type Driver = 'top-level' | 'nested-child' | 'automatic';

interface Route {
  name: string;
  /** Failed ops in Res's segment, and the ones this run sends to the failed-op replay. */
  failed: FailedOperation[];
  replayed: FailedOperation[];
  state: () => Record<string, ResourceState>;
  readerFails?: boolean;
  expected: 'keep' | 'delete';
  reader?: string;
}

const routes: Route[] = [
  {
    name: 'a failed UPDATE left as AWS took it (--orphan, or no --revert-failed)',
    failed: [failedReaderUpdate],
    replayed: [],
    state: () => ({ Res: record('name-2', NEW_PROPS), M: ssm('/app/m', 'name-1') }),
    expected: 'keep',
    reader: 'M',
  },
  {
    name: 'a failed UPDATE whose revert fails',
    failed: [failedReaderUpdate],
    replayed: [failedReaderUpdate],
    state: () => ({ Res: record('name-2', NEW_PROPS), M: ssm('/app/m', 'name-1') }),
    readerFails: true,
    expected: 'keep',
    reader: 'M',
  },
  {
    name: 'a failed UPDATE AWS refused (no write accepted or marked)',
    failed: [{ ...failedReaderUpdate, acceptedWrite: undefined }],
    replayed: [],
    state: () => ({ Res: record('name-2', NEW_PROPS), M: ssm('/app/m', 'name-1') }),
    expected: 'delete',
  },
  {
    name: 'a failed UPDATE the rollback skips (no record to revert)',
    failed: [failedReaderUpdate],
    replayed: [failedReaderUpdate],
    state: () => ({ Res: record('name-2', NEW_PROPS) }),
    expected: 'keep',
    reader: 'M',
  },
  {
    name: "a failed custom-resource UPDATE whose revert moves off a copy Retain keeps, holding what AWS took",
    failed: [failedCustomReader],
    replayed: [failedCustomReader],
    state: () => ({ Res: record('name-2', NEW_PROPS), D: failedCustomReader.previousState! }),
    expected: 'keep',
    reader: 'D',
  },
  {
    name: 'a failed UPDATE the rollback reverts (kept for the run, a needless keep)',
    failed: [failedReaderUpdate],
    replayed: [failedReaderUpdate],
    state: () => ({ Res: record('name-2', NEW_PROPS), M: ssm('/app/m', 'name-1') }),
    expected: 'keep',
    reader: 'M',
  },
  {
    name: 'a failed CREATE with a record that Retain leaves in AWS',
    failed: [retainedCreate(true)],
    replayed: [retainedCreate(true)],
    state: () => ({
      Res: record('name-2', NEW_PROPS),
      N: ssm('/app/n', 'name-2', { deletionPolicy: 'Retain' }),
    }),
    expected: 'keep',
    reader: 'N',
  },
  {
    name: 'a failed CREATE only the journal names that Retain leaves in AWS',
    failed: [retainedCreate(false)],
    replayed: [retainedCreate(false)],
    state: () => ({ Res: record('name-2', NEW_PROPS) }),
    expected: 'keep',
    reader: 'N',
  },
];

describe('every reader route reaches the moved-id cleanup (#9515)', () => {
  let calls: string[];
  let readerFails: boolean;
  let ctx: RollbackExecutorContext;

  beforeEach(() => {
    calls = [];
    printed.warn.length = 0;
    readerFails = false;
    const provider = {
      create: vi.fn(async (logicalId: string) => {
        calls.push(`create ${logicalId}`);
        return { physicalId: `/app/${logicalId.toLowerCase()}-old`, attributes: {} };
      }),
      update: vi.fn(async (logicalId: string, physicalId: string): Promise<ResourceUpdateResult> => {
        calls.push(`update ${logicalId} ${physicalId}`);
        if (logicalId === 'M' && readerFails) throw new Error('AccessDenied: ssm:PutParameter');
        if (logicalId === 'D') {
          return { physicalId: 'dep-0', wasReplaced: true, oldPhysicalIdLeftForCleanup: true };
        }
        if (logicalId !== 'Res') return { physicalId, wasReplaced: false };
        return { physicalId: 'name-1', wasReplaced: true, oldPhysicalIdLeftForCleanup: true };
      }),
      delete: vi.fn(async (logicalId: string, physicalId: string) => {
        calls.push(`delete ${logicalId} ${physicalId}`);
        return undefined;
      }),
    };
    ctx = {
      region: 'us-east-1',
      logger,
      providerRegistry: {
        getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
      } as unknown as RollbackExecutorContext['providerRegistry'],
    };
  });

  const deletedMovedId = (): boolean => calls.includes('delete Res name-2');
  const keptFor = (who: string): boolean =>
    printed.warn.some(
      (l) => l.includes('moved off (name-2) is not sent a Delete') &&
        (l.includes(`${who} still read`) ||
          l.includes(`of ${who} may have written it`) ||
          l.includes(`left ${who} in AWS, which may still read it`))
    );

  /** Drives each replay the way its driver wires the cleanup options. */
  async function replay(driver: Driver, route: Route, state: Record<string, ResourceState>) {
    const host: Pick<StackState, 'supersededResources'> = {};
    const segment = { failedOperations: route.failed };
    if (driver === 'top-level') {
      const cleanup = segmentCleanupOptions(true, host, undefined, segment);
      if (route.replayed.length > 0) {
        await replayFailedOperations(route.replayed, state, 'S', ctx, cleanup);
      }
      await replayRollback([movedOp], state, 'S', ctx, cleanup);
    } else if (driver === 'nested-child') {
      const cleanup = segmentCleanupOptions(false, host, {}, segment);
      if (route.replayed.length > 0) {
        await replayFailedOperations(route.replayed, state, 'S', ctx, cleanup);
      }
      await replayRollback([movedOp], state, 'S', ctx, { ...cleanup });
    } else {
      const cleanup = segmentCleanupOptions(true, host, {}, segment);
      if (route.replayed.length > 0) {
        await replayFailedOperations(route.replayed, state, 'S', ctx, {
          listedCopies: cleanup.listedCopies,
          leftLiveReaders: cleanup.leftLiveReaders,
        });
      }
      await replayRollback([movedOp], state, 'S', ctx, { ...cleanup });
    }
  }

  const drivers: Driver[] = ['top-level', 'nested-child', 'automatic'];
  for (const driver of drivers) {
    for (const route of routes) {
      it(`${driver}: ${route.name} -> ${route.expected}`, async () => {
        readerFails = route.readerFails === true;
        const state = route.state();
        await replay(driver, route, state);
        expect(state['Res']?.physicalId).toBe('name-1');
        expect(deletedMovedId()).toBe(route.expected === 'delete');
        if (route.reader !== undefined) expect(keptFor(route.reader)).toBe(true);
        // A record the rollback dropped but left live is a reader, not only an attempt.
        if (route.name.startsWith('a failed CREATE with a record')) {
          expect(printed.warn.some((l) => l.includes('N still reads it'))).toBe(true);
        }
        if (route.expected === 'delete') {
          expect(printed.warn.some((l) => l.includes('still read'))).toBe(false);
        }
      });
    }
  }

  it("nested child: a listed copy the run's own saves list reaches the completed-op queue", async () => {
    const host: Pick<StackState, 'supersededResources'> = {
      supersededResources: [
        { logicalId: 'L', supersededAt: 1, state: ssm('/app/l-old', 'name-2') },
      ],
    };
    const state = { Res: record('name-2', NEW_PROPS) };
    await replayRollback([movedOp], state, 'S', ctx, {
      ...segmentCleanupOptions(false, host, {}, {}),
    });
    expect(deletedMovedId()).toBe(false);
    expect(keptFor('L')).toBe(true);
  });

  for (const policy of ['Retain', 'unverifiable keep'] as const) {
    it(`re-adopt: the new copy ${policy} leaves in AWS keeps the id it reads`, async () => {
      // A bucket's kept copy is unverifiable when no identity read answers: it is never listed.
      const type = policy === 'Retain' ? SSM : 'AWS::S3::Bucket';
      const copy = (id: string, value: string, extra: Partial<ResourceState> = {}) =>
        ssm(id, value, { resourceType: type, ...extra });
      const readopted: CompletedOperation = {
        logicalId: 'B',
        changeType: 'UPDATE',
        resourceType: type,
        provisionedBy: 'sdk',
        physicalId: 'b-new',
        properties: { Type: 'String', Value: 'name-2' },
        previousState: copy('b-old', 'name-1'),
        previousResourceType: type,
        oldResourceRetained: true,
        oldDeletedBeforeCreate: false,
        wasReplaced: true,
      };
      const state: Record<string, ResourceState> = {
        Res: record('name-2', NEW_PROPS),
        B: copy('b-new', 'name-2', policy === 'Retain' ? { updateReplacePolicy: 'Retain' } : {}),
      };
      // An --orphan reader of B's new copy makes the re-adopt keep that copy.
      const orphanReader: CompletedOperation = {
        logicalId: 'O',
        changeType: 'CREATE',
        resourceType: SSM,
        provisionedBy: 'sdk',
        physicalId: '/app/o',
        properties: { Type: 'String', Value: 'b-new' },
      };
      const keeps = policy !== 'Retain';
      if (keeps) state['O'] = ssm('/app/o', 'b-new', { dependencies: ['B'] });
      await replayRollback([movedOp, readopted, ...(keeps ? [orphanReader] : [])], state, 'S', ctx, {
        ...segmentCleanupOptions(true, {}),
        orphanLogicalIds: new Set(keeps ? ['O'] : []),
      });
      expect(state['B']?.physicalId).toBe('b-old');
      expect(calls).not.toContain('delete B b-new');
      if (keeps) {
        expect(printed.warn.some((l) => l.includes('could not read which resource holds'))).toBe(true);
      }
      expect(deletedMovedId()).toBe(false);
      expect(keptFor('B')).toBe(true);
    });
  }

  const interrupts = [true, false].flatMap((saved) =>
    (['orphaned CREATE', 'failed UPDATE left as AWS took it'] as const).map((left) => ({ saved, left }))
  );
  for (const { saved, left } of interrupts) {
    it(`a re-run after an interrupt between segments ${saved ? 'keeps' : 'loses'} the newer one's ${left}`, async () => {
      const older: RollbackJournalSegment = {
        timestamp: 1,
        reason: 'no-rollback-failure',
        initialDeploy: false,
        operations: [movedOp],
      };
      const createdN: CompletedOperation = {
        logicalId: 'N',
        changeType: 'CREATE',
        resourceType: SSM,
        provisionedBy: 'sdk',
        physicalId: '/app/n',
        properties: { Type: 'String', Value: 'name-2' },
      };
      const byCreate = left === 'orphaned CREATE';
      const newer: RollbackJournalSegment = {
        ...older,
        timestamp: 2,
        operations: byCreate ? [createdN] : [],
        ...(!byCreate && { failedOperations: [failedReaderUpdate] }),
      };
      const journal = { segments: [older, newer] };
      const backend = {
        addRollbackJournalEvidence: vi.fn(
          async (_s: string, _r: string, evidence: { leftLiveReads?: unknown }, at?: { timestamp: number }) => {
            const segment = journal.segments.find((s) => s.timestamp === at?.timestamp)!;
            segment.leftLiveReads = evidence.leftLiveReads as RollbackJournalSegment['leftLiveReads'];
          }
        ),
        popRollbackJournalSegment: vi.fn(async () => {
          const popped = journal.segments.pop()!;
          carryEvidence(popped, journal.segments.at(-1));
          return journal.segments.length;
        }),
      };
      const state: Record<string, ResourceState> = {
        Res: record('name-2', NEW_PROPS),
        ...(byCreate ? { N: ssm('/app/n', 'name-2') } : { M: ssm('/app/m', 'name-1') }),
      };
      // First run: the newer segment leaves its reader live, then the run stops before the older
      // one. A failed-op-only segment takes no step save: only the save before its pop records it.
      const firstHost: Pick<StackState, 'supersededResources'> = {};
      const evidence = withLeftLiveReads(
        recreatedCopiesSaver(
          { addRollbackJournalEvidence: async () => undefined },
          'S',
          'us-east-1',
          logger
        ),
        backend,
        { stackName: 'S', region: 'us-east-1', logger, host: firstHost, stateResources: state },
        () => !saved,
        () => undefined
      );
      evidence.replaying(new Map(), newer);
      const cleanup = segmentCleanupOptions(true, firstHost, undefined, newer);
      if (byCreate) {
        await replayRollback([createdN], state, 'S', ctx, {
          ...cleanup,
          orphanLogicalIds: new Set(['N']),
          afterOp: async () => {
            await evidence.save();
          },
        });
        expect(state['N']).toBeUndefined();
      }
      await evidence.pop(backend, new Map(), newer, state);
      // The re-run: a new process, a new host, only the journal to go on.
      const reloaded = journal.segments.at(-1)!;
      expect(reloaded.timestamp).toBe(1);
      await replayRollback([movedOp], state, 'S', ctx, {
        ...segmentCleanupOptions(true, {}, undefined, reloaded),
      });
      expect(deletedMovedId()).toBe(!saved);
      if (saved) expect(keptFor(byCreate ? 'N' : 'M')).toBe(true);
    });
  }
});

describe('attemptReader and leftLiveReadsOf', () => {
  it('keeps only what the attempt sent unlike the previous record', () => {
    const reader = attemptReader({
      ...failedReaderUpdate,
      attemptedProperties: { Type: 'String', Value: 'name-2', Tier: 'Standard' },
      previousState: ssm('/app/m', 'name-1', { properties: { Type: 'String', Value: 'name-1', Tier: 'Standard' } }),
    });
    expect(reader?.attempt).toBe(true);
    expect(Object.values(reader?.record.properties ?? {})).toEqual(['name-2']);
  });

  it('notes nothing for a DELETE, an attempt with no bag, or one equal to its previous record', () => {
    expect(attemptReader({ ...failedReaderUpdate, changeType: 'DELETE' })).toBeUndefined();
    expect(attemptReader({ ...failedReaderUpdate, attemptedProperties: undefined })).toBeUndefined();
    expect(
      attemptReader({ ...failedReaderUpdate, attemptedProperties: { Type: 'String', Value: 'name-1' } })
    ).toBeUndefined();
  });

  it("a CREATE's attempt is every leaf it sent", () => {
    const reader = attemptReader(retainedCreate(false));
    expect(Object.values(reader?.record.properties ?? {}).sort()).toEqual(['String', 'name-2']);
  });

  it("persists ids only: a custom resource's for each reader that names it, and every read of a copy a failure left (#9656)", () => {
    const state = {
      Res: record('name-2', NEW_PROPS),
      Q: ssm('/app/q', 'x', { dependencies: [] }),
    };
    const host = {};
    const leftLive = leftLiveReadersOf(host);
    leftLive.push({ logicalId: 'N', record: ssm('/app/n', 'name-2') });
    leftLive.push({ logicalId: 'P', record: ssm('/app/p', '/app/q', { dependencies: ['Q'] }) });
    leftLive.push(attemptReader(failedReaderUpdate)!);
    expect(leftLiveReadsOf(leftLive, state)).toEqual([
      { logicalId: 'N', physicalId: '/app/n', readers: [], leftBy: [{ logicalId: 'N', physicalId: '/app/n', resourceType: SSM, reads: ['Res'] }] },
      {
        logicalId: 'Res',
        physicalId: 'name-2',
        readers: ['M', 'N'],
        leftBy: [{ logicalId: 'N', physicalId: '/app/n', resourceType: SSM }],
      },
      { logicalId: 'P', physicalId: '/app/p', readers: [], leftBy: [{ logicalId: 'P', physicalId: '/app/p', resourceType: SSM, reads: ['Q'] }] },
      { logicalId: 'Q', physicalId: '/app/q', readers: [], leftBy: [{ logicalId: 'P', physicalId: '/app/p', resourceType: SSM }] },
    ]);
  });
});

describe("the automatic rollback's step saves keep what it left live (#9515)", () => {
  it('saves the reads on its segment before the state, once per change', async () => {
    const calls: string[] = [];
    const engine = {
      stackRegion: 'us-east-1',
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      recordedImports: [],
      recordedOutputReads: [],
      crossStackReadKeyNormalizer: () => (name: string) => name,
      withParentInfo: (state: StackState) => state,
      options: { eventRecorder: { runId: 'run-1' } },
      stateBackend: {
        saveState: vi.fn(async () => {
          calls.push('state');
          return 'e';
        }),
        addRollbackJournalEvidence: vi.fn(
          async (_s: string, _r: string, e: { leftLiveReads?: unknown }, at?: { timestamp: number }) => {
            calls.push(`${JSON.stringify(e.leftLiveReads)}@${at?.timestamp}`);
          }
        ),
        readOwnStateWrite: vi.fn().mockResolvedValue({ kind: 'foreign' }),
        stackRef: (stack: string, region: string) => `${stack} (${region})`,
      },
    };
    const current: StackState = {
      version: 19,
      stackName: 'S',
      region: 'us-east-1',
      resources: {},
      outputs: {},
      lastModified: 0,
    };
    const state = { Res: record('name-2', NEW_PROPS) };
    const host = {};
    const steps = rollbackStepSaves(engine as never, 'S', current, {}, [], [], { current: undefined }, 7);
    const hooks = rollbackStepHooks(steps, {
      orphaned: [],
      rolledBackCreates: [],
      superseded: [],
      revisionMoves: new Map(),
      leftLiveReads: () => leftLiveReadsOf(leftLiveReadersOf(host), state),
    });
    await hooks.afterOp('X');
    leftLiveReadersOf(host).push({ logicalId: 'N', record: ssm('/app/n', 'name-2') });
    await hooks.afterOp('N');
    await hooks.afterOp('Y');
    expect(calls).toEqual([
      'state',
      `${JSON.stringify([
        { logicalId: 'N', physicalId: '/app/n', readers: [], leftBy: [{ logicalId: 'N', physicalId: '/app/n', resourceType: SSM, reads: ['Res'] }] },
        { logicalId: 'Res', physicalId: 'name-2', readers: ['N'], leftBy: [{ logicalId: 'N', physicalId: '/app/n', resourceType: SSM }] },
      ])}@7`,
      'state',
      'state',
    ]);
    expect(steps.readsUnsaved?.()).toBe(false);
  });

  it('a failed reads write stops the step saves and tells the final save', async () => {
    const calls: string[] = [];
    const engine = {
      stackRegion: 'us-east-1',
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      recordedImports: [],
      recordedOutputReads: [],
      crossStackReadKeyNormalizer: () => (name: string) => name,
      withParentInfo: (state: StackState) => state,
      options: { eventRecorder: { runId: 'run-1' } },
      stateBackend: {
        saveState: vi.fn(async () => {
          calls.push('state');
          return 'e';
        }),
        addRollbackJournalEvidence: vi.fn(async (_s: string, _r: string, e: { leftLiveReads?: unknown }) => {
          if (e.leftLiveReads !== undefined) throw new Error('AccessDenied');
        }),
        readOwnStateWrite: vi.fn().mockResolvedValue({ kind: 'foreign' }),
        stackRef: (stack: string, region: string) => `${stack} (${region})`,
      },
    };
    const current = { version: 19, stackName: 'S', region: 'us-east-1', resources: {}, outputs: {}, lastModified: 0 } as StackState;
    const state = { Res: record('name-2', NEW_PROPS) };
    const host = {};
    const steps = rollbackStepSaves(engine as never, 'S', current, {}, [], [], { current: undefined }, 7);
    const hooks = rollbackStepHooks(steps, {
      orphaned: [],
      rolledBackCreates: [],
      superseded: [],
      revisionMoves: new Map(),
      leftLiveReads: () => leftLiveReadsOf(leftLiveReadersOf(host), state),
    });
    await hooks.afterOp('X');
    leftLiveReadersOf(host).push({ logicalId: 'N', record: ssm('/app/n', 'name-2') });
    await hooks.afterOp('N');
    await hooks.afterOp('Y');
    expect(calls).toEqual(['state']);
    expect(steps.readsUnsaved?.()).toBe(true);
  });

  it('with no journal segment to hold them, a step that left a reader live saves no state', async () => {
    const saveState = vi.fn(async () => 'e');
    const engine = {
      stackRegion: 'us-east-1',
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      recordedImports: [],
      recordedOutputReads: [],
      crossStackReadKeyNormalizer: () => (name: string) => name,
      withParentInfo: (state: StackState) => state,
      options: {},
      stateBackend: { saveState, stackRef: (stack: string) => stack },
    };
    const current = { version: 19, stackName: 'S', region: 'us-east-1', resources: {}, outputs: {}, lastModified: 0 } as StackState;
    const state = { Res: record('name-2', NEW_PROPS) };
    const host = {};
    const steps = rollbackStepSaves(engine as never, 'S', current, {}, [], [], { current: undefined }, undefined);
    const hooks = rollbackStepHooks(steps, {
      orphaned: [],
      rolledBackCreates: [],
      superseded: [],
      revisionMoves: new Map(),
      leftLiveReads: () => leftLiveReadsOf(leftLiveReadersOf(host), state),
    });
    await hooks.afterOp('X');
    leftLiveReadersOf(host).push({ logicalId: 'N', record: ssm('/app/n', 'name-2') });
    await hooks.afterOp('N');
    expect(saveState).toHaveBeenCalledTimes(1);
    expect(steps.readsUnsaved?.()).toBe(true);
  });

  it('with no journal segment, a reader the last step left live (no save after it) declines the final save (#9656)', async () => {
    const saveState = vi.fn(async () => 'e');
    const engine = {
      stackRegion: 'us-east-1',
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      recordedImports: [],
      recordedOutputReads: [],
      crossStackReadKeyNormalizer: () => (name: string) => name,
      withParentInfo: (state: StackState) => state,
      options: {},
      stateBackend: { saveState, stackRef: (stack: string) => stack },
    };
    const current = { version: 19, stackName: 'S', region: 'us-east-1', resources: {}, outputs: {}, lastModified: 0 } as StackState;
    const state = { Res: record('name-2', NEW_PROPS) };
    const host = {};
    const steps = rollbackStepSaves(engine as never, 'S', current, {}, [], [], { current: undefined }, undefined);
    const hooks = rollbackStepHooks(steps, {
      orphaned: [],
      rolledBackCreates: [],
      superseded: [],
      revisionMoves: new Map(),
      leftLiveReads: () => leftLiveReadsOf(leftLiveReadersOf(host), state),
    });
    await hooks.afterOp('X');
    leftLiveReadersOf(host).push({ logicalId: 'N', record: ssm('/app/n', 'name-2') });
    expect(steps.readsUnsaved?.()).toBe(false);
    await hooks.flushEvidence();
    expect(saveState).toHaveBeenCalledTimes(1);
    expect(steps.readsUnsaved?.()).toBe(true);
  });
});

describe('saving reads (#9515)', () => {
  it('adds reads to what the segment holds, never dropping one, and reports a failed write', async () => {
    const sent: unknown[] = [];
    let fail = false;
    const write = leftLiveReadsWriter(
      {
        addRollbackJournalEvidence: async (_s, _r, evidence) => {
          if (fail) throw new Error('AccessDenied');
          sent.push(evidence.leftLiveReads);
        },
      },
      'S',
      'us-east-1',
      logger
    );
    const held = [{ logicalId: 'Res', physicalId: 'name-2', readers: ['N'] }];
    write.at({ timestamp: 1, leftLiveReads: held });
    expect(await write.write([])).toBe(true);
    expect(await write.write(held)).toBe(true);
    expect(sent).toEqual([]);
    expect(await write.write([{ logicalId: 'Res', physicalId: 'name-2', readers: ['M'] }])).toBe(true);
    expect(sent).toEqual([[{ logicalId: 'Res', physicalId: 'name-2', readers: ['M', 'N'] }]]);
    fail = true;
    expect(await write.write([{ logicalId: 'Res', physicalId: 'name-3', readers: ['M'] }])).toBe(false);
    expect(printed.warn.some((l) => l.includes('Could not save to the rollback journal which resources'))).toBe(true);
  });

  it('removes no segment, and strips no failed op, whose reads it could not save', async () => {
    const host = {};
    leftLiveReadersOf(host).push({ logicalId: 'N', record: ssm('/app/n', 'name-2') });
    const evidence = withLeftLiveReads(
      recreatedCopiesSaver({ addRollbackJournalEvidence: async () => undefined }, 'S', 'us-east-1', logger),
      {
        addRollbackJournalEvidence: async () => {
          throw new Error('AccessDenied');
        },
      },
      { stackName: 'S', region: 'us-east-1', logger, host, stateResources: { Res: record('name-2', NEW_PROPS) } },
      () => false,
      () => undefined
    );
    const segment = { timestamp: 1, operations: [] } as unknown as RollbackJournalSegment;
    evidence.replaying(new Map(), segment);
    const popper = { popRollbackJournalSegment: vi.fn(async () => 0) };
    await expect(evidence.pop(popper, new Map(), segment, {})).rejects.toThrow(/stopped before removing/);
    expect(popper.popRollbackJournalSegment).not.toHaveBeenCalled();
    expect(await evidence.markLeft(new Map(), segment, {})).toBe(false);
    const setOps = vi.fn(async () => undefined);
    const set = failedOpsSetter({ setRollbackJournalFailedOperations: setOps }, 'S', 'us-east-1', evidence.saveReads);
    await expect(set([])).rejects.toThrow(/not saved first/);
    expect(setOps).not.toHaveBeenCalled();
  });
});

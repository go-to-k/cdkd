/**
 * go-to-k/cdkd#6894: `forceQuitFlusher` in isolation — the bounded wait for
 * queued state saves, and which stack name it answers for the rollback line.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

const writes = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock('../../../src/deployment/deploy-engine/rollback/journal-write.js', () => ({
  writeRollbackJournalSegment: (...args: unknown[]) => writes.fn(...args),
  replaceForceQuitSegmentFailedOperations: vi.fn(),
}));

const identity = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('../../../src/deployment/rollback-executor/orphan-identity.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  orphanNeedsIdentity: () => true,
  readResourceIdentity: (...args: unknown[]) => identity.read(...args),
}));

import { forceQuitFlusher } from '../../../src/deployment/deploy-engine/execute/force-quit-flush.js';
import { FORCE_QUIT_STATE_WAIT_MS } from '../../../src/deployment/force-quit-journal.js';
import type { DeployRun } from '../../../src/deployment/deploy-engine/execute/run.js';
import { DagExecutor } from '../../../src/deployment/dag-executor.js';
import { CreatedResourceSink } from '../../../src/provisioning/created-resource-sink.js';
import type { ResourceChange, ResourceState } from '../../../src/types/state.js';
import { cutOffMarksOf } from '../../../src/deployment/deploy-engine/execute/helpers.js';
import type { FailedOperation } from '../../../src/deployment/rollback-executor.js';
import {
  adoptJournaledMarks,
  sentByFailedUpdates,
  updatesToResend,
} from '../../../src/deployment/resent-updates.js';

function fakeRun(parentStackInfo?: unknown): DeployRun {
  return {
    engine: {
      interrupted: false,
      interruptCause: null,
      options: { ...(parentStackInfo !== undefined && { parentStackInfo }) },
      rollbackDeps: () => ({ options: {} }),
      attemptedResolvedProps: new Map(),
      replacementRun: {
        acceptedWrites: new Set(),
        ranAcceptedWrite: () => false,
        recordedAfterDeadline: new Set<string>(),
        sentIfCutOff: new Set(),
        oldDeletedBeforeCreate: new Set(),
        sentCustomRequests: new Map(),
        updateAttemptFields: () => ({}),
      },
      unsettledMarks: new Map(),
      unsettledItemMarks: new Map(),
    },
    stackName: 'Stack',
    currentState: { resources: {} },
    newResources: {},
    completedOperations: [{ logicalId: 'A', changeType: 'CREATE', resourceType: 'T' }],
    failedOperations: [],
    reportedCreatesToSettle: [],
    inFlightCreatedSinks: new Map(),
    template: { Resources: {} },
  } as unknown as DeployRun;
}

beforeEach(() => {
  identity.read.mockReset();
  identity.read.mockResolvedValue('identity-token');
  writes.fn.mockReset();
  writes.fn.mockResolvedValue(true);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('forceQuitFlusher', () => {
  it('waits for the queued state saves at most FORCE_QUIT_STATE_WAIT_MS, then writes', async () => {
    vi.useFakeTimers();
    const run = fakeRun();
    const flush = forceQuitFlusher(
      run,
      { executors: () => [], saveChain: () => new Promise<void>(() => undefined), saveRecords: () => Promise.resolve(false) },
      false
    );
    const done = flush();
    // Stops new dispatch at once.
    expect(run.engine.interrupted).toBe(true);
    await vi.advanceTimersByTimeAsync(FORCE_QUIT_STATE_WAIT_MS - 1);
    expect(writes.fn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(done).resolves.toBe('Stack');
    expect(writes.fn).toHaveBeenCalledOnce();
    expect(writes.fn.mock.calls[0]![4]).toBe('interrupted');
  });

  it('writes as soon as the queued saves settle', async () => {
    let saved!: () => void;
    const flush = forceQuitFlusher(
      fakeRun(),
      { executors: () => [], saveChain: () => new Promise<void>((r) => (saved = r)), saveRecords: () => Promise.resolve(false) },
      true
    );
    const done = flush();
    await new Promise((r) => setTimeout(r, 5));
    expect(writes.fn).not.toHaveBeenCalled();
    saved();
    await done;
    expect(writes.fn).toHaveBeenCalledOnce();
    // `initialDeploy` is passed through.
    expect(writes.fn.mock.calls[0]![5]).toBe(true);
  });

  it('a nested child writes its segment but names no stack for the rollback line', async () => {
    const flush = forceQuitFlusher(
      fakeRun({ parentStackName: 'Parent', logicalId: 'Child' }),
      { executors: () => [], saveChain: () => Promise.resolve(), saveRecords: () => Promise.resolve(false) },
      false
    );
    await expect(flush()).resolves.toBeUndefined();
    expect(writes.fn).toHaveBeenCalledOnce();
  });

  it('names no stack when the write failed', async () => {
    writes.fn.mockResolvedValue(false);
    const flush = forceQuitFlusher(
      fakeRun(),
      { executors: () => [], saveChain: () => Promise.resolve(), saveRecords: () => Promise.resolve(false) },
      false
    );
    await expect(flush()).resolves.toBeUndefined();
  });

  it('never reads a reported resource identity, even after a sibling failure (the read outlasts the exit budget)', async () => {
    const run = fakeRun();
    (run.engine as unknown as { interruptCause: string }).interruptCause = 'sibling-failure';
    const sink = new CreatedResourceSink('Made', 'AWS::SQS::Queue');
    sink.record({ physicalId: 'phys-made' });
    run.inFlightCreatedSinks.set('Made', sink);
    const executor = new DagExecutor<ResourceChange>();
    executor.add({
      id: 'Made',
      dependencies: new Set(),
      state: 'running',
      data: { logicalId: 'Made', changeType: 'CREATE', resourceType: 'AWS::SQS::Queue' } as never,
    });
    const flush = forceQuitFlusher(
      run,
      { executors: () => [executor], saveChain: () => Promise.resolve(), saveRecords: () => Promise.resolve(false) },
      false
    );
    await flush();
    expect(identity.read).not.toHaveBeenCalled();
    const failed = writes.fn.mock.calls[0]![3] as Array<{ logicalId: string; physicalId?: string }>;
    // The resource is still journaled by its id.
    expect(failed).toEqual([expect.objectContaining({ logicalId: 'Made', physicalId: 'phys-made' })]);
  });

  it('journals an accepted Cloud Control update that failed while the state was being saved', async () => {
    const run = fakeRun();
    const id = 'Table';
    (run.currentState as { resources: Record<string, unknown> }).resources = {
      [id]: { physicalId: 'p', resourceType: 'AWS::Cassandra::Table', properties: {} },
    };
    run.engine.replacementRun.sentIfCutOff.add(id);
    const node = {
      id,
      dependencies: new Set<string>(),
      state: 'running',
      data: { logicalId: id, changeType: 'UPDATE', resourceType: 'AWS::Cassandra::Table' },
    };
    const executor = new DagExecutor<ResourceChange>();
    executor.add(node as never);
    const saveChain = () => {
      node.state = 'failed';
      run.failedOperations.push({
        logicalId: id,
        changeType: 'UPDATE',
        resourceType: 'AWS::Cassandra::Table',
      });
      return Promise.resolve();
    };
    await forceQuitFlusher(
      run,
      { executors: () => [executor], saveChain, saveRecords: () => Promise.resolve(false) },
      false
    )();
    expect(writes.fn.mock.calls[0]![3]).toEqual([
      expect.objectContaining({ logicalId: id, acceptedWrite: true }),
    ]);
  });

  it.each([
    ['a new resource', 'p-new', 1],
    ['the same resource', 'p', 0],
  ])(
    'saves the record of an update that timed out and then returned %s (#9944)',
    async (_what, physicalId, saves) => {
      const run = fakeRun();
      const old = { physicalId: 'p', resourceType: 'Custom::Thing', properties: {} };
      run.failedOperations.push({
        logicalId: 'R',
        changeType: 'UPDATE',
        resourceType: 'Custom::Thing',
        physicalId: 'p',
        previousState: old as never,
      });
      run.newResources['R'] = { ...old, physicalId } as never;
      run.engine.replacementRun.recordedAfterDeadline.add('R');
      const saveRecords = vi.fn(() => Promise.resolve(true));
      await forceQuitFlusher(
        run,
        { executors: () => [], saveChain: () => Promise.resolve(), saveRecords },
        false
      )();
      expect(saveRecords).toHaveBeenCalledTimes(saves);
      expect(writes.fn.mock.calls[0]![3]).toEqual([
        expect.objectContaining({ logicalId: 'R', acceptedWrite: true }),
      ]);
    }
  );

  it.each(['in flight', 'failed before'])(
    'journals what an update %s marked, item by item, for the next deploy to converge (#9944)',
    async (when) => {
      const run = fakeRun();
      const properties = { Indexes: [], Timeout: 3 };
      const record = { physicalId: 'p', resourceType: 'T', properties } as never;
      const attempted = { Indexes: [{ IndexName: 'A' }, { IndexName: 'B' }], Limit: 5 };
      run.currentState.resources['R'] = record;
      run.newResources['R'] = record;
      run.engine.attemptedResolvedProps.set('R', attempted);
      run.engine.unsettledMarks.set('R', new Set(['Indexes']));
      (run.engine as unknown as { unsettledItemMarks: Map<string, unknown> }).unsettledItemMarks =
        new Map([['R', new Map([['Indexes', new Set(['A'])]])]]);
      const executor = new DagExecutor<ResourceChange>();
      const op = { logicalId: 'R', changeType: 'UPDATE', resourceType: 'T' } as const;
      if (when === 'in flight') {
        executor.add({ id: 'R', dependencies: new Set(), state: 'running', data: op as never });
      } else {
        run.failedOperations.push({
          ...op,
          physicalId: 'p',
          previousState: record,
          attemptedProperties: attempted,
        });
      }
      await forceQuitFlusher(
        run,
        {
          executors: () => [executor],
          saveChain: () => Promise.resolve(),
          saveRecords: () => Promise.resolve(false),
        },
        false
      )();
      const failedOperations = writes.fn.mock.calls[0]![3] as FailedOperation[];
      expect(failedOperations[0]).not.toHaveProperty('acceptedWrite');
      // Marks there would read as an earlier deploy's.
      expect(failedOperations[0]!.previousState).toEqual(record);
      const segments = [{ failedOperations, operations: [] } as never];
      const state = { resources: { R: record as ResourceState } };
      // What `cdkd diff` shows, and never the keys that were not sent.
      expect([...updatesToResend(state, segments).get('R')!.keys]).toEqual(['Indexes']);
      adoptJournaledMarks(state, segments);
      expect(state.resources.R).toEqual({
        physicalId: 'p',
        resourceType: 'T',
        properties,
        unsettledProperties: ['Indexes'],
        // B was never sent: it may be someone else's.
        unsettledItems: { Indexes: ['A'] },
      });
      expect(updatesToResend(state, segments).size).toBe(0);
      expect(sentByFailedUpdates(state, segments).get('R')).toEqual([attempted]);
    }
  );

  it('adopts no mark that an earlier deploy left on the record before an ordinary failure', () => {
    const record = { physicalId: 'p', resourceType: 'T', properties: {} } as ResourceState;
    const previousState = { ...record, unsettledProperties: ['Tags'], unsettledItems: { Tags: ['t'] } };
    const failed = { logicalId: 'R', changeType: 'UPDATE', resourceType: 'T', previousState };
    const segments = [
      { failedOperations: [{ ...failed, ownUpdateMarked: true }], operations: [] } as never,
    ];
    // `cdkd drift --revert` has cleared them since.
    const state = { resources: { R: record } };
    adoptJournaledMarks(state, segments);
    expect(state.resources.R).toEqual(record);
    expect(updatesToResend(state, segments).size).toBe(0);
  });

  it.each([
    [[], undefined],
    [['Q'], { 'Policies.heldBefore': ['Q'] }],
  ])('a read before the write that found %j replaces older evidence', (found, expected) => {
    const path = 'Policies.heldBefore';
    const record = {
      physicalId: 'p',
      resourceType: 'T',
      properties: {},
      unsettledProperties: ['Policies'],
      unsettledItems: { [path]: ['P'] },
    } as unknown as ResourceState;
    const engine = {
      unsettledMarks: new Map([['R', new Set(['Policies'])]]),
      unsettledItemMarks: new Map([['R', new Map([[path, new Set(found as string[])]])]]),
    };
    const op = { logicalId: 'R', changeType: 'UPDATE', resourceType: 'T', previousState: record };
    const cutOffMarks = cutOffMarksOf(engine, 'R', record);
    const segments = [{ failedOperations: [{ ...op, cutOffMarks }], operations: [] } as never];
    const state = { resources: { R: record } };
    adoptJournaledMarks(state, segments);
    expect(state.resources.R.unsettledItems).toEqual(expected);
  });

  it.each([
    ['failed on its own and saved them', { ownUpdateMarked: true }, false],
    ['was refused before it sent anything', {}, true],
  ])('a later update that %s: the cut-off marks are adopted again: %s', (_name, later, adopted) => {
    const record = { physicalId: 'p', resourceType: 'T', properties: {} } as ResourceState;
    const op = { logicalId: 'R', changeType: 'UPDATE', resourceType: 'T', previousState: record };
    const cutOffMarks = { unsettledProperties: ['Tags'] };
    const segments = [
      { failedOperations: [{ ...op, ownUpdateMarked: true, cutOffMarks }], operations: [] },
      { failedOperations: [{ ...op, ...later }], operations: [] },
    ] as never;
    const state = { resources: { R: record } };
    adoptJournaledMarks(state, segments);
    expect('unsettledProperties' in state.resources.R).toBe(adopted);
  });

  // go-to-k/cdkd#8662: an in-flight update that already marked keys reached
  // AWS, so a later --revert-failed reads it as that update's own removal.
  it('journals ownUpdateMarked on an in-flight UPDATE with run marks only', async () => {
    const run = fakeRun();
    const record = { physicalId: 'p', resourceType: 'AWS::ApiGateway::Method', properties: {} };
    (run.currentState as { resources: Record<string, unknown> }).resources = {
      Marked: record,
      Unmarked: { ...record, physicalId: 'q' },
    };
    run.engine.unsettledMarks.set('Marked', new Set(['AuthorizerId']));
    const executor = new DagExecutor<ResourceChange>();
    for (const id of ['Marked', 'Unmarked']) {
      executor.add({
        id,
        dependencies: new Set(),
        state: 'running',
        data: { logicalId: id, changeType: 'UPDATE', resourceType: 'AWS::ApiGateway::Method' } as never,
      });
    }
    const flush = forceQuitFlusher(
      run,
      { executors: () => [executor], saveChain: () => Promise.resolve(), saveRecords: () => Promise.resolve(false) },
      false
    );
    await flush();
    const failed = writes.fn.mock.calls[0]![3] as Array<{ logicalId: string; ownUpdateMarked?: true }>;
    expect(failed.map((op) => [op.logicalId, op.ownUpdateMarked])).toEqual([
      ['Marked', true],
      ['Unmarked', undefined],
    ]);
  });
});

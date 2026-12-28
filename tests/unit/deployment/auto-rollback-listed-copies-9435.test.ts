/**
 * go-to-k/cdkd#9435: the automatic rollback's failed-op re-create (a failed
 * delete-first replacement re-creating its old copy) hands the run's listed
 * copies to the evidence guard, so a name-idempotent create that answers a
 * listed copy's id notes no in-run ownership. Driven through the engine's own
 * `performRollback`.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

// Pass-through spies: the real replay runs, and what it was handed is readable afterwards.
vi.mock('../../../src/deployment/rollback-executor.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/deployment/rollback-executor.js')>();
  return { ...actual, replayFailedOperations: vi.fn(actual.replayFailedOperations) };
});
vi.mock('../../../src/deployment/rollback-executor/revision-readers.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../../../src/deployment/rollback-executor/revision-readers.js')
    >();
  return { ...actual, noteRecreatedCopy: vi.fn(actual.noteRecreatedCopy) };
});

import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { performRollback } from '../../../src/deployment/deploy-engine/rollback.js';
import {
  replayFailedOperations,
  type CompletedOperation,
  type FailedOperation,
} from '../../../src/deployment/rollback-executor.js';
import {
  noteRecreatedCopy,
  ownedMovesOf,
  takeLeftCopies,
  type RevisionMoves,
} from '../../../src/deployment/rollback-executor/revision-readers.js';
import { markNonRetryable } from '../../../src/deployment/retryable-errors.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const TOPIC = 'AWS::SNS::Topic';
const OLD = 'arn:aws:sns:us-east-1:123456789012:t-old-0001';
const LISTED = 'arn:aws:sns:us-east-1:123456789012:t-listed-0002';

const record = (physicalId: string): ResourceState => ({
  physicalId,
  resourceType: TOPIC,
  properties: { DisplayName: 'v1' },
  attributes: {},
  dependencies: [],
  provisionedBy: 'sdk',
});

describe("the automatic rollback's failed-op re-create reads the run's listed copies (#9435)", () => {
  let provider: ResourceProvider;

  beforeEach(() => {
    vi.mocked(replayFailedOperations).mockClear();
    vi.mocked(noteRecreatedCopy).mockClear();
    provider = {
      create: vi.fn().mockResolvedValue({ physicalId: LISTED, attributes: {} }),
      update: vi.fn(),
      delete: vi.fn().mockResolvedValue(undefined),
      getAttribute: vi.fn(),
    } as unknown as ResourceProvider;
  });

  function engine(): InstanceType<typeof DeployEngine> {
    const registry = {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    };
    return new DeployEngine(
      { getState: vi.fn(), saveState: vi.fn() } as unknown as never,
      { acquireLockWithRetry: vi.fn(), releaseLock: vi.fn() } as unknown as never,
      { buildGraph: vi.fn(), getExecutionLevels: vi.fn(), getDirectDependencies: vi.fn() } as never,
      { calculateDiff: vi.fn(), hasChanges: vi.fn(), filterByType: vi.fn() } as never,
      registry as unknown as never,
      {},
      'us-east-1'
    );
  }

  it('a re-create answering a copy the pre-deploy state lists notes no evidence', async () => {
    const failed = {
      logicalId: 'T',
      changeType: 'UPDATE',
      resourceType: TOPIC,
      provisionedBy: 'sdk',
      physicalId: OLD,
      previousState: record(OLD),
      oldDeletedBeforeCreate: true,
      attemptedProperties: { DisplayName: 'v2' },
    } as FailedOperation;
    const previousState: StackState = {
      version: 8,
      stackName: 'MyStack',
      region: 'us-east-1',
      resources: { T: record(OLD) },
      outputs: {},
      lastModified: 1,
      supersededResources: [{ logicalId: 'H', state: record(LISTED) }],
    } as unknown as StackState;
    await performRollback(engine().rollbackDeps(), [], { T: record(OLD) }, 'MyStack', previousState, [
      failed,
    ]);
    const calls = vi.mocked(replayFailedOperations).mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      const listed = call[4]?.listedCopies?.() ?? [];
      expect(listed.map((entry) => entry.state.physicalId)).toContain(LISTED);
    }
    expect(provider.create).toHaveBeenCalled();
    const notes = vi.mocked(noteRecreatedCopy).mock.calls;
    expect(notes.length).toBeGreaterThan(0);
    for (const [moves, , , listedIds] of notes) {
      expect([...listedIds]).toContain(LISTED);
      expect(ownedMovesOf(moves as RevisionMoves).size).toBe(0);
    }
  });

  it("a re-create answering a copy this rollback itself listed notes no evidence", async () => {
    const P_OLD = 'arn:aws:sns:us-east-1:123456789012:p-old-0003';
    const P_NEW = 'arn:aws:sns:us-east-1:123456789012:p-new-0004';
    const P_RE = 'arn:aws:sns:us-east-1:123456789012:p-re-0005';
    // P's create-first reversal re-creates its old copy, then fails to delete its new one, which it
    // lists in its own supersededResources; T's re-create, waiting on P, then answers P's listed id.
    vi.mocked(provider.create)
      .mockReset()
      .mockResolvedValueOnce({ physicalId: P_RE, attributes: {} })
      .mockResolvedValueOnce({ physicalId: P_NEW, attributes: {} });
    vi.mocked(provider.delete).mockImplementation(async (_l: string, id: string) => {
      if (id === P_NEW) throw new Error('DependencyViolation: in use');
      return undefined;
    });
    const p = {
      logicalId: 'P',
      changeType: 'UPDATE',
      resourceType: TOPIC,
      provisionedBy: 'sdk',
      physicalId: P_NEW,
      properties: { DisplayName: 'p2' },
      previousState: { ...record(P_OLD), properties: { DisplayName: 'p1' } },
      wasReplaced: true,
      oldDeletedBeforeCreate: false,
      oldResourceRetained: false,
    } as CompletedOperation;
    const failed = {
      logicalId: 'T',
      changeType: 'UPDATE',
      resourceType: TOPIC,
      provisionedBy: 'sdk',
      physicalId: OLD,
      previousState: { ...record(OLD), dependencies: ['P'] },
      oldDeletedBeforeCreate: true,
      attemptedProperties: { DisplayName: 'v2' },
    } as FailedOperation;
    const previousState = {
      version: 8,
      stackName: 'MyStack',
      region: 'us-east-1',
      resources: { T: record(OLD), P: record(P_OLD) },
      outputs: {},
      lastModified: 1,
    } as unknown as StackState;
    const stateResources: Record<string, ResourceState> = {
      T: record(OLD),
      P: { ...record(P_NEW), properties: { DisplayName: 'p2' } },
    };
    await performRollback(engine().rollbackDeps(), [p], stateResources, 'MyStack', previousState, [
      failed,
    ]);
    const tNotes = vi
      .mocked(noteRecreatedCopy)
      .mock.calls.filter(([, , recreated]) => recreated.logicalId === 'T');
    expect(tNotes.length).toBe(1);
    const [moves, , recreated, listedIds] = tNotes[0]!;
    expect(recreated.createdId).toBe(P_NEW);
    expect([...listedIds]).toContain(P_NEW);
    expect(ownedMovesOf(moves as RevisionMoves).get('T')).toBeUndefined();
  });

  // go-to-k/cdkd#9446: what the replay left rides the moves map even when it moved nothing.
  it('hands on the copies its replay left, with no move to carry', async () => {
    vi.mocked(provider.delete).mockRejectedValue(markNonRetryable(new Error('test: in use')));
    const created = {
      logicalId: 'T',
      changeType: 'CREATE',
      resourceType: TOPIC,
      provisionedBy: 'sdk',
      physicalId: OLD,
      properties: { DisplayName: 'v1' },
    } as CompletedOperation;
    const previousState = {
      version: 8,
      stackName: 'MyStack',
      region: 'us-east-1',
      resources: {},
      outputs: {},
      lastModified: 1,
    } as unknown as StackState;
    const result = await performRollback(engine().rollbackDeps(), [created], { T: record(OLD) }, 'MyStack', previousState, []);
    expect(result.revisionMoves?.size ?? 0).toBe(0);
    expect(takeLeftCopies(result.revisionMoves ?? new Map(), {}, {})).toEqual({ T: [OLD] });
  });
});

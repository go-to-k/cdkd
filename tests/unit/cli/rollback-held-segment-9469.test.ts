/**
 * A top-level `cdkd rollback` over a segment a newer record reads: the held op stays as the newer
 * deploy left it, the rest runs, and the run records and reports only the part that ran.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { StackState } from '../../../src/types/state.js';
import type { RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import { readAtKeyRegion } from '../_state-read-double.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';

const logger = vi.hoisted(() => {
  const l: Record<string, unknown> = {};
  Object.assign(l, {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => l,
  });
  return l;
});
vi.mock('../../../src/utils/logger.js', () => ({ getLogger: () => logger }));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));

const provider = vi.hoisted(() => ({
  create: vi.fn(),
  update: vi.fn(),
  delete: vi.fn(),
  readCurrentState: vi.fn(),
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));
const finalize = vi.hoisted(() => vi.fn(async (_outcome: string) => undefined));
vi.mock('../../../src/cli/commands/deployment-events-run.js', () => ({
  startRunRecorder: () => ({ record: vi.fn(), finalize }),
}));
vi.mock('../../../src/utils/aws-clients.js', () => {
  const clients = (region: string): Record<string, unknown> => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    credentialConfig: {},
    withRegion: (target: string) => clients(target),
    destroy: vi.fn(),
  });
  return {
    AwsClients: vi.fn(() => clients('us-east-1')),
    setAwsClients: vi.fn(),
    runWithStackAwsClients: (_c: unknown, fn: () => unknown) => fn(),
    getAwsClients: vi.fn(() => clients('us-east-1')),
  };
});
vi.mock('../../../src/provisioning/nested-stack-context.js', () => ({
  withNestedStackContext: (_ctx: unknown, fn: () => unknown) => fn(),
}));

/** Narrows the preflight's held set, as a preflight that misses a run-time edge would. */
const narrowHolds = vi.hoisted(() => ({ drop: [] as string[] }));
vi.mock('../../../src/deployment/rollback-executor/segment-holds.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/rollback-executor/segment-holds.js')>();
  return {
    ...actual,
    segmentHolds: (...args: Parameters<typeof actual.segmentHolds>) => {
      const holds = actual.segmentHolds(...args);
      return { ...holds, held: new Set([...holds.held].filter((id) => !narrowHolds.drop.includes(id))) };
    },
  };
});

const setupMock = vi.fn();
vi.mock('../../../src/cli/commands/state.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/cli/commands/state.js')>(
    '../../../src/cli/commands/state.js'
  );
  return { ...actual, setupStateBackend: (...args: unknown[]) => setupMock(...args) };
});

import { rollbackCommand } from '../../../src/cli/commands/rollback.js';

const REGION = 'us-east-1';
const STACK = 'S';
const TYPE = 'AWS::SNS::Topic';
const rec = (physicalId: string, dependencies: string[] = []) => ({
  physicalId,
  resourceType: TYPE,
  properties: { DisplayName: physicalId },
  attributes: {},
  dependencies,
  provisionedBy: 'sdk' as const,
});

/** A replaced A whose old copy UpdateReplacePolicy: Retain kept, and a created B. T reads A. */
const segment: RollbackJournalSegment = {
  timestamp: 1,
  reason: 'no-rollback-failure',
  initialDeploy: false,
  operations: [
    {
      logicalId: 'A',
      changeType: 'UPDATE',
      resourceType: TYPE,
      provisionedBy: 'sdk',
      physicalId: 'a-new',
      previousState: { ...rec('a-old'), updateReplacePolicy: 'Retain' },
      oldResourceRetained: true,
    },
    { logicalId: 'B', changeType: 'CREATE', resourceType: TYPE, provisionedBy: 'sdk', physicalId: 'b-new' },
  ],
  supersededLogicalIds: ['T'],
};

let live: Set<string>;

function install(
  seg: RollbackJournalSegment = segment,
  resources: Record<string, unknown> = { A: rec('a-new'), B: rec('b-new'), T: rec('t-new', ['A']) }
) {
  const record = {
    version: 15,
    stackName: STACK,
    region: REGION,
    resources,
    outputs: {},
    lastModified: 1,
  } as unknown as StackState;
  const backend = {
    getRegistryMarker: vi.fn().mockResolvedValue(null),
    claimRegistryMarker: vi.fn().mockResolvedValue('claimed'),
    lockUnderPrefix: vi.fn().mockResolvedValue(false),
    listTopLevelPrefixes: vi.fn().mockResolvedValue([]),
    recordUnderPrefix: vi.fn().mockResolvedValue('absent'),
    listStacks: vi.fn().mockResolvedValue([{ stackName: STACK, region: REGION }]),
    listRawKeys: vi.fn().mockResolvedValue([]),
    getState: vi.fn().mockResolvedValue(readAtKeyRegion(record, REGION)),
    addRollbackJournalEvidence: vi.fn(async () => undefined),
    loadRollbackJournal: vi.fn(async (name: string) =>
      name === STACK ? { journalVersion: 1, stackName: STACK, region: REGION, segments: [seg] } : null
    ),
    dropRollbackJournalSegments: vi.fn().mockResolvedValue(1),
    saveState: vi.fn(async (..._args: unknown[]) => 'etag-2'),
    popRollbackJournalSegment: vi.fn().mockResolvedValue(0),
    setRollbackJournalFailedOperations: vi.fn().mockResolvedValue(undefined),
    deleteState: vi.fn().mockResolvedValue(undefined),
    deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
    loadRetainedRecord: vi.fn(async () => null),
    saveRetainedResources: vi.fn(async () => undefined),
  };
  setupMock.mockResolvedValue({
    stateBackend: { ...backend, prefix: 'cdkd' },
    lockManager: {
      acquireLockWithRetry: vi.fn().mockResolvedValue(undefined),
      releaseLock: vi.fn().mockResolvedValue(undefined),
      getLockInfo: vi.fn().mockResolvedValue(null),
    },
    awsClients: {},
    region: REGION,
    bucket: 'b',
    prefix: 'cdkd',
    exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
    dispose: vi.fn(),
  });
  return backend;
}

const runError = async (extra: Record<string, unknown> = {}): Promise<Error | undefined> =>
  rollbackCommand(STACK, { yes: true, stateBucket: 'b', region: REGION, ...extra } as unknown as Parameters<
    typeof rollbackCommand
  >[1]).then(
    () => undefined,
    (error: unknown) => error as Error
  );
const lines = (level: 'info' | 'warn' | 'error'): string[] =>
  (logger[level] as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
const sentTo = (id: string): boolean =>
  [...provider.create.mock.calls, ...provider.delete.mock.calls, ...provider.update.mock.calls].some(
    (c) => c[0] === id
  );

describe('cdkd rollback: a held segment runs only its unheld part (#9469)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    narrowHolds.drop = [];
    live = new Set(['a-new', 'a-old', 'b-new', 't-new']);
    provider.delete.mockImplementation(async (_l: string, physicalId: string) => {
      live.delete(physicalId);
    });
    provider.readCurrentState.mockImplementation(async (physicalId: string) =>
      live.has(physicalId) ? { DisplayName: physicalId } : undefined
    );
  });

  it("reverts B, leaves A, and lists no held op's kept copy in retained.json", async () => {
    const backend = install();
    const error = await runError();
    expect(error?.name).toBe('PartialFailureError');
    expect(error?.message).toContain('Rollback held 1 operation(s)');
    expect(provider.delete.mock.calls.map((c) => String(c[1]))).toEqual(['b-new']);
    expect(sentTo('A')).toBe(false);
    // A stays on its new copy: its kept old copy is still the journal's, not retained.json's.
    expect(backend.saveRetainedResources).not.toHaveBeenCalled();
    expect(lines('warn').some((line) => line.includes('delete it by hand'))).toBe(false);
    expect(backend.popRollbackJournalSegment).not.toHaveBeenCalled();
    expect(backend.deleteRollbackJournal).not.toHaveBeenCalled();
  });

  it('counts only the unheld ops it rolls back, and records the run as FAILED', async () => {
    install();
    await runError();
    expect(lines('info')).toContain('Rolling back 1 completed operation(s)...');
    expect(lines('info')).not.toContain('Rolling back 2 completed operation(s)...');
    expect(finalize.mock.calls).toEqual([['FAILED']]);
  });

  it('carries the ids the run closes past the preflight into the warning, the stop and retained.json', async () => {
    // A, which stays on its new copy, reads W: the run holds W too, past a preflight that did not.
    const w = {
      logicalId: 'W',
      changeType: 'UPDATE',
      resourceType: TYPE,
      provisionedBy: 'sdk',
      physicalId: 'w-new',
      previousState: { ...rec('w-old'), updateReplacePolicy: 'Retain' },
      oldResourceRetained: true,
    } as const;
    live.add('w-new');
    live.add('w-old');
    narrowHolds.drop = ['W'];
    const backend = install({ ...segment, operations: [...segment.operations, w] }, {
      A: rec('a-new', ['W']),
      B: rec('b-new'),
      W: rec('w-new'),
      T: rec('t-new', ['A']),
    });
    const error = await runError();
    expect(lines('warn')).toContainEqual(expect.stringMatching(/^ {2}HELD A: /));
    // Soft: each gate that reads the closed set fails on its own.
    expect.soft(lines('warn')).toContain("  Also HELD W: the rollback's order puts them after an operation it holds");
    expect(sentTo('W')).toBe(false);
    expect(live.has('w-new')).toBe(true);
    expect(provider.delete.mock.calls.map((c) => String(c[1]))).toEqual(['b-new']);
    expect.soft(backend.saveRetainedResources).not.toHaveBeenCalled();
    expect.soft(lines('info')).toContain('Rolling back 1 completed operation(s)...');
    expect.soft(error?.message).toContain('Rollback held 2 operation(s)');
  });

  it("--revert-failed: the failed schema's revert is held with the resolver naming its API", async () => {
    const SCHEMA = 'AWS::AppSync::GraphQLSchema';
    const RESOLVER = 'AWS::AppSync::Resolver';
    const schema = (definition: string) => ({
      ...rec('api1'),
      resourceType: SCHEMA,
      properties: { ApiId: 'api1', Definition: definition },
    });
    const resolver = (code: string) => ({
      ...rec('api1|Query|old'),
      resourceType: RESOLVER,
      properties: { ApiId: 'api1', TypeName: 'Query', FieldName: 'old', Code: code },
    });
    // AWS deleted the resolver with its field; T, a newer record, reads it, so its op is held.
    provider.readCurrentState.mockImplementation(async (physicalId: string, _id: string, type: string) =>
      type === RESOLVER && physicalId === 'api1|Query|old' ? RESOURCE_NOT_FOUND : {}
    );
    provider.update.mockImplementation(async (_id: string, physicalId: string) => ({ physicalId, wasReplaced: false }));
    provider.create.mockImplementation(async () => ({ physicalId: 'api1|Query|old', attributes: {} }));
    install(
      {
        timestamp: 1,
        reason: 'no-rollback-failure',
        initialDeploy: false,
        operations: [
          {
            logicalId: 'Old',
            changeType: 'UPDATE',
            resourceType: RESOLVER,
            provisionedBy: 'sdk',
            physicalId: 'api1|Query|old',
            previousState: resolver('before'),
          },
        ],
        failedOperations: [
          {
            logicalId: 'Schema',
            changeType: 'UPDATE',
            resourceType: SCHEMA,
            provisionedBy: 'sdk',
            physicalId: 'api1',
            previousState: schema('v1'),
            attemptedProperties: { ApiId: 'api1', Definition: 'v2' },
          },
        ],
        supersededLogicalIds: ['T'],
      } as RollbackJournalSegment,
      { Schema: schema('v2'), Old: resolver('after'), T: rec('t-new', ['Old']) }
    );
    await runError({ revertFailed: true });
    // The resolver's record names the schema's id (its API) by a literal: the revert that would drop
    // its field waits with it, so neither is sent and no resolver is re-created.
    expect(lines('warn')).toContainEqual(expect.stringMatching(/^ {2}HELD Old, Schema: /));
    expect(provider.update.mock.calls.map((c) => c[0])).toEqual([]);
    expect(provider.create).not.toHaveBeenCalled();
    expect(sentTo('Old')).toBe(false);
  });
});

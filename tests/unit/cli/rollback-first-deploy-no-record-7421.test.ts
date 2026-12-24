/**
 * go-to-k/cdkd#7421: a stack's first deploy force-quit before its first state
 * save landed (every resource of its first level still in flight, or the save
 * failed) leaves a rollback journal and no `state.json`. The deploy prints
 * `cdkd rollback` as the way back, so the rollback replays over the empty
 * record that deploy started from; a journal holding any later deploy's
 * segment still refuses as corrupted.
 */
import { describe, it, expect, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const l = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => l,
  };
  return { getLogger: () => l };
});

vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));

const reader = vi.hoisted(() => ({
  resumeAbandonedRequest: vi.fn(),
  buildResumeCommand: vi.fn(async () => 'aws cloudcontrol get-resource-request-status'),
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProviderFor: () => ({ provider: { delete: vi.fn() } }),
    getCloudControlProvider: () => reader,
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));

vi.mock('../../../src/cli/commands/deployment-events-run.js', () => ({
  startRunRecorder: () => ({ record: vi.fn(), finalize: vi.fn().mockResolvedValue(undefined) }),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({ destroy: vi.fn() })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_c: unknown, fn: () => unknown) => fn(),
  getAwsClients: vi.fn(() => ({})),
}));

const setupMock = vi.fn();
vi.mock('../../../src/cli/commands/state.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/cli/commands/state.js')>(
    '../../../src/cli/commands/state.js'
  );
  return { ...actual, setupStateBackend: (...args: unknown[]) => setupMock(...args) };
});

import { rollbackCommand } from '../../../src/cli/commands/rollback.js';
import { recordForReplay } from '../../../src/cli/commands/rollback/first-deploy-record.js';

const REGION = 'us-east-1';
const STACK = 'S';
const STACK_INSTANCE_ID = '3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f';

/**
 * A force-quit's segment. `inFlight` adds a CREATE caught in flight whose
 * provider reported nothing, so its outcome is unknown.
 */
const segment = (initialDeploy: boolean, timestamp = 1, inFlight = false) => ({
  timestamp,
  reason: 'interrupted',
  initialDeploy,
  operations: [],
  failedOperations: inFlight
    ? [{ logicalId: 'Queue', changeType: 'CREATE', resourceType: 'AWS::SQS::Queue', provisionedBy: 'sdk' }]
    : [],
});
let segments: ReturnType<typeof segment>[] = [];
const journal = () => ({ journalVersion: 1, stackName: STACK, region: REGION, segments });

function install(order: string[]) {
  const stateBackend = {
    listTopLevelPrefixes: vi.fn().mockResolvedValue([]),
    getRegistryMarker: vi.fn().mockResolvedValue(null),
    claimRegistryMarker: vi.fn().mockResolvedValue('claimed'),
    listStacks: vi.fn().mockResolvedValue([{ stackName: STACK, region: REGION }]),
    listRawKeys: vi.fn().mockResolvedValue([]),
    getState: vi.fn().mockResolvedValue({ state: { resources: {}, outputs: {} }, etag: 'e' }),
    loadRollbackJournal: vi.fn(async () => {
      order.push('load');
      return journal();
    }),
    rewriteRollbackJournalFailedOperations: vi.fn(async (..._args: unknown[]) => {
      order.push('rewrite');
      return 1;
    }),
    purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
    rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
    warmConnections: vi.fn().mockResolvedValue(undefined),
    saveState: vi.fn().mockResolvedValue('etag-1'),
    popRollbackJournalSegment: vi.fn().mockResolvedValue(0),
    setRollbackJournalFailedOperations: vi.fn().mockResolvedValue(undefined),
    deleteState: vi.fn().mockResolvedValue(undefined),
    // go-to-k/cdkd#7704: no ledger, so nothing holds the emptied record.
    loadCreateTokenLedger: vi.fn(async () => null),
    deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
    readStackInstanceSibling: vi.fn().mockResolvedValue(undefined),
  };
  setupMock.mockResolvedValue({
    stateBackend,
    lockManager: {
      acquireLockWithRetry: vi.fn(async () => {
        order.push('lock');
      }),
      releaseLock: vi.fn(async () => {
        order.push('release');
      }),
    },
    awsClients: {},
    region: REGION,
    bucket: 'b',
    prefix: 'cdkd',
    exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
    dispose: vi.fn(),
  });
  return stateBackend;
}

const opts = { statePrefix: 'cdkd', verbose: false, force: true };

describe('cdkd rollback over a first deploy that saved no state (go-to-k/cdkd#7421)', () => {
  it('replays the first deploy\'s journal over an empty record instead of refusing it as corrupted', async () => {
    segments = [segment(true)];
    const backend = install([]);
    backend.getState.mockResolvedValue(null);
    backend.readStackInstanceSibling.mockResolvedValue(STACK_INSTANCE_ID);

    await expect(rollbackCommand(STACK, { ...opts })).resolves.not.toThrow();

    // The segment is settled and, the first deploy fully unwound, no record is left.
    expect(backend.popRollbackJournalSegment.mock.calls.length +
      backend.deleteRollbackJournal.mock.calls.length).toBeGreaterThan(0);
    expect(backend.deleteState).toHaveBeenCalledWith(STACK, REGION);
  });

  it("the empty record carries the deploy's write-ahead stack instance id and no ETag", async () => {
    const backend = { readStackInstanceSibling: vi.fn().mockResolvedValue(STACK_INSTANCE_ID) };
    const record = await recordForReplay(backend, null, { segments: [segment(true)] as never }, STACK, REGION, 'cdkd');
    // The lifetime a re-create's name and a later deploy derive in.
    expect(record.state).toMatchObject({
      stackName: STACK,
      region: REGION,
      resources: {},
      outputs: {},
      stackInstanceId: STACK_INSTANCE_ID,
    });
    // Its first save creates `state.json` rather than matching an ETag nothing holds.
    expect(record.etag).toBeUndefined();
  });

  it('refuses, touching nothing, while a CREATE caught in flight has an unknown outcome', async () => {
    segments = [segment(true, 1, true)];
    const backend = install([]);
    backend.getState.mockResolvedValue(null);
    backend.readStackInstanceSibling.mockResolvedValue(STACK_INSTANCE_ID);
    await expect(rollbackCommand(STACK, { ...opts })).rejects.toThrow(
      /stopped before it recorded any resource.*outcome is unknown \(Queue\).*cdkd deploy.* again/s
    );
    // The journal, the create-token ledger and the write-ahead id (both
    // deleted with the record) stay: they are the only trace of what it made.
    expect(backend.popRollbackJournalSegment).not.toHaveBeenCalled();
    expect(backend.deleteRollbackJournal).not.toHaveBeenCalled();
    expect(backend.deleteState).not.toHaveBeenCalled();
    expect(backend.saveState).not.toHaveBeenCalled();
  });

  it('still refuses as corrupted when a segment is not the first deploy\'s', async () => {
    segments = [segment(true, 1, true), segment(false, 2)];
    const backend = install([]);
    backend.getState.mockResolvedValue(null);
    await expect(rollbackCommand(STACK, { ...opts })).rejects.toThrow(
      /Rollback journal exists for .* but its state\.json is missing/
    );
    expect(backend.readStackInstanceSibling).not.toHaveBeenCalled();
    expect(backend.deleteState).not.toHaveBeenCalled();
  });

  it('replays over the loaded record when one exists, first deploy or not', async () => {
    segments = [segment(true)];
    const backend = install([]);
    await expect(rollbackCommand(STACK, { ...opts })).resolves.not.toThrow();
    expect(backend.readStackInstanceSibling).not.toHaveBeenCalled();
  });
});

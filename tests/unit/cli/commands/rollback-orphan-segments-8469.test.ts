import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

/**
 * go-to-k/cdkd#8469 review: `cdkd rollback` replays journal segments
 * newest-first with one `--orphan` set. A reader orphaned in a NEWER segment
 * still uses a resource an OLDER segment created, so the older segment's
 * replay must count it: the CLI reads every segment's orphaned readers before
 * the first replay and passes them as `orphanedReaders`. Driven through the
 * REAL `rollbackCommand` and `replayRollback`; the provider and the state
 * backend are stubbed.
 */

const logger = vi.hoisted(() => {
  const l = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: (): unknown => l,
  };
  return l;
});
vi.mock('../../../../src/utils/logger.js', () => ({ getLogger: () => logger }));

vi.mock('../../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));

vi.mock('../../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_c: unknown, fn: () => unknown) => fn(),
  AwsClients: vi.fn(() => ({ destroy: vi.fn() })),
}));

// The registry routes every type to ONE fake provider.
const registry = vi.hoisted(() => ({ provider: undefined as unknown }));
vi.mock('../../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProviderFor: () => ({ provider: registry.provider, provisionedBy: 'sdk' }),
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));

vi.mock('../../../../src/cli/commands/deployment-events-run.js', () => ({
  startRunRecorder: () => ({ record: vi.fn(), finalize: vi.fn().mockResolvedValue(undefined) }),
}));

const confirmMock = vi.hoisted(() => vi.fn(async () => true));
vi.mock('../../../../src/cli/commands/confirm-prompt.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/cli/commands/confirm-prompt.js')>()),
  confirmOrRefuse: confirmMock,
}));

const setupMock = vi.hoisted(() => vi.fn());
vi.mock('../../../../src/cli/commands/state.js', async () => {
  const actual = await vi.importActual<typeof import('../../../../src/cli/commands/state.js')>(
    '../../../../src/cli/commands/state.js'
  );
  return { ...actual, setupStateBackend: (...args: unknown[]) => setupMock(...args) };
});

import { rollbackCommand } from '../../../../src/cli/commands/rollback.js';

const STACK = 'S';
const KEY = 'AWS::KMS::Key';
const TABLE = 'AWS::Cassandra::Table';
const KEY_ID = '1234abcd-12ab-34cd-56ef-1234567890ab';

const row = (physicalId: string, resourceType: string, properties: Record<string, unknown>, dependencies: string[] = []) => ({
  physicalId,
  resourceType,
  properties,
  attributes: {},
  dependencies,
  provisionedBy: 'sdk',
});

function install(): void {
  const segment = (operations: Array<Record<string, unknown>>) => ({
    timestamp: 1,
    reason: 'no-rollback-failure',
    initialDeploy: false,
    operations,
  });
  setupMock.mockResolvedValue({
    stateBackend: {
      listTopLevelPrefixes: vi.fn().mockResolvedValue([]),
      getRegistryMarker: vi.fn().mockResolvedValue(null),
      claimRegistryMarker: vi.fn().mockResolvedValue('claimed'),
      listStacks: vi.fn().mockResolvedValue([{ stackName: STACK, region: 'us-east-1' }]),
      listRawKeys: vi.fn().mockResolvedValue([]),
      getState: vi.fn().mockResolvedValue({
        state: {
          version: 10,
          stackName: STACK,
          region: 'us-east-1',
          resources: {
            Key: row(KEY_ID, KEY, {}),
            Tbl: row('ks|tbl', TABLE, { KmsKeyIdentifier: KEY_ID }, ['Key']),
          },
          outputs: {},
          lastModified: 1,
        },
        etag: 'etag-1',
      }),
      // OLDEST first: the first deploy created Key and failed before Tbl;
      // the second moved Tbl onto Key and failed.
      loadRollbackJournal: vi.fn().mockResolvedValue({
        journalVersion: 1,
        stackName: STACK,
        region: 'us-east-1',
        segments: [
          segment([{ logicalId: 'Key', changeType: 'CREATE', resourceType: KEY, physicalId: KEY_ID, provisionedBy: 'sdk' }]),
          segment([
            {
              logicalId: 'Tbl',
              changeType: 'UPDATE',
              resourceType: TABLE,
              physicalId: 'ks|tbl',
              provisionedBy: 'sdk',
              previousState: row('ks|tbl', TABLE, {}),
            },
          ]),
        ],
      }),
      saveState: vi.fn().mockResolvedValue('etag-2'),
      popRollbackJournalSegment: vi.fn().mockResolvedValue(0),
      setRollbackJournalFailedOperations: vi.fn().mockResolvedValue(undefined),
      deleteState: vi.fn().mockResolvedValue(undefined),
      deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
    },
    lockManager: {
      acquireLockWithRetry: vi.fn().mockResolvedValue(undefined),
      releaseLock: vi.fn().mockResolvedValue(undefined),
      getLockInfo: vi.fn().mockResolvedValue(null),
    },
    awsClients: {},
    region: 'us-east-1',
    bucket: 'b',
    prefix: 'cdkd',
    exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
    dispose: vi.fn(),
  });
}

const provider = {
  create: vi.fn(),
  update: vi.fn(async (_l: string, physicalId: string) => ({ physicalId, wasReplaced: false })),
  delete: vi.fn(async () => undefined),
};

beforeEach(() => {
  vi.clearAllMocks();
  registry.provider = provider;
  vi.stubEnv('AWS_REGION', 'us-east-1');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('cdkd rollback --orphan across journal segments (#8469)', () => {
  it('a reader orphaned in the newer segment keeps the resource the older segment created', async () => {
    install();
    await expect(
      rollbackCommand(STACK, { statePrefix: 'cdkd', verbose: false, force: true, orphan: ['Tbl'] })
    ).rejects.toThrow(/skipped\/unrecoverable/);
    expect(provider.delete).not.toHaveBeenCalled();
    expect(logger.warn.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(
      /keeping created Key .*Tbl, left at the failed deploy's configuration by --orphan/
    );
  });

  it('control: without --orphan the reader reverts and the older segment deletes the resource', async () => {
    install();
    await rollbackCommand(STACK, { statePrefix: 'cdkd', verbose: false, force: true });
    expect(provider.delete.mock.calls.map((c) => c.slice(0, 2))).toEqual([['Key', KEY_ID]]);
  });
});

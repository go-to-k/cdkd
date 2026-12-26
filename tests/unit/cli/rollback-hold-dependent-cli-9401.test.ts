/**
 * go-to-k/cdkd#9401 through `cdkd rollback`: its first failed-op pass runs before any reversal, so
 * a failed update whose old record depends on a replacement `--orphan` names is held there.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const logLines = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/utils/logger.js', () => {
  const push = (l: unknown) => void logLines.push(String(l));
  const l = {
    debug: vi.fn(),
    info: vi.fn(push),
    warn: vi.fn(push),
    error: vi.fn(push),
    setLevel: vi.fn(),
    child: () => l,
  };
  return { getLogger: () => l };
});
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
const sent = vi.hoisted(() => [] as string[]);
const provider = vi.hoisted(() => ({
  create: vi.fn(async (logicalId: string) => {
    sent.push(`create ${logicalId}`);
    return { physicalId: `${logicalId.toLowerCase()}-re`, attributes: {} };
  }),
  delete: vi.fn(async (logicalId: string) => void sent.push(`delete ${logicalId}`)),
  update: vi.fn(async (logicalId: string, physicalId: string) => {
    sent.push(`update ${logicalId}`);
    return { physicalId, wasReplaced: false };
  }),
  readCurrentState: vi.fn(async (physicalId: string) => ({ DisplayName: physicalId })),
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
    getProvider: () => provider,
    getCloudControlProvider: () => provider,
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));
vi.mock('../../../src/cli/commands/deployment-events-run.js', () => ({
  startRunRecorder: () => ({ record: vi.fn(), finalize: vi.fn().mockResolvedValue(undefined) }),
}));
vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});
const setupMock = vi.hoisted(() => vi.fn());
vi.mock('../../../src/cli/commands/state.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/cli/commands/state.js')>(
    '../../../src/cli/commands/state.js'
  );
  return { ...actual, setupStateBackend: (...args: unknown[]) => setupMock(...args) };
});

import { rollbackCommand } from '../../../src/cli/commands/rollback.js';

const TYPE = 'AWS::SNS::Topic';
const rec = (physicalId: string, dependencies: string[] = [], name = physicalId) => ({
  physicalId,
  resourceType: TYPE,
  properties: { DisplayName: name },
  attributes: {},
  dependencies,
  provisionedBy: 'sdk',
});

function install() {
  const backend = {
    listTopLevelPrefixes: vi.fn().mockResolvedValue([]),
    getRegistryMarker: vi.fn().mockResolvedValue(null),
    claimRegistryMarker: vi.fn().mockResolvedValue('claimed'),
    listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
    listRawKeys: vi.fn().mockResolvedValue([]),
    getState: vi.fn().mockResolvedValue({
      state: {
        version: 19,
        stackName: 'S',
        region: 'us-east-1',
        resources: { T: rec('t-new'), L: rec('l-1', ['T']) },
        outputs: {},
        lastModified: 1,
      },
      etag: 'e0',
    }),
    loadRollbackJournal: vi.fn().mockResolvedValue({
      journalVersion: 1,
      stackName: 'S',
      region: 'us-east-1',
      segments: [
        {
          timestamp: 1,
          reason: 'no-rollback-failure',
          initialDeploy: false,
          // T was replaced deleting its old copy first; L's update then failed.
          operations: [
            {
              logicalId: 'T',
              changeType: 'UPDATE',
              resourceType: TYPE,
              provisionedBy: 'sdk',
              physicalId: 't-new',
              previousState: rec('t-old'),
              oldDeletedBeforeCreate: true,
            },
          ],
          failedOperations: [
            {
              logicalId: 'L',
              changeType: 'UPDATE',
              resourceType: TYPE,
              provisionedBy: 'sdk',
              physicalId: 'l-1',
              previousState: rec('l-1', ['T'], 'l-before'),
              attemptedProperties: { DisplayName: 'l-1' },
            },
          ],
        },
      ],
    }),
    dropRollbackJournalFailedOperations: vi.fn().mockResolvedValue(1),
    saveState: vi.fn().mockResolvedValue('etag-1'),
    popRollbackJournalSegment: vi.fn().mockResolvedValue(0),
    setRollbackJournalFailedOperations: vi.fn().mockResolvedValue(undefined),
    deleteState: vi.fn().mockResolvedValue(undefined),
  };
  setupMock.mockResolvedValue({
    stateBackend: backend,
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
  return backend;
}

describe('cdkd rollback --revert-failed --orphan T (#9401)', () => {
  beforeEach(() => {
    logLines.length = 0;
    sent.length = 0;
    setupMock.mockReset();
  });

  it("holds the failed update whose old record names T's deleted old copy, before any reversal", async () => {
    install();
    await rollbackCommand('S', {
      statePrefix: 'cdkd',
      verbose: false,
      force: true,
      revertFailed: true,
      orphan: ['T'],
    }).catch(() => undefined);
    expect(sent.filter((c) => c.endsWith(' L'))).toEqual([]);
    expect(logLines).toContainEqual(
      expect.stringContaining('Rollback: leaving L as the deploy left it')
    );
  });
});

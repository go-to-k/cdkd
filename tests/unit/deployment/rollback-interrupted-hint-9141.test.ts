import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

/**
 * go-to-k/cdkd#9141: an interrupted automatic rollback always says how to finish it, whatever else
 * it could not revert, and never calls itself completed.
 */

const replay = vi.hoisted(() => vi.fn());
vi.mock('../../../src/deployment/rollback-executor.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/rollback-executor.js')>()),
  replayRollback: replay,
}));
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

import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import type { RollbackExecutorContext } from '../../../src/deployment/rollback-executor.js';
import { getLogger } from '../../../src/utils/logger.js';

const STACK = 'hint-test';
const QUEUE = 'AWS::SQS::Queue';

async function failingDeploy(): Promise<string> {
  const change = (logicalId: string) => ({
    logicalId,
    changeType: 'CREATE',
    resourceType: QUEUE,
    desiredProperties: {},
    propertyChanges: [],
  });
  const provider = {
    create: vi.fn(async (logicalId: string) => {
      if (logicalId === 'B') throw new Error('create failed: B');
      return { physicalId: `phys-${logicalId}`, attributes: {} };
    }),
    update: vi.fn(),
    delete: vi.fn(),
  };
  const done = async (): Promise<undefined> => undefined;
  const state = {
    version: 8,
    stackName: STACK,
    region: 'us-east-1',
    resources: {},
    outputs: {},
    lastModified: 0,
  };
  const engine = new DeployEngine(
    {
      getState: async () => ({ state, etag: 'e0' }),
      saveState: async () => 'e1',
      readOwnStateWrite: async () => ({ kind: 'own', etag: 'e1' }),
      stackRef: (stack: string) => stack,
      stackInstanceIdForFirstWrite: async () => '00000000-0000-4000-8000-000000000000',
      listStacks: async () => [],
      appendRollbackJournalSegment: done,
      deleteRollbackJournal: done,
      loadRollbackJournal: async () => null,
      purgeRollbackJournalVersions: done,
      rollbackJournalReadAbsent: () => false,
      warmConnections: done,
      markRollbackJournalSuperseded: done,
      popRollbackJournalSegment: async () => 0,
      reduceRollbackJournalToFailedOperations: async () => 1,
      dropRollbackJournalFailedOperations: async () => 1,
      rewriteRollbackJournalFailedOperations: async () => 1,
    } as never,
    { acquireLockWithRetry: async () => true, releaseLock: done } as never,
    {
      buildGraph: () => ({}),
      getExecutionLevels: () => [['A', 'B']],
      getDirectDependencies: (_dag: unknown, id: string) => (id === 'B' ? ['A'] : []),
    } as never,
    {
      calculateDiff: async () => new Map([['A', change('A')], ['B', change('B')]]),
      hasChanges: () => true,
      filterByType: (changes: Map<string, { changeType: string }>, type: string) =>
        [...changes.values()].filter((c) => c.changeType === type),
    } as never,
    {
      getProvider: () => provider,
      getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
      getRegisteredTypes: () => [],
      getCloudControlProvider: vi.fn(),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    } as never,
    { concurrency: 1 } as never,
    'us-east-1'
  );
  await expect(
    engine.deploy(STACK, {
      Resources: { A: { Type: QUEUE, Properties: {} }, B: { Type: QUEUE, Properties: {} } },
    })
  ).rejects.toThrow();
  return vi.mocked(getLogger().warn).mock.calls.flat().join('\n');
}

beforeEach(() => vi.clearAllMocks());

describe.each([true, false])('interrupted: %s', (interrupted) => {
  it.each([
    { failures: 0, skipped: 0 },
    { failures: 1, skipped: 0 },
    { failures: 0, skipped: 1 },
    { failures: 1, skipped: 1 },
  ])('$failures failed, $skipped skipped', async (counts) => {
    replay.mockResolvedValue({
      ...counts,
      warnings: 0,
      interrupted,
      orphaned: [],
      rolledBackCreates: [],
    });
    const warned = await failingDeploy();
    expect(replay).toHaveBeenCalled();
    expect(warned.includes('interrupted before it reverted every operation')).toBe(interrupted);
    expect(warned.includes(`finish the rollback with: cdkd rollback ${STACK}`)).toBe(interrupted);
  });
});

it.each([true, false])('the summary line of a replay (interrupted: %s)', async (stopped) => {
  const { replayRollback } = await vi.importActual<
    typeof import('../../../src/deployment/rollback-executor.js')
  >('../../../src/deployment/rollback-executor.js');
  const logger = getLogger();
  const provider = { create: vi.fn(), update: vi.fn(), delete: vi.fn(async () => undefined) };
  await replayRollback(
    [{ logicalId: 'A', changeType: 'CREATE', resourceType: QUEUE, physicalId: 'p' }],
    { A: { physicalId: 'p', resourceType: QUEUE, properties: {}, attributes: {}, dependencies: [] } },
    STACK,
    {
      region: 'us-east-1',
      logger,
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
    } as unknown as RollbackExecutorContext,
    { isInterrupted: () => stopped }
  );
  const said = vi.mocked(logger.info).mock.calls.flat().join('\n');
  expect(said.includes('Rollback completed')).toBe(!stopped);
  expect(said.includes('Rollback interrupted before it tried every operation')).toBe(stopped);
});

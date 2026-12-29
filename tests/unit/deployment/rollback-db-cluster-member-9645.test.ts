import { expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/retry.js')>()),
  withRetry: vi.fn((fn: () => Promise<unknown>) => fn()),
}));
vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/create-only-properties.js')>()),
  getCreateOnlyPropertyPaths: vi.fn(async () => []),
}));
vi.mock('../../../src/provisioning/settle-after-own-write.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/settle-after-own-write.js')>()),
  OWN_WRITE_REREAD_DELAYS_MS: [0, 0, 0],
}));

import {
  replayRollback,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';

const TYPE = 'AWS::RDS::DBInstance';

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  setLevel: vi.fn(),
  child: () => logger,
} as unknown as RollbackExecutorContext['logger'];

/** The group came from the cluster's upgrade; the failed deploy only named it on the instance. */
it('a rollback leaves a DB instance the group its cluster gave it (go-to-k/cdkd#9645)', async () => {
  const own = { DBClusterIdentifier: 'db' };
  const live = { ...own, EngineVersion: '17.12', DBParameterGroupName: 'mine-17' };
  const update = vi.fn(async () => ({ physicalId: 'member-1', wasReplaced: false }));
  const provider = { create: vi.fn(), delete: vi.fn(), update, readCurrentState: async () => live };
  const base = {
    physicalId: 'member-1',
    resourceType: TYPE,
    attributes: {},
    dependencies: [],
    provisionedBy: 'sdk' as const,
  };
  const previousState: ResourceState = {
    ...base,
    properties: own,
    observedProperties: {
      ...own,
      EngineVersion: '16.13',
      DBParameterGroupName: 'default.aurora-postgresql16',
    },
  };
  const properties = { ...own, DBParameterGroupName: 'mine-17' };
  const cluster = { Engine: 'aurora-postgresql', EngineVersion: '17.12' };
  const state: Record<string, ResourceState> = {
    Member: { ...base, properties, observedProperties: live },
    Db: {
      ...base,
      physicalId: 'db',
      resourceType: 'AWS::RDS::DBCluster',
      properties: { ...cluster, DBInstanceParameterGroupName: 'mine-17' },
      observedProperties: cluster,
    },
  };
  const result = await replayRollback(
    [
      {
        logicalId: 'Member',
        changeType: 'UPDATE' as const,
        resourceType: TYPE,
        physicalId: 'member-1',
        previousState,
        provisionedBy: 'sdk' as const,
        properties,
        oldResourceRetained: false,
      },
    ],
    state,
    'S',
    {
      region: 'us-east-1',
      logger,
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
      recordEvent: () => {},
    } as unknown as RollbackExecutorContext
  );
  expect(result.failures).toBe(0);
  expect(vi.mocked(logger.warn!).mock.calls.flat().join('\n')).not.toContain(
    'DBParameterGroupName'
  );
  // Only the rollback's own update: nothing sends the old engine's group.
  expect(update).toHaveBeenCalledTimes(1);
});

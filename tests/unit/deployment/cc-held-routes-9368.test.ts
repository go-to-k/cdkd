/** Each rollback route hands the names an update saw held to the check that drops the unsettled mark. */
import { describe, it, expect, vi } from 'vite-plus/test';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/retry.js')>()),
  withRetry: vi.fn((fn: () => Promise<unknown>) => fn()),
}));
vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/create-only-properties.js')>()),
  getCreateOnlyPropertyPaths: vi.fn(async () => []),
}));

import {
  replayFailedOperations,
  replayRollback,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import type { ResourceState } from '../../../src/types/state.js';

const TYPE = 'AWS::Test::Unknown';
const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  setLevel: vi.fn(),
  child: () => logger,
} as unknown as RollbackExecutorContext['logger'];
const record = (P: string, observed: string): ResourceState => ({
  physicalId: 'r-1',
  resourceType: TYPE,
  properties: { P },
  observedProperties: { P: observed },
  attributes: {},
  dependencies: [],
  provisionedBy: 'cc-api',
});

async function rollBack(
  route: 'completed' | 'failed',
  heldNames: string[] | undefined
): Promise<string[] | undefined> {
  const provider = Object.assign(Object.create(CloudControlProvider.prototype), {
    update: vi.fn(async () => ({
      physicalId: 'r-1',
      wasReplaced: false,
      ...(heldNames && { heldNames }),
    })),
    readCurrentState: vi.fn(async () => ({ P: 'AWS spells it so' })),
  });
  const ctx = {
    region: 'us-east-1',
    logger,
    providerRegistry: { getProviderFor: () => ({ provider }) },
    recordEvent: () => {},
  } as unknown as RollbackExecutorContext;
  const previousState = record('sent', 'AWS spells it so');
  const op = {
    logicalId: 'R',
    changeType: 'UPDATE' as const,
    resourceType: TYPE,
    physicalId: 'r-1',
    previousState,
  };
  const state: Record<string, ResourceState> = {
    R: {
      ...(route === 'completed'
        ? record('attempted', 'attempted')
        : structuredClone(previousState)),
      unsettledProperties: ['P'],
    },
  };
  const result =
    route === 'completed'
      ? await replayRollback(
          [{ ...op, properties: { P: 'attempted' }, oldResourceRetained: false }],
          state,
          'S',
          ctx
        )
      : await replayFailedOperations(
          [{ ...op, attemptedProperties: { P: 'attempted' } }],
          state,
          'S',
          ctx
        );
  expect(result.failures).toBe(0);
  return state['R']!.unsettledProperties;
}

describe('a Cloud Control value back at its own spelling after a rollback (#9368)', () => {
  it.each(['completed', 'failed'] as const)('of a %s update', async (route) => {
    expect(await rollBack(route, ['P'])).toBeUndefined();
    expect(await rollBack(route, undefined)).toEqual(['P']);
  });
});

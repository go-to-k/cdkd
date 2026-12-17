import { describe, it, expect, vi } from 'vite-plus/test';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { LockManager } from '../../../src/state/lock-manager.js';
import type { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';
import type { StackState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#8549: the destroy runner asks the record's provider for its
 * deadline floor WITH the record's type and the delete's own context, so the
 * Cloud Control provider can report the floor of the SDK delegate it hands
 * the delete to (a DynamoDB table's 30 min, #1955) instead of none.
 */

vi.mock('../../../src/utils/logger.js', () => {
  const logger: Record<string, unknown> = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  logger['child'] = () => logger;
  return { getLogger: () => logger };
});
vi.mock('../../../src/utils/live-renderer.js', () => ({
  getLiveRenderer: () => ({
    start: vi.fn(),
    stop: vi.fn(),
    addTask: vi.fn(),
    removeTask: vi.fn(),
    updateTaskLabel: vi.fn(),
    printAbove: (fn: () => void) => fn(),
  }),
}));

import { runDestroyForStack } from '../../../src/cli/commands/destroy-runner.js';
import { loadProviderClasses } from '../../../src/provisioning/register-providers.js';

await loadProviderClasses();

function run(removeProtection: boolean) {
  const provider = {
    delete: vi.fn().mockResolvedValue(undefined),
    getMinResourceTimeoutMs: vi.fn(() => 0),
  };
  const state: StackState = {
    version: 7,
    stackName: 'S',
    region: 'us-east-1',
    resources: {
      Table: {
        physicalId: 'orders',
        resourceType: 'AWS::DynamoDB::Table',
        properties: {},
        attributes: {},
        dependencies: [],
        provisionedBy: 'cc-api',
      },
    },
    outputs: {},
    lastModified: 0,
  };
  const ctx = {
    stateBackend: {
      deleteState: vi.fn().mockResolvedValue(undefined),
      getState: vi.fn(async () => ({ state, etag: 'e' })),
    } as unknown as S3StateBackend,
    lockManager: {
      acquireLock: vi.fn().mockResolvedValue(true),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    } as unknown as LockManager,
    providerRegistry: {
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'cc-api' }),
    } as unknown as ProviderRegistry,
    baseAwsClients: {} as unknown as AwsClients,
    baseRegion: 'us-east-1',
    stateBucket: 'state-bucket',
    skipConfirmation: true,
    resourceWarnAfterMs: 1_000,
    resourceTimeoutMs: 60_000,
    ...(removeProtection && { removeProtection: true }),
  };
  return { provider, done: runDestroyForStack('S', state, ctx) };
}

describe('destroy runner: deadline floor of a Cloud Control-routed delete (#8549)', () => {
  it.each([true, false])(
    'passes the type and the delete context (removeProtection=%s)',
    async (removeProtection) => {
      const { provider, done } = run(removeProtection);
      const result = await done;
      expect(result.deletedCount).toBe(1);
      expect(provider.getMinResourceTimeoutMs).toHaveBeenCalledWith(
        'AWS::DynamoDB::Table',
        expect.objectContaining({ deletionPolicy: 'Delete' })
      );
      const context = (provider.getMinResourceTimeoutMs.mock.calls[0] as unknown[])[1] as {
        removeProtection?: boolean;
      };
      expect(context.removeProtection === true).toBe(removeProtection);
      // The delete itself receives the same flag.
      const deleteContext = provider.delete.mock.calls[0]![4] as { removeProtection?: boolean };
      expect(deleteContext.removeProtection === true).toBe(removeProtection);
    }
  );
});

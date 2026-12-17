import { describe, it, expect, vi } from 'vite-plus/test';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { LockManager } from '../../../src/state/lock-manager.js';
import type { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';
import type { StackState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#8549: a Cloud Control-routed delete that a `CC_DELETE_HAND_OFFS`
 * branch hands to the type's SDK provider gets that provider's deadline floor
 * (a DynamoDB table's 30 min, #1955), so a lowered --resource-timeout does not
 * cut it; a delete that stays on Cloud Control does not.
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
  // The Cloud Control provider: a delete slower than the lowered timeout.
  const provider = {
    delete: vi.fn(() => new Promise((resolve) => setTimeout(resolve, 300))),
  };
  // The SDK provider cdkd registers for the type, whose floor covers it.
  const sdkProvider = { delete: vi.fn(), getMinResourceTimeoutMs: vi.fn(() => 60_000) };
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
      getProviderFor: vi.fn((q: { provisionedBy?: string }) =>
        q.provisionedBy === 'sdk'
          ? { provider: sdkProvider, provisionedBy: 'sdk' }
          : { provider, provisionedBy: 'cc-api' }
      ),
    } as unknown as ProviderRegistry,
    baseAwsClients: {} as unknown as AwsClients,
    baseRegion: 'us-east-1',
    stateBucket: 'state-bucket',
    skipConfirmation: true,
    resourceWarnAfterMs: 20,
    resourceTimeoutMs: 100,
    ...(removeProtection && { removeProtection: true }),
  };
  return { provider, sdkProvider, done: runDestroyForStack('S', state, ctx) };
}

describe('destroy runner: deadline floor of a Cloud Control-routed delete (#8549)', () => {
  it('a --remove-protection hand-off gets the SDK provider floor and finishes', async () => {
    const { provider, sdkProvider, done } = run(true);
    const result = await done;
    expect(sdkProvider.getMinResourceTimeoutMs).toHaveBeenCalled();
    expect(result.deletedCount).toBe(1);
    expect(result.errorCount).toBe(0);
    const deleteContext = (provider.delete.mock.calls[0] as unknown[])[4] as {
      removeProtection?: boolean;
    };
    expect(deleteContext.removeProtection).toBe(true);
  });

  it('a delete that stays on Cloud Control keeps the lowered timeout', async () => {
    const { sdkProvider, done } = run(false);
    const result = await done;
    expect(sdkProvider.getMinResourceTimeoutMs).not.toHaveBeenCalled();
    expect(result.deletedCount).toBe(0);
    expect(result.errorCount).toBe(1);
  });
});

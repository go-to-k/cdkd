import { describe, it, expect, vi } from 'vite-plus/test';
import type { StackState } from '../../../src/types/state.js';
import type { S3StateBackend, StackStateRef } from '../../../src/state/s3-state-backend.js';
import type { LockManager } from '../../../src/state/lock-manager.js';
import type { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';

/**
 * go-to-k/cdkd#7481: `cdkd destroy` listed the whole state bucket three times
 * per stack. The PRE-flight consumer scan now reuses the listing the target
 * selection took (`preflightStateRefs`); the LOCK-PROTECTED scan still lists
 * afresh, since it exists to see a consumer recorded after the pre-flight.
 */

const logs = { setLevel: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({ ...logs, child: () => logs }),
}));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(),
  setAwsClients: vi.fn(),
  getAwsClients: vi.fn(),
}));
vi.mock('../../../src/utils/live-renderer.js', () => {
  const renderer = {
    start: vi.fn(),
    stop: vi.fn(),
    addTask: vi.fn(),
    removeTask: vi.fn(),
    updateTaskLabel: vi.fn(),
    printAbove: (write: () => void) => write(),
  };
  return { getLiveRenderer: () => renderer };
});

import { runDestroyForStack } from '../../../src/cli/commands/destroy-runner.js';

const REGION = 'us-east-1';

/** Order indices of the WHOLE-bucket listings; a `<Parent>~` child listing is prefixed. */
function wholeBucketListings(listStacks: ReturnType<typeof vi.fn>): number[] {
  return listStacks.mock.calls.flatMap((call, i) =>
    call[0] === undefined ? [listStacks.mock.invocationCallOrder[i]!] : []
  );
}

function producerState(): StackState {
  return {
    version: 8,
    stackName: 'Producer',
    region: REGION,
    resources: {
      Table: {
        physicalId: 'phys-id',
        resourceType: 'AWS::DynamoDB::Table',
        properties: {},
        attributes: {},
        dependencies: [],
      },
    },
    outputs: { Out: 'v' },
    lastModified: 1,
  };
}

const consumerState: StackState = {
  version: 8,
  stackName: 'Consumer',
  region: REGION,
  resources: producerState().resources,
  outputs: {},
  imports: [{ sourceStack: 'Producer', sourceRegion: REGION, exportName: 'Out' }],
  lastModified: 1,
};

function makeCtx(
  listed: StackStateRef[],
  preflightStateRefs?: readonly StackStateRef[],
  consumer: StackState = consumerState
) {
  const listStacks = vi.fn().mockResolvedValue(listed);
  const getState = vi.fn(async (name: string) =>
    name === 'Consumer'
      ? { state: consumer, etag: '"c"' }
      : { state: producerState(), etag: '"p"' }
  );
  const acquireLock = vi.fn().mockResolvedValue(true);
  return {
    listStacks,
    acquireLock,
    ctx: {
      stateBackend: {
        saveState: vi.fn().mockResolvedValue('"etag"'),
        deleteState: vi.fn().mockResolvedValue(undefined),
        getState,
        listStacks,
        prefix: 'cdkd',
        listNestedStackNames: vi.fn().mockResolvedValue([]),
        lockUnderPrefix: vi.fn().mockResolvedValue(false),
        loadCreateTokenLedger: vi.fn().mockResolvedValue(null),
        loadRollbackJournal: vi.fn(async (name: string) =>
          name === 'Consumer'
            ? {
                segments: [
                  { timestamp: 1, reason: 'auto-rollback-clean', initialDeploy: true, operations: [] },
                ],
              }
            : null
        ),
      } as unknown as S3StateBackend,
      lockManager: {
        acquireLock,
        releaseLock: vi.fn().mockResolvedValue(undefined),
      } as unknown as LockManager,
      providerRegistry: {
        getProviderFor: () => ({ provider: { delete: vi.fn().mockResolvedValue(undefined) } }),
      } as unknown as ProviderRegistry,
      baseAwsClients: {} as AwsClients,
      baseRegion: REGION,
      stateBucket: 'test-bucket',
      exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) } as never,
      skipConfirmation: true,
      ...(preflightStateRefs !== undefined && { preflightStateRefs }),
    },
  };
}

describe('destroy pre-flight consumer scan reuses the selection listing (go-to-k/cdkd#7481)', () => {
  it('lists the bucket ONCE, under the lock, when the selection listing is threaded', async () => {
    const { ctx, listStacks, acquireLock } = makeCtx([], [{ stackName: 'Producer', region: REGION }]);

    await runDestroyForStack('Producer', producerState(), ctx);

    const whole = wholeBucketListings(listStacks);
    expect(whole).toHaveLength(1);
    // The one listing is the lock-protected scan's, never the pre-flight's.
    expect(acquireLock.mock.invocationCallOrder[0]).toBeLessThan(whole[0]!);
  });

  it('the pre-flight refuses on a consumer the threaded listing names, before the lock', async () => {
    const { ctx, listStacks, acquireLock } = makeCtx(
      [],
      [
        { stackName: 'Producer', region: REGION },
        { stackName: 'Consumer', region: REGION },
      ]
    );

    await expect(runDestroyForStack('Producer', producerState(), ctx)).rejects.toThrow(/Consumer/);

    expect(listStacks).not.toHaveBeenCalled();
    expect(acquireLock).not.toHaveBeenCalled();
  });

  it('neither scan refuses for a consumer whose first deploy was rolled back (go-to-k/cdkd#8951)', async () => {
    const refs = [
      { stackName: 'Producer', region: REGION },
      { stackName: 'Consumer', region: REGION },
    ];
    const { ctx, acquireLock } = makeCtx(refs, refs, { ...consumerState, resources: {} });
    await runDestroyForStack('Producer', producerState(), ctx);
    expect(acquireLock).toHaveBeenCalledOnce();
  });

  it('the lock-protected scan still sees a consumer the threaded listing predates', async () => {
    const { ctx, listStacks, acquireLock } = makeCtx(
      [{ stackName: 'Consumer', region: REGION }],
      [{ stackName: 'Producer', region: REGION }]
    );

    await expect(runDestroyForStack('Producer', producerState(), ctx)).rejects.toThrow(/Consumer/);

    expect(acquireLock).toHaveBeenCalledOnce();
    expect(wholeBucketListings(listStacks)).toHaveLength(1);
  });

  it('INVERTED CONTROL — without a threaded listing both scans list', async () => {
    const { ctx, listStacks } = makeCtx([]);

    await runDestroyForStack('Producer', producerState(), ctx);

    expect(wholeBucketListings(listStacks)).toHaveLength(2);
  });
});

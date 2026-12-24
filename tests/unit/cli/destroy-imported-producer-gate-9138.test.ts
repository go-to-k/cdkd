/**
 * go-to-k/cdkd#9138: the destroy strong-reference scan ran only for a record with a non-empty
 * `outputs` bag, so an imported producer (outputs `{}`) was deleted while a consumer imported its
 * export. The scan now also runs when the record's export set is unknown or non-empty.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { LockManager } from '../../../src/state/lock-manager.js';
import type { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';
import type { StackState } from '../../../src/types/state.js';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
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
import { mayPublishImportedExports } from '../../../src/cli/commands/destroy-runner/helpers.js';
import { StackHasActiveImportsError } from '../../../src/utils/error-handler.js';
import { loadProviderClasses } from '../../../src/provisioning/register-providers.js';

await loadProviderClasses();

const REGION = 'us-east-1';

function producer(exportSet: Partial<Pick<StackState, 'exportNames'>>): StackState {
  return {
    version: 19,
    stackName: 'Prod',
    region: REGION,
    resources: {
      Queue: {
        physicalId: 'https://sqs/queue',
        resourceType: 'AWS::SQS::Queue',
        properties: {},
        attributes: {},
        dependencies: [],
        provisionedBy: 'sdk',
      },
    },
    outputs: {},
    ...exportSet,
    lastModified: 0,
  };
}

const consumer: StackState = {
  version: 19,
  stackName: 'Cons',
  region: REGION,
  resources: {
    Param: { physicalId: 'p', resourceType: 'AWS::SSM::Parameter', properties: {} },
  },
  outputs: {},
  exportNames: [],
  imports: [{ exportName: 'Prod:QueueUrl', sourceStack: 'Prod', sourceRegion: REGION }],
  lastModified: 0,
};

function context(
  state: StackState,
  provider: { delete: ReturnType<typeof vi.fn> },
  opts: { consumer?: boolean; underLock?: StackState } = {}
) {
  const stateBackend = {
    deleteState: vi.fn().mockResolvedValue(undefined),
    listStacks: vi.fn(async () => [
      { stackName: 'Prod', region: REGION },
      ...(opts.consumer === false ? [] : [{ stackName: 'Cons', region: REGION }]),
    ]),
    getState: vi.fn(async (name: string) => ({
      state: name === 'Cons' ? consumer : (opts.underLock ?? state),
      etag: 'e',
    })),
  } as unknown as S3StateBackend;
  return {
    stateBackend,
    lockManager: {
      acquireLock: vi.fn().mockResolvedValue(true),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    } as unknown as LockManager,
    providerRegistry: {
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
    } as unknown as ProviderRegistry,
    baseAwsClients: {} as unknown as AwsClients,
    baseRegion: REGION,
    stateBucket: 'state-bucket',
    skipConfirmation: true,
  };
}

describe('destroy of an imported producer whose consumer imports its export (#9138)', () => {
  beforeEach(() => vi.clearAllMocks());

  const refused: Array<[string, Partial<Pick<StackState, 'exportNames'>>]> = [
    ['an unknown export set (no exportNames)', {}],
    ['a non-empty export set', { exportNames: ['Prod:QueueUrl'] }],
    ['a malformed export set', { exportNames: 'Prod:QueueUrl' as unknown as string[] }],
  ];
  for (const [label, exportSet] of refused) {
    it(`refuses the destroy for ${label}, deleting nothing`, async () => {
      const state = producer(exportSet);
      const provider = { delete: vi.fn().mockResolvedValue(undefined) };
      await expect(runDestroyForStack('Prod', state, context(state, provider))).rejects.toThrow(
        StackHasActiveImportsError
      );
      expect(provider.delete).not.toHaveBeenCalled();
    });
  }

  it('skips the scan for a record known to export nothing', async () => {
    const state = producer({ exportNames: [] });
    const provider = { delete: vi.fn().mockResolvedValue(undefined) };
    const ctx = context(state, provider);
    const result = await runDestroyForStack('Prod', state, ctx);
    expect(result.deletedCount).toBe(1);
    expect(ctx.stateBackend.listStacks).not.toHaveBeenCalled();
  });

  it('proceeds for an unknown export set no consumer imports', async () => {
    const state = producer({});
    const provider = { delete: vi.fn().mockResolvedValue(undefined) };
    const ctx = context(state, provider, { consumer: false });
    const result = await runDestroyForStack('Prod', state, ctx);
    expect(result.deletedCount).toBe(1);
    expect(ctx.stateBackend.listStacks).toHaveBeenCalled();
  });

  it('scans under the lock when the record re-read there gained an export', async () => {
    const state = producer({ exportNames: [] });
    const provider = { delete: vi.fn().mockResolvedValue(undefined) };
    const ctx = context(state, provider, { underLock: producer({ exportNames: ['Prod:QueueUrl'] }) });
    await expect(runDestroyForStack('Prod', state, ctx)).rejects.toThrow(
      StackHasActiveImportsError
    );
    expect(provider.delete).not.toHaveBeenCalled();
  });

  it('gates on outputs or an export set that is not known to be empty', () => {
    expect(mayPublishImportedExports({ outputs: {}, exportNames: [] })).toBe(false);
    expect(mayPublishImportedExports({ outputs: {} })).toBe(true);
    expect(mayPublishImportedExports({ outputs: {}, exportNames: ['A'] })).toBe(true);
    expect(mayPublishImportedExports({ outputs: { A: 'v' }, exportNames: [] })).toBe(true);
  });
});

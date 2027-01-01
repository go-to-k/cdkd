import {
  DeleteFileSystemCommand,
  DescribeFileSystemsCommand,
  FileSystemLifecycle,
  FileSystemNotFound,
  FSxClient,
} from '@aws-sdk/client-fsx';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { runDestroyForStack } from '../../../src/cli/commands/destroy-runner.js';
import type { LockManager } from '../../../src/state/lock-manager.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { StackState } from '../../../src/types/state.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { isAlreadyDeletedFailure } from '../../../src/deployment/already-deleted.js';
import { replayFailedOperations, type FailedOperation } from '../../../src/deployment/rollback-executor.js';
import { isMarkedNotGone } from '../../../src/provisioning/not-gone.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import { FSxFileSystemProvider } from '../../../src/provisioning/providers/fsx-filesystem-provider.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';

vi.mock('../../../src/provisioning/register-providers.js', () => ({ loadProviderClasses: async () => ({}) }));

const id = 'fs-0123456789abcdef0';
const type = 'AWS::FSx::FileSystem';
const region = 'us-east-2';
const gone = () => new FileSystemNotFound({ message: 'File system does not exist.', $metadata: {} });
const live = (Lifecycle: string, FileSystemId = id) => ({ FileSystems: [{ FileSystemId, Lifecycle }] });

let provider: FSxFileSystemProvider;
let commands: unknown[];
let debug: string[];
let info: string[];

beforeEach(() => {
  vi.stubEnv('AWS_REGION', region);
  provider = new FSxFileSystemProvider({ pollIntervalMs: 0, maxWaitMs: 500 });
  commands = [];
  debug = [];
  info = [];
  vi.spyOn(provider.logger, 'debug').mockImplementation((m) => void debug.push(m));
  vi.spyOn(provider.logger, 'info').mockImplementation((m) => void info.push(m));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

function answer(...replies: object[]) {
  vi.spyOn(FSxClient.prototype, 'send').mockImplementation((async (cmd: unknown) => {
    commands.push(cmd);
    const reply = replies.shift();
    if (!reply) throw new Error('unexpected send');
    if (reply instanceof Error) throw reply;
    return reply;
  }) as never);
}

function sent(reads: number) {
  expect(commands).toHaveLength(1 + reads);
  expect(commands[0]).toBeInstanceOf(DeleteFileSystemCommand);
  expect(commands[0]).toMatchObject({ input: { FileSystemId: id } });
  for (const command of commands.slice(1)) {
    expect(command).toBeInstanceOf(DescribeFileSystemsCommand);
    expect((command as DescribeFileSystemsCommand).input).toEqual({ FileSystemIds: [id] });
  }
}

const remove = (failedCreateOrphan = false, expectedRegion = region) =>
  provider.delete('Ontap', id, type, {}, {
    expectedRegion,
    failedCreateOrphan,
    maskSecrets: (text) => text.replaceAll('sensitive', '***'),
  });

async function rejected(request: Promise<unknown>) {
  const failure = await request.catch((e: unknown) => e);
  expect(failure).toBeInstanceOf(ProvisioningError);
  expect(isMarkedNotGone(failure)).toBe(true);
  const { message } = failure as Error;
  expect(isAlreadyDeletedFailure(failure, message, ['Ontap', id])).toBe(false);
  expect(info).toEqual([]);
  return message;
}

const failedOperation = (): FailedOperation => ({
      logicalId: 'Ontap',
      resourceType: type,
      changeType: 'CREATE',
      physicalId: id,
      physicalIdRecoveredFromError: true,
      provisionedBy: 'sdk',
      attemptedProperties: { FileSystemType: 'ONTAP' },
});

describe('FSx delete confirmation', () => {
  it.each([true, false])('failed-create replay retains the id iff still live (live=%s)', async (stillLive) => {
    answer(gone(), stillLive ? live('CREATING') : gone());
    const op = failedOperation();
    const providerRegistry = new ProviderRegistry();
    providerRegistry.register(type, provider);
    const result = await replayFailedOperations([op], {}, 'Stack', {
      region, providerRegistry, logger: provider.logger,
    }, {});
    expect(result.remainingFailedOps).toEqual(stillLive ? [op] : []);
    expect(result.failures).toBe(stillLive ? 1 : 0);
    expect(info.some((line) => line.includes('already gone'))).toBe(!stillLive);
    sent(1);
  });

  it.each([
    { journal: false, stillLive: true },
    { journal: false, stillLive: false },
    { journal: true, stillLive: true },
    { journal: true, stillLive: false },
  ])('destroy only drops confirmed records (journal=$journal, live=$stillLive)', async ({journal, stillLive}) => {
    answer(gone(), stillLive ? live('CREATING') : gone());
    const providerRegistry = new ProviderRegistry();
    providerRegistry.register(type, provider);
    const state: StackState = {
      version: 19, stackName: 'Stack', region, outputs: {}, lastModified: 1,
      resources: journal ? {} : {
        Ontap: { physicalId: id, resourceType: type, provisionedBy: 'sdk', attributes: {}, properties: { FileSystemType: 'ONTAP' } },
      },
    };
    const saved: StackState[] = [];
    const deleteState = vi.fn(async () => undefined);
    const stripFailed = vi.fn(async () => 1);
    const result = await runDestroyForStack('Stack', state, {
      providerRegistry, baseRegion: region, baseAwsClients: {} as AwsClients, stateBucket: 'test-bucket',
      stackDestroy: true, skipConfirmation: true,
      stateBackend: {
        getState: async () => ({ state, etag: 'e' }),
        saveState: async (_s: string, _r: string, body: StackState) => {
          saved.push(structuredClone(body));
          return 'e';
        },
        deleteState,
        loadRollbackJournal: async () => journal ? {
          journalVersion: 1, stackName: 'Stack', region,
          segments: [{ timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, skipPrefix: false, operations: [], failedOperations: [failedOperation()] }],
        } : null,
        dropRollbackJournalFailedOperations: stripFailed,
        loadCreateTokenLedger: async () => null,
        listStacks: async () => [],
      } as unknown as S3StateBackend,
      lockManager: { acquireLock: async () => true, releaseLock: async () => undefined } as unknown as LockManager,
      exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) } as never,
    });
    expect(result.errorCount).toBe(stillLive ? 1 : 0);
    expect(deleteState).toHaveBeenCalledTimes(stillLive ? 0 : 1);
    if (journal) {
      expect(stripFailed).toHaveBeenCalledTimes(stillLive ? 0 : 1);
    } else {
      expect(result.deletedCount).toBe(stillLive ? 0 : 1);
      if (stillLive) expect(saved.at(-1)?.resources['Ontap']?.physicalId).toBe(id);
    }
    sent(1);
  });

  it('rejects a region mismatch before the confirm read', async () => {
    answer(gone(), gone());
    expect(await rejected(remove(false, 'us-west-1'))).toMatch(/region/);
    sent(0);
  });

  it('does not trust a waiter miss from a different region', async () => {
    answer({}, gone());
    expect(await rejected(remove(false, 'us-west-1'))).toMatch(/region/);
    sent(1);
  });

  it('does not add a read on the ordinary delete', async () => {
    answer({}, gone());
    await remove();
    sent(1);
    expect(debug.join(' ')).not.toContain('DescribeFileSystems confirmed');
  });

  it.each([true, false])('joins an in-flight deletion until typed absence (orphan=%s)', async (orphan) => {
    answer(gone(), live('DELETING'), live('DELETING'), gone());
    await remove(orphan);
    sent(3);
    expect(info).toEqual([]);
  });

  it.each(Object.values(FileSystemLifecycle).filter((s) => s !== 'DELETING'))('retains %s', async (status) => {
    answer(gone(), live(status));
    const message = await rejected(remove());
    expect(message).toContain(status);
    expect(message).toMatch(/retry|re-run/i);
    sent(1);
  });

  describe.each([
    ['confirm', [gone()]],
    ['accepted wait', [{}]],
    ['joined wait', [gone(), live('DELETING')]],
  ] as const)('%s', (_path, replies) => {
    it.each([
      ['missing list', {}],
      ['empty list', { FileSystems: [] }],
      ['wrong id', live('DELETING', 'fs-other')],
      ['missing id', { FileSystems: [{ Lifecycle: 'DELETING' }] }],
      ['multiple ids', { FileSystems: [...live('DELETING').FileSystems, ...live('AVAILABLE').FileSystems] }],
      ['invalid status', live('deleting')],
      ['partial response', { ...live('DELETING'), NextToken: 'next' }],
      ['missing status', { FileSystems: [{ FileSystemId: id }] }],
      ['wrong type', { FileSystems: [{ FileSystemId: id, Lifecycle: ['DELETING'] }] }],
      ['lookalike', Object.assign(new Error('does not exist'), { name: 'FileSystemNotFound' })],
      ['denied', Object.assign(new Error('sensitive'), { name: 'AccessDeniedException', $metadata: {} })],
    ] as const)('keeps the record on %s', async (_label, reply) => {
      answer(...replies, reply, gone());
      expect(await rejected(remove(true))).not.toContain('sensitive');
      expect(debug.join(' ')).not.toContain('sensitive');
      sent(replies.length);
    });
  });

  it('masks the physical id and raw AWS detail on confirmation failure', async () => {
    answer(gone(), Object.assign(new Error('sensitive'), { name: 'AccessDeniedException', $metadata: { httpStatusCode: 403 } }));
    const message = await rejected(provider.delete('Ontap', id, type, {}, {
      maskSecrets: (text) => text.replaceAll(id, '***').replaceAll('sensitive', '***'),
    }));
    expect(message).toContain('AccessDeniedException');
    expect(debug.join(' ')).toContain('***');
    for (const line of [message, ...debug]) {
      expect(line).not.toContain('sensitive');
      expect(line).not.toContain(id);
    }
  });

  it('leaves a plain access denial eligible for the ordinary refusal handling', async () => {
    answer(Object.assign(new Error('denied'), { name: 'AccessDeniedException', $metadata: { httpStatusCode: 403 } }));
    const failure = await remove().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ProvisioningError);
    expect(isMarkedNotGone(failure)).toBe(false);
    sent(0);
  });

  it('preserves the masked last read failure if the deadline expires during backoff', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const throttle = Object.assign(new Error('sensitive'), {
      name: 'ThrottlingException',
      $metadata: { httpStatusCode: 429 },
    });
    answer({}, throttle);
    const slow = new FSxFileSystemProvider({ pollIntervalMs: 1000 });
    slow.logger = provider.logger;
    let inner!: Promise<void>;
    const outer = withResourceDeadline(() => {
      inner = slow.delete('Ontap', id, type, {}, { maskSecrets: (text) => text.replaceAll('sensitive', '***') });
      return inner;
    }, { timeoutMs: 500, warnAfterMs: 100, onTimeout: () => new Error('timeout') });
    const done = Promise.allSettled([outer, inner]);
    await vi.advanceTimersByTimeAsync(1500);
    await done;
    await expect(outer).rejects.toThrow('timeout');
    const error = await inner.catch((e: unknown) => e);
    expect(error).toMatchObject({ cause: throttle });
    expect((error as Error).message).not.toContain('sensitive');
    expect(debug.join(' ')).not.toContain('sensitive');
    expect(isMarkedNotGone(error)).toBe(true);
    expect(isMarkedNonRetryable(error)).toBe(true);
    sent(1);
  });

  it('checks the identity for a join after another refusal too', async () => {
    answer(new Error('a dependent resource does not exist'), live('DELETING', 'fs-other'), gone());
    await rejected(remove());
    sent(1);
  });
});

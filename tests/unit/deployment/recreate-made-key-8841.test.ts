/**
 * go-to-k/cdkd#8841 (Codex M92): a failed re-create of a delete-first replacement's old access key
 * that made a key before failing keeps it in retained.json under Retain, deletes it otherwise,
 * and fails the op when the kept key cannot be recorded.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  replayFailedOperations,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { markCreatedBeforeFailure } from '../../../src/provisioning/auxiliary-failure.js';
import { withStackAccessKeys } from '../../../src/deployment/stack-access-keys.js';
import type { ResourceState } from '../../../src/types/state.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ tag: 'process-global' }),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const KEY = 'AWS::IAM::AccessKey';

function record(deletionPolicy: 'Retain' | 'Delete'): ResourceState {
  return {
    physicalId: 'AKIAOLDEXAMPLE',
    resourceType: KEY,
    properties: { UserName: 'u' },
    attributes: {},
    dependencies: [],
    deletionPolicy,
  };
}

function run(deletionPolicy: 'Retain' | 'Delete', writeFails = false) {
  const create = vi.fn(async () => {
    throw markCreatedBeforeFailure(new Error('LimitExceeded'), 'K', KEY, 'AKIAMADEEXAMPLE');
  });
  const del = vi.fn(async (_l: string, _id: string) => undefined);
  const warns: string[] = [];
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn((m: string) => warns.push(m)),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => logger,
  } as unknown as RollbackExecutorContext['logger'];
  const ctx = {
    region: 'us-east-1',
    logger,
    providerRegistry: {
      getProviderFor: () => ({ provider: { create, delete: del }, provisionedBy: 'sdk' }),
    } as unknown as RollbackExecutorContext['providerRegistry'],
    recordEvent: vi.fn(),
  } as RollbackExecutorContext;
  const op: FailedOperation = {
    logicalId: 'K',
    changeType: 'UPDATE',
    resourceType: KEY,
    provisionedBy: 'sdk',
    physicalId: 'AKIAOLDEXAMPLE',
    previousState: record(deletionPolicy),
    attemptedProperties: { UserName: 'u2' },
    oldDeletedBeforeCreate: true,
  };
  const writer = vi.fn(async () => {
    if (writeFails) throw new Error('could not record AKIAMADEEXAMPLE');
  });
  const done = withStackAccessKeys(
    false,
    () => replayFailedOperations([op], { K: record(deletionPolicy) }, 'S', ctx),
    undefined,
    writer
  );
  return { done, create, del, writer, warns };
}

describe("a failed re-create's made access key", () => {
  it('Retain: recorded in retained.json, never deleted', async () => {
    const { done, create, del, writer } = run('Retain');
    await done.catch(() => undefined);
    expect(create).toHaveBeenCalled();
    expect(writer).toHaveBeenCalledWith({ logicalId: 'K', resourceType: KEY, physicalId: 'AKIAMADEEXAMPLE' });
    expect(del).not.toHaveBeenCalled();
  });

  it('Delete: deleted, never recorded', async () => {
    const { done, del, writer } = run('Delete');
    await done.catch(() => undefined);
    expect(del.mock.calls.map((c) => c[1])).toEqual(['AKIAMADEEXAMPLE']);
    expect(writer).not.toHaveBeenCalled();
  });

  it('Retain with a failed write: the op fails naming the key, and nothing deletes it', async () => {
    const { done, del, warns } = run('Retain', true);
    const result = await done.catch((e: unknown) => e);
    expect(del).not.toHaveBeenCalled();
    expect(result).toMatchObject({ failures: 1, remainingFailedOps: [{ logicalId: 'K' }] });
    expect(warns.join('\n')).toMatch(/made AKIAMADEEXAMPLE before failing \(.+\).*could not be recorded/);
  });
});

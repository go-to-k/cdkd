/**
 * The replay hands its revision moves to the listed-reader warning's new-copy set: a new copy a
 * newer segment's rollback re-created under another id is one the replay deletes.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';
import { addRecreatedCopies } from '../../../src/deployment/rollback-executor/revision-readers.js';
import { noteRunLink } from '../../../src/deployment/rollback-executor/recreated-copy-vouch.js';

const seen = vi.hoisted(() => ({ copies: [] as Array<Map<string, ResourceState>> }));

vi.mock('../../../src/deployment/rollback-executor/listed-copy-readers.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/deployment/rollback-executor/listed-copy-readers.js')>();
  return {
    ...actual,
    replacementNewCopies: (...args: Parameters<typeof actual.replacementNewCopies>) => {
      const out = actual.replacementNewCopies(...args);
      seen.copies.push(out);
      return out;
    },
  };
});

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const TYPE = 'AWS::SNS::Topic';
const rec = (physicalId: string, side: string): ResourceState => ({
  physicalId,
  resourceType: TYPE,
  properties: { Side: side },
  attributes: {},
  dependencies: [],
  provisionedBy: 'sdk',
});

async function run(moved: boolean) {
  seen.copies = [];
  const deleted: string[] = [];
  const provider = {
    create: vi.fn(async () => ({ physicalId: 't-old-2', attributes: {} })),
    delete: vi.fn(async (_logicalId: string, physicalId: string) => {
      deleted.push(physicalId);
    }),
  };
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => logger,
  } as unknown as RollbackExecutorContext['logger'];
  const ctx: RollbackExecutorContext = {
    region: 'us-east-1',
    logger,
    providerRegistry: {
      getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
    } as unknown as RollbackExecutorContext['providerRegistry'],
  };
  const op: CompletedOperation = {
    logicalId: 'T',
    changeType: 'UPDATE',
    resourceType: TYPE,
    provisionedBy: 'sdk',
    physicalId: 't-new',
    properties: { Side: 'b' },
    previousState: rec('t-old', 'a'),
    oldResourceRetained: false,
  };
  const state: Record<string, ResourceState> = { T: rec('t-moved', 'b') };
  const revisionMoves = new Map([['X', new Map([['t-new', 't-moved']])]]);
  // A newer segment's reversal re-created T's new copy under t-moved (#9446: the evidence, not the move).
  // This run's re-create: a link an earlier run wrote for a type with no identity skips (#9741).
  if (moved) noteRunLink(revisionMoves, 'T', { from: 't-new', to: 't-moved' });
  await replayRollback([op], state, 'S', ctx, { revisionMoves });
  return { deleted, copies: seen.copies };
}

describe('the listed-reader warning reads the replay moves', () => {
  it('a new copy re-created under a moved id is in the set the replay deletes', async () => {
    const { deleted, copies } = await run(true);
    expect(deleted).toContain('t-moved');
    expect(copies).toHaveLength(1);
    expect(copies[0]!.get('T')?.physicalId).toBe('t-moved');
  });

  it('without the move the record is not the new copy, and neither the replay nor the set takes it', async () => {
    const { deleted, copies } = await run(false);
    expect(deleted).not.toContain('t-moved');
    expect(copies).toHaveLength(1);
    expect(copies[0]!.has('T')).toBe(false);
  });
});

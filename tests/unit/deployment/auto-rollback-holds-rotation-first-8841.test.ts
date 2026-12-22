/**
 * go-to-k/cdkd#8841 (Codex M40): the automatic rollback holds a started rotation's new key before
 * its first replay pass, the failed-op pass included, which may reach the key's user first.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { accessKeyDeleteRefusal, withStackAccessKeys } from '../../../src/deployment/stack-access-keys.js';

const seen = vi.hoisted(() => ({ first: [] as Array<{ pass: string; strippable: boolean }> }));

vi.mock('../../../src/deployment/rollback-executor.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/rollback-executor.js')>();
  const stop = (pass: string) => async () => {
    seen.first.push({ pass, strippable: accessKeyDeleteRefusal('AKIANEWEXAMPLE', 'u') === undefined });
    throw new Error('stop at the first pass');
  };
  return { ...actual, replayFailedOperations: vi.fn(stop('failed')), replayRollback: vi.fn(stop('completed')) };
});
vi.mock('../../../src/deployment/rollback-executor/replaced-survivor.js', () => ({
  snapshotSurvivorIdentities: vi.fn(async () => undefined),
}));
vi.mock('../../../src/deployment/deploy-engine/rollback/printing-bag.js', () => ({
  replayPrintingBag: vi.fn(() => undefined),
}));
vi.mock('../../../src/deployment/deploy-engine/rollback/context.js', () => ({
  rollbackExecutorContext: vi.fn(() => ({})),
}));

import { performRollback } from '../../../src/deployment/deploy-engine/rollback/perform.js';
import type { CompletedOperation, FailedOperation } from '../../../src/deployment/rollback-executor.js';

const rotation = {
  logicalId: 'Key',
  changeType: 'UPDATE',
  resourceType: 'AWS::IAM::AccessKey',
  physicalId: 'AKIANEWEXAMPLE',
  wasReplaced: true,
  provisionedBy: 'sdk',
  readersPresent: true,
  readerStarted: true,
  startedReaders: ['Fn'],
  previousState: { physicalId: 'AKIAOLDEXAMPLE', resourceType: 'AWS::IAM::AccessKey', properties: { UserName: 'u' } },
} as unknown as CompletedOperation;
/** A failed CREATE left an orphan: its pass runs before the completed one. */
const orphanUser = {
  logicalId: 'User',
  changeType: 'CREATE',
  resourceType: 'AWS::IAM::User',
  physicalId: 'u',
  physicalIdRecoveredFromError: true,
  attemptedProperties: { UserName: 'u' },
} as unknown as FailedOperation;

describe('the automatic rollback', () => {
  it('holds the rotated key before the failed-op pass', async () => {
    const deps = {
      options: {},
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      secretsRun: () => ({ previousGenerationIds: new Set<string>() }),
      resumedCreates: () => new Map(),
      userInterrupted: () => false,
      interrupted: () => false,
    } as unknown as Parameters<typeof performRollback>[0];
    const state = {
      Key: { physicalId: 'AKIANEWEXAMPLE', resourceType: 'AWS::IAM::AccessKey', properties: { UserName: 'u' } },
    } as never;
    await withStackAccessKeys(false, () =>
      performRollback(deps, [rotation], state, 'S', { resources: {} } as never, [orphanUser]).catch(
        () => undefined
      )
    );
    expect(seen.first).toEqual([{ pass: 'failed', strippable: false }]);
  });
});

/**
 * go-to-k/cdkd#8841: a deferred failed reader of a rotated credential that `cdkd rollback` handled
 * stays journaled while the rotation's step remains, which reads it to decide the hold.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import type {
  CompletedOperation,
  FailedOperation,
} from '../../../src/deployment/rollback-executor.js';

vi.mock('../../../src/deployment/rollback-executor.js', async (importOriginal) => ({
  ...((await importOriginal()) as object),
  replayFailedOperations: vi.fn(async () => ({
    failures: 0,
    warnings: 0,
    interrupted: false,
    remainingFailedOps: [],
  })),
}));

const { replayDeferredReaders } = await import(
  '../../../src/cli/commands/rollback/deferred-readers.js'
);

const key = {
  logicalId: 'Key',
  changeType: 'UPDATE',
  resourceType: 'AWS::IAM::AccessKey',
  physicalId: 'AKIANEWEXAMPLE',
  previousState: { physicalId: 'AKIAOLDEXAMPLE', resourceType: 'AWS::IAM::AccessKey', properties: {} },
} as CompletedOperation;
const reader = (id: string, producer: string): FailedOperation =>
  ({
    logicalId: id,
    changeType: 'UPDATE',
    resourceType: 'AWS::SSM::Parameter',
    physicalId: `/app/${id}`,
    attemptedProperties: { Value: '***' },
    credentialReads: [{ producer, attribute: 'SecretAccessKey', path: ['Value'] }],
  }) as FailedOperation;

describe('a deferred reader of a rotated credential (#8841)', () => {
  it('stays journaled while the rotation remains; a reader of another producer is dropped', async () => {
    const kept = reader('Param', 'Key');
    const other = reader('Other', 'Elsewhere');
    const set = vi.fn(async () => undefined);
    const journal = {
      segment: { failedOperations: [kept, other] },
      writable: () => true,
      set,
      logger: { warn: vi.fn() },
      stackName: 'S',
      region: 'us-east-1',
    };
    await replayDeferredReaders(
      [kept, other],
      {},
      { stateResources: {}, stackName: 'S', ctx: {} as never, printing: undefined as never, journal },
      {},
      [key]
    );
    expect(set).toHaveBeenCalledWith([kept]);
  });
});

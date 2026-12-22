/**
 * The rollback journal and a rotated credential's pending MAC (go-to-k/cdkd#8841): a normal
 * failure waits for the MAC inside the tracked write; an interrupted one writes at once without it.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { writeRollbackJournalSegment } from '../../../src/deployment/deploy-engine/rollback/journal-write.js';
import { startForceQuitFlushes } from '../../../src/deployment/force-quit-journal.js';
import {
  hasPendingCredentialMacs,
  settleRotatedCredentialMacs,
  startRotatedCredentialMacs,
} from '../../../src/deployment/rotated-credential-macs.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';
import type {
  FailedOperation,
  FailedOpReplayResult,
} from '../../../src/deployment/rollback-executor.js';
import { remainingAfterFailedReplay } from '../../../src/cli/commands/rollback/deferred-readers.js';

const SECRET = 'rotatedSecretValueEXAMPLEonlyForTests0001';
const KEY_ARN = 'arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555';

function harness(interrupted: boolean | (() => boolean), secret: string = SECRET) {
  let answer!: () => void;
  const answered = new Promise<void>((resolve) => {
    answer = resolve;
  });
  const client = {
    send: vi.fn(async () => {
      await answered;
      return { KeyId: KEY_ARN, Mac: new Uint8Array(32).fill(7) };
    }),
    destroy: vi.fn(),
  };
  const op = {
    logicalId: 'Key',
    changeType: 'UPDATE',
    resourceType: 'AWS::IAM::AccessKey',
    physicalId: 'AKIANEWEXAMPLE',
  } as CompletedOperation;
  const record = {
    physicalId: 'AKIANEWEXAMPLE',
    resourceType: 'AWS::IAM::AccessKey',
    properties: {},
    attributes: { SecretAccessKey: secret },
  } as ResourceState;
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  startRotatedCredentialMacs(op, record, {
    stackName: 'S',
    region: 'us-east-1',
    logger,
    client: () => client as never,
  });
  const appended: Array<{ operations: CompletedOperation[] }> = [];
  const deps = {
    secretsRun: () => ({ perResourceSecrets: new Map(), perResourceTemplateProps: new Map() }),
    noEchoRun: () => ({}),
    options: {},
    stackRegion: 'us-east-1',
    logger,
    userInterrupted: typeof interrupted === 'function' ? interrupted : () => interrupted,
    stateBackend: {
      appendRollbackJournalSegment: vi.fn(async (_s: string, _r: string, segment: { operations: CompletedOperation[] }) => {
        appended.push(segment);
      }),
    },
  };
  return { op, deps: deps as never, answer, appended, client };
}

describe('the journal write and a pending credential MAC (#8841)', () => {
  it('a failure waits for the MAC, and the write is tracked while it waits', async () => {
    const { op, deps, answer, appended } = harness(false);
    const write = writeRollbackJournalSegment(deps, 'S', [op], [], 'no-rollback-failure', false);
    await Promise.resolve();
    expect(startForceQuitFlushes().pending).toBeGreaterThan(0);
    expect(appended).toEqual([]);
    answer();
    await expect(write).resolves.toBe(true);
    expect(appended[0]!.operations[0]!.newCredentialMacs?.['SecretAccessKey']).toMatch(/^kms-hmac-sha256:/);
  });

  it.each([
    ['the mask', '***'],
    ['a value too short to be a credential', 'short'],
  ])('a record holding %s takes no MAC', async (_label, value) => {
    const { op, deps, appended, client } = harness(false, value);
    await expect(writeRollbackJournalSegment(deps, 'S', [op], [], 'no-rollback-failure', false)).resolves.toBe(true);
    expect(client.send).not.toHaveBeenCalled();
    expect(appended[0]!.operations[0]!.newCredentialMacs).toBeUndefined();
  });

  it('a force quit while the failure write awaits the MAC writes without it, not waiting out KMS', async () => {
    let quit = false;
    const { op, deps, answer, appended } = harness(() => quit);
    const write = writeRollbackJournalSegment(deps, 'S', [op], [], 'no-rollback-failure', false);
    await Promise.resolve();
    quit = true;
    await expect(write).resolves.toBe(true);
    expect(appended[0]!.operations[0]!.newCredentialMacs).toBeUndefined();
    answer();
  });

  it('a write with no pending MAC never asks whether the user interrupted', async () => {
    const interrupted = vi.fn(() => false);
    const { deps, appended } = harness(interrupted);
    const plain = { logicalId: 'Q', changeType: 'UPDATE', resourceType: 'AWS::SQS::Queue' };
    await expect(
      writeRollbackJournalSegment(deps, 'S', [plain as never], [], 'no-rollback-failure', false)
    ).resolves.toBe(true);
    expect(interrupted).not.toHaveBeenCalled();
    expect(appended).toHaveLength(1);
  });

  it('a MAC that settled is no longer pending: the write never asks whether the user interrupted', async () => {
    const interrupted = vi.fn(() => false);
    const { op, deps, answer, appended } = harness(interrupted);
    expect(hasPendingCredentialMacs([op])).toBe(true);
    answer();
    await settleRotatedCredentialMacs([op]);
    expect(hasPendingCredentialMacs([op])).toBe(false);
    await expect(writeRollbackJournalSegment(deps, 'S', [op], [], 'no-rollback-failure', false)).resolves.toBe(true);
    expect(interrupted).not.toHaveBeenCalled();
    expect(appended[0]!.operations[0]!.newCredentialMacs?.['SecretAccessKey']).toMatch(/^kms-hmac-sha256:/);
  });

  it('an interrupted run writes at once, without the pending MAC', async () => {
    const { op, deps, answer, appended } = harness(true);
    await expect(writeRollbackJournalSegment(deps, 'S', [op], [], 'interrupted', false)).resolves.toBe(true);
    expect(appended[0]!.operations[0]!.newCredentialMacs).toBeUndefined();
    answer();
  });
});

describe('a handled failed reader of a rotated credential stays journaled (#8841)', () => {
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
  const handled = (ops: FailedOperation[]) =>
    remainingAfterFailedReplay(
      { imported: [], displaced: [], replay: ops },
      ops,
      { remainingFailedOps: [] } as unknown as FailedOpReplayResult,
      [key]
    );

  it('keeps a reader of the rotated key while its step is pending, drops one of another producer', () => {
    const kept = reader('Param', 'Key');
    expect(handled([kept, reader('Other', 'Elsewhere')])).toEqual([kept]);
  });

  it('drops the reader once no completed op remains', () => {
    const op = reader('Param', 'Key');
    expect(
      remainingAfterFailedReplay(
        { imported: [], displaced: [], replay: [op] },
        [op],
        { remainingFailedOps: [] } as unknown as FailedOpReplayResult,
        []
      )
    ).toEqual([]);
  });
});

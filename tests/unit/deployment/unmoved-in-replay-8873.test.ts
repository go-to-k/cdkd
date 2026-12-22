import { expect, it, vi } from 'vite-plus/test';
import { unmovedInReplay } from '../../../src/deployment/confirmed-lists.js';
import {
  replayFailedOperations,
  replayRollback,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

it('names a marked property both records spell the same, never one a mask hides', () => {
  const from = { a: 1, ref: ['{{resolve:ssm:p}}'], moved: 1, mask: { x: '***' }, gone: 1, rest: 1 };
  const to = { a: 1, ref: ['{{resolve:ssm:p}}'], moved: 2, mask: { x: '***' }, rest: 1 };
  const names = new Set(['a', 'ref', 'moved', 'mask', 'gone', 'neither']);
  const { unmovedUnsettledProperties } = unmovedInReplay(names, from, to);
  expect([...(unmovedUnsettledProperties ?? [])]).toEqual(['a', 'ref']);
  expect(unmovedInReplay(undefined, from, to)).toEqual({});
});

const TYPE = 'AWS::CertificateManager::AcmeEndpoint';

it.each(['completed', 'failed'] as const)(
  'tells the revert of a %s update which marked property did not move',
  async (kind) => {
    const record = (tag: string, contact: string): ResourceState => ({
      physicalId: 'arn',
      resourceType: TYPE,
      provisionedBy: 'cc-api',
      properties: { Authority: 'x', Contact: contact, Tags: [{ Key: 'a', Value: tag }] },
      attributes: {},
      dependencies: [],
      unsettledProperties: ['Authority', 'Contact'],
    });
    const previousState = record('1', 'old');
    const current = record('2', 'new');
    const update = vi.fn().mockResolvedValue({ physicalId: 'arn', wasReplaced: false });
    const provider = {
      update,
      readCurrentState: vi.fn().mockResolvedValue({ Contact: 'old', Authority: 'x' }),
    };
    const ctx = {
      region: 'us-east-1',
      logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'cc-api' }) },
      recordEvent: vi.fn(),
    } as unknown as RollbackExecutorContext;
    const op = {
      logicalId: 'R',
      changeType: 'UPDATE' as const,
      resourceType: TYPE,
      provisionedBy: 'cc-api' as const,
      physicalId: 'arn',
      previousState,
    };
    if (kind === 'completed') {
      const done = { ...op, properties: current.properties } as unknown as CompletedOperation;
      await replayRollback([done], { R: current }, 'S', ctx);
    } else {
      const failed: FailedOperation = { ...op, attemptedProperties: current.properties };
      await replayFailedOperations([failed], { R: previousState }, 'S', ctx, {});
    }
    expect(update).toHaveBeenCalledTimes(1);
    expect([...update.mock.calls[0]![5].unmovedUnsettledProperties]).toEqual(['Authority']);
  }
);

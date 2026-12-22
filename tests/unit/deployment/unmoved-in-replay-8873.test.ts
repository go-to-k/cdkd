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
  getAwsClients: () => ({
    secretsManager: { send: () => Promise.resolve({ SecretString: 'resolved-value' }) },
  }),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

it('names a marked property both records spell the same, never one a mask hides', () => {
  const from = { a: 1, ref: ['{{resolve:ssm:p}}'], moved: 1, mask: { x: '***' }, id: 'arn:****', gone: 1 };
  const to = { a: 1, ref: ['{{resolve:ssm:p}}'], moved: 2, mask: { x: '***' }, id: 'arn:****' };
  const names = new Set(['a', 'ref', 'moved', 'mask', 'id', 'gone', 'neither']);
  const { unmovedUnsettledProperties } = unmovedInReplay(names, from, to);
  expect([...(unmovedUnsettledProperties ?? [])]).toEqual(['a', 'ref']);
  expect(unmovedInReplay(undefined, from, to)).toEqual({});
});

const TYPE = 'AWS::CertificateManager::AcmeEndpoint';

it.each(['completed', 'failed'] as const)(
  'tells the revert of a %s update which marked property did not move',
  async (kind) => {
    const record = (tag: string, contact: string, Authority: string): ResourceState => ({
      physicalId: 'arn',
      resourceType: TYPE,
      provisionedBy: 'cc-api',
      properties: { Authority, Contact: contact, Tags: [{ Key: 'a', Value: tag }] },
      attributes: {},
      dependencies: [],
      unsettledProperties: ['Authority', 'Contact'],
    });
    // In an automatic rollback the current record still holds the resolved value.
    const previousState = record('1', 'old', '{{resolve:secretsmanager:s:SecretString}}');
    const current = record('2', 'new', 'resolved-value');
    const update = vi.fn().mockResolvedValue({ physicalId: 'arn', wasReplaced: false });
    const provider = {
      update,
      readCurrentState: vi.fn().mockResolvedValue({ Contact: 'old' }),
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

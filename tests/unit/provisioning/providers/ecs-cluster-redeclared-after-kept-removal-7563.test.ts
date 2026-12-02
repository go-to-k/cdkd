import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { UpdateClusterCommand } from '@aws-sdk/client-ecs';

const { mockSend } = vi.hoisted(() => ({ mockSend: vi.fn() }));

vi.mock('@aws-sdk/client-ecs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-ecs')>()),
  ECSClient: vi.fn(() => ({
    send: (command: unknown) => mockSend(command),
    config: { region: () => Promise.resolve('us-east-1') },
  })),
}));

vi.mock('../../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { ECSProvider } from '../../../../src/provisioning/providers/ecs-provider.js';

/**
 * go-to-k/cdkd#7563: a property a template removed is kept live (CloudFormation
 * parity) and the state record then omits the key. A later deploy that declares
 * it again, even at AWS's default, must still send the write: a record without
 * the key says nothing about the live value.
 */
const TYPE = 'AWS::ECS::Cluster';
const NAME = 'c7563';
const NS = 'arn:aws:servicediscovery:us-east-1:123456789012:namespace/ns-abc';

const updateCalls = (): UpdateClusterCommand[] =>
  mockSend.mock.calls
    .map((c) => c[0])
    .filter((c): c is UpdateClusterCommand => c instanceof UpdateClusterCommand);

describe('ECS Cluster members re-declared after a kept removal (#7563)', () => {
  let provider: ECSProvider;

  beforeEach(() => {
    mockSend.mockReset();
    const cluster = {
      clusterName: NAME,
      clusterArn: `arn:aws:ecs:us-east-1:123456789012:cluster/${NAME}`,
      status: 'ACTIVE',
      attachmentsStatus: 'UPDATE_COMPLETE',
    };
    mockSend.mockImplementation(async () => ({ cluster, clusters: [cluster] }));
    provider = new ECSProvider();
  });

  it('sends the declared ClusterSettings (containerInsights disabled) over a record without them', async () => {
    await provider.update(
      'C',
      NAME,
      TYPE,
      { ClusterName: NAME, ClusterSettings: [{ Name: 'containerInsights', Value: 'disabled' }] },
      { ClusterName: NAME }
    );
    const calls = updateCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.input.settings).toEqual([{ name: 'containerInsights', value: 'disabled' }]);
  });

  it('sends the declared ServiceConnectDefaults namespace over a record without it', async () => {
    await provider.update(
      'C',
      NAME,
      TYPE,
      { ClusterName: NAME, ServiceConnectDefaults: { Namespace: NS } },
      { ClusterName: NAME }
    );
    const calls = updateCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.input.serviceConnectDefaults).toEqual({ namespace: NS });
  });
});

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

vi.mock('../../../src/utils/logger.js', () => {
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

import { ECSProvider } from '../../../src/provisioning/providers/ecs-provider.js';

/**
 * go-to-k/cdkd#7505: a template that REMOVES a cluster's ClusterSettings or
 * ServiceConnectDefaults leaves the live value, as CloudFormation does
 * (measured: containerInsights stays enabled, the default namespace stays
 * set). A rollback revert (`replayingState`) still resets it.
 */
const TYPE = 'AWS::ECS::Cluster';
const NAME = 'c7505';
const NS = 'arn:aws:servicediscovery:us-east-1:123456789012:namespace/ns-abc';
const INSIGHTS = [{ Name: 'containerInsights', Value: 'enabled' }];
const EXEC_LOGGING = { ExecuteCommandConfiguration: { Logging: 'NONE' } };

const updateCalls = (): UpdateClusterCommand[] =>
  mockSend.mock.calls
    .map((c) => c[0])
    .filter((c): c is UpdateClusterCommand => c instanceof UpdateClusterCommand);

describe('ECS Cluster update: a removed member is kept as CloudFormation does (#7505)', () => {
  let provider: ECSProvider;

  beforeEach(() => {
    mockSend.mockImplementation(async () => ({
      cluster: {
        clusterName: NAME,
        clusterArn: `arn:aws:ecs:us-east-1:123456789012:cluster/${NAME}`,
        status: 'ACTIVE',
        attachmentsStatus: 'UPDATE_COMPLETE',
      },
      clusters: [
        {
          clusterName: NAME,
          clusterArn: `arn:aws:ecs:us-east-1:123456789012:cluster/${NAME}`,
          status: 'ACTIVE',
          attachmentsStatus: 'UPDATE_COMPLETE',
        },
      ],
    }));
    provider = new ECSProvider();
  });

  it('sends no UpdateCluster when ClusterSettings is removed', async () => {
    await provider.update(
      'C',
      NAME,
      TYPE,
      { ClusterName: NAME },
      { ClusterName: NAME, ClusterSettings: INSIGHTS }
    );
    expect(updateCalls()).toEqual([]);
  });

  it('sends no UpdateCluster when ServiceConnectDefaults is removed', async () => {
    await provider.update(
      'C',
      NAME,
      TYPE,
      { ClusterName: NAME },
      { ClusterName: NAME, ServiceConnectDefaults: { Namespace: NS } }
    );
    expect(updateCalls()).toEqual([]);
  });

  it('omits both removed members when another member changes in the same update', async () => {
    await provider.update(
      'C',
      NAME,
      TYPE,
      { ClusterName: NAME, Configuration: EXEC_LOGGING },
      { ClusterName: NAME, ClusterSettings: INSIGHTS, ServiceConnectDefaults: { Namespace: NS } }
    );
    const calls = updateCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.input).toEqual({
      cluster: NAME,
      configuration: { executeCommandConfiguration: { logging: 'NONE' } },
    });
  });

  it('still sends a changed value', async () => {
    await provider.update(
      'C',
      NAME,
      TYPE,
      {
        ClusterName: NAME,
        ClusterSettings: [{ Name: 'containerInsights', Value: 'disabled' }],
        ServiceConnectDefaults: { Namespace: 'other' },
      },
      { ClusterName: NAME, ClusterSettings: INSIGHTS, ServiceConnectDefaults: { Namespace: NS } }
    );
    const calls = updateCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.input).toEqual({
      cluster: NAME,
      settings: [{ name: 'containerInsights', value: 'disabled' }],
      serviceConnectDefaults: { namespace: 'other' },
    });
  });

  it('sends no Configuration when the template removes it, as CloudFormation keeps it', async () => {
    await provider.update(
      'C',
      NAME,
      TYPE,
      { ClusterName: NAME },
      { ClusterName: NAME, Configuration: EXEC_LOGGING }
    );
    for (const call of updateCalls()) {
      expect(call.input.configuration).toBeUndefined();
    }
  });

  it('resets a Configuration a failed deploy added on a rollback revert (#7507)', async () => {
    await provider.update(
      'C',
      NAME,
      TYPE,
      { ClusterName: NAME },
      {
        ClusterName: NAME,
        Configuration: {
          ...EXEC_LOGGING,
          ManagedStorageConfiguration: { KmsKeyId: 'arn:aws:kms:us-east-1:123456789012:key/k' },
        },
      },
      { replayingState: true }
    );
    const calls = updateCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.input).toEqual({
      cluster: NAME,
      configuration: { executeCommandConfiguration: {}, managedStorageConfiguration: {} },
    });
  });

  it('still sends a recorded Configuration on a rollback revert', async () => {
    await provider.update(
      'C',
      NAME,
      TYPE,
      { ClusterName: NAME, Configuration: EXEC_LOGGING },
      { ClusterName: NAME, Configuration: { ExecuteCommandConfiguration: { Logging: 'DEFAULT' } } },
      { replayingState: true }
    );
    expect(updateCalls()[0]!.input).toEqual({
      cluster: NAME,
      configuration: { executeCommandConfiguration: { logging: 'NONE' } },
    });
  });

  it('resets both on a rollback revert, so a failed deploy that added them does not leave them on', async () => {
    await provider.update(
      'C',
      NAME,
      TYPE,
      { ClusterName: NAME },
      { ClusterName: NAME, ClusterSettings: INSIGHTS, ServiceConnectDefaults: { Namespace: NS } },
      { replayingState: true }
    );
    const calls = updateCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.input).toEqual({
      cluster: NAME,
      settings: [],
      serviceConnectDefaults: { namespace: '' },
    });
  });
});

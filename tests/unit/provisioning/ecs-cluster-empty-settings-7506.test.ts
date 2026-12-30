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
 * go-to-k/cdkd#7506: a template that DECLARES an empty `ClusterSettings: []`
 * leaves the live settings, as CloudFormation does (measured: containerInsights
 * stays enabled), exactly like a removed one (#7505). A rollback revert reads
 * the record's `[]` as absent too and restores from the snapshot; a
 * `cdkd drift --revert` bag is an AWS readback, where `[]` still resets.
 */
const TYPE = 'AWS::ECS::Cluster';
const NAME = 'c7506';
const INSIGHTS = [{ Name: 'containerInsights', Value: 'enabled' }];
const EXEC_LOGGING = { ExecuteCommandConfiguration: { Logging: 'NONE' } };

const updateCalls = (): UpdateClusterCommand[] =>
  mockSend.mock.calls
    .map((c) => c[0])
    .filter((c): c is UpdateClusterCommand => c instanceof UpdateClusterCommand);

describe('ECS Cluster update: a declared empty ClusterSettings is kept as CloudFormation does (#7506)', () => {
  let provider: ECSProvider;

  beforeEach(() => {
    mockSend.mockReset();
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

  it('sends no UpdateCluster when the template declares ClusterSettings: []', async () => {
    const result = await provider.update(
      'C',
      NAME,
      TYPE,
      { ClusterName: NAME, ClusterSettings: [] },
      { ClusterName: NAME, ClusterSettings: INSIGHTS }
    );
    expect(result.keptMembers).toEqual([{ path: ['ClusterSettings'] }]);
    expect(updateCalls()).toEqual([]);
  });

  it('omits the empty settings when another member changes in the same update', async () => {
    await provider.update(
      'C',
      NAME,
      TYPE,
      { ClusterName: NAME, ClusterSettings: [], Configuration: EXEC_LOGGING },
      { ClusterName: NAME, ClusterSettings: INSIGHTS }
    );
    const calls = updateCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.input).toEqual({
      cluster: NAME,
      configuration: { executeCommandConfiguration: { logging: 'NONE' } },
    });
  });

  it('treats a recorded [] as no settings, so declaring settings afterwards sends them', async () => {
    await provider.update(
      'C',
      NAME,
      TYPE,
      { ClusterName: NAME, ClusterSettings: INSIGHTS },
      { ClusterName: NAME, ClusterSettings: [] }
    );
    const calls = updateCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.input).toEqual({
      cluster: NAME,
      settings: [{ name: 'containerInsights', value: 'enabled' }],
    });
  });

  it('sends nothing between a recorded [] and an absent member', async () => {
    await provider.update(
      'C',
      NAME,
      TYPE,
      { ClusterName: NAME },
      { ClusterName: NAME, ClusterSettings: [] }
    );
    expect(updateCalls()).toEqual([]);
  });

  it('restores the snapshot on a rollback revert whose record declares []', async () => {
    const result = await provider.update(
      'C',
      NAME,
      TYPE,
      { ClusterName: NAME, ClusterSettings: [] },
      { ClusterName: NAME, ClusterSettings: [{ Name: 'containerInsights', Value: 'enhanced' }] },
      {
        replayingState: true,
        restoredObservedProperties: { ClusterName: NAME, ClusterSettings: INSIGHTS },
      }
    );
    // The restored settings have to show, so nothing is reported as kept (#9794).
    expect(result.keptMembers).toBeUndefined();
    const calls = updateCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.input).toEqual({
      cluster: NAME,
      settings: [{ name: 'containerInsights', value: 'enabled' }],
    });
  });

  // The failed deploy declared [] and so sent nothing: its rollback has
  // nothing to put back, whatever the snapshot reads.
  it('sends nothing on a rollback revert from a failed deploy that declared []', async () => {
    await provider.update(
      'C',
      NAME,
      TYPE,
      { ClusterName: NAME },
      { ClusterName: NAME, ClusterSettings: [] },
      {
        replayingState: true,
        restoredObservedProperties: { ClusterName: NAME, ClusterSettings: INSIGHTS },
      }
    );
    expect(updateCalls()).toEqual([]);
  });

  it('still resets on a drift revert, where [] is what AWS read', async () => {
    const result = await provider.update(
      'C',
      NAME,
      TYPE,
      { ClusterName: NAME, ClusterSettings: [] },
      { ClusterName: NAME, ClusterSettings: INSIGHTS },
      { desiredFromAwsReadback: true }
    );
    expect(result.keptMembers).toBeUndefined();
    const calls = updateCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.input).toEqual({ cluster: NAME, settings: [] });
  });
});

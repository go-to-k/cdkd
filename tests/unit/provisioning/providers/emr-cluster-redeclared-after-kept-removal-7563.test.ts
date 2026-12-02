import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { SetVisibleToAllUsersCommand } from '@aws-sdk/client-emr';

const mockSend = vi.hoisted(() => vi.fn());

vi.mock('@aws-sdk/client-emr', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-emr')>();
  return {
    ...actual,
    EMRClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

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

import { EMRClusterProvider } from '../../../../src/provisioning/providers/emr-cluster-provider.js';

/**
 * go-to-k/cdkd#7563: a property a template removed is kept live (CloudFormation
 * parity) and the state record then omits the key. A later deploy that declares
 * it again, even at AWS's default, must still send the write: a record without
 * the key says nothing about the live value.
 */
const CLUSTER_ID = 'j-1A2B3C4D5E6F7';
const BASE = {
  Name: 'my-emr-cluster',
  ReleaseLabel: 'emr-7.2.0',
  ServiceRole: 'EMR_DefaultRole',
  JobFlowRole: 'EMR_EC2_DefaultRole',
  Instances: { Ec2SubnetId: 'subnet-abc', KeepJobFlowAliveWhenNoSteps: true },
};

describe('EMR Cluster VisibleToAllUsers re-declared after a kept removal (#7563)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSend.mockImplementation((command: object) =>
      Promise.resolve(
        command.constructor.name === 'DescribeClusterCommand'
          ? { Cluster: { Id: CLUSTER_ID, Status: { State: 'WAITING' } } }
          : {}
      )
    );
  });

  it('sends SetVisibleToAllUsers true over a record without the key', async () => {
    await new EMRClusterProvider({ pollIntervalMs: 0, maxWaitMs: 5000 }).update(
      'MyCluster',
      CLUSTER_ID,
      'AWS::EMR::Cluster',
      { ...BASE, VisibleToAllUsers: true },
      { ...BASE }
    );
    const sent = mockSend.mock.calls
      .map((c) => c[0] as { input?: unknown })
      .filter((c) => c instanceof SetVisibleToAllUsersCommand)
      .map((c) => c.input);
    expect(sent).toEqual([{ JobFlowIds: [CLUSTER_ID], VisibleToAllUsers: true }]);
  });
});

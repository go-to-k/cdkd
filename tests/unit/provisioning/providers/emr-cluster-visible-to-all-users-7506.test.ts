import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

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
    child: vi.fn(function (this: unknown) { return this; }),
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
import { getLogger } from '../../../../src/utils/logger.js';
import { AddTagsCommand, SetVisibleToAllUsersCommand } from '@aws-sdk/client-emr';

/**
 * go-to-k/cdkd#7506: a template that REMOVES `VisibleToAllUsers` keeps the
 * live value, as CloudFormation does (CFn A/B us-east-1 2026-12-01: removed,
 * the cluster still read `true`). cdkd used to send `SetVisibleToAllUsers(false)`.
 * A rollback revert puts back the restored record's own reading and, with none
 * usable, keeps the live value and says so.
 */

const RESOURCE_TYPE = 'AWS::EMR::Cluster';
const CLUSTER_ID = 'j-1A2B3C4D5E6F7';

const BASE = {
  Name: 'my-emr-cluster',
  ReleaseLabel: 'emr-7.2.0',
  ServiceRole: 'EMR_DefaultRole',
  JobFlowRole: 'EMR_EC2_DefaultRole',
  Instances: { Ec2SubnetId: 'subnet-abc', KeepJobFlowAliveWhenNoSteps: true },
  Tags: [{ Key: 'env', Value: 'test' }],
};
const WITH_VISIBLE = { ...BASE, VisibleToAllUsers: true };

const childLogger = getLogger().child('EMRClusterProvider') as unknown as {
  warn: ReturnType<typeof vi.fn>;
};
const warnings = (): string[] => childLogger.warn.mock.calls.map((c) => String(c[0]));

function visibleCalls(): unknown[] {
  return mockSend.mock.calls
    .map((c) => (c[0] as { input?: unknown }))
    .filter((c) => c instanceof SetVisibleToAllUsersCommand)
    .map((c) => c.input);
}

const newProvider = (): EMRClusterProvider =>
  new EMRClusterProvider({ pollIntervalMs: 0, maxWaitMs: 5000 });

describe('EMRClusterProvider update: VisibleToAllUsers removal (#7506)', () => {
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

  it('sends nothing for the removal beside another change and warns once after it succeeds', async () => {
    await newProvider().update(
      'MyCluster',
      CLUSTER_ID,
      RESOURCE_TYPE,
      { ...BASE, Tags: [{ Key: 'env', Value: 'prod' }] },
      WITH_VISIBLE
    );
    expect(visibleCalls()).toEqual([]);
    expect(mockSend.mock.calls.some((c) => c[0] instanceof AddTagsCommand)).toBe(true);
    expect(warnings()).toEqual([
      'MyCluster (AWS::EMR::Cluster): property VisibleToAllUsers was removed from the template and keeps its current AWS value, as CloudFormation leaves it; cdkd sends no SetVisibleToAllUsers. Declare the intended value explicitly to change it.',
    ]);
  });

  it('still sends a declared change', async () => {
    await newProvider().update(
      'MyCluster',
      CLUSTER_ID,
      RESOURCE_TYPE,
      { ...BASE, VisibleToAllUsers: false },
      WITH_VISIBLE
    );
    expect(visibleCalls()).toEqual([{ JobFlowIds: [CLUSTER_ID], VisibleToAllUsers: false }]);
    expect(warnings()).toEqual([]);
  });

  it('sends nothing and stays silent on drift --revert', async () => {
    await newProvider().update('MyCluster', CLUSTER_ID, RESOURCE_TYPE, { ...BASE }, WITH_VISIBLE, {
      desiredFromAwsReadback: true,
    });
    expect(mockSend).not.toHaveBeenCalled();
    expect(warnings()).toEqual([]);
  });

  it.each([false, true])(
    "puts back the restored record's own reading (%s) on a rollback revert",
    async (observed) => {
      await newProvider().update('MyCluster', CLUSTER_ID, RESOURCE_TYPE, { ...BASE }, WITH_VISIBLE, {
        replayingState: true,
        restoredObservedProperties: { VisibleToAllUsers: observed },
      });
      expect(visibleCalls()).toEqual([{ JobFlowIds: [CLUSTER_ID], VisibleToAllUsers: observed }]);
      expect(warnings()).toEqual([]);
    }
  );

  it.each([
    ['no snapshot', undefined],
    ['a redacted reading', { VisibleToAllUsers: '***' }],
    ['a snapshot without the member', { Name: 'my-emr-cluster' }],
  ] as const)('keeps the live value on a rollback revert with %s, and says so', async (_label, snapshot) => {
    await newProvider().update('MyCluster', CLUSTER_ID, RESOURCE_TYPE, { ...BASE }, WITH_VISIBLE, {
      replayingState: true,
      restoredObservedProperties: snapshot as Record<string, unknown> | undefined,
    });
    expect(mockSend).not.toHaveBeenCalled();
    expect(warnings()).toEqual([
      'MyCluster (AWS::EMR::Cluster): property VisibleToAllUsers is absent from the state being restored and cdkd recorded no usable pre-deploy reading of it, so the rollback keeps the value the failed deploy applied. Declare VisibleToAllUsers to set it.',
    ]);
  });
});

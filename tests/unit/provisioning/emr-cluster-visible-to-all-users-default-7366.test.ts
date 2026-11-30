/**
 * go-to-k/cdkd#7366: CloudFormation documents `false` as `AWS::EMR::Cluster`'s
 * `VisibleToAllUsers` default ("for AWS::EMR::Cluster resources in
 * CloudFormation, the default is false"), while the EMR API's own default for
 * an omitted member is `true`. A create without the property must send `false`,
 * as the update path already does on its removal (#1160).
 */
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

vi.mock('../../../src/utils/logger.js', () => {
  const l = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const child = { ...l, child: vi.fn(function (this: unknown) { return this; }) };
  return { getLogger: () => ({ ...l, child: () => child }) };
});

import { RunJobFlowCommand } from '@aws-sdk/client-emr';
import { EMRClusterProvider } from '../../../src/provisioning/providers/emr-cluster-provider.js';

const PROPS = {
  Name: 'my-emr-cluster',
  ReleaseLabel: 'emr-7.2.0',
  ServiceRole: 'EMR_DefaultRole',
  JobFlowRole: 'EMR_EC2_DefaultRole',
  Instances: {
    Ec2SubnetId: 'subnet-abc',
    MasterInstanceGroup: { InstanceCount: 1, InstanceType: 'm5.xlarge', Name: 'Master' },
  },
};

/**
 * The `VisibleToAllUsers` the create's `RunJobFlow` carried. The send is
 * refused so the create stops right after it: only its input is under test.
 */
async function sentVisibleToAllUsers(
  logicalId: string,
  extra: Record<string, unknown>
): Promise<unknown> {
  mockSend.mockImplementation(() => Promise.reject(new Error('ValidationException: stop here')));
  await new EMRClusterProvider({ pollIntervalMs: 0, maxWaitMs: 5000 })
    .create(logicalId, 'AWS::EMR::Cluster', { ...PROPS, ...extra })
    .catch(() => undefined);
  const run = mockSend.mock.calls.find((c) => c[0] instanceof RunJobFlowCommand);
  expect(run, 'RunJobFlow was sent').toBeDefined();
  const input = (run![0] as RunJobFlowCommand).input;
  expect(Object.keys(input)).toContain('VisibleToAllUsers');
  return input.VisibleToAllUsers;
}

describe('EMRClusterProvider.create VisibleToAllUsers default (#7366)', () => {
  beforeEach(() => {
    mockSend.mockReset();
  });

  // A distinct logical id per case: RunJobFlow's orphan latch is module-global.
  it("sends false when the template omits it, CloudFormation's documented default", async () => {
    expect(await sentVisibleToAllUsers('ClusterOmit', {})).toBe(false);
  });

  it.each([
    [true, true],
    ['true', true],
    [false, false],
    ['false', false],
  ])('sends a declared %j as %j', async (declared, sent) => {
    expect(
      await sentVisibleToAllUsers(`ClusterDeclared${String(declared)}${typeof declared}`, {
        VisibleToAllUsers: declared,
      })
    ).toBe(sent);
  });
});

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
import {
  RunJobFlowCommand,
  TerminateJobFlowsCommand,
  DescribeClusterCommand,
  ListInstanceGroupsCommand,
  ListInstanceFleetsCommand,
  SetTerminationProtectionCommand,
  SetVisibleToAllUsersCommand,
  ModifyClusterCommand,
  AddTagsCommand,
  RemoveTagsCommand,
  PutManagedScalingPolicyCommand,
  RemoveManagedScalingPolicyCommand,
  PutAutoTerminationPolicyCommand,
  RemoveAutoTerminationPolicyCommand,
  ModifyInstanceGroupsCommand,
  ModifyInstanceFleetCommand,
  PutAutoScalingPolicyCommand,
  RemoveAutoScalingPolicyCommand,
  SetUnhealthyNodeReplacementCommand,
  SetKeepJobFlowAliveWhenNoStepsCommand,
  InvalidRequestException,
} from '@aws-sdk/client-emr';
import {
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../../src/utils/error-handler.js';
import { RESOURCE_NOT_FOUND } from '../../../../src/types/resource.js';
import { getLogger } from '../../../../src/utils/logger.js';
import { isMarkedNonRetryable } from '../../../../src/deployment/retryable-errors/marks.js';
import { isRefusedBeforeApplying } from '../../../../src/deployment/prior-attempt-scope.js';

/** The provider's child logger (the mock hands out one object). */
const providerWarn = (): string[] =>
  (getLogger().child('EMRClusterProvider') as unknown as {
    warn: { mock: { calls: unknown[][] } };
  }).warn.mock.calls.map((c) => String(c[0]));

const RESOURCE_TYPE = 'AWS::EMR::Cluster';
const CLUSTER_ID = 'j-1A2B3C4D5E6F7';
const DNS = 'ec2-1-2-3-4.compute-1.amazonaws.com';

const BASE_PROPS = {
  Name: 'my-emr-cluster',
  ReleaseLabel: 'emr-7.2.0',
  ServiceRole: 'EMR_DefaultRole',
  JobFlowRole: 'EMR_EC2_DefaultRole',
  Applications: [{ Name: 'Spark' }],
  Instances: {
    Ec2SubnetId: 'subnet-abc',
    KeepJobFlowAliveWhenNoSteps: true,
    MasterInstanceGroup: {
      InstanceCount: 1,
      InstanceType: 'm5.xlarge',
      Market: 'ON_DEMAND',
      Name: 'Master',
    },
  },
  Tags: [{ Key: 'env', Value: 'test' }],
};

const clusterOf = (state: string, overrides: Record<string, unknown> = {}) => ({
  Cluster: {
    Id: CLUSTER_ID,
    Name: 'my-emr-cluster',
    Status: { State: state, StateChangeReason: { Message: `state is ${state}` } },
    MasterPublicDnsName: DNS,
    ...overrides,
  },
});

function callsOf(commandClass: abstract new (...args: never[]) => object): Array<{
  input: Record<string, unknown>;
}> {
  return mockSend.mock.calls
    .map((c) => c[0] as object)
    .filter((c) => c instanceof commandClass) as Array<{ input: Record<string, unknown> }>;
}

/**
 * Route mockSend by command class name. Array values are a QUEUE — each call
 * consumes the next entry, the last entry repeats. `Error` values reject.
 */
function routeSend(routes: Record<string, unknown>): void {
  const queues = new Map<string, unknown[]>();
  mockSend.mockImplementation((command: object) => {
    const name = command.constructor.name;
    if (!(name in routes)) {
      return Promise.reject(new Error(`Unexpected command: ${name}`));
    }
    let value = routes[name];
    if (typeof value === 'function') value = (value as () => unknown)();
    if (Array.isArray(value)) {
      if (!queues.has(name)) queues.set(name, [...(value as unknown[])]);
      const queue = queues.get(name)!;
      value = queue.length > 1 ? queue.shift() : queue[0];
    }
    if (value instanceof Error) return Promise.reject(value);
    return Promise.resolve(value);
  });
}

function invalidRequest(): InvalidRequestException {
  return new InvalidRequestException({
    message: `Cluster id '${CLUSTER_ID}' is not valid.`,
    $metadata: {},
  });
}

/** A settled `ListInstanceGroups` entry, so a resize wait returns at once. */
function coreGroup(running: number): Record<string, unknown> {
  return taskGroup('ig-core', 'Core', running, 'CORE');
}

function taskGroup(
  id: string,
  name: string,
  running: number,
  type = 'TASK'
): Record<string, unknown> {
  return {
    Id: id,
    Name: name,
    InstanceGroupType: type,
    Status: { State: 'RUNNING' },
    RunningInstanceCount: running,
  };
}

function newProvider(overrides: { maxWaitMs?: number } = {}): EMRClusterProvider {
  return new EMRClusterProvider({ pollIntervalMs: 0, maxWaitMs: overrides.maxWaitMs ?? 5000 });
}

describe('EMRClusterProvider create', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('runs RunJobFlow, polls STARTING → BOOTSTRAPPING → WAITING, returns attributes', async () => {
    routeSend({
      RunJobFlowCommand: { JobFlowId: CLUSTER_ID },
      DescribeClusterCommand: [
        clusterOf('STARTING'),
        clusterOf('BOOTSTRAPPING'),
        clusterOf('WAITING'),
      ],
    });

    const result = await newProvider().create('MyCluster', RESOURCE_TYPE, { ...BASE_PROPS });

    expect(result.physicalId).toBe(CLUSTER_ID);
    expect(result.attributes).toEqual({ Id: CLUSTER_ID, MasterPublicDNS: DNS });
  });

  it('sends MonitoringConfiguration and SessionEnabled on RunJobFlow (go-to-k/cdkd#5824)', async () => {
    routeSend({
      RunJobFlowCommand: { JobFlowId: CLUSTER_ID },
      DescribeClusterCommand: [clusterOf('WAITING')],
    });
    await newProvider().create('MyCluster', RESOURCE_TYPE, {
      ...BASE_PROPS,
      MonitoringConfiguration: {
        CloudWatchLogConfiguration: {
          // CloudFormation coerces a scalar; a template string reaches the wire as a boolean.
          Enabled: 'true',
          LogGroupName: '/aws/emr/c',
          LogStreamNamePrefix: 'p',
          EncryptionKeyArn: 'arn:aws:kms:us-east-1:123456789012:key/k',
          LogTypes: { STEP_LOGS: ['stdout', 'stderr'], SPARK_DRIVER: ['stderr'] },
        },
      },
      SessionEnabled: 'false',
    });
    const input = callsOf(RunJobFlowCommand)[0]!.input;
    expect(input['MonitoringConfiguration']).toEqual({
      CloudWatchLogConfiguration: {
        Enabled: true,
        LogGroupName: '/aws/emr/c',
        LogStreamNamePrefix: 'p',
        EncryptionKeyArn: 'arn:aws:kms:us-east-1:123456789012:key/k',
        LogTypes: { STEP_LOGS: ['stdout', 'stderr'], SPARK_DRIVER: ['stderr'] },
      },
    });
    expect(input['SessionEnabled']).toBe(false);
  });

  it.each([
    [
      'under CloudWatchLogConfiguration',
      { CloudWatchLogConfiguration: { Enabled: true, LogGroupNmae: '/typo' } },
      'MonitoringConfiguration.CloudWatchLogConfiguration.LogGroupNmae',
    ],
    [
      'directly under MonitoringConfiguration',
      { CloudWatchLogConfiguration: { Enabled: true }, S3LoggingConfiguration: {} },
      'MonitoringConfiguration.S3LoggingConfiguration',
    ],
  ])(
    'refuses a MonitoringConfiguration key %s before any call (go-to-k/cdkd#5824)',
    async (_where, monitoring, path) => {
      routeSend({});
      const err = await newProvider()
        .create('MyCluster', RESOURCE_TYPE, { ...BASE_PROPS, MonitoringConfiguration: monitoring })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ProvisioningError);
      expect((err as Error).message).toContain(
        `${path} is not a CloudFormation property of AWS::EMR::Cluster`
      );
      expect(mockSend).not.toHaveBeenCalled();
    }
  );

  it('drops an unknown MonitoringConfiguration key with a warning on a state replay (go-to-k/cdkd#5824)', async () => {
    routeSend({
      RunJobFlowCommand: { JobFlowId: CLUSTER_ID },
      DescribeClusterCommand: [clusterOf('WAITING')],
    });
    await newProvider().create(
      'MyCluster',
      RESOURCE_TYPE,
      {
        ...BASE_PROPS,
        MonitoringConfiguration: {
          CloudWatchLogConfiguration: { Enabled: true, LogGroupNmae: '/typo' },
        },
      },
      { replayingState: true }
    );
    expect(callsOf(RunJobFlowCommand)[0]!.input['MonitoringConfiguration']).toEqual({
      CloudWatchLogConfiguration: { Enabled: true },
    });
    expect(
      providerWarn().some(
        (line) =>
          line.includes('MonitoringConfiguration.CloudWatchLogConfiguration.LogGroupNmae') &&
          line.includes("Dropped from the rollback's RunJobFlow")
      )
    ).toBe(true);
  });

  it.each([
    ['True', true],
    ['FALSE', false],
  ] as const)(
    'reads a SessionEnabled of %s case-insensitively, as CloudFormation does (go-to-k/cdkd#5824)',
    async (spelled, expected) => {
      routeSend({
        RunJobFlowCommand: { JobFlowId: CLUSTER_ID },
        DescribeClusterCommand: [clusterOf('WAITING')],
      });
      await newProvider().create('MyCluster', RESOURCE_TYPE, {
        ...BASE_PROPS,
        SessionEnabled: spelled,
      });
      expect(callsOf(RunJobFlowCommand)[0]!.input['SessionEnabled']).toBe(expected);
    }
  );

  it('sends neither MonitoringConfiguration nor SessionEnabled when the template omits them (go-to-k/cdkd#5824)', async () => {
    routeSend({
      RunJobFlowCommand: { JobFlowId: CLUSTER_ID },
      DescribeClusterCommand: [clusterOf('WAITING')],
    });
    await newProvider().create('MyCluster', RESOURCE_TYPE, { ...BASE_PROPS });
    const input = callsOf(RunJobFlowCommand)[0]!.input;
    expect(input['MonitoringConfiguration']).toBeUndefined();
    expect(input['SessionEnabled']).toBeUndefined();
  });

  it.each([
    ['a template create', undefined],
    ['a state replay', { replayingState: true }],
  ] as const)(
    'keeps a cluster alive when %s omits KeepJobFlowAliveWhenNoSteps, and fills no other member (go-to-k/cdkd#9002)',
    async (_label, context) => {
      routeSend({
        RunJobFlowCommand: { JobFlowId: CLUSTER_ID },
        DescribeClusterCommand: [clusterOf('WAITING')],
      });
      await newProvider().create(
        'MyCluster',
        RESOURCE_TYPE,
        {
          Name: 'c',
          Instances: { MasterInstanceGroup: { InstanceCount: 1, InstanceType: 'm5.xlarge' } },
        },
        context
      );
      expect(callsOf(RunJobFlowCommand)[0]!.input).toEqual({
        Name: 'c',
        Instances: {
          KeepJobFlowAliveWhenNoSteps: true,
          InstanceGroups: [{ InstanceRole: 'MASTER', InstanceCount: 1, InstanceType: 'm5.xlarge' }],
        },
      });
    }
  );

  it.each([
    [false, false],
    ['false', false],
    [true, true],
    ['true', true],
  ])('sends a declared KeepJobFlowAliveWhenNoSteps of %j as %j (go-to-k/cdkd#9002)', async (declared, sent) => {
    routeSend({
      RunJobFlowCommand: { JobFlowId: CLUSTER_ID },
      DescribeClusterCommand: [clusterOf('RUNNING')],
    });
    await newProvider().create('MyCluster', RESOURCE_TYPE, {
      ...BASE_PROPS,
      Instances: { KeepJobFlowAliveWhenNoSteps: declared },
    });
    const instances = callsOf(RunJobFlowCommand)[0]!.input['Instances'] as Record<string, unknown>;
    expect(instances['KeepJobFlowAliveWhenNoSteps']).toBe(sent);
  });

  it('accepts RUNNING as a create-ready state', async () => {
    routeSend({
      RunJobFlowCommand: { JobFlowId: CLUSTER_ID },
      DescribeClusterCommand: [clusterOf('RUNNING')],
    });
    const result = await newProvider().create('MyCluster', RESOURCE_TYPE, { ...BASE_PROPS });
    expect(result.physicalId).toBe(CLUSTER_ID);
  });

  it('maps role-keyed CFn instance groups to a flat InstanceGroups array with InstanceRole', async () => {
    routeSend({
      RunJobFlowCommand: { JobFlowId: CLUSTER_ID },
      DescribeClusterCommand: [clusterOf('WAITING')],
    });

    await newProvider().create('MyCluster', RESOURCE_TYPE, {
      ...BASE_PROPS,
      Instances: {
        Ec2SubnetId: 'subnet-abc',
        MasterInstanceGroup: { InstanceCount: 1, InstanceType: 'm5.xlarge' },
        CoreInstanceGroup: { InstanceCount: 2, InstanceType: 'm5.xlarge' },
        TaskInstanceGroups: [{ InstanceCount: 3, InstanceType: 'm5.2xlarge' }],
      },
    });

    const input = callsOf(RunJobFlowCommand)[0]!.input;
    const groups = (input['Instances'] as { InstanceGroups: Array<Record<string, unknown>> })
      .InstanceGroups;
    expect(groups.map((g) => [g['InstanceRole'], g['InstanceCount']])).toEqual([
      ['MASTER', 1],
      ['CORE', 2],
      ['TASK', 3],
    ]);
    expect((input['Instances'] as Record<string, unknown>)['Ec2SubnetId']).toBe('subnet-abc');
  });

  it('maps role-keyed CFn instance fleets to a flat InstanceFleets array with InstanceFleetType', async () => {
    routeSend({
      RunJobFlowCommand: { JobFlowId: CLUSTER_ID },
      DescribeClusterCommand: [clusterOf('WAITING')],
    });

    await newProvider().create('MyCluster', RESOURCE_TYPE, {
      ...BASE_PROPS,
      Instances: {
        Ec2SubnetIds: ['subnet-abc'],
        MasterInstanceFleet: {
          TargetOnDemandCapacity: 1,
          InstanceTypeConfigs: [{ InstanceType: 'm5.xlarge' }],
        },
        CoreInstanceFleet: { TargetSpotCapacity: 2 },
      },
    });

    const input = callsOf(RunJobFlowCommand)[0]!.input;
    const fleets = (input['Instances'] as { InstanceFleets: Array<Record<string, unknown>> })
      .InstanceFleets;
    expect(fleets.map((f) => f['InstanceFleetType'])).toEqual(['MASTER', 'CORE']);
    expect(fleets[0]!['TargetOnDemandCapacity']).toBe(1);
    expect(fleets[1]!['TargetSpotCapacity']).toBe(2);
  });

  it('renames ConfigurationProperties / StepProperties to the SDK Properties member on RunJobFlow (issue #1383)', async () => {
    routeSend({
      RunJobFlowCommand: { JobFlowId: CLUSTER_ID },
      DescribeClusterCommand: [clusterOf('WAITING')],
    });

    await newProvider().create('MyCluster', RESOURCE_TYPE, {
      ...BASE_PROPS,
      Configurations: [
        {
          Classification: 'spark-defaults',
          ConfigurationProperties: { 'spark.executor.memory': '4g' },
        },
      ],
      Steps: [
        {
          Name: 'my-step',
          ActionOnFailure: 'CONTINUE',
          HadoopJarStep: {
            Jar: 's3://bucket/job.jar',
            StepProperties: [{ Key: 'k', Value: 'v' }],
          },
        },
      ],
      Instances: {
        Ec2SubnetId: 'subnet-abc',
        MasterInstanceGroup: {
          InstanceCount: 1,
          InstanceType: 'm5.xlarge',
          Configurations: [
            { Classification: 'yarn-site', ConfigurationProperties: { 'yarn.a': 'b' } },
          ],
        },
      },
    });

    const input = callsOf(RunJobFlowCommand)[0]!.input;
    expect(input['Configurations']).toEqual([
      { Classification: 'spark-defaults', Properties: { 'spark.executor.memory': '4g' } },
    ]);
    expect(input['Steps']).toEqual([
      {
        Name: 'my-step',
        ActionOnFailure: 'CONTINUE',
        HadoopJarStep: {
          Jar: 's3://bucket/job.jar',
          Properties: [{ Key: 'k', Value: 'v' }],
        },
      },
    ]);
    const groups = (input['Instances'] as { InstanceGroups: Array<Record<string, unknown>> })
      .InstanceGroups;
    expect(groups[0]!['Configurations']).toEqual([
      { Classification: 'yarn-site', Properties: { 'yarn.a': 'b' } },
    ]);
  });

  it('renames per-instance-type-config Configurations inside an instance fleet (issue #1383)', async () => {
    routeSend({
      RunJobFlowCommand: { JobFlowId: CLUSTER_ID },
      DescribeClusterCommand: [clusterOf('WAITING')],
    });

    await newProvider().create('MyCluster', RESOURCE_TYPE, {
      ...BASE_PROPS,
      Instances: {
        Ec2SubnetIds: ['subnet-abc'],
        MasterInstanceFleet: {
          TargetOnDemandCapacity: 1,
          InstanceTypeConfigs: [
            {
              InstanceType: 'm5.xlarge',
              Configurations: [
                { Classification: 'hive-site', ConfigurationProperties: { 'hive.a': 'b' } },
              ],
            },
          ],
        },
      },
    });

    const input = callsOf(RunJobFlowCommand)[0]!.input;
    const fleets = (input['Instances'] as { InstanceFleets: Array<Record<string, unknown>> })
      .InstanceFleets;
    expect(fleets[0]!['InstanceTypeConfigs']).toEqual([
      {
        InstanceType: 'm5.xlarge',
        Configurations: [{ Classification: 'hive-site', Properties: { 'hive.a': 'b' } }],
      },
    ]);
  });

  it('errors and best-effort terminates when the cluster reaches a terminal state during create', async () => {
    routeSend({
      RunJobFlowCommand: { JobFlowId: CLUSTER_ID },
      DescribeClusterCommand: [clusterOf('STARTING'), clusterOf('TERMINATED_WITH_ERRORS')],
      SetTerminationProtectionCommand: {},
      TerminateJobFlowsCommand: {},
    });

    await expect(newProvider().create('MyCluster', RESOURCE_TYPE, { ...BASE_PROPS })).rejects.toThrow(
      ProvisioningError
    );
    // Rolled back to avoid billing: flip protection off, then terminate.
    expect(callsOf(TerminateJobFlowsCommand)).toHaveLength(1);
    expect(callsOf(TerminateJobFlowsCommand)[0]!.input['JobFlowIds']).toEqual([CLUSTER_ID]);
    const names = mockSend.mock.calls.map((c) => (c[0] as object).constructor.name);
    expect(names.indexOf('SetTerminationProtectionCommand')).toBeLessThan(
      names.indexOf('TerminateJobFlowsCommand')
    );
  });

  it('errors when RunJobFlow returns no JobFlowId (and does not attempt a rollback terminate)', async () => {
    routeSend({ RunJobFlowCommand: {} });
    await expect(newProvider().create('MyCluster', RESOURCE_TYPE, { ...BASE_PROPS })).rejects.toThrow(
      /returned no JobFlowId/
    );
    expect(callsOf(TerminateJobFlowsCommand)).toHaveLength(0);
  });

  it('rejects an unsupported resource type', async () => {
    await expect(newProvider().create('X', 'AWS::S3::Bucket', {})).rejects.toThrow(
      /Unsupported resource type/
    );
  });

  it('getMinResourceTimeoutMs reports the polling ceiling', () => {
    expect(newProvider({ maxWaitMs: 12345 }).getMinResourceTimeoutMs()).toBe(12345);
  });
});

describe('EMRClusterProvider update', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('is a no-op when nothing mutable changed', async () => {
    const result = await newProvider().update(
      'MyCluster',
      CLUSTER_ID,
      RESOURCE_TYPE,
      { ...BASE_PROPS },
      { ...BASE_PROPS }
    );
    expect(result).toEqual({ physicalId: CLUSTER_ID, wasReplaced: false });
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('flips SetTerminationProtection when only Instances.TerminationProtected changed', async () => {
    routeSend({
      SetTerminationProtectionCommand: {},
      DescribeClusterCommand: clusterOf('WAITING'),
    });
    const prev = { ...BASE_PROPS, Instances: { ...BASE_PROPS.Instances, TerminationProtected: false } };
    const next = { ...BASE_PROPS, Instances: { ...BASE_PROPS.Instances, TerminationProtected: true } };

    const result = await newProvider().update('MyCluster', CLUSTER_ID, RESOURCE_TYPE, next, prev);

    expect(result.wasReplaced).toBe(false);
    expect(callsOf(SetTerminationProtectionCommand)[0]!.input).toEqual({
      JobFlowIds: [CLUSTER_ID],
      TerminationProtected: true,
    });
  });

  // go-to-k/cdkd#9002: CloudFormation reads an omitted member as true, so it
  // replaces only on a move to or from false.
  describe('Instances.KeepJobFlowAliveWhenNoSteps on update', () => {
    const withKeepAlive = (value?: unknown): Record<string, unknown> => {
      const { KeepJobFlowAliveWhenNoSteps: _dropped, ...rest } = BASE_PROPS.Instances;
      return {
        ...BASE_PROPS,
        Instances: { ...rest, ...(value !== undefined && { KeepJobFlowAliveWhenNoSteps: value }) },
      };
    };
    const run = (next: unknown, prev: unknown) =>
      newProvider().update(
        'MyCluster',
        CLUSTER_ID,
        RESOURCE_TYPE,
        withKeepAlive(next),
        withKeepAlive(prev)
      );

    it.each([true, 'true'])('a newly declared %s is applied in place', async (value) => {
      // An older cdkd made this cluster auto-terminating, so the call is not redundant.
      routeSend({
        SetKeepJobFlowAliveWhenNoStepsCommand: {},
        DescribeClusterCommand: clusterOf('WAITING'),
      });
      const result = await run(value, undefined);
      expect(result.wasReplaced).toBe(false);
      expect(callsOf(SetKeepJobFlowAliveWhenNoStepsCommand).map((c) => c.input)).toEqual([
        { JobFlowIds: [CLUSTER_ID], KeepJobFlowAliveWhenNoSteps: true },
      ]);
    });

    // Measured: SetKeepJobFlowAliveWhenNoSteps succeeds on a TERMINATED cluster and changes nothing.
    it.each(['TERMINATING', 'TERMINATED', 'TERMINATED_WITH_ERRORS'])(
      'a newly declared true is refused, naming the replacement, once the cluster is %s',
      async (state) => {
        routeSend({
          SetKeepJobFlowAliveWhenNoStepsCommand: {},
          DescribeClusterCommand: clusterOf(state),
        });
        const err = await newProvider()
          .update(
            'MyCluster',
            CLUSTER_ID,
            RESOURCE_TYPE,
            { ...withKeepAlive(true), Tags: [{ Key: 'env', Value: 'new' }] },
            withKeepAlive()
          )
          .catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ResourceUpdateNotSupportedError);
        expect((err as Error).message).toContain('has already ended');
        expect((err as Error).message).toContain('--replace');
        expect(mockSend).toHaveBeenCalledTimes(1);
      }
    );

    const replaying = (observed?: boolean) => ({
      replayingState: true,
      restoredObservedProperties: { Instances: { KeepJobFlowAliveWhenNoSteps: observed } },
    });

    // `false` ends an idle cluster at once, and the recorded reading can be stale.
    it.each([
      [false, 1],
      [true, 0],
      [undefined, 1],
    ])(
      'a rollback of an added true, observed %s before, never sends false and warns %i times',
      async (observed, count) => {
        const kept = () =>
          providerWarn().filter((line) => line.includes('--auto-terminate')).length;
        const before = kept();
        routeSend({
          SetKeepJobFlowAliveWhenNoStepsCommand: {},
          AddTagsCommand: {},
          DescribeClusterCommand: clusterOf('WAITING'),
        });
        for (const Tags of [undefined, [{ Key: 'env', Value: 'old' }]]) {
          await newProvider().update(
            'MyCluster',
            CLUSTER_ID,
            RESOURCE_TYPE,
            { ...withKeepAlive(), ...(Tags && { Tags }) },
            withKeepAlive(true),
            replaying(observed)
          );
        }
        expect(callsOf(SetKeepJobFlowAliveWhenNoStepsCommand)).toEqual([]);
        expect(kept() - before).toBe(count * 2);
      }
    );

    it.each([
      [false, "cdkd's record says"],
      [undefined, 'cdkd has no record of whether'],
    ])('the auto-termination warning, observed %s before, claims only what is known', async (observed, text) => {
      const from = providerWarn().length;
      await newProvider().update(
        'MyCluster',
        CLUSTER_ID,
        RESOURCE_TYPE,
        withKeepAlive(),
        withKeepAlive(true),
        observed === undefined ? { replayingState: true } : replaying(observed)
      );
      const line = providerWarn().slice(from).find((l) => l.includes('--auto-terminate'));
      expect(line).toContain(text);
      expect(line).toContain('may have turned this off');
      expect(line).toContain('may stay up and be billed');
    });

    const withAutoTerminate = (value: boolean) => {
      const { Cluster } = clusterOf('WAITING') as { Cluster: Record<string, unknown> };
      return { Cluster: { ...Cluster, AutoTerminate: value } };
    };
    const denied = Object.assign(new Error('not authorized'), { name: 'AccessDeniedException' });

    it('a newly declared true sends nothing to a cluster that already stays alive', async () => {
      routeSend({
        SetKeepJobFlowAliveWhenNoStepsCommand: denied,
        DescribeClusterCommand: withAutoTerminate(false),
      });
      expect((await run(true, undefined)).wasReplaced).toBe(false);
      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    it.each<[string, unknown, number]>([
      ['shows it stays alive', withAutoTerminate(false), 0],
      ['shows auto-termination on', withAutoTerminate(true), 1],
      ['fails', new Error('Throttled'), 1],
    ])('a rollback of a removed true restores the tags when the read %s', async (_label, read, sent) => {
      routeSend({
        SetKeepJobFlowAliveWhenNoStepsCommand: sent === 0 ? denied : {},
        AddTagsCommand: {},
        DescribeClusterCommand: read,
      });
      await newProvider().update(
        'MyCluster',
        CLUSTER_ID,
        RESOURCE_TYPE,
        { ...withKeepAlive(true), Tags: [{ Key: 'env', Value: 'old' }] },
        withKeepAlive(),
        replaying(true)
      );
      expect(callsOf(SetKeepJobFlowAliveWhenNoStepsCommand)).toHaveLength(sent);
      expect(callsOf(AddTagsCommand)).toHaveLength(1);
    });

    const steps = [{ Name: 'one', HadoopJarStep: { Jar: 'command-runner.jar' } }];

    it.each([
      [false, steps, false],
      [false, undefined, true],
      [false, [], true],
      [true, steps, true],
      [undefined, steps, true],
    ])('a rollback re-create, observed %s before with steps %j, sends %s', async (observed, Steps, sent) => {
      routeSend({
        RunJobFlowCommand: { JobFlowId: CLUSTER_ID },
        DescribeClusterCommand: clusterOf('RUNNING'),
      });
      await newProvider().create(
        'MyCluster',
        RESOURCE_TYPE,
        { ...withKeepAlive(), ...(Steps && { Steps }) },
        replaying(observed)
      );
      const instances = callsOf(RunJobFlowCommand)[0]!.input['Instances'] as Record<string, unknown>;
      expect(instances['KeepJobFlowAliveWhenNoSteps']).toBe(sent);
    });

    it('a rollback that restores a declared true is not refused on an ended cluster', async () => {
      routeSend({
        SetKeepJobFlowAliveWhenNoStepsCommand: {},
        DescribeClusterCommand: clusterOf('TERMINATED'),
      });
      const result = await newProvider().update(
        'MyCluster',
        CLUSTER_ID,
        RESOURCE_TYPE,
        withKeepAlive(true),
        withKeepAlive(),
        replaying()
      );
      expect(result.wasReplaced).toBe(false);
    });

    it('a cluster that ends between the check and the setter fails the update', async () => {
      routeSend({
        SetKeepJobFlowAliveWhenNoStepsCommand: {},
        DescribeClusterCommand: [clusterOf('RUNNING'), clusterOf('TERMINATING')],
      });
      await expect(run(true, undefined)).rejects.toThrow('ended during this update');
      expect(callsOf(SetKeepJobFlowAliveWhenNoStepsCommand)).toHaveLength(1);
    });

    it.each([
      ['fails', new Error('Throttled')],
      ['is empty', {}],
    ])('warns when the read after the setter %s', async (_label, read) => {
      const unconfirmed = () =>
        providerWarn().filter((line) => line.includes('could not be read afterwards')).length;
      const before = unconfirmed();
      routeSend({
        SetKeepJobFlowAliveWhenNoStepsCommand: {},
        DescribeClusterCommand: [clusterOf('RUNNING'), read],
      });
      await run(true, undefined);
      expect(unconfirmed() - before).toBe(1);
    });

    it('a cluster the describe cannot find is not called ended', async () => {
      routeSend({
        SetKeepJobFlowAliveWhenNoStepsCommand: new Error('Cluster id is not valid.'),
        DescribeClusterCommand: new InvalidRequestException({
          message: 'Cluster id is not valid.',
          $metadata: {},
        }),
      });
      const err = await run(true, undefined).catch((e: unknown) => e);
      expect((err as Error).message).toContain('Cluster id is not valid.');
      expect(err).not.toBeInstanceOf(ResourceUpdateNotSupportedError);
    });

    it('an ended cluster recorded as protected still gets the plain replacement command', async () => {
      routeSend({ DescribeClusterCommand: clusterOf('TERMINATED') });
      const protect = (p: Record<string, unknown>) => ({
        ...p,
        Instances: { ...(p['Instances'] as object), TerminationProtected: true },
      });
      const err = await newProvider()
        .update('MyCluster', CLUSTER_ID, RESOURCE_TYPE, protect(withKeepAlive(true)), protect(withKeepAlive()))
        .catch((e: unknown) => e);
      expect((err as Error).message).toContain('--replace');
      expect((err as Error).message).not.toContain('modify-cluster-attributes');
    });

    it('a null member is created as omitted', async () => {
      routeSend({
        RunJobFlowCommand: { JobFlowId: CLUSTER_ID },
        DescribeClusterCommand: clusterOf('WAITING'),
      });
      await newProvider().create('MyCluster', RESOURCE_TYPE, withKeepAlive(null));
      const sent = callsOf(RunJobFlowCommand)[0]!.input['Instances'] as Record<string, unknown>;
      expect(sent['KeepJobFlowAliveWhenNoSteps']).toBe(true);
    });

    it('a removed true is a no-op', async () => {
      expect(await run(undefined, true)).toEqual({ physicalId: CLUSTER_ID, wasReplaced: false });
      expect(mockSend).not.toHaveBeenCalled();
    });

    it.each([
      ['removed false', undefined, false],
      ['added false', false, undefined],
      ['false to true', true, false],
    ])('%s is refused in place', async (_label, next, prev) => {
      const err = await run(next, prev).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ResourceUpdateNotSupportedError);
      expect((err as Error).message).toContain('Instances.KeepJobFlowAliveWhenNoSteps');
      expect(mockSend).not.toHaveBeenCalled();
    });
  });

  // go-to-k/cdkd#5418: a replacing member recorded as its `{{resolve:...}}`
  // reference and handed here resolved is unchanged, as at the top level.
  describe('a secret-referenced Instances member beside a TerminationProtected toggle', () => {
    const REF = '{{resolve:secretsmanager:emr-key:SecretString:name}}';
    const prev = {
      ...BASE_PROPS,
      Instances: { ...BASE_PROPS.Instances, Ec2KeyName: REF, TerminationProtected: false },
    };
    const next = {
      ...BASE_PROPS,
      Instances: { ...BASE_PROPS.Instances, Ec2KeyName: 'resolved-key', TerminationProtected: true },
    };
    const maskSecrets = (text: string): string => text.split('resolved-key').join('***');

    it('applies the toggle when the member only resolves its recorded reference', async () => {
      routeSend({
        SetTerminationProtectionCommand: {},
        DescribeClusterCommand: clusterOf('WAITING'),
      });
      const result = await newProvider().update('MyCluster', CLUSTER_ID, RESOURCE_TYPE, next, prev, {
        maskSecrets,
      });
      expect(result.wasReplaced).toBe(false);
      expect(callsOf(SetTerminationProtectionCommand)[0]!.input['TerminationProtected']).toBe(true);
    });

    it('still refuses when the value is not one the masker resolved', async () => {
      const err = await newProvider()
        .update('MyCluster', CLUSTER_ID, RESOURCE_TYPE, next, prev)
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ResourceUpdateNotSupportedError);
      expect((err as Error).message).toContain('Instances.Ec2KeyName cannot be updated in place');
      expect(mockSend).not.toHaveBeenCalled();
    });

    // go-to-k/cdkd#5422 (#5424 review): an in-place member behind a resolved
    // reference is still applied, from the raw desired value.
    it('applies an in-place member that only resolves a reference, never dropping it', async () => {
      routeSend({
        ListInstanceGroupsCommand: { InstanceGroups: [coreGroup(3)] },
        ModifyInstanceGroupsCommand: {},
        DescribeClusterCommand: clusterOf('WAITING'),
      });
      const core = (count: unknown) => ({ InstanceCount: count, InstanceType: 'm5.xlarge' });
      await newProvider().update(
        'MyCluster',
        CLUSTER_ID,
        RESOURCE_TYPE,
        { ...BASE_PROPS, Instances: { ...BASE_PROPS.Instances, CoreInstanceGroup: core('3') } },
        { ...BASE_PROPS, Instances: { ...BASE_PROPS.Instances, CoreInstanceGroup: core(REF) } },
        { maskSecrets: (text: string) => text.split('3').join('***') }
      );
      expect(callsOf(ModifyInstanceGroupsCommand)[0]!.input['InstanceGroups']).toEqual([
        { InstanceGroupId: 'ig-core', InstanceCount: 3 },
      ]);
    });

    // go-to-k/cdkd#5422 (#5424 review): a member whose REPLACING part only
    // resolves its recorded reference, beside an in-place change, is applied in
    // place instead of refused as a replacement.
    it('applies the in-place change of a member whose replacing part only resolves a reference', async () => {
      routeSend({
        ListInstanceGroupsCommand: { InstanceGroups: [coreGroup(2)] },
        ModifyInstanceGroupsCommand: {},
        DescribeClusterCommand: clusterOf('WAITING'),
      });
      const core = (type: string, count: number) => ({ InstanceCount: count, InstanceType: type });
      await newProvider().update(
        'MyCluster',
        CLUSTER_ID,
        RESOURCE_TYPE,
        { ...BASE_PROPS, Instances: { ...BASE_PROPS.Instances, CoreInstanceGroup: core('resolved-key', 2) } },
        { ...BASE_PROPS, Instances: { ...BASE_PROPS.Instances, CoreInstanceGroup: core(REF, 1) } },
        { maskSecrets }
      );
      expect(callsOf(ModifyInstanceGroupsCommand)[0]!.input['InstanceGroups']).toEqual([
        { InstanceGroupId: 'ig-core', InstanceCount: 2 },
      ]);
    });
  });

  it('reads an absent Instances block as empty: a lone TerminationProtected is applied', async () => {
    routeSend({ SetTerminationProtectionCommand: {}, DescribeClusterCommand: clusterOf('WAITING') });
    const { Instances: _omitted, ...withoutInstances } = BASE_PROPS;
    const result = await newProvider().update(
      'MyCluster',
      CLUSTER_ID,
      RESOURCE_TYPE,
      { ...withoutInstances, Instances: { TerminationProtected: true } },
      withoutInstances
    );
    expect(result.wasReplaced).toBe(false);
    expect(callsOf(SetTerminationProtectionCommand)[0]!.input['TerminationProtected']).toBe(true);
  });

  it('names the Instances block whole when a side is not an object', async () => {
    const err = await newProvider()
      .update(
        'MyCluster',
        CLUSTER_ID,
        RESOURCE_TYPE,
        { ...BASE_PROPS, Instances: 'not-an-object' },
        { ...BASE_PROPS }
      )
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ResourceUpdateNotSupportedError);
    expect((err as Error).message).toContain(
      "AWS EMR Cluster's Instances block cannot be updated in place"
    );
  });

  it('sends SetVisibleToAllUsers on a VisibleToAllUsers change', async () => {
    routeSend({ SetVisibleToAllUsersCommand: {}, DescribeClusterCommand: clusterOf('WAITING') });
    await newProvider().update(
      'MyCluster',
      CLUSTER_ID,
      RESOURCE_TYPE,
      { ...BASE_PROPS, VisibleToAllUsers: false },
      { ...BASE_PROPS, VisibleToAllUsers: true }
    );
    expect(callsOf(SetVisibleToAllUsersCommand)[0]!.input).toEqual({
      JobFlowIds: [CLUSTER_ID],
      VisibleToAllUsers: false,
    });
  });

  it('sends ModifyCluster on a StepConcurrencyLevel change', async () => {
    routeSend({ ModifyClusterCommand: {}, DescribeClusterCommand: clusterOf('WAITING') });
    await newProvider().update(
      'MyCluster',
      CLUSTER_ID,
      RESOURCE_TYPE,
      { ...BASE_PROPS, StepConcurrencyLevel: 5 },
      { ...BASE_PROPS, StepConcurrencyLevel: 1 }
    );
    expect(callsOf(ModifyClusterCommand)[0]!.input).toEqual({
      ClusterId: CLUSTER_ID,
      StepConcurrencyLevel: 5,
    });
  });

  it('puts a managed-scaling policy when added, removes it when cleared', async () => {
    routeSend({
      PutManagedScalingPolicyCommand: {},
      RemoveManagedScalingPolicyCommand: {},
      DescribeClusterCommand: clusterOf('WAITING'),
    });
    const policy = { ComputeLimits: { UnitType: 'Instances', MinimumCapacityUnits: 1, MaximumCapacityUnits: 4 } };

    await newProvider().update(
      'MyCluster',
      CLUSTER_ID,
      RESOURCE_TYPE,
      { ...BASE_PROPS, ManagedScalingPolicy: policy },
      { ...BASE_PROPS }
    );
    expect(callsOf(PutManagedScalingPolicyCommand)[0]!.input['ManagedScalingPolicy']).toMatchObject({
      ComputeLimits: { MinimumCapacityUnits: 1, MaximumCapacityUnits: 4 },
    });

    vi.clearAllMocks();
    routeSend({
      RemoveManagedScalingPolicyCommand: {},
      DescribeClusterCommand: clusterOf('WAITING'),
    });
    await newProvider().update(
      'MyCluster',
      CLUSTER_ID,
      RESOURCE_TYPE,
      { ...BASE_PROPS },
      { ...BASE_PROPS, ManagedScalingPolicy: policy }
    );
    expect(callsOf(RemoveManagedScalingPolicyCommand)).toHaveLength(1);
  });

  it('puts an auto-termination policy when added, removes it when cleared', async () => {
    routeSend({
      PutAutoTerminationPolicyCommand: {},
      DescribeClusterCommand: clusterOf('WAITING'),
    });
    await newProvider().update(
      'MyCluster',
      CLUSTER_ID,
      RESOURCE_TYPE,
      { ...BASE_PROPS, AutoTerminationPolicy: { IdleTimeout: 3600 } },
      { ...BASE_PROPS }
    );
    expect(callsOf(PutAutoTerminationPolicyCommand)[0]!.input['AutoTerminationPolicy']).toEqual({
      IdleTimeout: 3600,
    });

    vi.clearAllMocks();
    routeSend({
      RemoveAutoTerminationPolicyCommand: {},
      DescribeClusterCommand: clusterOf('WAITING'),
    });
    await newProvider().update(
      'MyCluster',
      CLUSTER_ID,
      RESOURCE_TYPE,
      { ...BASE_PROPS },
      { ...BASE_PROPS, AutoTerminationPolicy: { IdleTimeout: 3600 } }
    );
    expect(callsOf(RemoveAutoTerminationPolicyCommand)).toHaveLength(1);
  });

  it('applies a Tags diff via RemoveTags then AddTags (full-tag-removal handled)', async () => {
    routeSend({
      AddTagsCommand: {},
      RemoveTagsCommand: {},
      DescribeClusterCommand: clusterOf('WAITING'),
    });
    await newProvider().update(
      'MyCluster',
      CLUSTER_ID,
      RESOURCE_TYPE,
      { ...BASE_PROPS, Tags: [{ Key: 'team', Value: 'data' }] },
      { ...BASE_PROPS, Tags: [{ Key: 'env', Value: 'test' }] }
    );
    expect(callsOf(RemoveTagsCommand)[0]!.input).toEqual({ ResourceId: CLUSTER_ID, TagKeys: ['env'] });
    expect(callsOf(AddTagsCommand)[0]!.input).toEqual({
      ResourceId: CLUSTER_ID,
      Tags: [{ Key: 'team', Value: 'data' }],
    });
  });

  it('removes all tags when the desired tag set is empty', async () => {
    routeSend({ RemoveTagsCommand: {}, DescribeClusterCommand: clusterOf('WAITING') });
    await newProvider().update(
      'MyCluster',
      CLUSTER_ID,
      RESOURCE_TYPE,
      { ...BASE_PROPS, Tags: [] },
      { ...BASE_PROPS, Tags: [{ Key: 'env', Value: 'test' }] }
    );
    expect(callsOf(RemoveTagsCommand)[0]!.input['TagKeys']).toEqual(['env']);
    expect(callsOf(AddTagsCommand)).toHaveLength(0);
  });

  it('refuses an immutable Instances sub-field change with a --replace pointer', async () => {
    const prev = { ...BASE_PROPS };
    const next = {
      ...BASE_PROPS,
      Instances: {
        ...BASE_PROPS.Instances,
        MasterInstanceGroup: { InstanceCount: 1, InstanceType: 'm5.2xlarge' },
      },
    };
    await expect(
      newProvider().update('MyCluster', CLUSTER_ID, RESOURCE_TYPE, next, prev)
    ).rejects.toThrow(ResourceUpdateNotSupportedError);
    expect(mockSend).not.toHaveBeenCalled();
  });

  // go-to-k/cdkd#5418: the diff replaces the cluster for a replacing member, so
  // this refusal is defence in depth and says what CloudFormation does.
  it('refuses a replacing Instances member as a CloudFormation replacement', async () => {
    const next = {
      ...BASE_PROPS,
      Instances: { ...BASE_PROPS.Instances, AdditionalMasterSecurityGroups: ['sg-extra'] },
    };
    const err = await newProvider()
      .update('MyCluster', CLUSTER_ID, RESOURCE_TYPE, next, { ...BASE_PROPS })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ResourceUpdateNotSupportedError);
    expect((err as Error).message).toContain(
      'Instances.AdditionalMasterSecurityGroups cannot be updated in place — CloudFormation replaces the cluster for this change.'
    );
    expect((err as Error).message).toContain('--replace --force-stateful-recreation');
    expect(mockSend).not.toHaveBeenCalled();
  });

  // go-to-k/cdkd#5422: what CloudFormation applies in place (measured on
  // #5418) is applied in place, through the group / fleet providers' update().
  describe('in-place Instances members', () => {
    const core = (count: number, extra: Record<string, unknown> = {}) => ({
      InstanceCount: count,
      InstanceType: 'm5.xlarge',
      Name: 'Core',
      ...extra,
    });
    const withInstances = (extra: Record<string, unknown>) => ({
      ...BASE_PROPS,
      Instances: { ...BASE_PROPS.Instances, ...extra },
    });
    const POLICY = {
      Constraints: { MinCapacity: 1, MaxCapacity: 3 },
      Rules: [{ Name: 'r', Action: {}, Trigger: {} }],
    };

    it('resizes the core group with ModifyInstanceGroups and waits for the count', async () => {
      routeSend({
        ListInstanceGroupsCommand: { InstanceGroups: [coreGroup(2)] },
        ModifyInstanceGroupsCommand: {},
        DescribeClusterCommand: clusterOf('WAITING'),
      });
      const result = await newProvider().update(
        'MyCluster',
        CLUSTER_ID,
        RESOURCE_TYPE,
        withInstances({ CoreInstanceGroup: core(2) }),
        withInstances({ CoreInstanceGroup: core(1) })
      );
      expect(result.wasReplaced).toBe(false);
      expect(callsOf(ModifyInstanceGroupsCommand)).toHaveLength(1);
      expect(callsOf(ModifyInstanceGroupsCommand)[0]!.input).toEqual({
        ClusterId: CLUSTER_ID,
        InstanceGroups: [{ InstanceGroupId: 'ig-core', InstanceCount: 2 }],
      });
    });

    it('resizes the TASK group the template names, not another', async () => {
      routeSend({
        ListInstanceGroupsCommand: {
          InstanceGroups: [coreGroup(1), taskGroup('ig-t1', 't1', 1), taskGroup('ig-t2', 't2', 3)],
        },
        ModifyInstanceGroupsCommand: {},
        DescribeClusterCommand: clusterOf('WAITING'),
      });
      const tasks = (count: number) => [
        { InstanceCount: 1, InstanceType: 'm5.xlarge', Name: 't1' },
        { InstanceCount: count, InstanceType: 'm5.xlarge', Name: 't2' },
      ];
      await newProvider().update(
        'MyCluster',
        CLUSTER_ID,
        RESOURCE_TYPE,
        withInstances({ TaskInstanceGroups: tasks(3) }),
        withInstances({ TaskInstanceGroups: tasks(1) })
      );
      expect(callsOf(ModifyInstanceGroupsCommand).map((c) => c.input['InstanceGroups'])).toEqual([
        [{ InstanceGroupId: 'ig-t2', InstanceCount: 3 }],
      ]);
    });

    it('refuses, calling nothing that changes AWS, when the named TASK group is not found', async () => {
      routeSend({
        ListInstanceGroupsCommand: { InstanceGroups: [coreGroup(1), taskGroup('ig-t1', 't1', 1)] },
        DescribeClusterCommand: clusterOf('WAITING'),
      });
      const tasks = (count: number) => [{ InstanceCount: count, InstanceType: 'm5.xlarge', Name: 'tx' }];
      const err = await newProvider()
        .update(
          'MyCluster',
          CLUSTER_ID,
          RESOURCE_TYPE,
          withInstances({ TaskInstanceGroups: tasks(2) }),
          withInstances({ TaskInstanceGroups: tasks(1) })
        )
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ProvisioningError);
      expect((err as Error).message).toContain('found 0 matching TASK instance groups');
      expect(callsOf(ModifyInstanceGroupsCommand)).toHaveLength(0);
    });

    it('changes nothing in AWS when a later target cannot be found', async () => {
      routeSend({
        ListInstanceGroupsCommand: { InstanceGroups: [coreGroup(2), taskGroup('ig-t1', 't1', 1)] },
        DescribeClusterCommand: clusterOf('WAITING'),
      });
      const tasks = (count: number) => [{ InstanceCount: count, InstanceType: 'm5.xlarge', Name: 'tx' }];
      const err = await newProvider()
        .update(
          'MyCluster',
          CLUSTER_ID,
          RESOURCE_TYPE,
          withInstances({
            TerminationProtected: true,
            UnhealthyNodeReplacement: false,
            CoreInstanceGroup: core(2),
            TaskInstanceGroups: tasks(2),
          }),
          withInstances({ CoreInstanceGroup: core(1), TaskInstanceGroups: tasks(1) })
        )
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ProvisioningError);
      const sent = mockSend.mock.calls.map((c) => (c[0] as object).constructor.name);
      expect(sent.every((name) => name === 'ListInstanceGroupsCommand')).toBe(true);
    });

    it('refuses a task group whose Name is a secret reference, before any call that changes AWS', async () => {
      routeSend({
        ListInstanceGroupsCommand: { InstanceGroups: [coreGroup(1), taskGroup('ig-t1', 'batch', 1)] },
        DescribeClusterCommand: clusterOf('WAITING'),
      });
      const REF = '{{resolve:secretsmanager:group-name:SecretString:name}}';
      const task = (name: string, count: number) => [
        { InstanceCount: count, InstanceType: 'm5.xlarge', Name: name },
      ];
      const err = await newProvider()
        .update(
          'MyCluster',
          CLUSTER_ID,
          RESOURCE_TYPE,
          withInstances({ TaskInstanceGroups: task('batch', 2) }),
          withInstances({ TaskInstanceGroups: task(REF, 1) }),
          { maskSecrets: (text: string) => text.split('batch').join('***') }
        )
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ProvisioningError);
      expect((err as Error).message).toContain('its Name is a secret reference');
      expect(callsOf(ModifyInstanceGroupsCommand)).toHaveLength(0);
    });

    it('refuses an unnamed task group whose InstanceType is a secret reference', async () => {
      routeSend({
        ListInstanceGroupsCommand: {
          InstanceGroups: [coreGroup(1), { ...taskGroup('ig-t1', 'x', 1), InstanceType: 'm5.large' }],
        },
        DescribeClusterCommand: clusterOf('WAITING'),
      });
      const REF = '{{resolve:secretsmanager:group-type:SecretString:type}}';
      const task = (type: string, count: number) => [{ InstanceCount: count, InstanceType: type }];
      const err = await newProvider()
        .update(
          'MyCluster',
          CLUSTER_ID,
          RESOURCE_TYPE,
          withInstances({ TaskInstanceGroups: task('m5.large', 2) }),
          withInstances({ TaskInstanceGroups: task(REF, 1) }),
          { maskSecrets: (text: string) => text.split('m5.large').join('***') }
        )
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ProvisioningError);
      expect((err as Error).message).toContain('its InstanceType is a secret reference');
      expect(callsOf(ModifyInstanceGroupsCommand)).toHaveLength(0);
    });

    it('never matches a task group that is shutting down', async () => {
      routeSend({
        ListInstanceGroupsCommand: {
          InstanceGroups: [
            coreGroup(1),
            { ...taskGroup('ig-old', 't1', 1), Status: { State: 'SHUTTING_DOWN' } },
            taskGroup('ig-t1', 't1', 2),
          ],
        },
        ModifyInstanceGroupsCommand: {},
        DescribeClusterCommand: clusterOf('WAITING'),
      });
      const tasks = (count: number) => [{ InstanceCount: count, InstanceType: 'm5.xlarge', Name: 't1' }];
      await newProvider().update(
        'MyCluster',
        CLUSTER_ID,
        RESOURCE_TYPE,
        withInstances({ TaskInstanceGroups: tasks(2) }),
        withInstances({ TaskInstanceGroups: tasks(1) })
      );
      expect(callsOf(ModifyInstanceGroupsCommand)[0]!.input['InstanceGroups']).toEqual([
        { InstanceGroupId: 'ig-t1', InstanceCount: 2 },
      ]);
    });

    it('starts no resize once the shared wait budget is spent', async () => {
      routeSend({
        ListInstanceGroupsCommand: { InstanceGroups: [coreGroup(2)] },
        ModifyInstanceGroupsCommand: {},
        DescribeClusterCommand: clusterOf('WAITING'),
      });
      let now = 1_000_000;
      const spy = vi.spyOn(Date, 'now').mockImplementation(() => (now += 10_000));
      try {
        const err = await newProvider({ maxWaitMs: 5000 })
          .update(
            'MyCluster',
            CLUSTER_ID,
            RESOURCE_TYPE,
            withInstances({ CoreInstanceGroup: core(2) }),
            withInstances({ CoreInstanceGroup: core(1) })
          )
          .catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ProvisioningError);
        expect((err as Error).message).toContain('the earlier resizes used the whole wait');
        expect((err as Error).message).not.toContain('Failed to apply');
        expect(callsOf(ModifyInstanceGroupsCommand)).toHaveLength(0);
      } finally {
        spy.mockRestore();
      }
    });

    it('refuses a count that is present but not a number, before any call', async () => {
      const err = await newProvider()
        .update(
          'MyCluster',
          CLUSTER_ID,
          RESOURCE_TYPE,
          withInstances({ CoreInstanceGroup: { ...core(1), InstanceCount: { Ref: 'Count' } } }),
          withInstances({ CoreInstanceGroup: core(1) })
        )
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ResourceUpdateNotSupportedError);
      expect((err as Error).message).toContain(
        'Instances.CoreInstanceGroup.InstanceCount is not a number'
      );
      expect(mockSend).not.toHaveBeenCalled();
    });

    // CloudFormation fails this removal (raw CFn A/B, go-to-k/cdkd#5422).
    it('refuses removing a fleet capacity instead of sending 0', async () => {
      const fleet = (spot?: number) => ({
        Name: 'Core',
        TargetOnDemandCapacity: 1,
        ...(spot !== undefined && { TargetSpotCapacity: spot }),
        InstanceTypeConfigs: [{ InstanceType: 'm5.xlarge' }],
      });
      const err = await newProvider()
        .update(
          'MyCluster',
          CLUSTER_ID,
          RESOURCE_TYPE,
          withInstances({ CoreInstanceFleet: fleet() }),
          withInstances({ CoreInstanceFleet: fleet(1) })
        )
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ResourceUpdateNotSupportedError);
      expect((err as Error).message).toContain(
        'removing Instances.CoreInstanceFleet.TargetSpotCapacity fails under CloudFormation too'
      );
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('refuses removing a group InstanceCount instead of scaling the group to 0', async () => {
      const { InstanceCount: _count, ...uncounted } = core(1);
      const err = await newProvider()
        .update(
          'MyCluster',
          CLUSTER_ID,
          RESOURCE_TYPE,
          withInstances({ CoreInstanceGroup: uncounted }),
          withInstances({ CoreInstanceGroup: core(1) })
        )
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ResourceUpdateNotSupportedError);
      expect((err as Error).message).toContain(
        'removing Instances.CoreInstanceGroup.InstanceCount is refused'
      );
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('keeps the live size on a rollback replay whose capacity is a masked value', async () => {
      routeSend({ DescribeClusterCommand: clusterOf('WAITING') });
      const fleet = (onDemand: unknown) => ({
        Name: 'Core',
        TargetOnDemandCapacity: onDemand,
        InstanceTypeConfigs: [{ InstanceType: 'm5.xlarge' }],
      });
      const result = await newProvider().update(
        'MyCluster',
        CLUSTER_ID,
        RESOURCE_TYPE,
        withInstances({ CoreInstanceFleet: fleet('***') }),
        withInstances({ CoreInstanceFleet: fleet(2) }),
        { replayingState: true }
      );
      expect(result.wasReplaced).toBe(false);
      expect(callsOf(ModifyInstanceFleetCommand)).toHaveLength(0);
    });

    it('says a replay skips the AutoScalingPolicy change beside a masked count', async () => {
      routeSend({ DescribeClusterCommand: clusterOf('WAITING') });
      const POLICY = { Constraints: { MinCapacity: 1, MaxCapacity: 3 }, Rules: [] };
      await newProvider().update(
        'MyCluster',
        CLUSTER_ID,
        RESOURCE_TYPE,
        withInstances({ CoreInstanceGroup: { ...core(1), InstanceCount: '***', AutoScalingPolicy: POLICY } }),
        withInstances({ CoreInstanceGroup: core(2) }),
        { replayingState: true }
      );
      expect(providerWarn().some((line) => line.includes("AutoScalingPolicy change is not applied either"))).toBe(true);
      expect(callsOf(PutAutoScalingPolicyCommand)).toHaveLength(0);
    });

    it('matches an unnamed SPOT task group by its bid price numerically', async () => {
      routeSend({
        ListInstanceGroupsCommand: {
          InstanceGroups: [
            coreGroup(1),
            { ...taskGroup('ig-a', 'a', 1), InstanceType: 'm5.xlarge', Market: 'SPOT', BidPrice: '0.2' },
            { ...taskGroup('ig-b', 'b', 3), InstanceType: 'm5.xlarge', Market: 'SPOT', BidPrice: '0.1' },
          ],
        },
        ModifyInstanceGroupsCommand: {},
        DescribeClusterCommand: clusterOf('WAITING'),
      });
      const tasks = (count: number) => [
        { InstanceCount: 1, InstanceType: 'm5.xlarge', Market: 'SPOT', BidPrice: '0.20' },
        { InstanceCount: count, InstanceType: 'm5.xlarge', Market: 'SPOT', BidPrice: '0.10' },
      ];
      await newProvider().update(
        'MyCluster',
        CLUSTER_ID,
        RESOURCE_TYPE,
        withInstances({ TaskInstanceGroups: tasks(3) }),
        withInstances({ TaskInstanceGroups: tasks(1) })
      );
      expect(callsOf(ModifyInstanceGroupsCommand)[0]!.input['InstanceGroups']).toEqual([
        { InstanceGroupId: 'ig-b', InstanceCount: 3 },
      ]);
    });

    it('tells an unnamed SPOT task group from an ON_DEMAND one of the same type', async () => {
      routeSend({
        ListInstanceGroupsCommand: {
          InstanceGroups: [
            coreGroup(1),
            { ...taskGroup('ig-od', 'a', 1), InstanceType: 'm5.xlarge', Market: 'ON_DEMAND' },
            { ...taskGroup('ig-spot', 'b', 4), InstanceType: 'm5.xlarge', Market: 'SPOT' },
          ],
        },
        ModifyInstanceGroupsCommand: {},
        DescribeClusterCommand: clusterOf('WAITING'),
      });
      const tasks = (count: number) => [
        { InstanceCount: 1, InstanceType: 'm5.xlarge' },
        { InstanceCount: count, InstanceType: 'm5.xlarge', Market: 'SPOT' },
      ];
      await newProvider().update(
        'MyCluster',
        CLUSTER_ID,
        RESOURCE_TYPE,
        withInstances({ TaskInstanceGroups: tasks(4) }),
        withInstances({ TaskInstanceGroups: tasks(2) })
      );
      expect(callsOf(ModifyInstanceGroupsCommand)[0]!.input['InstanceGroups']).toEqual([
        { InstanceGroupId: 'ig-spot', InstanceCount: 4 },
      ]);
    });

    it('refuses two indistinguishable unnamed task groups without advising a Name', async () => {
      routeSend({
        ListInstanceGroupsCommand: {
          InstanceGroups: [
            coreGroup(1),
            { ...taskGroup('ig-1', 'a', 1), InstanceType: 'm5.xlarge', Market: 'ON_DEMAND' },
            { ...taskGroup('ig-2', 'b', 1), InstanceType: 'm5.xlarge', Market: 'ON_DEMAND' },
          ],
        },
        DescribeClusterCommand: clusterOf('WAITING'),
      });
      const tasks = (count: number) => [{ InstanceCount: count, InstanceType: 'm5.xlarge' }];
      const err = await newProvider()
        .update(
          'MyCluster',
          CLUSTER_ID,
          RESOURCE_TYPE,
          withInstances({ TaskInstanceGroups: tasks(2) }),
          withInstances({ TaskInstanceGroups: tasks(1) })
        )
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ProvisioningError);
      expect((err as Error).message).toContain('giving the entry a Name now would replace the cluster');
      expect(callsOf(ModifyInstanceGroupsCommand)).toHaveLength(0);
    });

    it('finds an unnamed task group by its instance type', async () => {
      routeSend({
        ListInstanceGroupsCommand: {
          InstanceGroups: [
            coreGroup(1),
            { ...taskGroup('ig-small', 'x', 1), InstanceType: 'm5.large', Market: 'ON_DEMAND' },
            { ...taskGroup('ig-big', 'y', 3), InstanceType: 'm5.xlarge', Market: 'ON_DEMAND' },
          ],
        },
        ModifyInstanceGroupsCommand: {},
        DescribeClusterCommand: clusterOf('WAITING'),
      });
      const tasks = (count: number) => [{ InstanceCount: count, InstanceType: 'm5.xlarge' }];
      await newProvider().update(
        'MyCluster',
        CLUSTER_ID,
        RESOURCE_TYPE,
        withInstances({ TaskInstanceGroups: tasks(3) }),
        withInstances({ TaskInstanceGroups: tasks(1) })
      );
      expect(callsOf(ModifyInstanceGroupsCommand)[0]!.input['InstanceGroups']).toEqual([
        { InstanceGroupId: 'ig-big', InstanceCount: 3 },
      ]);
    });

    it('restates a resize failure for the cluster, naming the Instances path', async () => {
      routeSend({
        ListInstanceGroupsCommand: { InstanceGroups: [coreGroup(1)] },
        ModifyInstanceGroupsCommand: new Error('boom'),
        DescribeClusterCommand: clusterOf('WAITING'),
      });
      const err = await newProvider()
        .update(
          'MyCluster',
          CLUSTER_ID,
          RESOURCE_TYPE,
          withInstances({ CoreInstanceGroup: core(2) }),
          withInstances({ CoreInstanceGroup: core(1) })
        )
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ProvisioningError);
      expect((err as Error).message).toContain(
        `Failed to apply Instances.CoreInstanceGroup to EMR cluster ${CLUSTER_ID}: `
      );
      expect((err as ProvisioningError).resourceType).toBe(RESOURCE_TYPE);
    });

    it('puts and removes a core group AutoScalingPolicy', async () => {
      // A Put policy reads ATTACHED, as EMR settles it, so the delegated
      // policy wait (go-to-k/cdkd#7132) ends on its first poll.
      let attached = false;
      routeSend({
        ListInstanceGroupsCommand: () => ({
          InstanceGroups: [
            {
              ...coreGroup(1),
              ...(attached && { AutoScalingPolicy: { Status: { State: 'ATTACHED' } } }),
            },
          ],
        }),
        PutAutoScalingPolicyCommand: () => {
          attached = true;
          return {};
        },
        RemoveAutoScalingPolicyCommand: () => {
          attached = false;
          return {};
        },
        DescribeClusterCommand: clusterOf('WAITING'),
      });
      await newProvider().update(
        'MyCluster',
        CLUSTER_ID,
        RESOURCE_TYPE,
        withInstances({ CoreInstanceGroup: core(1, { AutoScalingPolicy: POLICY }) }),
        withInstances({ CoreInstanceGroup: core(1) })
      );
      expect(callsOf(PutAutoScalingPolicyCommand)[0]!.input).toEqual({
        ClusterId: CLUSTER_ID,
        InstanceGroupId: 'ig-core',
        AutoScalingPolicy: POLICY,
      });
      await newProvider().update(
        'MyCluster',
        CLUSTER_ID,
        RESOURCE_TYPE,
        withInstances({ CoreInstanceGroup: core(1) }),
        withInstances({ CoreInstanceGroup: core(1, { AutoScalingPolicy: POLICY }) })
      );
      expect(callsOf(RemoveAutoScalingPolicyCommand)[0]!.input).toEqual({
        ClusterId: CLUSTER_ID,
        InstanceGroupId: 'ig-core',
      });
      expect(callsOf(ModifyInstanceGroupsCommand)).toHaveLength(0);
    });

    it('sets UnhealthyNodeReplacement with SetUnhealthyNodeReplacement', async () => {
      routeSend({
        SetUnhealthyNodeReplacementCommand: {},
        DescribeClusterCommand: clusterOf('WAITING'),
      });
      await newProvider().update(
        'MyCluster',
        CLUSTER_ID,
        RESOURCE_TYPE,
        withInstances({ UnhealthyNodeReplacement: false }),
        withInstances({ UnhealthyNodeReplacement: true })
      );
      expect(callsOf(SetUnhealthyNodeReplacementCommand)[0]!.input).toEqual({
        JobFlowIds: [CLUSTER_ID],
        UnhealthyNodeReplacement: false,
      });
    });

    // go-to-k/cdkd#8006: a removal resets to EMR's default, true (CloudFormation
    // fails it; SetUnhealthyNodeReplacement sets it on a running cluster).
    it('sends EMR\'s default, true, when UnhealthyNodeReplacement is removed', async () => {
      routeSend({
        SetUnhealthyNodeReplacementCommand: {},
        DescribeClusterCommand: clusterOf('WAITING'),
      });
      const result = await newProvider().update(
        'MyCluster',
        CLUSTER_ID,
        RESOURCE_TYPE,
        withInstances({}),
        withInstances({ UnhealthyNodeReplacement: false })
      );
      expect(result.wasReplaced).toBe(false);
      // The template's bag is recorded as is: nothing narrowed.
      expect(result.effectiveProperties).toBeUndefined();
      expect(callsOf(SetUnhealthyNodeReplacementCommand).map((c) => c.input)).toEqual([
        { JobFlowIds: [CLUSTER_ID], UnhealthyNodeReplacement: true },
      ]);
    });

    // The record is not the live value: an out-of-band false is put back too.
    it('sends true on a removal even when the record held true', async () => {
      routeSend({
        SetUnhealthyNodeReplacementCommand: {},
        DescribeClusterCommand: clusterOf('WAITING'),
      });
      await newProvider().update(
        'MyCluster',
        CLUSTER_ID,
        RESOURCE_TYPE,
        withInstances({}),
        withInstances({ UnhealthyNodeReplacement: true })
      );
      expect(callsOf(SetUnhealthyNodeReplacementCommand).map((c) => c.input)).toEqual([
        { JobFlowIds: [CLUSTER_ID], UnhealthyNodeReplacement: true },
      ]);
    });

    it('names an immutable top-level change before an UnhealthyNodeReplacement removal', async () => {
      const err = await newProvider()
        .update(
          'MyCluster',
          CLUSTER_ID,
          RESOURCE_TYPE,
          { ...withInstances({}), ReleaseLabel: 'emr-7.10.0' },
          withInstances({ UnhealthyNodeReplacement: false })
        )
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ResourceUpdateNotSupportedError);
      expect((err as Error).message).toContain('ReleaseLabel is immutable');
      expect(mockSend).not.toHaveBeenCalled();
    });

    // A restored record lacking it: its template omitted it, so the cluster ran
    // on the default, unless the record's own reading says otherwise.
    it('puts back the default on a rollback replay whose record lacks it', async () => {
      routeSend({
        SetUnhealthyNodeReplacementCommand: {},
        DescribeClusterCommand: clusterOf('WAITING'),
      });
      const result = await newProvider().update(
        'MyCluster',
        CLUSTER_ID,
        RESOURCE_TYPE,
        withInstances({}),
        withInstances({ UnhealthyNodeReplacement: false }),
        { replayingState: true }
      );
      expect(result.wasReplaced).toBe(false);
      expect(callsOf(SetUnhealthyNodeReplacementCommand).map((c) => c.input)).toEqual([
        { JobFlowIds: [CLUSTER_ID], UnhealthyNodeReplacement: true },
      ]);
    });

    it.each([
      ['a boolean reading', { Instances: { UnhealthyNodeReplacement: false } }, false],
      ['a redacted reading', { Instances: { UnhealthyNodeReplacement: '***' } }, true],
      ['no Instances reading', {}, true],
    ])(
      'on a rollback replay removing it, follows the restored record\'s %s',
      async (_label, restoredObservedProperties, sent) => {
        routeSend({
          SetUnhealthyNodeReplacementCommand: {},
          DescribeClusterCommand: clusterOf('WAITING'),
        });
        await newProvider().update(
          'MyCluster',
          CLUSTER_ID,
          RESOURCE_TYPE,
          withInstances({}),
          withInstances({ UnhealthyNodeReplacement: true }),
          { replayingState: true, restoredObservedProperties }
        );
        expect(callsOf(SetUnhealthyNodeReplacementCommand).map((c) => c.input)).toEqual([
          { JobFlowIds: [CLUSTER_ID], UnhealthyNodeReplacement: sent },
        ]);
      }
    );

    // A template-path deploy never reads the restored snapshot.
    it('ignores restoredObservedProperties outside a rollback replay', async () => {
      routeSend({
        SetUnhealthyNodeReplacementCommand: {},
        DescribeClusterCommand: clusterOf('WAITING'),
      });
      await newProvider().update(
        'MyCluster',
        CLUSTER_ID,
        RESOURCE_TYPE,
        withInstances({}),
        withInstances({ UnhealthyNodeReplacement: false }),
        { restoredObservedProperties: { Instances: { UnhealthyNodeReplacement: false } } }
      );
      expect(callsOf(SetUnhealthyNodeReplacementCommand).map((c) => c.input)).toEqual([
        { JobFlowIds: [CLUSTER_ID], UnhealthyNodeReplacement: true },
      ]);
    });

    // `drift --revert` with a baseline lacking it resets to the default too.
    it('sends the default on a drift --revert whose baseline lacks it', async () => {
      routeSend({
        SetUnhealthyNodeReplacementCommand: {},
        DescribeClusterCommand: clusterOf('WAITING'),
      });
      await newProvider().update(
        'MyCluster',
        CLUSTER_ID,
        RESOURCE_TYPE,
        withInstances({}),
        withInstances({ UnhealthyNodeReplacement: false }),
        { desiredFromAwsReadback: true }
      );
      expect(callsOf(SetUnhealthyNodeReplacementCommand).map((c) => c.input)).toEqual([
        { JobFlowIds: [CLUSTER_ID], UnhealthyNodeReplacement: true },
      ]);
    });

    it('resizes a core fleet with ModifyInstanceFleet, sending both capacities', async () => {
      routeSend({
        ListInstanceFleetsCommand: {
          InstanceFleets: [
            {
              Id: 'if-core',
              InstanceFleetType: 'CORE',
              Name: 'Core',
              Status: { State: 'RUNNING' },
              ProvisionedOnDemandCapacity: 2,
              ProvisionedSpotCapacity: 0,
              // The undeclared Spot side is sent at its live target (#7506).
              TargetOnDemandCapacity: 1,
              TargetSpotCapacity: 0,
            },
          ],
        },
        ModifyInstanceFleetCommand: {},
        DescribeClusterCommand: clusterOf('WAITING'),
      });
      const fleet = (onDemand: number) => ({
        Name: 'Core',
        TargetOnDemandCapacity: onDemand,
        InstanceTypeConfigs: [{ InstanceType: 'm5.xlarge' }],
      });
      await newProvider().update(
        'MyCluster',
        CLUSTER_ID,
        RESOURCE_TYPE,
        withInstances({ CoreInstanceFleet: fleet(2) }),
        withInstances({ CoreInstanceFleet: fleet(1) })
      );
      expect(callsOf(ModifyInstanceFleetCommand)[0]!.input).toEqual({
        ClusterId: CLUSTER_ID,
        InstanceFleet: { InstanceFleetId: 'if-core', TargetOnDemandCapacity: 2, TargetSpotCapacity: 0 },
      });
    });

    it('refuses before any call when a replacing member moved beside an in-place one', async () => {
      const err = await newProvider()
        .update(
          'MyCluster',
          CLUSTER_ID,
          RESOURCE_TYPE,
          withInstances({ CoreInstanceGroup: core(2), Ec2KeyName: 'k2' }),
          withInstances({ CoreInstanceGroup: core(1), Ec2KeyName: 'k1' })
        )
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ResourceUpdateNotSupportedError);
      expect((err as Error).message).toContain('Instances.Ec2KeyName cannot be updated in place');
      expect(mockSend).not.toHaveBeenCalled();
    });
  });

  it('names the replacing member, not an in-place one moved beside it', async () => {
    const core = { InstanceCount: 1, InstanceType: 'm5.xlarge', Name: 'Core' };
    const prev = { ...BASE_PROPS, Instances: { CoreInstanceGroup: core, ...BASE_PROPS.Instances } };
    const next = {
      ...BASE_PROPS,
      Instances: {
        CoreInstanceGroup: { ...core, InstanceCount: 2 },
        ...BASE_PROPS.Instances,
        AdditionalMasterSecurityGroups: ['sg-extra'],
      },
    };
    const err = await newProvider()
      .update('MyCluster', CLUSTER_ID, RESOURCE_TYPE, next, prev)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ResourceUpdateNotSupportedError);
    expect((err as Error).message).toContain(
      'Instances.AdditionalMasterSecurityGroups cannot be updated in place'
    );
    expect((err as Error).message).not.toContain('Instances.CoreInstanceGroup');
  });

  it.each([
    ['SessionEnabled', true, false],
    [
      'MonitoringConfiguration',
      { CloudWatchLogConfiguration: { Enabled: true } },
      { CloudWatchLogConfiguration: { Enabled: false } },
    ],
  ] as const)(
    'refuses a %s change in place, calling nothing (create-only; go-to-k/cdkd#5824)',
    async (key, prev, next) => {
      routeSend({});
      await expect(
        newProvider().update(
          'MyCluster',
          CLUSTER_ID,
          RESOURCE_TYPE,
          { ...BASE_PROPS, [key]: next },
          { ...BASE_PROPS, [key]: prev }
        )
      ).rejects.toThrow(ResourceUpdateNotSupportedError);
      expect(mockSend).not.toHaveBeenCalled();
    }
  );

  it('refuses an immutable top-level property change with a --replace pointer', async () => {
    await expect(
      newProvider().update(
        'MyCluster',
        CLUSTER_ID,
        RESOURCE_TYPE,
        { ...BASE_PROPS, ReleaseLabel: 'emr-6.15.0' },
        { ...BASE_PROPS }
      )
    ).rejects.toThrow(ResourceUpdateNotSupportedError);
  });
});

describe('EMRClusterProvider delete', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('terminates and polls TERMINATING → TERMINATED', async () => {
    routeSend({
      DescribeClusterCommand: [clusterOf('WAITING'), clusterOf('TERMINATING'), clusterOf('TERMINATED')],
      TerminateJobFlowsCommand: {},
    });
    await newProvider().delete('MyCluster', CLUSTER_ID, RESOURCE_TYPE, undefined, {
      expectedRegion: 'us-east-1',
    });
    expect(callsOf(TerminateJobFlowsCommand)).toHaveLength(1);
  });

  it('is idempotent when the cluster is already TERMINATED (no terminate call)', async () => {
    routeSend({ DescribeClusterCommand: clusterOf('TERMINATED') });
    await newProvider().delete('MyCluster', CLUSTER_ID, RESOURCE_TYPE, undefined, {
      expectedRegion: 'us-east-1',
    });
    expect(callsOf(TerminateJobFlowsCommand)).toHaveLength(0);
  });

  it('treats TERMINATED_WITH_ERRORS as gone during delete polling', async () => {
    routeSend({
      DescribeClusterCommand: [clusterOf('WAITING'), clusterOf('TERMINATED_WITH_ERRORS')],
      TerminateJobFlowsCommand: {},
    });
    await expect(
      newProvider().delete('MyCluster', CLUSTER_ID, RESOURCE_TYPE, undefined, {
        expectedRegion: 'us-east-1',
      })
    ).resolves.toBeUndefined();
  });

  it('treats an InvalidRequestException pre-check as gone when the region matches', async () => {
    routeSend({ DescribeClusterCommand: invalidRequest() });
    await expect(
      newProvider().delete('MyCluster', CLUSTER_ID, RESOURCE_TYPE, undefined, {
        expectedRegion: 'us-east-1',
      })
    ).resolves.toBeUndefined();
    expect(callsOf(TerminateJobFlowsCommand)).toHaveLength(0);
  });

  it('refuses to trust a NotFound when the client region mismatches the state region', async () => {
    routeSend({ DescribeClusterCommand: invalidRequest() });
    await expect(
      newProvider().delete('MyCluster', CLUSTER_ID, RESOURCE_TYPE, undefined, {
        expectedRegion: 'eu-west-1',
      })
    ).rejects.toThrow(ProvisioningError);
  });

  it('flips SetTerminationProtection(false) before terminating under --remove-protection', async () => {
    routeSend({
      DescribeClusterCommand: [clusterOf('WAITING'), clusterOf('TERMINATED')],
      SetTerminationProtectionCommand: {},
      TerminateJobFlowsCommand: {},
    });
    await newProvider().delete('MyCluster', CLUSTER_ID, RESOURCE_TYPE, undefined, {
      expectedRegion: 'us-east-1',
      removeProtection: true,
    });
    expect(callsOf(SetTerminationProtectionCommand)[0]!.input).toEqual({
      JobFlowIds: [CLUSTER_ID],
      TerminationProtected: false,
    });
    // Order: protection flip precedes the terminate.
    const names = mockSend.mock.calls.map((c) => (c[0] as object).constructor.name);
    expect(names.indexOf('SetTerminationProtectionCommand')).toBeLessThan(
      names.indexOf('TerminateJobFlowsCommand')
    );
  });

  it('does not flip termination protection without --remove-protection', async () => {
    routeSend({
      DescribeClusterCommand: [clusterOf('WAITING'), clusterOf('TERMINATED')],
      TerminateJobFlowsCommand: {},
    });
    await newProvider().delete('MyCluster', CLUSTER_ID, RESOURCE_TYPE, undefined, {
      expectedRegion: 'us-east-1',
    });
    expect(callsOf(SetTerminationProtectionCommand)).toHaveLength(0);
  });

  it('hard-errors on a termination timeout (never silently succeeds)', async () => {
    routeSend({
      DescribeClusterCommand: [clusterOf('WAITING'), clusterOf('TERMINATING')],
      TerminateJobFlowsCommand: {},
    });
    await expect(
      newProvider({ maxWaitMs: 30 }).delete('MyCluster', CLUSTER_ID, RESOURCE_TYPE, undefined, {
        expectedRegion: 'us-east-1',
      })
    ).rejects.toThrow(/Timed out/);
  });
});

describe('EMRClusterProvider getAttribute', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns the physical id for Id without an API call', async () => {
    const result = await newProvider().getAttribute(CLUSTER_ID, RESOURCE_TYPE, 'Id');
    expect(result).toBe(CLUSTER_ID);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('resolves MasterPublicDNS via DescribeCluster', async () => {
    routeSend({ DescribeClusterCommand: clusterOf('WAITING') });
    const result = await newProvider().getAttribute(CLUSTER_ID, RESOURCE_TYPE, 'MasterPublicDNS');
    expect(result).toBe(DNS);
  });

  it('returns undefined for an unknown attribute', async () => {
    routeSend({ DescribeClusterCommand: clusterOf('WAITING') });
    const result = await newProvider().getAttribute(CLUSTER_ID, RESOURCE_TYPE, 'Nope');
    expect(result).toBeUndefined();
  });
});

/** A transient throttling error the poll loop should absorb (up to its budget). */
function throttle(): Error {
  const e = new Error('Rate exceeded');
  e.name = 'ThrottlingException';
  return e;
}

describe('EMRClusterProvider polling + error paths', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('absorbs transient DescribeCluster throttles under the budget during a create poll', async () => {
    routeSend({
      RunJobFlowCommand: { JobFlowId: CLUSTER_ID },
      // 3 consecutive throttles (< maxConsecutiveTransient=5) then WAITING.
      DescribeClusterCommand: [throttle(), throttle(), throttle(), clusterOf('WAITING')],
    });
    const result = await newProvider().create('MyCluster', RESOURCE_TYPE, { ...BASE_PROPS });
    expect(result.physicalId).toBe(CLUSTER_ID);
  });

  it('rethrows when consecutive DescribeCluster throttles exceed the budget, and rolls back', async () => {
    routeSend({
      RunJobFlowCommand: { JobFlowId: CLUSTER_ID },
      DescribeClusterCommand: throttle(), // always throttles → exceeds budget
      SetTerminationProtectionCommand: {},
      TerminateJobFlowsCommand: {},
    });
    await expect(
      newProvider().create('MyCluster', RESOURCE_TYPE, { ...BASE_PROPS })
    ).rejects.toThrow(ProvisioningError);
    expect(callsOf(TerminateJobFlowsCommand)).toHaveLength(1);
  });

  it('rolls back on a create timeout, flipping SetTerminationProtection(false) BEFORE terminating', async () => {
    routeSend({
      RunJobFlowCommand: { JobFlowId: CLUSTER_ID },
      DescribeClusterCommand: clusterOf('STARTING'), // never reaches WAITING
      SetTerminationProtectionCommand: {},
      TerminateJobFlowsCommand: {},
    });
    await expect(
      newProvider({ maxWaitMs: 30 }).create('MyCluster', RESOURCE_TYPE, {
        ...BASE_PROPS,
        // A PROTECTED cluster: a naive rollback terminate would 400 and leak billing.
        Instances: { ...BASE_PROPS.Instances, TerminationProtected: true },
      })
    ).rejects.toThrow(/Timed out/);

    expect(callsOf(SetTerminationProtectionCommand)[0]!.input).toEqual({
      JobFlowIds: [CLUSTER_ID],
      TerminationProtected: false,
    });
    const names = mockSend.mock.calls.map((c) => (c[0] as object).constructor.name);
    expect(names.indexOf('SetTerminationProtectionCommand')).toBeLessThan(
      names.indexOf('TerminateJobFlowsCommand')
    );
  });

  it('treats an InvalidRequestException raised DURING the termination poll as gone', async () => {
    routeSend({
      // pre-check WAITING (proceeds to terminate), then the poll read IREs (gone).
      DescribeClusterCommand: [clusterOf('WAITING'), invalidRequest()],
      TerminateJobFlowsCommand: {},
    });
    await expect(
      newProvider().delete('MyCluster', CLUSTER_ID, RESOURCE_TYPE, undefined, {
        expectedRegion: 'us-east-1',
      })
    ).resolves.toBeUndefined();
    expect(callsOf(TerminateJobFlowsCommand)).toHaveLength(1);
  });

  it('wraps a non-NotFound describe error in the delete pre-check (no terminate)', async () => {
    routeSend({ DescribeClusterCommand: new Error('AccessDenied') });
    await expect(
      newProvider().delete('MyCluster', CLUSTER_ID, RESOURCE_TYPE, undefined, {
        expectedRegion: 'us-east-1',
      })
    ).rejects.toThrow(/before deletion/);
    expect(callsOf(TerminateJobFlowsCommand)).toHaveLength(0);
  });

  it('wraps a TerminateJobFlows failure in a ProvisioningError', async () => {
    routeSend({
      DescribeClusterCommand: clusterOf('WAITING'),
      TerminateJobFlowsCommand: new Error('boom'),
    });
    await expect(
      newProvider().delete('MyCluster', CLUSTER_ID, RESOURCE_TYPE, undefined, {
        expectedRegion: 'us-east-1',
      })
    ).rejects.toThrow(/Failed to terminate/);
  });

  it('succeeds on an update even when the post-update attribute refresh fails (best-effort)', async () => {
    routeSend({
      ModifyClusterCommand: {},
      DescribeClusterCommand: new Error('transient describe failure'),
    });
    const result = await newProvider().update(
      'MyCluster',
      CLUSTER_ID,
      RESOURCE_TYPE,
      { ...BASE_PROPS, StepConcurrencyLevel: 5 },
      { ...BASE_PROPS, StepConcurrencyLevel: 1 }
    );
    expect(result).toEqual({ physicalId: CLUSTER_ID, wasReplaced: false });
    expect(callsOf(ModifyClusterCommand)).toHaveLength(1);
  });

  // go-to-k/cdkd#7946: CloudFormation FAILS an update to a ManagedScalingPolicy
  // with no ComputeLimits ("The input provided is null or empty", the live
  // policy stays; us-west-2, 2026-12-10, both shapes below). cdkd used to send
  // RemoveManagedScalingPolicy and report success.
  describe.each([
    ['an empty block', {}],
    ['a ScalingStrategy-only block', { ScalingStrategy: 'DEFAULT' }],
    ['a block without ComputeLimits', { UtilizationPerformanceIndex: 25 }],
  ])('a declared ManagedScalingPolicy with no ComputeLimits (%s)', (_label, declared) => {
    const policy = { ComputeLimits: { UnitType: 'Instances', MinimumCapacityUnits: 1, MaximumCapacityUnits: 4 } };

    it('refuses the update before any call, non-retryable and refused-before-applying', async () => {
      routeSend({ DescribeClusterCommand: clusterOf('WAITING') });
      const error = await newProvider()
        .update(
          'MyCluster',
          CLUSTER_ID,
          RESOURCE_TYPE,
          { ...BASE_PROPS, ManagedScalingPolicy: declared },
          { ...BASE_PROPS, ManagedScalingPolicy: policy }
        )
        .then(
          () => undefined,
          (e: unknown) => e
        );
      expect(error).toBeInstanceOf(ProvisioningError);
      expect(error).not.toBeInstanceOf(ResourceUpdateNotSupportedError);
      expect(String((error as Error).message)).toMatch(/ManagedScalingPolicy declares no ComputeLimits/);
      expect(String((error as Error).message)).toMatch(/Nothing was changed/);
      expect(isMarkedNonRetryable(error)).toBe(true);
      expect(isRefusedBeforeApplying(error, 'MyCluster')).toBe(true);
      expect(callsOf(RemoveManagedScalingPolicyCommand)).toHaveLength(0);
      expect(callsOf(PutManagedScalingPolicyCommand)).toHaveLength(0);
    });

    it('removes the live policy on a rollback replay (the record means no policy)', async () => {
      routeSend({ RemoveManagedScalingPolicyCommand: {}, DescribeClusterCommand: clusterOf('WAITING') });
      await newProvider().update(
        'MyCluster',
        CLUSTER_ID,
        RESOURCE_TYPE,
        { ...BASE_PROPS, ManagedScalingPolicy: declared },
        { ...BASE_PROPS, ManagedScalingPolicy: policy },
        { replayingState: true }
      );
      expect(callsOf(RemoveManagedScalingPolicyCommand)).toHaveLength(1);
      expect(callsOf(PutManagedScalingPolicyCommand)).toHaveLength(0);
    });

    it('creates the cluster with no policy, as CloudFormation does', async () => {
      routeSend({
        RunJobFlowCommand: { JobFlowId: CLUSTER_ID },
        DescribeClusterCommand: [clusterOf('WAITING')],
      });
      await newProvider().create('MyCluster', RESOURCE_TYPE, {
        ...BASE_PROPS,
        ManagedScalingPolicy: declared,
      });
      expect(callsOf(RunJobFlowCommand)[0]!.input['ManagedScalingPolicy']).toBeUndefined();
    });
  });

  it('does not refuse a ManagedScalingPolicy with no ComputeLimits over no live policy', async () => {
    // The record holds no buildable policy, so nothing live is at stake.
    routeSend({ RemoveManagedScalingPolicyCommand: {}, DescribeClusterCommand: clusterOf('WAITING') });
    await newProvider().update(
      'MyCluster',
      CLUSTER_ID,
      RESOURCE_TYPE,
      { ...BASE_PROPS, ManagedScalingPolicy: { ScalingStrategy: 'DEFAULT' } },
      { ...BASE_PROPS, ManagedScalingPolicy: {} }
    );
    expect(callsOf(PutManagedScalingPolicyCommand)).toHaveLength(0);
  });

  it('still removes the policy on drift --revert, whose readback spells no policy as {}', async () => {
    routeSend({ RemoveManagedScalingPolicyCommand: {}, DescribeClusterCommand: clusterOf('WAITING') });
    const policy = { ComputeLimits: { UnitType: 'Instances', MinimumCapacityUnits: 1, MaximumCapacityUnits: 4 } };
    await newProvider().update(
      'MyCluster',
      CLUSTER_ID,
      RESOURCE_TYPE,
      { ...BASE_PROPS, ManagedScalingPolicy: {} },
      { ...BASE_PROPS, ManagedScalingPolicy: policy },
      { desiredFromAwsReadback: true }
    );
    expect(callsOf(RemoveManagedScalingPolicyCommand)).toHaveLength(1);
  });

  // AutoTerminationPolicy {} keeps its Remove: CloudFormation fails that update
  // too (NotStabilized, measured), but #7683 batch 8 recorded cdkd's Remove as a
  // deliberate DECISION row. A create with it starts with no policy (parity).
  it('still removes the auto-termination policy for an empty block (the #7683 DECISION row)', async () => {
    routeSend({ RemoveAutoTerminationPolicyCommand: {}, DescribeClusterCommand: clusterOf('WAITING') });
    await newProvider().update(
      'MyCluster',
      CLUSTER_ID,
      RESOURCE_TYPE,
      { ...BASE_PROPS, AutoTerminationPolicy: {} },
      { ...BASE_PROPS, AutoTerminationPolicy: { IdleTimeout: 3600 } }
    );
    expect(callsOf(RemoveAutoTerminationPolicyCommand)).toHaveLength(1);
  });

  it('creates the cluster with no auto-termination policy for an empty block, as CloudFormation does', async () => {
    routeSend({
      RunJobFlowCommand: { JobFlowId: CLUSTER_ID },
      DescribeClusterCommand: [clusterOf('WAITING')],
    });
    await newProvider().create('MyCluster', RESOURCE_TYPE, { ...BASE_PROPS, AutoTerminationPolicy: {} });
    expect(callsOf(RunJobFlowCommand)[0]!.input['AutoTerminationPolicy']).toEqual({ IdleTimeout: undefined });
  });

  describe.each([
    ['ManagedScalingPolicy', 'x'],
    ['ManagedScalingPolicy', [{ ComputeLimits: {} }]],
    ['AutoTerminationPolicy', 'x'],
  ])('a %s that is not an object (%j)', (key, value) => {
    it('refuses the create before any call', async () => {
      const error = await newProvider()
        .create('MyCluster', RESOURCE_TYPE, { ...BASE_PROPS, [key]: value })
        .then(
          () => undefined,
          (e: unknown) => e
        );
      expect(error).toBeInstanceOf(ProvisioningError);
      expect(isMarkedNonRetryable(error)).toBe(true);
      expect(String((error as Error).message)).toContain(`${key} of EMR Cluster MyCluster is not an object`);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('refuses the update before any call', async () => {
      routeSend({ DescribeClusterCommand: clusterOf('WAITING') });
      const error = await newProvider()
        .update('MyCluster', CLUSTER_ID, RESOURCE_TYPE, { ...BASE_PROPS, [key]: value }, { ...BASE_PROPS })
        .then(
          () => undefined,
          (e: unknown) => e
        );
      expect(error).toBeInstanceOf(ProvisioningError);
      expect(isRefusedBeforeApplying(error, 'MyCluster')).toBe(true);
      expect(String((error as Error).message)).toContain(`${key} is not an object`);
    });

    it('warns and launches without it on a replayed create', async () => {
      routeSend({ RunJobFlowCommand: { JobFlowId: CLUSTER_ID }, DescribeClusterCommand: [clusterOf('WAITING')] });
      await newProvider().create('MyCluster', RESOURCE_TYPE, { ...BASE_PROPS, [key]: value }, { replayingState: true });
      expect(callsOf(RunJobFlowCommand)).toHaveLength(1);
      expect(providerWarn().some((m) => m.includes('the replayed create launches without it'))).toBe(true);
    });
  });

  it('still removes the policy when the whole ManagedScalingPolicy is removed', async () => {
    routeSend({
      RemoveManagedScalingPolicyCommand: {},
      DescribeClusterCommand: clusterOf('WAITING'),
    });
    const policy = { ComputeLimits: { UnitType: 'Instances', MinimumCapacityUnits: 1, MaximumCapacityUnits: 4 } };
    await newProvider().update('MyCluster', CLUSTER_ID, RESOURCE_TYPE, { ...BASE_PROPS }, {
      ...BASE_PROPS,
      ManagedScalingPolicy: policy,
    });
    expect(callsOf(RemoveManagedScalingPolicyCommand)).toHaveLength(1);
  });

  it('drops a non-numeric StepConcurrencyLevel instead of forwarding NaN to RunJobFlow', async () => {
    routeSend({
      RunJobFlowCommand: { JobFlowId: CLUSTER_ID },
      DescribeClusterCommand: [clusterOf('WAITING')],
    });
    await newProvider().create('MyCluster', RESOURCE_TYPE, {
      ...BASE_PROPS,
      StepConcurrencyLevel: 'not-a-number',
    });
    expect(callsOf(RunJobFlowCommand)[0]!.input['StepConcurrencyLevel']).toBeUndefined();
  });
});

const CDK_PATH = 'MyStack/MyCluster/Resource';

function importInput(overrides: Record<string, unknown> = {}) {
  return {
    logicalId: 'MyCluster',
    resourceType: RESOURCE_TYPE,
    stackName: 'MyStack',
    region: 'us-east-1',
    properties: { ...BASE_PROPS },
    ...overrides,
  };
}

describe('EMRClusterProvider import', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('verifies an explicit cluster id (knownPhysicalId) via DescribeCluster and returns attributes', async () => {
    routeSend({ DescribeClusterCommand: clusterOf('WAITING') });

    const result = await newProvider().import(importInput({ knownPhysicalId: CLUSTER_ID }));

    expect(result).toEqual({
      physicalId: CLUSTER_ID,
      attributes: { Id: CLUSTER_ID, MasterPublicDNS: DNS },
    });
    expect(callsOf(DescribeClusterCommand)[0]!.input['ClusterId']).toBe(CLUSTER_ID);
  });

  it('returns null when the explicit cluster id is unknown (InvalidRequestException)', async () => {
    routeSend({ DescribeClusterCommand: invalidRequest() });
    const result = await newProvider().import(importInput({ knownPhysicalId: CLUSTER_ID }));
    expect(result).toBeNull();
  });

  it('returns null when the explicit cluster id is already terminated', async () => {
    routeSend({ DescribeClusterCommand: clusterOf('TERMINATED') });
    const result = await newProvider().import(importInput({ knownPhysicalId: CLUSTER_ID }));
    expect(result).toBeNull();
  });

  // The `aws:cdk:path` tag walk was removed (issue #1134): AWS rejects
  // `aws:`-prefixed tag writes, so the tag never exists on a real cluster.
  // With no explicit id, import returns null without issuing any AWS call.
  it('returns null without any AWS call when only a cdkPath is available', async () => {
    routeSend({});
    const result = await newProvider().import(importInput());
    expect(result).toBeNull();
    expect(callsOf(DescribeClusterCommand)).toHaveLength(0);
  });
});

describe('EMRClusterProvider readCurrentState (reverse-mapping)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reverses a flat InstanceGroups array back into role-keyed CFn Instances', async () => {
    routeSend({
      DescribeClusterCommand: clusterOf('WAITING', {
        InstanceCollectionType: 'INSTANCE_GROUP',
        TerminationProtected: true,
        Ec2InstanceAttributes: {
          Ec2SubnetId: 'subnet-abc',
          Ec2KeyName: 'my-key',
          IamInstanceProfile: 'EMR_EC2_DefaultRole',
          EmrManagedMasterSecurityGroup: 'sg-master',
        },
        Tags: [
          { Key: 'env', Value: 'test' },
          { Key: 'aws:cdk:path', Value: CDK_PATH },
        ],
      }),
      ListInstanceGroupsCommand: {
        InstanceGroups: [
          {
            InstanceGroupType: 'MASTER',
            InstanceType: 'm5.xlarge',
            // Requested != Running (mid-resize): CFn `InstanceCount` must map to
            // the REQUESTED count, not the running one, or a resize transiently
            // reports drift. The differing values make the mapping load-bearing.
            RequestedInstanceCount: 1,
            RunningInstanceCount: 5,
            Name: 'Master',
            Market: 'ON_DEMAND',
          },
          { InstanceGroupType: 'CORE', InstanceType: 'm5.xlarge', RequestedInstanceCount: 2 },
          { InstanceGroupType: 'TASK', InstanceType: 'm5.2xlarge', RequestedInstanceCount: 3 },
        ],
      },
    });

    const state = await newProvider().readCurrentState(CLUSTER_ID, 'MyCluster', RESOURCE_TYPE);
    const instances = (state as Record<string, unknown>)['Instances'] as Record<string, any>;

    expect(instances['MasterInstanceGroup']).toMatchObject({
      InstanceType: 'm5.xlarge',
      InstanceCount: 1,
      Name: 'Master',
      Market: 'ON_DEMAND',
    });
    // InstanceCount is the REQUESTED count (1), never the running count (5).
    expect(instances['MasterInstanceGroup']['InstanceCount']).toBe(1);
    expect(instances['CoreInstanceGroup']).toMatchObject({ InstanceCount: 2 });
    expect(instances['TaskInstanceGroups']).toHaveLength(1);
    expect(instances['TaskInstanceGroups'][0]).toMatchObject({ InstanceCount: 3 });
    // No fleets on an INSTANCE_GROUP cluster.
    expect(instances['MasterInstanceFleet']).toBeUndefined();
    expect(callsOf(ListInstanceFleetsCommand)).toHaveLength(0);
    // Ec2 attributes folded back in.
    expect(instances['Ec2SubnetId']).toBe('subnet-abc');
    expect(instances['Ec2KeyName']).toBe('my-key');
    expect(instances['EmrManagedMasterSecurityGroup']).toBe('sg-master');
    expect(instances['TerminationProtected']).toBe(true);
    // Top-level fields.
    expect((state as Record<string, unknown>)['JobFlowRole']).toBe('EMR_EC2_DefaultRole');
    // aws: tags stripped; user tags kept.
    expect((state as Record<string, unknown>)['Tags']).toEqual([{ Key: 'env', Value: 'test' }]);
  });

  it('reverses a flat InstanceFleets array back into role-keyed CFn Instances', async () => {
    routeSend({
      DescribeClusterCommand: clusterOf('WAITING', {
        InstanceCollectionType: 'INSTANCE_FLEET',
        Ec2InstanceAttributes: { RequestedEc2SubnetIds: ['subnet-a', 'subnet-b'] },
      }),
      ListInstanceFleetsCommand: {
        InstanceFleets: [
          { InstanceFleetType: 'MASTER', Name: 'M', TargetOnDemandCapacity: 1 },
          { InstanceFleetType: 'CORE', TargetSpotCapacity: 2 },
          { InstanceFleetType: 'TASK', TargetSpotCapacity: 5 },
        ],
      },
    });

    const state = await newProvider().readCurrentState(CLUSTER_ID, 'MyCluster', RESOURCE_TYPE);
    const instances = (state as Record<string, unknown>)['Instances'] as Record<string, any>;

    expect(instances['MasterInstanceFleet']).toMatchObject({ Name: 'M', TargetOnDemandCapacity: 1 });
    expect(instances['CoreInstanceFleet']).toMatchObject({ TargetSpotCapacity: 2 });
    expect(instances['TaskInstanceFleets']).toHaveLength(1);
    expect(instances['TaskInstanceFleets'][0]).toMatchObject({ TargetSpotCapacity: 5 });
    expect(instances['Ec2SubnetIds']).toEqual(['subnet-a', 'subnet-b']);
    // Fleet clusters do not list instance groups.
    expect(callsOf(ListInstanceGroupsCommand)).toHaveLength(0);
  });

  it('reads back SessionEnabled and the CloudWatch log configuration in the CFn shape (go-to-k/cdkd#5824)', async () => {
    routeSend({
      DescribeClusterCommand: clusterOf('WAITING', {
        InstanceCollectionType: 'INSTANCE_GROUP',
        SessionEnabled: false,
        MonitoringConfiguration: {
          CloudWatchLogConfiguration: {
            Enabled: true,
            LogGroupName: '/aws/emr/c',
            LogTypes: { STEP_LOGS: ['stdout'] },
          },
          // An SDK-only member CloudFormation does not model: never emitted.
          S3LoggingConfiguration: { LogTypeUploadPolicy: { SYSTEM_LOGS: 'ON_FAILURE' } },
        },
      }),
      ListInstanceGroupsCommand: { InstanceGroups: [] },
    });
    const state = (await newProvider().readCurrentState(
      CLUSTER_ID,
      'MyCluster',
      RESOURCE_TYPE
    )) as Record<string, unknown>;
    expect(state['SessionEnabled']).toBe(false);
    expect(state['MonitoringConfiguration']).toEqual({
      CloudWatchLogConfiguration: {
        Enabled: true,
        LogGroupName: '/aws/emr/c',
        LogTypes: { STEP_LOGS: ['stdout'] },
      },
    });
  });

  it('emits neither key when DescribeCluster does not report them (go-to-k/cdkd#5824)', async () => {
    routeSend({
      DescribeClusterCommand: clusterOf('WAITING', { InstanceCollectionType: 'INSTANCE_GROUP' }),
      ListInstanceGroupsCommand: { InstanceGroups: [] },
    });
    const state = (await newProvider().readCurrentState(
      CLUSTER_ID,
      'MyCluster',
      RESOURCE_TYPE
    )) as Record<string, unknown>;
    expect('SessionEnabled' in state).toBe(false);
    expect('MonitoringConfiguration' in state).toBe(false);
  });

  it('keeps undefined for InvalidRequestException (EMR uses it for more than an unknown id)', async () => {
    routeSend({ DescribeClusterCommand: invalidRequest() });
    const state = await newProvider().readCurrentState(CLUSTER_ID, 'MyCluster', RESOURCE_TYPE);
    expect(state).toBeUndefined();
  });

  it.each(['TERMINATED', 'TERMINATED_WITH_ERRORS'] as const)(
    'returns RESOURCE_NOT_FOUND for a %s cluster',
    async (terminal) => {
      routeSend({ DescribeClusterCommand: clusterOf(terminal) });
      const state = await newProvider().readCurrentState(CLUSTER_ID, 'MyCluster', RESOURCE_TYPE);
      expect(state).toBe(RESOURCE_NOT_FOUND);
      expect(callsOf(ListInstanceGroupsCommand)).toHaveLength(0);
    }
  );

  it('getDriftUnknownPaths lists only what no read returns, and the credentials (go-to-k/cdkd#8448)', () => {
    // The type-level answer (no recorded properties) also skips both policies.
    expect(newProvider().getDriftUnknownPaths(RESOURCE_TYPE).sort()).toEqual(
      [
        'AdditionalInfo',
        'AutoTerminationPolicy',
        'BootstrapActions',
        'Instances.HadoopVersion',
        'KerberosAttributes.ADDomainJoinPassword',
        'KerberosAttributes.ADDomainJoinUser',
        'KerberosAttributes.CrossRealmTrustPrincipalPassword',
        'KerberosAttributes.KdcAdminPassword',
        'ManagedScalingPolicy',
        'Steps',
      ].sort()
    );
  });
});

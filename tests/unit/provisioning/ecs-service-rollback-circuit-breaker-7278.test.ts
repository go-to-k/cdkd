import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// Wire-shape cases: --no-wait keeps the steady-state waiter out of them.
beforeEach(() => {
  process.env['CDKD_NO_WAIT'] = 'true';
});
afterEach(() => {
  delete process.env['CDKD_NO_WAIT'];
});

const { mockSend, mockWarn } = vi.hoisted(() => ({ mockSend: vi.fn(), mockWarn: vi.fn() }));

vi.mock('@aws-sdk/client-ecs', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-ecs')>('@aws-sdk/client-ecs');
  return {
    ...actual,
    ECSClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: mockWarn,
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
      warn: mockWarn,
      error: vi.fn(),
    }),
  };
});

import { UpdateServiceCommand } from '@aws-sdk/client-ecs';
import { ECSProvider } from '../../../src/provisioning/providers/ecs-provider.js';
import type { UpdateContext } from '../../../src/types/resource.js';

const TYPE = 'AWS::ECS::Service';
const SERVICE_ARN = 'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service';
const updateResponse = { service: { serviceArn: SERVICE_ARN, serviceName: 'my-service' } };

/** The pre-deploy template: no DeploymentCircuitBreaker, as CDK synthesizes without `circuitBreaker`. */
const restoredTemplate = (): Record<string, unknown> => ({
  Cluster: 'my-cluster',
  TaskDefinition: 'my-task:1',
  DesiredCount: 0,
  DeploymentConfiguration: {
    Alarms: { AlarmNames: [], Enable: false, Rollback: false },
    MaximumPercent: 200,
    MinimumHealthyPercent: 100,
  },
});

/** The failed deploy's record: it ADDED the breaker. */
const failedDeployRecord = (): Record<string, unknown> => ({
  Cluster: 'my-cluster',
  TaskDefinition: 'my-task:2',
  DesiredCount: 0,
  DeploymentConfiguration: {
    Alarms: { AlarmNames: [], Enable: false, Rollback: false },
    DeploymentCircuitBreaker: { Enable: true, Rollback: true },
    MaximumPercent: 150,
    MinimumHealthyPercent: 50,
  },
});

/** What AWS reported after the restored record's deploy (the live readback shape). */
const observedSnapshot = (): Record<string, unknown> => ({
  DeploymentConfiguration: {
    DeploymentCircuitBreaker: {
      Enable: false,
      Rollback: false,
      ResetOnHealthyTask: true,
      ThresholdConfiguration: { Type: 'BOUNDED_PERCENT', Value: 50 },
    },
    MaximumPercent: 200,
    MinimumHealthyPercent: 100,
    Alarms: { AlarmNames: [], Rollback: false, Enable: false },
    Strategy: 'ROLLING',
    BakeTimeInMinutes: 0,
  },
});

describe('ECS Service rollback restores a circuit breaker the failed deploy added (#7278)', () => {
  let provider: ECSProvider;

  beforeEach(() => {
    provider = new ECSProvider();
    mockSend.mockResolvedValue(updateResponse);
  });

  const sentDeploymentConfiguration = async (
    props: Record<string, unknown>,
    prev: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<Record<string, unknown>> => {
    await provider.update('Svc', SERVICE_ARN, TYPE, props, prev, context);
    const calls = mockSend.mock.calls.filter((c) => c[0] instanceof UpdateServiceCommand);
    expect(calls).toHaveLength(1);
    return calls[0]![0].input.deploymentConfiguration as Record<string, unknown>;
  };

  it('sends the pre-deploy breaker from the restored snapshot on a rollback revert', async () => {
    const sent = await sentDeploymentConfiguration(restoredTemplate(), failedDeployRecord(), {
      replayingState: true,
      restoredObservedProperties: observedSnapshot(),
    });

    expect(sent).toEqual({
      alarms: { alarmNames: [], enable: false, rollback: false },
      maximumPercent: 200,
      minimumHealthyPercent: 100,
      deploymentCircuitBreaker: {
        enable: false,
        rollback: false,
        resetOnHealthyTask: true,
        thresholdConfiguration: { type: 'BOUNDED_PERCENT', value: 50 },
      },
    });
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it('a forward update omitting the breaker still sends none (CloudFormation keeps it too)', async () => {
    const sent = await sentDeploymentConfiguration(restoredTemplate(), failedDeployRecord());

    expect(sent).not.toHaveProperty('deploymentCircuitBreaker');
  });

  it('a snapshot handed to a NON-replay update is ignored', async () => {
    const sent = await sentDeploymentConfiguration(restoredTemplate(), failedDeployRecord(), {
      restoredObservedProperties: observedSnapshot(),
    });

    expect(sent).not.toHaveProperty('deploymentCircuitBreaker');
  });

  it('drift --revert (a readback desired side) never takes the restore', async () => {
    const sent = await sentDeploymentConfiguration(restoredTemplate(), failedDeployRecord(), {
      desiredFromAwsReadback: true,
      restoredObservedProperties: observedSnapshot(),
    });

    expect(sent).not.toHaveProperty('deploymentCircuitBreaker');
  });

  it('a failed deploy that declared no breaker either restores nothing', async () => {
    const prev = failedDeployRecord();
    delete (prev['DeploymentConfiguration'] as Record<string, unknown>)['DeploymentCircuitBreaker'];

    const sent = await sentDeploymentConfiguration(restoredTemplate(), prev, {
      replayingState: true,
      restoredObservedProperties: observedSnapshot(),
    });

    expect(sent).not.toHaveProperty('deploymentCircuitBreaker');
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it('a restored template that DECLARES the breaker is sent as declared, not from the snapshot', async () => {
    const props = restoredTemplate();
    (props['DeploymentConfiguration'] as Record<string, unknown>)['DeploymentCircuitBreaker'] = {
      Enable: true,
      Rollback: false,
    };

    const sent = await sentDeploymentConfiguration(props, failedDeployRecord(), {
      replayingState: true,
      restoredObservedProperties: observedSnapshot(),
    });

    expect(sent['deploymentCircuitBreaker']).toEqual({ enable: true, rollback: false });
  });

  it.each([
    ['no snapshot', undefined],
    ['a snapshot without the block', { DeploymentConfiguration: { MaximumPercent: 200 } }],
    [
      'a redacted Enable',
      { DeploymentConfiguration: { DeploymentCircuitBreaker: { Enable: '***', Rollback: false } } },
    ],
    [
      'a missing Rollback',
      { DeploymentConfiguration: { DeploymentCircuitBreaker: { Enable: false } } },
    ],
    ['a malformed DeploymentConfiguration', { DeploymentConfiguration: 'oops' }],
  ])('%s keeps the live breaker and warns', async (_label, snapshot) => {
    const sent = await sentDeploymentConfiguration(restoredTemplate(), failedDeployRecord(), {
      replayingState: true,
      restoredObservedProperties: snapshot as Record<string, unknown> | undefined,
    });

    expect(sent).not.toHaveProperty('deploymentCircuitBreaker');
    expect(mockWarn).toHaveBeenCalledTimes(1);
    expect(String(mockWarn.mock.calls[0]![0])).toContain(
      'the circuit breaker the failed deploy applied stays'
    );
  });

  it('copies only the well-formed optional members', async () => {
    const snapshot = observedSnapshot();
    const breaker = (snapshot['DeploymentConfiguration'] as Record<string, unknown>)[
      'DeploymentCircuitBreaker'
    ] as Record<string, unknown>;
    breaker['ResetOnHealthyTask'] = 'yes';
    breaker['ThresholdConfiguration'] = { Type: 'BOUNDED_PERCENT', Value: '50' };

    const sent = await sentDeploymentConfiguration(restoredTemplate(), failedDeployRecord(), {
      replayingState: true,
      restoredObservedProperties: snapshot,
    });

    expect(sent['deploymentCircuitBreaker']).toEqual({ enable: false, rollback: false });
    expect(Object.keys(sent['deploymentCircuitBreaker'] as object)).toEqual(['enable', 'rollback']);
  });

  it.each([['***'], ['{{resolve:ssm:/x}}'], ['SOMETHING_ELSE']])(
    'a ThresholdConfiguration.Type outside ThresholdType (%s) is never sent',
    async (type) => {
      const snapshot = observedSnapshot();
      (
        (snapshot['DeploymentConfiguration'] as Record<string, unknown>)[
          'DeploymentCircuitBreaker'
        ] as Record<string, unknown>
      )['ThresholdConfiguration'] = { Type: type, Value: 50 };

      const sent = await sentDeploymentConfiguration(restoredTemplate(), failedDeployRecord(), {
        replayingState: true,
        restoredObservedProperties: snapshot,
      });

      expect(sent['deploymentCircuitBreaker']).toEqual({
        enable: false,
        rollback: false,
        resetOnHealthyTask: true,
      });
    }
  );

  it('an optional member the failed deploy declared but the snapshot lacks gets the AWS default', async () => {
    const prev = failedDeployRecord();
    (prev['DeploymentConfiguration'] as Record<string, unknown>)['DeploymentCircuitBreaker'] = {
      Enable: true,
      Rollback: true,
      ResetOnHealthyTask: false,
      ThresholdConfiguration: { Type: 'COUNT', Value: 3 },
    };

    const sent = await sentDeploymentConfiguration(restoredTemplate(), prev, {
      replayingState: true,
      restoredObservedProperties: {
        DeploymentConfiguration: { DeploymentCircuitBreaker: { Enable: false, Rollback: false } },
      },
    });

    // Omitted, UpdateService would keep the failed deploy's `false` / {COUNT, 3}.
    expect(sent['deploymentCircuitBreaker']).toEqual({
      enable: false,
      rollback: false,
      resetOnHealthyTask: true,
      thresholdConfiguration: { type: 'BOUNDED_PERCENT', value: 50 },
    });
  });
});

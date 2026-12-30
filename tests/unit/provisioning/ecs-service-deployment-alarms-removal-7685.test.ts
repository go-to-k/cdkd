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

/** What CloudFormation leaves after the same removal (measured, #7685). */
const DETACHED = { alarmNames: [], enable: false, rollback: false };

/** The issue's v1: alarms declared beside MaximumPercent. */
const withAlarms = (): Record<string, unknown> => ({
  Cluster: 'my-cluster',
  TaskDefinition: 'my-task:1',
  DesiredCount: 0,
  DeploymentConfiguration: {
    Alarms: { AlarmNames: ['MyAlarm'], Enable: true, Rollback: false },
    MaximumPercent: 200,
  },
});

/** The issue's v2: the block stays, `Alarms` is gone. */
const withoutAlarms = (): Record<string, unknown> => ({
  Cluster: 'my-cluster',
  TaskDefinition: 'my-task:1',
  DesiredCount: 0,
  DeploymentConfiguration: { MaximumPercent: 200 },
});

describe('ECS Service: a dropped DeploymentConfiguration.Alarms is detached (#7685)', () => {
  let provider: ECSProvider;

  beforeEach(() => {
    mockSend.mockReset();
    mockWarn.mockReset();
    provider = new ECSProvider();
    mockSend.mockResolvedValue(updateResponse);
  });

  const sentDeploymentConfiguration = async (
    props: Record<string, unknown>,
    prev: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<Record<string, unknown> | undefined> => {
    await provider.update('Svc', SERVICE_ARN, TYPE, props, prev, context);
    const calls = mockSend.mock.calls.filter((c) => c[0] instanceof UpdateServiceCommand);
    expect(calls).toHaveLength(1);
    return calls[0]![0].input.deploymentConfiguration as Record<string, unknown> | undefined;
  };

  it('a forward update dropping Alarms sends the detached value on the one UpdateService', async () => {
    const sent = await sentDeploymentConfiguration(withoutAlarms(), withAlarms());

    expect(sent).toEqual({ maximumPercent: 200, alarms: DETACHED });
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it('a dropped Alarms beside a dropped circuit breaker resets only Alarms (the breaker is CFn parity)', async () => {
    const prev = withAlarms();
    (prev['DeploymentConfiguration'] as Record<string, unknown>)['DeploymentCircuitBreaker'] = {
      Enable: true,
      Rollback: true,
    };

    const sent = await sentDeploymentConfiguration(withoutAlarms(), prev);

    expect(sent).toEqual({ maximumPercent: 200, alarms: DETACHED });
  });

  it('a kept Alarms is sent as declared', async () => {
    const props = withAlarms();
    (props['DeploymentConfiguration'] as Record<string, unknown>)['MaximumPercent'] = 150;

    const sent = await sentDeploymentConfiguration(props, withAlarms());

    expect(sent).toEqual({
      alarms: { alarmNames: ['MyAlarm'], enable: true, rollback: false },
      maximumPercent: 150,
    });
  });

  it('an Alarms the previous template never declared is left alone', async () => {
    const sent = await sentDeploymentConfiguration(withoutAlarms(), withoutAlarms());

    expect(sent).toEqual({ maximumPercent: 200 });
  });

  it('removing the whole DeploymentConfiguration detaches them too, as CloudFormation does (#9756)', async () => {
    const props = withoutAlarms();
    delete props['DeploymentConfiguration'];

    const sent = await sentDeploymentConfiguration(props, withAlarms());

    expect(sent).toEqual({ alarms: DETACHED });
  });

  it.each([
    ['a string', 'oops'],
    ['null', null],
    ['an array', []],
  ])('a previous Alarms that is %s reads as not declared', async (_label, alarms) => {
    const prev = withoutAlarms();
    (prev['DeploymentConfiguration'] as Record<string, unknown>)['Alarms'] = alarms;

    const sent = await sentDeploymentConfiguration(withoutAlarms(), prev);

    expect(sent).toEqual({ maximumPercent: 200 });
  });

  /** AWS's reading after the restored record's deploy (the live readback shape). */
  const observedBefore = (alarms?: unknown): Record<string, unknown> => ({
    DeploymentConfiguration: {
      MaximumPercent: 200,
      DeploymentCircuitBreaker: { Enable: false, Rollback: false },
      ...(alarms !== undefined ? { Alarms: alarms } : {}),
    },
  });

  it('a rollback revert to a record without Alarms restores the pre-deploy reading, not a detach (#7278)', async () => {
    const sent = await sentDeploymentConfiguration(withoutAlarms(), withAlarms(), {
      replayingState: true,
      restoredObservedProperties: observedBefore({
        AlarmNames: ['OutOfBandAlarm'],
        Enable: true,
        Rollback: true,
      }),
    });

    expect(sent).toEqual({
      maximumPercent: 200,
      alarms: { alarmNames: ['OutOfBandAlarm'], enable: true, rollback: true },
    });
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it.each([
    ['no snapshot', undefined],
    ['a snapshot without Alarms', observedBefore()],
    ['a redacted Enable', observedBefore({ AlarmNames: [], Enable: '***', Rollback: false })],
    ['a missing Rollback', observedBefore({ AlarmNames: [], Enable: false })],
    ['non-string AlarmNames', observedBefore({ AlarmNames: [7], Enable: false, Rollback: false })],
    ['a malformed DeploymentConfiguration', { DeploymentConfiguration: 'oops' }],
  ])('a rollback revert with %s warns and sends no alarms', async (_label, snapshot) => {
    const sent = await sentDeploymentConfiguration(withoutAlarms(), withAlarms(), {
      replayingState: true,
      restoredObservedProperties: snapshot as Record<string, unknown> | undefined,
    });

    expect(sent).toEqual({ maximumPercent: 200 });
    expect(mockWarn).toHaveBeenCalledTimes(1);
    const text = String(mockWarn.mock.calls[0]![0]);
    expect(text).toContain('ECS service Svc');
    expect(text).toContain('the deployment alarms the failed deploy applied stay');
  });

  it('a rollback revert restores both the breaker and the alarms the failed deploy added from one snapshot (#7278)', async () => {
    const prev = withAlarms();
    (prev['DeploymentConfiguration'] as Record<string, unknown>)['DeploymentCircuitBreaker'] = {
      Enable: true,
      Rollback: true,
    };

    const sent = await sentDeploymentConfiguration(withoutAlarms(), prev, {
      replayingState: true,
      restoredObservedProperties: observedBefore({
        AlarmNames: ['PreDeployAlarm'],
        Enable: false,
        Rollback: false,
      }),
    });

    expect(sent).toEqual({
      maximumPercent: 200,
      deploymentCircuitBreaker: { enable: false, rollback: false },
      alarms: { alarmNames: ['PreDeployAlarm'], enable: false, rollback: false },
    });
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it('a rollback revert to a record WITH Alarms restores them as declared', async () => {
    const sent = await sentDeploymentConfiguration(withAlarms(), withoutAlarms(), {
      replayingState: true,
    });

    expect(sent).toEqual({
      alarms: { alarmNames: ['MyAlarm'], enable: true, rollback: false },
      maximumPercent: 200,
    });
  });

  it('drift --revert never reads a removal from the AWS readback on the previous side', async () => {
    const sent = await sentDeploymentConfiguration(withoutAlarms(), withAlarms(), {
      desiredFromAwsReadback: true,
    });

    expect(sent).toEqual({ maximumPercent: 200 });
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const { mockSend } = vi.hoisted(() => ({ mockSend: vi.fn() }));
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

import { UpdateServiceCommand } from '@aws-sdk/client-ecs';
import { ECSProvider } from '../../../src/provisioning/providers/ecs-provider.js';

const ARN = 'arn:aws:ecs:us-east-1:123456789012:service/c/s';
const service = (type: string | undefined, extra: Record<string, unknown> = {}) => ({
  Cluster: 'c',
  TaskDefinition: 'web:1',
  PlatformVersion: '1.4.0',
  NetworkConfiguration: { AwsvpcConfiguration: { Subnets: ['subnet-1'] } },
  CapacityProviderStrategy: [{ CapacityProvider: 'FARGATE', Weight: 1 }],
  HealthCheckGracePeriodSeconds: 60,
  ...(type !== undefined && { DeploymentController: { Type: type } }),
  ...extra,
});
const OWNED = [
  'taskDefinition',
  'platformVersion',
  'networkConfiguration',
  'capacityProviderStrategy',
] as const;

describe('UpdateService of a service CodeDeploy deploys (go-to-k/cdkd#9765)', () => {
  beforeEach(() => {
    process.env['CDKD_NO_WAIT'] = 'true';
    mockSend.mockReset();
    mockSend.mockResolvedValue({ service: { serviceArn: ARN, serviceName: 's' } });
  });
  afterEach(() => {
    delete process.env['CDKD_NO_WAIT'];
  });

  async function sent(
    desired: Record<string, unknown>,
    previous: Record<string, unknown>,
    context?: Record<string, unknown>
  ) {
    await new ECSProvider().update('Svc', ARN, 'AWS::ECS::Service', desired, previous, context);
    const update = mockSend.mock.calls.map(([c]) => c).find((c) => c instanceof UpdateServiceCommand);
    const input = (update as UpdateServiceCommand).input;
    return { input, owned: OWNED.filter((key) => input[key] !== undefined) };
  }
  const grace = { HealthCheckGracePeriodSeconds: 90 };

  it('leaves out what CodeDeploy may have moved when the template did not change it', async () => {
    const { input, owned } = await sent(service('CODE_DEPLOY', grace), service('CODE_DEPLOY'));
    expect(owned).toEqual([]);
    expect(input.healthCheckGracePeriodSeconds).toBe(90);
  });

  it('still sends a changed value, so AWS refuses it as it does for CloudFormation', async () => {
    const { owned } = await sent(
      service('CODE_DEPLOY', { TaskDefinition: 'web:2' }),
      service('CODE_DEPLOY')
    );
    expect(owned).toEqual(['taskDefinition']);
  });

  it('a rollback never sends the old task definition, which the refused update did not move', async () => {
    const { input, owned } = await sent(
      service('CODE_DEPLOY'),
      service('CODE_DEPLOY', { TaskDefinition: 'web:2', ...grace }),
      { replayingState: true }
    );
    expect(owned).toEqual([]);
    expect(input.healthCheckGracePeriodSeconds).toBe(60);
  });

  it.each([
    ['PlatformVersion', '1.3.0'],
    ['NetworkConfiguration', { AwsvpcConfiguration: { Subnets: ['subnet-2'] } }],
  ])('a rollback never sends the old %s either', async (key, value) => {
    const { owned } = await sent(service('CODE_DEPLOY'), service('CODE_DEPLOY', { [key]: value }), {
      replayingState: true,
    });
    expect(owned).toEqual([]);
  });

  it('a rollback sends them where another controller applied the update', async () => {
    mockSend.mockResolvedValue({
      service: { serviceArn: ARN, serviceName: 's' },
      services: [{ deploymentController: { type: 'ECS' } }],
    });
    const { owned } = await sent(
      service('CODE_DEPLOY'),
      service('ECS', { TaskDefinition: 'web:2' }),
      { replayingState: true }
    );
    expect(owned).toContain('taskDefinition');
  });

  it('a rollback leaves them out when AWS refused the controller change', async () => {
    mockSend.mockResolvedValue({
      service: { serviceArn: ARN, serviceName: 's' },
      services: [{ deploymentController: { type: 'CODE_DEPLOY' } }],
    });
    const { owned } = await sent(
      service('CODE_DEPLOY'),
      service('ECS', { TaskDefinition: 'web:2' }),
      { replayingState: true, previousIsAttempted: true }
    );
    expect(owned).not.toContain('taskDefinition');
  });

  it('a rollback reads the controller again after a throttled read', async () => {
    mockSend.mockResolvedValue({
      service: { serviceArn: ARN, serviceName: 's' },
      services: [{ deploymentController: { type: 'CODE_DEPLOY' } }],
    });
    mockSend.mockRejectedValueOnce(
      Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' })
    );
    const { owned } = await sent(
      service('CODE_DEPLOY'),
      service('ECS', { TaskDefinition: 'web:2' }),
      { replayingState: true }
    );
    expect(owned).not.toContain('taskDefinition');
  });

  it('a rollback sends nothing when the controller cannot be read', async () => {
    mockSend.mockRejectedValue(Object.assign(new Error('no'), { name: 'AccessDeniedException' }));
    await expect(
      sent(service('CODE_DEPLOY'), service('ECS', { TaskDefinition: 'web:2' }), {
        replayingState: true,
      })
    ).rejects.toThrow('no');
    expect(mockSend.mock.calls.some(([c]) => c instanceof UpdateServiceCommand)).toBe(false);
  });

  it('leaves out a value whose keys only changed order', async () => {
    const vpc = (config: object) => ({ NetworkConfiguration: { AwsvpcConfiguration: config } });
    const { owned } = await sent(
      service('CODE_DEPLOY', { ...grace, ...vpc({ Subnets: ['s'], AssignPublicIp: 'ENABLED' }) }),
      service('CODE_DEPLOY', vpc({ AssignPublicIp: 'ENABLED', Subnets: ['s'] }))
    );
    expect(owned).toEqual([]);
  });

  it('a drift revert still sends the recorded value', async () => {
    const { owned } = await sent(
      service('CODE_DEPLOY'),
      service('CODE_DEPLOY', { TaskDefinition: 'web:2' }),
      { desiredFromAwsReadback: true }
    );
    expect(owned).toContain('taskDefinition');
  });

  it.each([undefined, 'ECS', 'EXTERNAL'])('sends all of them under controller %s', async (type) => {
    const { owned } = await sent(service(type, grace), service(type));
    expect(owned).toEqual([...OWNED]);
  });
});

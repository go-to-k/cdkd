import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// go-to-k/cdkd#7365: a template omitting DesiredCount (CDK's
// `@aws-cdk/aws-ecs:removeDefaultDesiredCount`, on in every `cdk init` app)
// creates with 1, as CloudFormation does; the ECS API refuses a REPLICA
// service without one ("DesiredCount is missing").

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

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return { getLogger: () => ({ ...child, child: () => child }) };
});

import { CreateServiceCommand, UpdateServiceCommand } from '@aws-sdk/client-ecs';
import { ECSProvider } from '../../../src/provisioning/providers/ecs-provider.js';

const TYPE = 'AWS::ECS::Service';
const SERVICE_ARN = 'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service';

const sentInput = (ctor: new (...args: never[]) => object) =>
  (mockSend.mock.calls.find((c) => c[0] instanceof ctor)?.[0] as { input: Record<string, unknown> })
    .input;

describe('ECS Service DesiredCount default on create (#7365)', () => {
  let provider: ECSProvider;

  beforeEach(() => {
    // --no-wait keeps the steady-state waiter and the pre-create name probe out.
    process.env['CDKD_NO_WAIT'] = 'true';
    mockSend.mockResolvedValue({
      service: { serviceArn: SERVICE_ARN, serviceName: 'my-service' },
    });
    provider = new ECSProvider();
  });
  afterEach(() => {
    delete process.env['CDKD_NO_WAIT'];
  });

  it.each([
    ['omitted', {}, 1],
    ['omitted, explicit REPLICA strategy', { SchedulingStrategy: 'REPLICA' }, 1],
    // CloudFormation reads a null property as absent.
    ['null', { DesiredCount: null }, 1],
    ['declared 0', { DesiredCount: 0 }, 0],
    ['declared 3', { DesiredCount: 3 }, 3],
  ])('sends desiredCount when DesiredCount is %s', async (_label, extra, expected) => {
    await provider.create('Svc', TYPE, {
      Cluster: 'my-cluster',
      TaskDefinition: 'my-task:1',
      ServiceName: 'my-service',
      ...extra,
    });
    expect(sentInput(CreateServiceCommand)['desiredCount']).toBe(expected);
  });

  it('sends no desiredCount for a DAEMON service, which takes none', async () => {
    await provider.create('Svc', TYPE, {
      Cluster: 'my-cluster',
      TaskDefinition: 'my-task:1',
      ServiceName: 'my-service',
      SchedulingStrategy: 'DAEMON',
    });
    const input = sentInput(CreateServiceCommand);
    expect(input['schedulingStrategy']).toBe('DAEMON');
    expect(input['desiredCount']).toBeUndefined();
  });

  it('leaves an update that omits DesiredCount without one, keeping the live count', async () => {
    const props = { Cluster: 'my-cluster', TaskDefinition: 'my-task:2', ServiceName: 'my-service' };
    await provider.update('Svc', SERVICE_ARN, TYPE, props, {
      ...props,
      TaskDefinition: 'my-task:1',
    });
    const update = sentInput(UpdateServiceCommand);
    expect(update['taskDefinition']).toBe('my-task:2');
    expect(update['desiredCount']).toBeUndefined();
  });
});

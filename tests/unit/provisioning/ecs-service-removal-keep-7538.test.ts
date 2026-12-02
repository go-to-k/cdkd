import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// go-to-k/cdkd#7538: an AWS::ECS::Service template removal of LoadBalancers /
// ServiceRegistries keeps both attached, as CloudFormation does; an entry
// whose referent this deploy deletes from the stack is detached; a rollback
// revert restores the pre-deploy snapshot.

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
const TG = 'arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/tg/abc';
const TG2 = 'arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/tg2/def';
const SD = 'arn:aws:servicediscovery:us-east-1:123456789012:service/srv-abc';

const LB = [{ ContainerName: 'web', ContainerPort: 80, TargetGroupArn: TG }];
const SR = [{ RegistryArn: SD }];
const base = (): Record<string, unknown> => ({ Cluster: 'my-cluster', TaskDefinition: 'td:1' });
const attached = (): Record<string, unknown> => ({
  ...base(),
  LoadBalancers: LB,
  ServiceRegistries: SR,
});

/** A `removedInThisDeploy` over `[type, physicalId]` pairs. */
const removing =
  (...pairs: Array<[string, string]>): NonNullable<UpdateContext['removedInThisDeploy']> =>
  (type, id) =>
    pairs.some(([t, i]) => t === type && i === id) ? {} : undefined;

let provider: ECSProvider;

beforeEach(() => {
  mockSend.mockReset();
  mockWarn.mockReset();
  mockSend.mockResolvedValue({ service: { serviceArn: SERVICE_ARN, serviceName: 'my-service' } });
  provider = new ECSProvider();
});

async function updateInput(
  desired: Record<string, unknown>,
  previous: Record<string, unknown>,
  context?: UpdateContext
): Promise<Record<string, unknown>> {
  await provider.update('Svc', SERVICE_ARN, TYPE, desired, previous, context);
  const call = mockSend.mock.calls.find(([c]) => c instanceof UpdateServiceCommand);
  expect(call).toBeDefined();
  return call![0].input as Record<string, unknown>;
}

describe('template removal (go-to-k/cdkd#7538)', () => {
  it('sends nothing for removed LoadBalancers and ServiceRegistries', async () => {
    const input = await updateInput({ ...base(), DesiredCount: 2 }, attached());
    expect(input['loadBalancers']).toBeUndefined();
    expect(input['serviceRegistries']).toBeUndefined();
    expect(input['desiredCount']).toBe(2);
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it('keeps an entry whose referent stays (a deploy removing other records)', async () => {
    const input = await updateInput(base(), attached(), {
      removedInThisDeploy: removing(['AWS::SQS::Queue', TG]),
    });
    expect(input['loadBalancers']).toBeUndefined();
    expect(input['serviceRegistries']).toBeUndefined();
  });

  it('still sends a declared empty list', async () => {
    const input = await updateInput(
      { ...base(), LoadBalancers: [], ServiceRegistries: [] },
      attached()
    );
    expect(input['loadBalancers']).toEqual([]);
    expect(input['serviceRegistries']).toEqual([]);
  });

  it('detaches both when this deploy deletes the target group and the Cloud Map service', async () => {
    const input = await updateInput(base(), attached(), {
      removedInThisDeploy: removing(
        ['AWS::ElasticLoadBalancingV2::TargetGroup', TG],
        ['AWS::ServiceDiscovery::Service', 'srv-abc']
      ),
    });
    expect(input['loadBalancers']).toEqual([]);
    expect(input['serviceRegistries']).toEqual([]);
  });

  it('detaches only the entry whose target group goes, keeping the other', async () => {
    const previous = {
      ...base(),
      LoadBalancers: [...LB, { ContainerName: 'web', ContainerPort: 81, TargetGroupArn: TG2 }],
    };
    const input = await updateInput(base(), previous, {
      removedInThisDeploy: removing(['AWS::ElasticLoadBalancingV2::TargetGroup', TG]),
    });
    expect(input['loadBalancers']).toEqual([
      { containerName: 'web', containerPort: 81, targetGroupArn: TG2 },
    ]);
  });

  it("detaches an entry whose blue/green alternate target group goes", async () => {
    const previous = {
      ...base(),
      LoadBalancers: [{ ...LB[0], AdvancedConfiguration: { AlternateTargetGroupArn: TG2 } }],
    };
    const input = await updateInput(base(), previous, {
      removedInThisDeploy: removing(['AWS::ElasticLoadBalancingV2::TargetGroup', TG2]),
    });
    expect(input['loadBalancers']).toEqual([]);
  });

  it('detaches a reference removed by an EARLIER deploy when its referent goes now', async () => {
    const input = await updateInput({ ...base(), DesiredCount: 1 }, base(), {
      removedInThisDeploy: removing(
        ['AWS::ElasticLoadBalancingV2::TargetGroup', TG],
        ['AWS::ServiceDiscovery::Service', 'srv-abc']
      ),
      recordObservedProperties: { LoadBalancers: LB, ServiceRegistries: SR },
    });
    expect(input['loadBalancers']).toEqual([]);
    expect(input['serviceRegistries']).toEqual([]);
  });

  it('keeps, sending nothing, a previous list cdkd cannot read back', async () => {
    const previous = {
      ...base(),
      LoadBalancers: [LB[0], { ContainerName: '***', ContainerPort: 81, TargetGroupArn: TG2 }],
    };
    const input = await updateInput(base(), previous, {
      removedInThisDeploy: removing(['AWS::ElasticLoadBalancingV2::TargetGroup', TG]),
    });
    expect(input['loadBalancers']).toBeUndefined();
  });

  it('detaches an entry whose classic load balancer goes', async () => {
    const previous = { ...base(), LoadBalancers: [{ ContainerName: 'web', ContainerPort: 80, LoadBalancerName: 'clb' }] };
    const input = await updateInput(base(), previous, {
      removedInThisDeploy: removing(['AWS::ElasticLoadBalancing::LoadBalancer', 'clb']),
    });
    expect(input['loadBalancers']).toEqual([]);
  });

  it('keeps the list under a non-ECS controller even when its referent goes', async () => {
    const controller = { DeploymentController: { Type: 'CODE_DEPLOY' } };
    const input = await updateInput(
      { ...base(), ...controller, DesiredCount: 1 },
      { ...base(), ...controller },
      {
        removedInThisDeploy: removing(['AWS::ElasticLoadBalancingV2::TargetGroup', TG]),
        recordObservedProperties: { LoadBalancers: LB },
      }
    );
    expect(input['loadBalancers']).toBeUndefined();
  });

  it('ignores a redacted earlier-removed observed list', async () => {
    const input = await updateInput({ ...base(), DesiredCount: 1 }, base(), {
      removedInThisDeploy: removing(['AWS::ElasticLoadBalancingV2::TargetGroup', TG]),
      recordObservedProperties: { LoadBalancers: '***' },
    });
    expect(input['loadBalancers']).toBeUndefined();
  });

  it('leaves an earlier-removed reference alone while its referent stays', async () => {
    const input = await updateInput({ ...base(), DesiredCount: 1 }, base(), {
      removedInThisDeploy: removing(['AWS::SQS::Queue', 'q']),
      recordObservedProperties: { LoadBalancers: LB, ServiceRegistries: SR },
    });
    expect(input['loadBalancers']).toBeUndefined();
    expect(input['serviceRegistries']).toBeUndefined();
  });
});

describe('rollback revert (go-to-k/cdkd#7538)', () => {
  it('restores the snapshot the restored record observed', async () => {
    const input = await updateInput(base(), attached(), {
      replayingState: true,
      restoredObservedProperties: {
        LoadBalancers: [{ TargetGroupArn: TG2, ContainerName: 'web', ContainerPort: 80 }],
        ServiceRegistries: [],
      },
    });
    expect(input['loadBalancers']).toEqual([
      { targetGroupArn: TG2, containerName: 'web', containerPort: 80 },
    ]);
    expect(input['serviceRegistries']).toEqual([]);
  });

  it('keeps the live value and warns without a snapshot', async () => {
    const input = await updateInput(base(), attached(), { replayingState: true });
    expect(input['loadBalancers']).toBeUndefined();
    expect(input['serviceRegistries']).toBeUndefined();
    expect(mockWarn).toHaveBeenCalledWith(expect.stringMatching(/declares no LoadBalancers/));
    expect(mockWarn).toHaveBeenCalledWith(expect.stringMatching(/declares no ServiceRegistries/));
  });

  it('keeps the live value and warns on an unusable or redacted snapshot', async () => {
    const input = await updateInput(base(), attached(), {
      replayingState: true,
      restoredObservedProperties: {
        LoadBalancers: [{ TargetGroupArn: 42 }],
        ServiceRegistries: '***',
      },
    });
    expect(input['loadBalancers']).toBeUndefined();
    expect(input['serviceRegistries']).toBeUndefined();
    expect(mockWarn).toHaveBeenCalledTimes(2);
  });

  it('resets when the snapshot lacks the key', async () => {
    const input = await updateInput(base(), attached(), {
      replayingState: true,
      restoredObservedProperties: {},
    });
    expect(input['loadBalancers']).toEqual([]);
    expect(input['serviceRegistries']).toEqual([]);
  });

  it('ignores an earlier-removed reference on a revert', async () => {
    const input = await updateInput({ ...base(), DesiredCount: 1 }, base(), {
      replayingState: true,
      restoredObservedProperties: {},
      removedInThisDeploy: removing(['AWS::ElasticLoadBalancingV2::TargetGroup', TG]),
      recordObservedProperties: { LoadBalancers: LB },
    });
    expect(input['loadBalancers']).toBeUndefined();
  });

  it('ignores the removed referents on a revert', async () => {
    const input = await updateInput(base(), attached(), {
      replayingState: true,
      restoredObservedProperties: { LoadBalancers: LB, ServiceRegistries: SR },
      removedInThisDeploy: removing(['AWS::ElasticLoadBalancingV2::TargetGroup', TG]),
    });
    expect(input['loadBalancers']).toBeUndefined();
    expect(input['serviceRegistries']).toBeUndefined();
  });
});

describe('drift --revert (go-to-k/cdkd#7538)', () => {
  it('clears a value the readback desired side lacks', async () => {
    const input = await updateInput(base(), attached(), { desiredFromAwsReadback: true });
    expect(input['loadBalancers']).toEqual([]);
    expect(input['serviceRegistries']).toEqual([]);
  });
});

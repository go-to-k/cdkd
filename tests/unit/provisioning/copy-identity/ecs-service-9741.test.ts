import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

const mockSend = vi.hoisted(() => vi.fn());
const region = vi.hoisted(() => ({ value: 'us-east-1' }));

vi.mock('@aws-sdk/client-ecs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-ecs')>();
  return {
    ...actual,
    ECSClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve(region.value) },
    })),
  };
});

import { CreateServiceCommand, DescribeServicesCommand } from '@aws-sdk/client-ecs';
import { ECSProvider } from '../../../../src/provisioning/providers/ecs-provider.js';
import { RESOURCE_NOT_FOUND } from '../../../../src/types/resource.js';

const TYPE = 'AWS::ECS::Service';
const ARN = 'arn:aws:ecs:us-east-1:123456789012:service/cluster-1/svc-1';
const service = {
  serviceArn: ARN,
  serviceName: 'svc-1',
  status: 'ACTIVE',
  createdAt: new Date('2026-01-02T03:04:05.678Z'),
};

function sentNames(): string[] {
  return mockSend.mock.calls.map(([command]) => (command as object).constructor.name);
}

describe('ECS service copy identity (#9741)', () => {
  beforeEach(() => {
    mockSend.mockReset();
    region.value = 'us-east-1';
    process.env['CDKD_NO_WAIT'] = 'true';
  });

  afterEach(() => {
    delete process.env['CDKD_NO_WAIT'];
  });

  it('create returns the creation time CreateService answered, with no added call', async () => {
    mockSend.mockResolvedValueOnce({ service });
    const result = await new ECSProvider().create('Svc', TYPE, {
      Cluster: 'cluster-1',
      ServiceName: 'svc-1',
      TaskDefinition: 'arn:aws:ecs:us-east-1:123456789012:task-definition/td:1',
      DesiredCount: 1,
      LaunchType: 'FARGATE',
    });
    expect(result.copyIdentity).toBe('2026-01-02T03:04:05Z');
    expect(result.attributes).toEqual({ ServiceArn: ARN, Name: 'svc-1' });
    expect(sentNames()).toEqual([CreateServiceCommand.name]);
  });

  it('recreatedCopyIdentity reads the same value back', async () => {
    mockSend.mockResolvedValueOnce({ services: [service], failures: [] });
    const live = await new ECSProvider().recreatedCopyIdentity(ARN, TYPE, {
      expectedRegion: 'us-east-1',
    });
    expect(live).toBe('2026-01-02T03:04:05Z');
    expect(sentNames()).toEqual([DescribeServicesCommand.name]);
  });

  it('recreatedCopyIdentity answers not-found for a MISSING or INACTIVE service', async () => {
    mockSend.mockResolvedValueOnce({ services: [], failures: [{ arn: ARN, reason: 'MISSING' }] });
    mockSend.mockResolvedValueOnce({ services: [{ ...service, status: 'INACTIVE' }] });
    const provider = new ECSProvider();
    const context = { expectedRegion: 'us-east-1' };
    expect(await provider.recreatedCopyIdentity(ARN, TYPE, context)).toBe(RESOURCE_NOT_FOUND);
    expect(await provider.recreatedCopyIdentity(ARN, TYPE, context)).toBe(RESOURCE_NOT_FOUND);
  });

  it('recreatedCopyIdentity cannot tell through a client in another region', async () => {
    region.value = 'eu-west-1';
    const live = await new ECSProvider().recreatedCopyIdentity(ARN, TYPE, {
      expectedRegion: 'us-east-1',
    });
    expect(live).toBeUndefined();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('recreatedCopyIdentity answers nothing for the other ECS types', async () => {
    const live = await new ECSProvider().recreatedCopyIdentity('cluster-1', 'AWS::ECS::Cluster', {
      expectedRegion: 'us-east-1',
    });
    expect(live).toBeUndefined();
    expect(mockSend).not.toHaveBeenCalled();
  });
});

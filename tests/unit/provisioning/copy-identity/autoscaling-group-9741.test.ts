import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockSend = vi.hoisted(() => vi.fn());
const mockEc2Send = vi.hoisted(() => vi.fn());
const region = vi.hoisted(() => ({ value: 'us-east-1' }));

vi.mock('@aws-sdk/client-ec2', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-ec2')>();
  return {
    ...actual,
    EC2Client: vi.fn(() => ({
      send: mockEc2Send,
      config: { region: () => Promise.resolve(region.value) },
    })),
  };
});

vi.mock('@aws-sdk/client-auto-scaling', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-auto-scaling')>();
  return {
    ...actual,
    AutoScalingClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve(region.value) },
    })),
  };
});

import {
  CreateAutoScalingGroupCommand,
  DescribeAutoScalingGroupsCommand,
} from '@aws-sdk/client-auto-scaling';
import { ASGProvider } from '../../../../src/provisioning/providers/asg-provider.js';
import { RESOURCE_NOT_FOUND } from '../../../../src/types/resource.js';

const TYPE = 'AWS::AutoScaling::AutoScalingGroup';
const group = {
  AutoScalingGroupName: 'asg-1',
  AutoScalingGroupARN:
    'arn:aws:autoscaling:us-east-1:123456789012:autoScalingGroup:abc:autoScalingGroupName/asg-1',
  MinSize: 0,
  MaxSize: 1,
  CreatedTime: new Date('2026-01-02T03:04:05.678Z'),
};

function sentNames(): string[] {
  return mockSend.mock.calls.map(([command]) => (command as object).constructor.name);
}

describe('AutoScalingGroup copy identity (#9741)', () => {
  beforeEach(() => {
    mockSend.mockReset();
    mockEc2Send.mockReset();
    mockEc2Send.mockResolvedValue({});
    region.value = 'us-east-1';
  });

  it('create returns the creation time from the Arn describe it already makes', async () => {
    mockSend.mockImplementation((command: unknown) =>
      Promise.resolve(
        command instanceof DescribeAutoScalingGroupsCommand ? { AutoScalingGroups: [group] } : {}
      )
    );
    const result = await new ASGProvider().create('Asg', TYPE, {
      AutoScalingGroupName: 'asg-1',
      MinSize: 0,
      MaxSize: 1,
      LaunchTemplate: { LaunchTemplateId: 'lt-aaaa1111', Version: '$Latest' },
    });
    expect(result.copyIdentity).toBe('2026-01-02T03:04:05Z');
    expect(result.attributes).not.toHaveProperty('CreatedTime');
    expect(result.attributes?.['Arn']).toBe(group.AutoScalingGroupARN);
    expect(sentNames()).toEqual([
      CreateAutoScalingGroupCommand.name,
      DescribeAutoScalingGroupsCommand.name,
    ]);
    expect(mockEc2Send).not.toHaveBeenCalled();
  });

  it('recreatedCopyIdentity reads the same value back', async () => {
    mockSend.mockResolvedValueOnce({ AutoScalingGroups: [group] });
    const live = await new ASGProvider().recreatedCopyIdentity('asg-1', TYPE, {
      expectedRegion: 'us-east-1',
    });
    expect(live).toBe('2026-01-02T03:04:05Z');
    expect(sentNames()).toEqual([DescribeAutoScalingGroupsCommand.name]);
  });

  it('recreatedCopyIdentity answers not-found when the group is gone', async () => {
    mockSend.mockResolvedValueOnce({ AutoScalingGroups: [] });
    const live = await new ASGProvider().recreatedCopyIdentity('asg-1', TYPE, {
      expectedRegion: 'us-east-1',
    });
    expect(live).toBe(RESOURCE_NOT_FOUND);
  });

  it('recreatedCopyIdentity cannot tell through a client in another region', async () => {
    region.value = 'eu-west-1';
    const live = await new ASGProvider().recreatedCopyIdentity('asg-1', TYPE, {
      expectedRegion: 'us-east-1',
    });
    expect(live).toBeUndefined();
    expect(mockSend).not.toHaveBeenCalled();
  });
});

import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

// go-to-k/cdkd#8049: `withRetry` replays a whole ASG update, so a removal the
// first attempt made is sent again for a member already gone. Auto Scaling
// refuses each with a ValidationError (wordings measured on a throwaway group,
// us-east-1, 2026-12-11); the replay must treat that as done, and keep
// removing the members still attached.

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-auto-scaling', async () => {
  const actual =
    await vi.importActual<typeof import('@aws-sdk/client-auto-scaling')>(
      '@aws-sdk/client-auto-scaling'
    );
  return {
    ...actual,
    AutoScalingClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

import {
  DeleteLifecycleHookCommand,
  DeleteNotificationConfigurationCommand,
  DetachLoadBalancerTargetGroupsCommand,
  DetachLoadBalancersCommand,
  DetachTrafficSourcesCommand,
} from '@aws-sdk/client-auto-scaling';
import { ASGProvider } from '../../../src/provisioning/providers/asg-provider.js';
import { isAbsentMemberRefusal } from '../../../src/provisioning/providers/asg/absent-removal.js';
import { awsSdkError } from '../_aws-sdk-error.js';

const GROUP = 'app-asg';
const TG_A = 'arn:aws:elasticloadbalancing:us-east-1:111122223333:targetgroup/a/0123456789abcdef';
const TG_B = 'arn:aws:elasticloadbalancing:us-east-1:111122223333:targetgroup/b/0123456789abcdef';
const TOPIC = 'arn:aws:sns:us-east-1:111122223333:t';

// Verbatim AWS refusals, names and ARNs replaced.
const NO_HOOK = `No Lifecycle Hook found with name 'h1' for group '${GROUP}'`;
const NO_LB = 'Trying to remove Load Balancers that are not part of the group: lb-a';
const NO_TG = `Trying to remove Target Groups that are not part of the group: ${TG_A}`;
const NO_TOPIC = `Notification Topic '${TOPIC}' doesn't exist for '111122223333'`;

const validation = (message: string): Error => awsSdkError(message, 'ValidationError');

function sentOf(ctor: new (...args: never[]) => unknown): Array<Record<string, unknown>> {
  return mockSend.mock.calls
    .map(([c]) => c)
    .filter((c) => c instanceof ctor)
    .map((c) => (c as { input: Record<string, unknown> }).input);
}

describe('ASG list removals replayed by a retried update (#8049)', () => {
  let provider: ASGProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    mockSend.mockResolvedValue({});
    provider = new ASGProvider();
  });

  it('a lifecycle hook already deleted counts as deleted', async () => {
    mockSend.mockImplementation((c: unknown) =>
      c instanceof DeleteLifecycleHookCommand ? Promise.reject(validation(NO_HOOK)) : Promise.resolve({})
    );
    await expect(
      provider.applyLifecycleHooksDiff(GROUP, [], [{ LifecycleHookName: 'h1' }])
    ).resolves.toBeUndefined();
    expect(sentOf(DeleteLifecycleHookCommand)).toEqual([
      { AutoScalingGroupName: GROUP, LifecycleHookName: 'h1' },
    ]);
  });

  it('a notification topic already removed counts as removed', async () => {
    mockSend.mockImplementation((c: unknown) =>
      c instanceof DeleteNotificationConfigurationCommand
        ? Promise.reject(validation(NO_TOPIC))
        : Promise.resolve({})
    );
    await expect(
      provider.applyNotificationConfigurationsDiff(GROUP, [], [
        { TopicARN: TOPIC, NotificationTypes: ['autoscaling:EC2_INSTANCE_LAUNCH'] },
      ])
    ).resolves.toBeUndefined();
  });

  it('a load balancer already detached counts as detached', async () => {
    mockSend.mockImplementation((c: unknown) =>
      c instanceof DetachLoadBalancersCommand ? Promise.reject(validation(NO_LB)) : Promise.resolve({})
    );
    await expect(provider.applyLoadBalancerNamesDiff(GROUP, [], ['lb-a'])).resolves.toBeUndefined();
  });

  it('a batch with one member gone still detaches the member that is attached', async () => {
    mockSend.mockImplementation((c: unknown) => {
      if (!(c instanceof DetachLoadBalancerTargetGroupsCommand)) return Promise.resolve({});
      const arns = (c as { input: { TargetGroupARNs: string[] } }).input.TargetGroupARNs;
      return arns.includes(TG_A) ? Promise.reject(validation(NO_TG)) : Promise.resolve({});
    });
    await expect(provider.applyTargetGroupArnsDiff(GROUP, [], [TG_A, TG_B])).resolves.toBeUndefined();
    expect(sentOf(DetachLoadBalancerTargetGroupsCommand).map((i) => i['TargetGroupARNs'])).toEqual([
      [TG_A, TG_B],
      [TG_A],
      [TG_B],
    ]);
  });

  it('a per-member detach refused for another reason fails the update', async () => {
    const other = validation('Group app-asg not found');
    mockSend.mockImplementation((c: unknown) => {
      if (!(c instanceof DetachLoadBalancerTargetGroupsCommand)) return Promise.resolve({});
      const arns = (c as { input: { TargetGroupARNs: string[] } }).input.TargetGroupARNs;
      if (arns.length > 1) return Promise.reject(validation(NO_TG));
      return arns[0] === TG_B ? Promise.reject(other) : Promise.resolve({});
    });
    await expect(provider.applyTargetGroupArnsDiff(GROUP, [], [TG_A, TG_B])).rejects.toBe(other);
  });

  it('a traffic source already detached counts as detached', async () => {
    mockSend.mockImplementation((c: unknown) =>
      c instanceof DetachTrafficSourcesCommand ? Promise.reject(validation(NO_TG)) : Promise.resolve({})
    );
    await expect(
      provider.applyTrafficSourcesDiff(GROUP, [], [{ Identifier: TG_A, Type: 'elbv2' }])
    ).resolves.toBeUndefined();
  });

  it('any other refusal of a removal still fails the update', async () => {
    const other = validation('Group app-asg not found');
    mockSend.mockImplementation((c: unknown) =>
      c instanceof DeleteLifecycleHookCommand ? Promise.reject(other) : Promise.resolve({})
    );
    await expect(
      provider.applyLifecycleHooksDiff(GROUP, [], [{ LifecycleHookName: 'h1' }])
    ).rejects.toBe(other);
  });

  it('recognises only a ValidationError carrying a measured wording', () => {
    for (const message of [NO_HOOK, NO_LB, NO_TG, NO_TOPIC]) {
      expect(isAbsentMemberRefusal(validation(message))).toBe(true);
      expect(isAbsentMemberRefusal(awsSdkError(message, 'AccessDenied'))).toBe(false);
    }
    expect(isAbsentMemberRefusal(validation('Group app-asg not found'))).toBe(false);
    expect(isAbsentMemberRefusal(NO_HOOK)).toBe(false);
  });
});

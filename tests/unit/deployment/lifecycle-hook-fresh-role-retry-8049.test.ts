import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

// go-to-k/cdkd#8049: Auto Scaling publishes a test notification to a lifecycle
// hook's target AS the hook's role, and refuses a role created seconds earlier
// with "Unable to publish test message to notification target ...". Each route
// that sends a hook is driven through its own error shape here, and the
// classifier `withRetry` reads must call the refusal IAM propagation.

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

vi.mock('@aws-sdk/client-ec2', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-ec2')>('@aws-sdk/client-ec2');
  return {
    ...actual,
    EC2Client: vi.fn(() => ({
      send: vi.fn(() => Promise.resolve({})),
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

import {
  CreateAutoScalingGroupCommand,
  DescribeAutoScalingGroupsCommand,
  PutLifecycleHookCommand,
} from '@aws-sdk/client-auto-scaling';
import { ASGProvider } from '../../../src/provisioning/providers/asg-provider.js';
import { CloudControlOperationFailedError } from '../../../src/provisioning/cloud-control-provider.js';
import {
  isIamPropagationError,
  isRetryableTransientError,
  retryClassificationText,
} from '../../../src/deployment/retryable-errors.js';
import { withRetry } from '../../../src/deployment/retry.js';
import { awsSdkError } from '../_aws-sdk-error.js';

// Verbatim from the live refusals (us-east-1, 2026-12-11), account and suffixes
// replaced. AWS sends the same sentence for an SNS target.
const SQS_REFUSAL =
  'Unable to publish test message to notification target arn:aws:sqs:us-east-1:111122223333:app-Q-881bc113a607 using IAM role arn:aws:iam::111122223333:role/app-Role-9e1d7828b4c0. Please check your target and role configuration and try to put lifecycle hook again.';
const SNS_REFUSAL =
  'Unable to publish test message to notification target arn:aws:sns:us-east-1:111122223333:app-T-2217292dc651 using IAM role arn:aws:iam::111122223333:role/app-Role-d19212e8001a. Please check your target and role configuration and try to put lifecycle hook again.';

const HOOK = {
  LifecycleHookName: 'h1',
  LifecycleTransition: 'autoscaling:EC2_INSTANCE_LAUNCHING',
  NotificationTargetARN: 'arn:aws:sqs:us-east-1:111122223333:app-Q',
  RoleARN: 'arn:aws:iam::111122223333:role/app-Role',
};
const GROUP = { AutoScalingGroupName: 'app-asg', MinSize: '0', MaxSize: '1' };
const TYPE = 'AWS::AutoScaling::AutoScalingGroup';

function expectRetriedAsPropagation(error: unknown): void {
  const text = retryClassificationText(error);
  expect(isRetryableTransientError(error, text)).toBe(true);
  expect(isIamPropagationError(text)).toBe(true);
}

function expectNotRetried(error: unknown): void {
  const text = retryClassificationText(error);
  expect(isRetryableTransientError(error, text)).toBe(false);
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
}

describe('lifecycle hook test-notification refusal on a fresh role (#8049)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function refuse(command: new (...args: never[]) => unknown, message: string): void {
    mockSend.mockImplementation((sent: unknown) => {
      if (sent instanceof command) return Promise.reject(awsSdkError(message, 'ValidationError'));
      if (sent instanceof DescribeAutoScalingGroupsCommand) {
        return Promise.resolve({ AutoScalingGroups: [] });
      }
      return Promise.resolve({});
    });
  }

  it.each([
    ['SQS', SQS_REFUSAL],
    ['SNS', SNS_REFUSAL],
  ])(
    'SDK route, create: a LifecycleHookSpecificationList entry refused for an %s target is retried',
    async (_target, message) => {
      refuse(CreateAutoScalingGroupCommand, message);
      const error = await caught(
        new ASGProvider().create('Asg', TYPE, { ...GROUP, LifecycleHookSpecificationList: [HOOK] })
      );
      // The provider withholds AWS's text from the thrown message; the
      // classifier reads it from the cause chain.
      expect((error as Error).message).not.toContain('Unable to publish');
      expectRetriedAsPropagation(error);
    }
  );

  it('SDK route, create: an unrelated ValidationError stays terminal (negative control)', async () => {
    refuse(CreateAutoScalingGroupCommand, 'Max bound, 0, must be greater than or equal to min bound, 1');
    const error = await caught(
      new ASGProvider().create('Asg', TYPE, { ...GROUP, LifecycleHookSpecificationList: [HOOK] })
    );
    expectNotRetried(error);
  });

  it('SDK route, update: a hook added to an existing group with a fresh role is retried', async () => {
    refuse(PutLifecycleHookCommand, SQS_REFUSAL);
    const error = await caught(
      new ASGProvider().update(
        'Asg',
        'app-asg',
        TYPE,
        { ...GROUP, LifecycleHookSpecificationList: [HOOK] },
        { ...GROUP }
      )
    );
    expect(mockSend.mock.calls.some(([c]) => c instanceof PutLifecycleHookCommand)).toBe(true);
    expectRetriedAsPropagation(error);
  });

  it.each([
    ['SQS', SQS_REFUSAL],
    ['SNS', SNS_REFUSAL],
  ])('Cloud Control route: AWS::AutoScaling::LifecycleHook refused for an %s target is retried', async (_t, message) => {
    const refusal = new CloudControlOperationFailedError(
      `CREATE failed for Sub: ${message} (Service: AutoScaling, Status Code: 400, Request ID: r) (SDK Attempt Count: 1)`,
      'AWS::AutoScaling::LifecycleHook',
      'Sub',
      undefined,
      'InvalidRequest',
      'CREATE'
    );
    expectRetriedAsPropagation(refusal);

    const op = vi.fn().mockRejectedValueOnce(refusal).mockRejectedValueOnce(refusal).mockResolvedValue('created');
    await expect(withRetry(op, 'Sub', { sleep: () => Promise.resolve() })).resolves.toBe('created');
    expect(op).toHaveBeenCalledTimes(3);
  });
});

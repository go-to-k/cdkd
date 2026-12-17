import { describe, it, expect, vi } from 'vite-plus/test';
import {
  withRetry,
  IAM_PROPAGATION_INITIAL_DELAY_MS,
  IAM_PROPAGATION_MAX_DELAY_MS,
  IAM_PROPAGATION_MAX_RETRIES,
} from '../../../src/deployment/retry.js';
import {
  isFreshRoleRefusalError,
  isRetryableTransientError,
} from '../../../src/deployment/retryable-errors.js';

/**
 * Issue #8534: a CodeBuild project with a `VpcConfig`, created seconds after
 * its role and the role's EC2 policy. `CreateProject` first refuses the role
 * ("CodeBuild is not authorized to perform: sts:AssumeRole on service role"),
 * and once the role is assumable, the policy ("Not authorized to perform
 * DescribeSecurityGroups"). The second wording matched nothing, so the loop
 * ended there and reported "gave up after 4 IAM-propagation retries over 3.75s"
 * -- a budget that never ran out (CloudTrail of the failing integ run).
 */

const ARN = 'arn:aws:iam::111122223333:role/CdkdCodeBuildProjectExample-BatchProjectRole020D19CC-AbCdEf';
// Verbatim from CloudTrail (us-east-1, 2026-12-17), the account replaced.
const ASSUME_WORDING =
  `CodeBuild is not authorized to perform: sts:AssumeRole on service role. Please verify that: ` +
  `1) The provided service role exists, 2) The role name is case-sensitive and matches ${ARN}`;
const VPC_WORDING = 'Not authorized to perform DescribeSecurityGroups';

function awsError(message: string): Error {
  const error = new Error(message);
  error.name = 'InvalidInputException';
  return error;
}

const noSleep = { sleep: () => Promise.resolve() };

describe('CodeBuild fresh-role VPC permission refusal (#8534)', () => {
  it('rides the measured sequence -- assume-role x4, then the EC2 permission, then created', async () => {
    const sequence = [ASSUME_WORDING, ASSUME_WORDING, ASSUME_WORDING, ASSUME_WORDING, ASSUME_WORDING, VPC_WORDING, VPC_WORDING];
    let calls = 0;
    const op = vi.fn().mockImplementation(async () => {
      const message = sequence[calls++];
      if (message !== undefined) throw awsError(message);
      return 'created';
    });
    await expect(withRetry(op, 'BatchProjectFB774081', noSleep)).resolves.toBe('created');
    // Without the anchor this rejects on call 6, the failing run's attempt.
    expect(op).toHaveBeenCalledTimes(sequence.length + 1);
  });

  // The class, not the one action measured: CodeBuild validates each EC2
  // permission a VPC build needs, and a seconds-old policy can be missing any
  // of them. Each sentence-initial form is retried on the dense grid, wrapped
  // or bare.
  const EC2_ACTIONS = [
    'DescribeSecurityGroups',
    'DescribeSubnets',
    'DescribeVpcs',
    'DescribeDhcpOptions',
    'DescribeNetworkInterfaces',
    'CreateNetworkInterface',
    'DeleteNetworkInterface',
    'CreateNetworkInterfacePermission',
  ];
  const FRAMES = [
    (s: string) => s,
    (s: string) => `InvalidInputException: ${s}`,
    (s: string) => `Failed to create CodeBuild Project P: ${s}`,
  ];
  const cases = EC2_ACTIONS.flatMap((action) => FRAMES.map((frame) => frame(`Not authorized to perform ${action}`)));

  it.each(cases)('retries "%s" on the dense grid', async (message) => {
    expect(isFreshRoleRefusalError(message)).toBe(true);
    expect(isRetryableTransientError(awsError(message), message)).toBe(true);
    const sleeps: number[] = [];
    let calls = 0;
    const op = vi.fn().mockImplementation(async () => {
      if (calls++ < 2) throw awsError(message);
      return 'ok';
    });
    await expect(
      withRetry(op, 'P', {
        sleep: (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
      })
    ).resolves.toBe('ok');
    expect(sleeps[0]).toBe(IAM_PROPAGATION_INITIAL_DELAY_MS);
  });

  it.each(EC2_ACTIONS)('an explicit deny on %s stays terminal', async (action) => {
    const message = `Not authorized to perform ${action} with an explicit deny in a service control policy`;
    expect(isFreshRoleRefusalError(message)).toBe(false);
    const op = vi.fn().mockRejectedValue(awsError(message));
    await expect(withRetry(op, 'P', noSleep)).rejects.toThrow(message);
    expect(op).toHaveBeenCalledTimes(1);
  });

  it('a role that never gets the permission gives up on the bounded dense budget, its error unchanged', async () => {
    const sleeps: number[] = [];
    const op = vi.fn().mockRejectedValue(awsError(VPC_WORDING));
    await expect(
      withRetry(op, 'P', {
        sleep: (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
      })
    ).rejects.toThrow(VPC_WORDING);
    expect(op).toHaveBeenCalledTimes(IAM_PROPAGATION_MAX_RETRIES + 1);
    expect(sleeps.reduce((a, b) => a + b, 0)).toBe(
      Array.from({ length: IAM_PROPAGATION_MAX_RETRIES }, (_, i) =>
        Math.min(IAM_PROPAGATION_INITIAL_DELAY_MS * 2 ** i, IAM_PROPAGATION_MAX_DELAY_MS)
      ).reduce((a, b) => a + b, 0)
    );
  });

  it('a non-propagation refusal is not retried', async () => {
    const message = 'Invalid project source: location must be specified for non-NO_SOURCE source type';
    const op = vi.fn().mockRejectedValue(awsError(message));
    await expect(withRetry(op, 'P', noSleep)).rejects.toThrow(message);
    expect(op).toHaveBeenCalledTimes(1);
  });

  it('the dense budget covers the longest measured CodeBuild refusal window with margin', () => {
    // Longest seconds-to-accept over the #8534 fresh-role trials (PR body).
    const LONGEST_MEASURED_MS = 10_300;
    const budgetMs = Array.from({ length: IAM_PROPAGATION_MAX_RETRIES }, (_, i) =>
      Math.min(IAM_PROPAGATION_INITIAL_DELAY_MS * 2 ** i, IAM_PROPAGATION_MAX_DELAY_MS)
    ).reduce((a, b) => a + b, 0);
    expect(budgetMs).toBeGreaterThanOrEqual(3 * LONGEST_MEASURED_MS);
  });
});

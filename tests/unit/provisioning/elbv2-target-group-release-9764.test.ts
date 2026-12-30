/**
 * ECS writes both blue/green target groups into its listener rules on AWS, so a group and a rule
 * removed together have no recorded order. ELB's refusal is retried for a bounded time.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const { mockSend } = vi.hoisted(() => ({ mockSend: vi.fn() }));
vi.mock('@aws-sdk/client-elastic-load-balancing-v2', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-elastic-load-balancing-v2')>()),
  ElasticLoadBalancingV2Client: class {
    send = mockSend;
    config = { region: () => Promise.resolve('us-east-1') };
  },
}));

import { ELBv2Provider } from '../../../src/provisioning/providers/elbv2-provider.js';
import { targetGroupRelease } from '../../../src/provisioning/providers/elbv2/target-group.js';
import { retryWhileInUse } from '../../../src/deployment/superseded-resources.js';
import {
  disarmInterruptWatchForTests,
  interruptWatchTestSeam,
} from '../../../src/provisioning/interrupt-watch.js';

const TYPE = 'AWS::ElasticLoadBalancingV2::TargetGroup';
const ARN = 'arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/blue/1f213f3409dc53c1';
const refusal = (name: string, message: string): Error => Object.assign(new Error(message), { name });
/** Verbatim from DeleteTargetGroup, us-east-1, the account id replaced. */
const held = (): Error => refusal(
  'ResourceInUseException',
  `Target group '${ARN}' is currently in use by a listener or a rule`
);
const deletes = (): number =>
  mockSend.mock.calls.filter(([c]) => c.constructor.name === 'DeleteTargetGroupCommand').length;
const remove = (): Promise<void> => new ELBv2Provider().delete('Blue', ARN, TYPE, {});

describe('a target group a rule of the same run still holds', () => {
  beforeEach(() => {
    mockSend.mockReset();
    targetGroupRelease.sleep = vi.fn(async () => undefined);
  });

  it('is deleted once the rule is gone', async () => {
    mockSend.mockRejectedValueOnce(held()).mockRejectedValueOnce(held()).mockResolvedValue({});
    await remove();
    expect(deletes()).toBe(3);
    expect(targetGroupRelease.sleep).toHaveBeenCalledTimes(2);
  });

  it('costs an ordinary delete nothing', async () => {
    mockSend.mockResolvedValue({});
    await remove();
    expect(deletes()).toBe(1);
    expect(targetGroupRelease.sleep).not.toHaveBeenCalled();
  });

  it('fails after a minute when the rule stays', async () => {
    mockSend.mockImplementation(async () => {
      throw held();
    });
    await expect(remove()).rejects.toThrow('Failed to delete TargetGroup Blue');
    expect(deletes()).toBe(targetGroupRelease.retries + 1);
    expect(targetGroupRelease.retries * targetGroupRelease.intervalMs).toBe(60_000);
  });

  it('is not retried again by the cleanup of a replaced copy', async () => {
    mockSend.mockImplementation(async () => {
      throw held();
    });
    await expect(retryWhileInUse(remove, () => false)).rejects.toThrow('Failed to delete');
    expect(deletes()).toBe(targetGroupRelease.retries + 1);
  });

  it('sends nothing more after Ctrl-C during the wait', async () => {
    interruptWatchTestSeam.commandOwnsInterrupts = () => true;
    interruptWatchTestSeam.forceQuit = () => undefined;
    try {
      targetGroupRelease.sleep = vi.fn(async () => {
        process.emit('SIGINT');
      });
      mockSend.mockImplementation(async () => {
        throw held();
      });
      await expect(remove()).rejects.toThrow('Failed to delete');
      expect(deletes()).toBe(1);
    } finally {
      delete interruptWatchTestSeam.commandOwnsInterrupts;
      delete interruptWatchTestSeam.forceQuit;
      disarmInterruptWatchForTests();
    }
  });

  it('does not retry another refusal', async () => {
    mockSend.mockRejectedValue(refusal('AccessDenied', 'not authorized'));
    await expect(remove()).rejects.toThrow('Failed to delete TargetGroup Blue');
    expect(deletes()).toBe(1);
  });
});

import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// go-to-k/cdkd#8837: provider loops under the per-resource deadline
// (`--resource-timeout`) send nothing new once it fired, through each shared
// stop: the EC2 provider's `sleep`, Cloud Control's `sleep` with the
// handler-settle waits, an SDK waiter's abort signal, and a provider
// `withRetry` that opts in. A cleanup that must finish still does.

const { mockSend, providerLogger } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  providerLogger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(),
  },
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    ec2: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({ ...providerLogger, child: () => providerLogger }),
}));

import { DeleteNatGatewayCommand, DescribeNatGatewaysCommand } from '@aws-sdk/client-ec2';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { waitUnlessInterrupted } from '../../../src/provisioning/cloud-control/handler-settle.js';
import { withGuardReadRetry } from '../../../src/deployment/guard-read-retry.js';
import {
  compensateProtectionFlip,
  type ProtectionGuardSite,
} from '../../../src/provisioning/providers/deletion-protection-compensation.js';
import {
  deadlineSleep,
  ResourceDeadlineStoppedError,
  withResourceDeadline,
} from '../../../src/deployment/resource-deadline.js';
import { isMarkedNotGone } from '../../../src/provisioning/not-gone.js';

const opts = (timeoutMs: number) => ({
  warnAfterMs: 100,
  timeoutMs,
  onTimeout: () => new Error('deadline fired'),
});

/** Run `work` under a deadline of `timeoutMs`, advancing fake time to the end. */
async function underDeadline<T>(
  timeoutMs: number,
  work: () => Promise<T>,
  onFire: () => void = () => undefined
): Promise<{ inner: Promise<T>; outer: Promise<T> }> {
  let inner!: Promise<T>;
  const outer = withResourceDeadline(
    () => {
      inner = work();
      return inner;
    },
    {
      ...opts(timeoutMs),
      onTimeout: () => {
        onFire();
        return new Error('deadline fired');
      },
    }
  );
  const settled = Promise.allSettled([outer, inner]);
  await vi.advanceTimersByTimeAsync(3_600_000);
  await settled;
  return { inner, outer };
}

describe('provider loops under --resource-timeout (#8837)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("the EC2 provider's sleep: a launched-instance read retry stops at the deadline", async () => {
    const provider = new EC2Provider();
    const call = vi.fn(async () => {
      throw Object.assign(new Error('The instance ID does not exist'), {
        name: 'InvalidInstanceID.NotFound',
      });
    });
    // Reads at 0 s, 1 s and 3 s (backoff 1 s, 2 s, 4 s); the 4 s backoff
    // after the 3 s read ends at the 5 s deadline and throws.
    const { inner, outer } = await underDeadline(5_000, () =>
      provider.whileLaunchedInstanceNotVisible('Instance', 'i-1', call)
    );
    await expect(outer).rejects.toThrow('deadline fired');
    // The stopped retry reports the refusal it was retrying, never "gone".
    const error = await inner.catch((e: unknown) => e);
    expect((error as Error).name).toBe('InvalidInstanceID.NotFound');
    expect(isMarkedNotGone(error)).toBe(true);
    expect(call).toHaveBeenCalledTimes(3);
  });

  it("the EC2 provider's sleep: without a deadline the read retry runs its whole budget", async () => {
    const provider = new EC2Provider();
    const call = vi.fn(async () => {
      throw Object.assign(new Error('The instance ID does not exist'), {
        name: 'InvalidInstanceID.NotFound',
      });
    });
    const inner = provider.whileLaunchedInstanceNotVisible('Instance', 'i-1', call);
    const settled = inner.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(((await settled) as Error).name).toBe('InvalidInstanceID.NotFound');
    expect(call).toHaveBeenCalledTimes(8);
  });

  it("Cloud Control's sleep through the handler-settle wait stops at the deadline", async () => {
    const provider = new CloudControlProvider();
    const resends = vi.fn();
    const { inner } = await underDeadline(12_000, async () => {
      for (;;) {
        resends();
        if (!(await waitUnlessInterrupted((ms) => provider.sleep(ms), 5_000, 'a re-send'))) {
          return 'interrupted';
        }
      }
    });
    await expect(inner).rejects.toBeInstanceOf(ResourceDeadlineStoppedError);
    // Sends at 0, 5 and 10 s; the wait after 10 s throws at the 12 s deadline.
    expect(resends).toHaveBeenCalledTimes(3);
  });

  it('an SDK waiter: the NAT gateway delete wait stops at the deadline and is never read as done', async () => {
    mockSend.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof DeleteNatGatewayCommand) return {};
      if (cmd instanceof DescribeNatGatewaysCommand) {
        return { NatGateways: [{ NatGatewayId: 'nat-1', State: 'deleting' }] };
      }
      return {};
    });
    const provider = new EC2Provider();
    const describeCount = (): number =>
      mockSend.mock.calls.filter((c) => c[0] instanceof DescribeNatGatewaysCommand).length;
    let describesAtFire = -1;
    const { inner, outer } = await underDeadline(
      30_000,
      () => provider.delete('Nat', 'nat-1', 'AWS::EC2::NatGateway', { expectedRegion: 'us-east-1' }),
      () => {
        describesAtFire = describeCount();
      }
    );
    await expect(outer).rejects.toThrow('deadline fired');
    // Before #8837 the waiter polled its own 15 minutes and the swallowing
    // catch then reported the delete done.
    const error = await inner.then(
      () => 'resolved',
      (e: unknown) => e
    );
    expect(error).not.toBe('resolved');
    expect(isMarkedNotGone(error)).toBe(true);
    // `underDeadline` ran an hour of fake time, far past the waiter's own
    // 15-minute budget: nothing was described after the deadline fired.
    expect(describesAtFire).toBeGreaterThan(0);
    expect(describeCount()).toBe(describesAtFire);
  });

  it('a provider withRetry that opts in: the guard read stops re-sending at the deadline', async () => {
    const read = vi.fn(async () => {
      throw Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
    });
    const { inner } = await underDeadline(1_500, () => withGuardReadRetry(read, 'probe'));
    const error = await inner.catch((e: unknown) => e);
    expect((error as Error).name).toBe('ThrottlingException');
    // withRetry's first backoff is 1 s, the second 2 s: the deadline at 1.5 s
    // stops it before a third read.
    expect(read.mock.calls.length).toBeLessThanOrEqual(2);
  });
});

describe('cleanups that must finish past --resource-timeout (#8837)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const site: ProtectionGuardSite = {
    subject: 'Test resource',
    guardName: 'deletion protection',
    commands: () => ({ check: 'check', restore: 'restore', restoreAfterNotFound: 'restore' }),
    isNotFound: () => false,
    notFoundMeaning: 'gone.',
  } as unknown as ProtectionGuardSite;

  it('the --remove-protection compensation restore finishes its retries after the deadline fired', async () => {
    const writes = vi.fn();
    const { inner, outer } = await underDeadline(2_000, async () => {
      // The delete's own wait, stopped at the deadline:
      const stopped = await deadlineSleep(60_000).then(
        () => undefined,
        (e: unknown) => e
      );
      return compensateProtectionFlip({
        flip: { flippedOffByThisRun: true, deleteAccepted: false } as never,
        error: stopped,
        logicalId: 'Db',
        physicalId: 'db-1',
        logger: providerLogger as never,
        site,
        // A re-enable that waits out two busy refusals, 10 s apart.
        reEnable: async () => {
          for (let attempt = 1; attempt <= 3; attempt++) {
            writes();
            if (attempt === 3) return;
            await deadlineSleep(10_000);
          }
        },
      });
    });
    await expect(outer).rejects.toThrow('deadline fired');
    await expect(inner).resolves.toBe('restored');
    expect(writes).toHaveBeenCalledTimes(3);
  });
});

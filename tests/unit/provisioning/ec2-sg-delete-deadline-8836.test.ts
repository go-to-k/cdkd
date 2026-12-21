import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// go-to-k/cdkd#8836: the EC2 provider's own DependencyViolation loops (the
// security group and VPC deletes, up to 10 sends over ~4 min, and
// `withDependencyViolationRetry`, a 10-min budget) send nothing more once the
// per-resource deadline (`--resource-timeout`) has fired, and their backoff
// sleeps no longer than what is left of the deadline.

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

import { DeleteSecurityGroupCommand, DeleteVpcCommand } from '@aws-sdk/client-ec2';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { isMarkedNotGone } from '../../../src/provisioning/not-gone.js';

const dependencyViolation = (): Error =>
  Object.assign(new Error('resource sg-1 has a dependent object'), {
    name: 'DependencyViolation',
  });

const sends = (cls: new (...args: never[]) => object): number =>
  mockSend.mock.calls.filter((c) => c[0] instanceof cls).length;
const deleteSends = (): number => sends(DeleteSecurityGroupCommand);

describe('EC2 security group delete under --resource-timeout (#8836)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    mockSend.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof DeleteSecurityGroupCommand) throw dependencyViolation();
      if (cmd instanceof DeleteVpcCommand) {
        throw Object.assign(
          new Error("The vpc 'vpc-1' has dependencies and cannot be deleted."),
          { name: 'DependencyViolation' }
        );
      }
      return { NetworkInterfaces: [] };
    });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function run(timeoutMs: number): Promise<{ inner: Promise<unknown>; outer: Promise<unknown> }> {
    const provider = new EC2Provider();
    let inner!: Promise<unknown>;
    const outer = withResourceDeadline(
      () => {
        inner = provider.delete('Sg', 'sg-1', 'AWS::EC2::SecurityGroup', {
          expectedRegion: 'us-east-1',
        });
        return inner;
      },
      { warnAfterMs: 1_000, timeoutMs, onTimeout: () => new Error('deadline fired') }
    );
    const settled = Promise.allSettled([outer, inner]);
    await vi.advanceTimersByTimeAsync(600_000);
    await settled;
    return { inner, outer };
  }

  it('stops re-sending the delete once the deadline fired', async () => {
    // 12 s: sends at 0 s and 5 s; the 10 s backoff is cut when the deadline
    // fires at 12 s, and nothing more is sent.
    const { inner, outer } = await run(12_000);
    await expect(outer).rejects.toThrow('deadline fired');
    await expect(inner).rejects.toThrow(/dependent object|DependencyViolation/);
    expect(deleteSends()).toBe(2);
    // The refusal it stopped on never reads as "already deleted".
    await inner.catch((e: unknown) => expect(isMarkedNotGone(e)).toBe(true));
  });

  it('runs no ENI cleanup for a retry once the deadline fired during the attempt', async () => {
    // Each DeleteSecurityGroup takes 3 s; the 2 s deadline fires inside the
    // first, so the refusal finds it expired: no cleanup, no second send.
    mockSend.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof DeleteSecurityGroupCommand) {
        await new Promise((r) => setTimeout(r, 3_000));
        throw dependencyViolation();
      }
      return { NetworkInterfaces: [] };
    });
    const { inner } = await run(2_000);
    await expect(inner).rejects.toThrow(/dependent object|DependencyViolation/);
    expect(deleteSends()).toBe(1);
    const firstDelete = mockSend.mock.calls.findIndex((c) => c[0] instanceof DeleteSecurityGroupCommand);
    expect(mockSend.mock.calls.slice(firstDelete + 1)).toEqual([]);
    await inner.catch((e: unknown) => expect(isMarkedNotGone(e)).toBe(true));
  });

  it('keeps its full retry budget inside the deadline', async () => {
    const { inner } = await run(3_600_000);
    await expect(inner).rejects.toThrow();
    expect(deleteSends()).toBe(10);
    // Exhausting the budget is not a deadline stop.
    await inner.catch((e: unknown) => expect(isMarkedNotGone(e)).toBe(false));
  });

  it('stops re-sending DeleteVpc once the deadline fired', async () => {
    const provider = new EC2Provider();
    let inner!: Promise<unknown>;
    const outer = withResourceDeadline(
      () => {
        inner = provider.delete('Vpc', 'vpc-1', 'AWS::EC2::VPC', { expectedRegion: 'us-east-1' });
        return inner;
      },
      { warnAfterMs: 1_000, timeoutMs: 12_000, onTimeout: () => new Error('deadline fired') }
    );
    const settled = Promise.allSettled([outer, inner]);
    await vi.advanceTimersByTimeAsync(600_000);
    await settled;
    await expect(inner).rejects.toThrow();
    expect(sends(DeleteVpcCommand)).toBe(2);
    await inner.catch((e: unknown) => expect(isMarkedNotGone(e)).toBe(true));
  });

  it('withDependencyViolationRetry re-sends nothing after the deadline and marks the error final', async () => {
    const provider = new EC2Provider() as unknown as {
      withDependencyViolationRetry: <T>(
        op: () => Promise<T>,
        opts: { description: string }
      ) => Promise<T>;
    };
    let calls = 0;
    let inner!: Promise<unknown>;
    const outer = withResourceDeadline(
      () => {
        inner = provider.withDependencyViolationRetry(
          async () => {
            calls++;
            throw dependencyViolation();
          },
          { description: 'detach' }
        );
        return inner;
      },
      { warnAfterMs: 1_000, timeoutMs: 12_000, onTimeout: () => new Error('deadline fired') }
    );
    const settled = Promise.allSettled([outer, inner]);
    await vi.advanceTimersByTimeAsync(700_000);
    await settled;
    await expect(inner).rejects.toThrow('dependent object');
    // Sends at 0 s and 5 s; the 10 s backoff is cut at 12 s (the 10-min
    // budget would otherwise allow ~60).
    expect(calls).toBe(2);
    const { isMarkedNonRetryable } = await import('../../../src/deployment/retryable-errors.js');
    await inner.catch((e: unknown) => {
      expect(isMarkedNonRetryable(e)).toBe(true);
      expect(isMarkedNotGone(e)).toBe(true);
    });
  });
});

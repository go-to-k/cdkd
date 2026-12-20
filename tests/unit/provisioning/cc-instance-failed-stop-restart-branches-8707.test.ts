/**
 * go-to-k/cdkd#8707: the branches of `withFailedStopRestarted` the property
 * twin does not reach: a read that fails before the update, an instance still
 * stopping when the wait runs out, one that does not read `running` after the
 * start, and the three cases that leave the instance alone (an interrupt, an
 * abandoned wait, an expired deadline).
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DescribeInstancesCommand, StartInstancesCommand, type EC2Client } from '@aws-sdk/client-ec2';

const expired = vi.hoisted(() => ({ value: false }));
vi.mock('../../../src/deployment/resource-deadline.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  enclosingDeadlineExpired: () => expired.value,
}));

import { withFailedStopRestarted } from '../../../src/provisioning/cloud-control/ec2-instance-restart.js';
import { markWaitAbandoned } from '../../../src/provisioning/wait-abandoned.js';
import { InterruptedWaitError } from '../../../src/provisioning/interrupt-watch.js';

/** A client whose DescribeInstances answers `states` in turn (the last repeats). */
function clientOf(states: Array<string | Error>, start: () => void = () => undefined) {
  let i = 0;
  const send = vi.fn(async (command: unknown) => {
    if (command instanceof DescribeInstancesCommand) {
      const s = states[Math.min(i++, states.length - 1)]!;
      if (s instanceof Error) throw s;
      return { Reservations: [{ Instances: [{ State: { Name: s } }] }] };
    }
    if (command instanceof StartInstancesCommand) {
      start();
      return {};
    }
    throw new Error('unexpected');
  });
  return { client: { send } as unknown as EC2Client, send };
}
const startsOf = (send: ReturnType<typeof vi.fn>) =>
  send.mock.calls.filter((c) => c[0] instanceof StartInstancesCommand).length;

describe('withFailedStopRestarted branches (#8707)', () => {
  let warn: ReturnType<typeof vi.fn<(m: string) => void>>;
  let debug: ReturnType<typeof vi.fn<(m: string) => void>>;
  beforeEach(() => {
    expired.value = false;
    warn = vi.fn<(m: string) => void>();
    debug = vi.fn<(m: string) => void>();
  });
  const site = (client: EC2Client) => ({
    logicalId: 'Inst',
    physicalId: 'i-1',
    ec2: async () => client,
    warn,
    debug,
    sleep: async () => undefined,
  });
  const failing = (error: Error) => async (): Promise<never> => {
    throw error;
  };

  it('a state read that fails before the update runs it unwrapped and starts nothing', async () => {
    const { client, send } = clientOf([new Error('AccessDenied'), 'stopped']);
    const failure = new Error('refused');
    await expect(withFailedStopRestarted(site(client), failing(failure))).rejects.toBe(failure);
    expect(startsOf(send)).toBe(0);
    expect(String(debug.mock.calls[0]?.[0])).toMatch(/no instance state read before the update/);
  });

  it('an instance still stopping when the wait runs out is warned with the command, not started', async () => {
    const { client, send } = clientOf(['running', 'stopping']);
    await expect(withFailedStopRestarted(site(client), failing(new Error('refused')))).rejects.toThrow('refused');
    expect(startsOf(send)).toBe(0);
    expect(String(warn.mock.calls[0]?.[0])).toMatch(/did not finish stopping.*aws ec2 start-instances --instance-ids i-1/);
  });

  it('a started instance that does not read running is warned', async () => {
    const { client, send } = clientOf(['running', 'stopped', 'stopped']);
    await expect(withFailedStopRestarted(site(client), failing(new Error('refused')))).rejects.toThrow('refused');
    expect(startsOf(send)).toBe(1);
    expect(String(warn.mock.calls[0]?.[0])).toMatch(/reads stopped rather than running/);
  });

  it.each([
    ['an interrupt', () => new InterruptedWaitError('the update')],
    ['an abandoned wait (the handler may still be working)', () => markWaitAbandoned(new Error('The operation may still be running in AWS'))],
  ])('%s starts nothing', async (_label, make) => {
    const { client, send } = clientOf(['running', 'stopped']);
    await expect(withFailedStopRestarted(site(client), failing(make()))).rejects.toThrow();
    expect(startsOf(send)).toBe(0);
  });

  it('an expired deadline starts nothing', async () => {
    expired.value = true;
    const { client, send } = clientOf(['running', 'stopped']);
    await expect(withFailedStopRestarted(site(client), failing(new Error('refused')))).rejects.toThrow('refused');
    expect(startsOf(send)).toBe(0);
  });
});

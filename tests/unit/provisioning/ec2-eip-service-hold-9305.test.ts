import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// ELB keeps a deleted load balancer's Elastic IPs for a while, and
// ReleaseAddress answers AuthFailure until it lets go (measured: ~25 s).

const { mockSend, logger } = vi.hoisted(() => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() };
  return { mockSend: vi.fn(), logger };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    ec2: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({ ...logger, child: () => logger }),
}));

import { DescribeAddressesCommand, ReleaseAddressCommand } from '@aws-sdk/client-ec2';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors/marks.js';
import {
  beginCommandInterruptScope,
  disarmInterruptWatchForTests,
  endCommandInterruptScope,
  isInterruptedWaitError,
} from '../../../src/provisioning/interrupt-watch.js';
import { isMarkedNotGone } from '../../../src/provisioning/not-gone.js';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';

const ALLOC = 'eipalloc-0aaaaaaaaaaaaaaa1';
const named = (name: string): Error => Object.assign(new Error(name), { name });
type Address = { AssociationId?: string; InstanceId?: string };

/** Each release takes the next answer and each describe the next address; the last one repeats. */
function drive(releases: Array<'ok' | string>, addresses: Array<Address | 'none' | Error>) {
  const sent: string[] = [];
  let r = 0;
  let d = 0;
  mockSend.mockImplementation(async (cmd: unknown) => {
    if (cmd instanceof ReleaseAddressCommand) {
      sent.push('release');
      const answer = releases[Math.min(r++, releases.length - 1)]!;
      if (answer !== 'ok') throw named(answer);
      return {};
    }
    if (cmd instanceof DescribeAddressesCommand) {
      sent.push('describe');
      const answer = addresses[Math.min(d++, addresses.length - 1)]!;
      if (answer instanceof Error) throw answer;
      return { Addresses: answer === 'none' ? [] : [{ AllocationId: ALLOC, ...answer }] };
    }
    throw new Error('unexpected command');
  });
  return sent;
}

const HELD = { AssociationId: 'eipassoc-1' };
let clock = 0;

function remove(properties: Record<string, unknown> = {}, onSleep?: () => unknown) {
  const provider = new EC2Provider();
  vi.spyOn(provider, 'sleep').mockImplementation(async (ms: number) => {
    clock += ms;
    await onSleep?.();
  });
  return provider.delete('Eip', `203.0.113.10|${ALLOC}`, 'AWS::EC2::EIP', properties, {
    expectedRegion: 'us-east-1',
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  clock = 1_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => clock);
});
afterEach(() => vi.restoreAllMocks());

describe('EIP delete while a service still holds the address (#9305)', () => {
  it('waits until AWS shows no association, then releases', async () => {
    const sent = drive(['AuthFailure', 'AuthFailure', 'AuthFailure', 'ok'], [HELD, HELD, {}]);
    await remove();
    expect(sent).toEqual([
      'release', 'describe', 'release', 'describe', 'release', 'describe', 'release',
    ]);
    expect(logger.info).toHaveBeenCalledTimes(1);
  });

  it('releases when the association ends between the refusal and the read', async () => {
    const sent = drive(['AuthFailure', 'ok'], [{}]);
    await remove();
    expect(sent).toEqual(['release', 'describe', 'release']);
  });

  it('fails after two more tries on a refusal of an address nothing holds', async () => {
    const sent = drive(['AuthFailure'], [{}]);
    await expect(remove()).rejects.toThrow(/Failed to delete EIP Eip: AuthFailure/);
    expect(sent.filter((call) => call === 'release')).toHaveLength(3);
    expect(clock).toBe(1_010_000);
    expect(logger.info).not.toHaveBeenCalled();
  });

  it.each([
    ['an instance holds it', { ...HELD, InstanceId: 'i-1' }],
    ['the address cannot be read', named('UnauthorizedOperation')],
  ])('fails without waiting when %s', async (_why, address) => {
    const sent = drive(['AuthFailure'], [address]);
    await expect(remove()).rejects.toThrow(/AuthFailure/);
    expect(sent).toEqual(['release', 'describe']);
  });

  it.each([
    ['still shows the association', HELD],
    ['shows no association', {}],
  ])('sends the release again when AWS says the interface is gone and %s (#9980)', async (_why, address) => {
    const vanished = 'InvalidNetworkInterfaceID.NotFound';
    const sent = drive(['AuthFailure', vanished, vanished, vanished, vanished, 'ok'], [HELD, address]);
    await remove();
    expect(sent.filter((call) => call === 'release')).toHaveLength(6);
  });

  it.each([
    ['shows no association', {}],
    ['still shows the association', HELD],
  ])('keeps the record when the interface answer never ends and the address %s (#9980)', async (_, address) => {
    drive(['InvalidNetworkInterfaceID.NotFound'], [address]);
    const error = await remove().catch((e: unknown) => e);
    expect(isMarkedNotGone(error)).toBe(true);
    expect(clock - 1_000_000).toBe(300_000);
  });

  it('reads again after a throttled read', async () => {
    const sent = drive(['AuthFailure', 'AuthFailure', 'ok'], [named('ThrottlingException'), HELD]);
    await remove();
    expect(sent.filter((call) => call === 'release')).toHaveLength(3);
    expect(logger.info).toHaveBeenCalledTimes(1);
  });

  it('does not say a service holds the address before a read shows it', async () => {
    drive(['AuthFailure', 'ok'], [named('ThrottlingException')]);
    await remove();
    expect(logger.info).not.toHaveBeenCalled();
  });

  it('gives up after five minutes when the holder never lets go', async () => {
    drive(['AuthFailure'], [HELD]);
    const error = await remove().catch((e: unknown) => e);
    expect(isMarkedNonRetryable(error)).toBe(true);
    drive(['AuthFailure'], [HELD]);
    clock = 1_000_000;
    await expect(remove()).rejects.toThrow(/a service still holds the address \(association eipassoc-1\).*AuthFailure/);
    expect(clock - 1_000_000).toBe(300_000);
  });

  it('is not retried when every read was throttled for five minutes', async () => {
    drive(['AuthFailure'], [named('ThrottlingException')]);
    const error = await remove().catch((e: unknown) => e);
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect(clock - 1_000_000).toBe(300_000);
  });

  it('takes an address that is gone by then as deleted', async () => {
    drive(['AuthFailure', 'InvalidAllocationID.NotFound'], ['none']);
    await expect(remove()).resolves.toBeUndefined();
    drive(['AuthFailure', 'InvalidAllocationID.NotFound'], [named('InvalidAllocationID.NotFound')]);
    await expect(remove()).resolves.toBeUndefined();
  });

  it('keeps the record when only the read says the address is gone', async () => {
    const sent = drive(['AuthFailure'], [named('InvalidAllocationID.NotFound')]);
    await expect(remove()).rejects.toThrow(/AuthFailure/);
    expect(sent.filter((call) => call === 'release')).toHaveLength(3);
  });

  it('stops at Ctrl-C as interrupted, not as a failed delete', async () => {
    const sent = drive(['AuthFailure'], [HELD]);
    beginCommandInterruptScope();
    try {
      const error = await remove({}, () => process.emit('SIGINT')).catch((e: unknown) => e);
      expect(isInterruptedWaitError(error)).toBe(true);
    } finally {
      endCommandInterruptScope();
      disarmInterruptWatchForTests();
    }
    expect(sent).toEqual(['release', 'describe']);
  });

  it('sends nothing more once --resource-timeout has passed', async () => {
    const sent = drive(['AuthFailure'], [HELD]);
    let inner: Promise<unknown> = Promise.resolve();
    const outer = withResourceDeadline(
      () => (inner = remove({}, () => new Promise((done) => setTimeout(done, 60)))),
      { warnAfterMs: 10, timeoutMs: 30, logicalId: 'Eip', resourceType: 'AWS::EC2::EIP', region: 'us-east-1', operation: 'DELETE', onTimeout: (ms: number) => new Error(`timed out ${ms}`) } as never
    );
    await expect(outer).rejects.toThrow();
    await expect(inner).rejects.toThrow(/AuthFailure/);
    expect(sent).toEqual(['release', 'describe']);
  });

  it('adds no call to an ordinary release', async () => {
    const sent = drive(['ok'], [HELD]);
    await remove();
    expect(sent).toEqual(['release']);
  });
});

/**
 * go-to-k/cdkd#8728: the Cloud Control status poll honours an explicit
 * `--resource-timeout`, and a CREATE abandons with its request token BEFORE
 * the per-resource deadline enclosing it fires (the deadline's own error
 * carries no token, so the failed deploy could not journal the request).
 * The clock is driven by a stubbed `sleep`, as in
 * `cloud-control-wait-abandoned.test.ts`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

const mockCloudControlSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: { region: () => Promise.resolve('us-east-1') },
    },
    cloudFormation: { send: vi.fn() },
    dynamoDB: { send: vi.fn() },
    apiGateway: { send: vi.fn() },
    cloudFront: { send: vi.fn() },
    lambda: { send: vi.fn() },
    eventBridge: { send: vi.fn() },
  }),
}));

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  getAccountInfo: () =>
    Promise.resolve({ partition: 'aws', region: 'us-east-1', accountId: '123456789012' }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: (): unknown => child,
  };
  return { getLogger: () => child };
});

import {
  CloudControlProvider,
  CloudControlWaitAbandonedError,
} from '../../../src/provisioning/cloud-control-provider.js';
import {
  clearResolvedResourceTimeouts,
  setResolvedResourceTimeouts,
} from '../../../src/provisioning/resource-timeout-registry.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { abandonedRequestOf } from '../../../src/provisioning/wait-abandoned.js';

const MINUTE_MS = 60_000;
const TYPE = 'AWS::SQS::Queue';

describe('the Cloud Control status poll and --resource-timeout (#8728)', () => {
  let provider: CloudControlProvider;
  let now: number;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new CloudControlProvider();
    now = 1_780_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.spyOn(
      provider as unknown as { sleep: (ms: number) => Promise<void> },
      'sleep'
    ).mockImplementation((ms: number) => {
      now += ms;
      return Promise.resolve();
    });
  });

  afterEach(() => {
    clearResolvedResourceTimeouts();
    vi.restoreAllMocks();
  });

  /** The request ends in SUCCESS once `doneAfterMs` of the clock has passed. */
  function wire(doneAfterMs: number): void {
    const start = now;
    mockCloudControlSend.mockImplementation((command: { constructor: { name: string } }) => {
      if (command.constructor.name === 'GetResourceRequestStatusCommand') {
        return Promise.resolve({
          ProgressEvent:
            now - start >= doneAfterMs
              ? { OperationStatus: 'SUCCESS', Identifier: 'id-1' }
              : { OperationStatus: 'IN_PROGRESS', Identifier: 'id-1' },
        });
      }
      return Promise.resolve({});
    });
  }

  const poll = (op: 'CREATE' | 'UPDATE' | 'DELETE'): Promise<unknown> =>
    provider.waitForOperation('tok-8728', 'Ep', op, TYPE, undefined, true);

  it('stops at the 2-hour default with no explicit value (#8869)', async () => {
    wire(125 * MINUTE_MS);
    const error = await poll('CREATE').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CloudControlWaitAbandonedError);
    expect((error as Error).message).toContain('after 7200s');
  });

  for (const op of ['CREATE', 'UPDATE', 'DELETE'] as const) {
    it(`keeps polling a ${op} past 15 minutes under a per-type value`, async () => {
      setResolvedResourceTimeouts({ perTypeMs: { [TYPE]: 60 * MINUTE_MS } });
      wire(20 * MINUTE_MS);
      await expect(poll(op)).resolves.toMatchObject({ OperationStatus: 'SUCCESS' });
    });
  }

  it('keeps polling past 15 minutes under a bare value', async () => {
    setResolvedResourceTimeouts({ globalMs: 45 * MINUTE_MS });
    wire(40 * MINUTE_MS);
    await expect(poll('CREATE')).resolves.toMatchObject({ OperationStatus: 'SUCCESS' });
  });

  it('abandons a CREATE with its token before the enclosing deadline fires', async () => {
    wire(60 * MINUTE_MS);
    const start = now;
    const onTimeout = vi.fn(() => new Error('deadline'));
    const error = await withResourceDeadline(() => poll('CREATE'), {
      warnAfterMs: MINUTE_MS,
      timeoutMs: 10 * MINUTE_MS,
      onTimeout,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CloudControlWaitAbandonedError);
    expect(abandonedRequestOf(error)?.requestToken).toBe('tok-8728');
    expect(String((error as Error).message)).toContain('per-resource deadline for Ep (--resource-timeout)');
    expect(onTimeout).not.toHaveBeenCalled();
    expect(now - start).toBeLessThan(10 * MINUTE_MS);
    expect(now - start).toBeGreaterThanOrEqual(10 * MINUTE_MS - 30_000);
  });

  it('create() opts in: an abandoned create leaves with its token before the deadline', async () => {
    const start = now;
    mockCloudControlSend.mockImplementation((command: { constructor: { name: string } }) => {
      if (command.constructor.name === 'CreateResourceCommand') {
        return Promise.resolve({ ProgressEvent: { RequestToken: 'tok-create' } });
      }
      if (command.constructor.name === 'GetResourceRequestStatusCommand') {
        return Promise.resolve({ ProgressEvent: { OperationStatus: 'IN_PROGRESS' } });
      }
      return Promise.resolve({});
    });
    const onTimeout = vi.fn(() => new Error('deadline'));
    const error = await withResourceDeadline(() => provider.create('Q', TYPE, {}), {
      warnAfterMs: MINUTE_MS,
      timeoutMs: 10 * MINUTE_MS,
      onTimeout,
    }).catch((e: unknown) => e);
    expect(abandonedRequestOf(error)?.requestToken).toBe('tok-create');
    expect(onTimeout).not.toHaveBeenCalled();
    expect(now - start).toBeLessThan(10 * MINUTE_MS);
  });

  it('caps its sleeps so a short deadline is not crossed (8 s budget, 2 s headroom)', async () => {
    wire(60 * MINUTE_MS);
    const start = now;
    const onTimeout = vi.fn(() => new Error('deadline'));
    const error = await withResourceDeadline(() => poll('CREATE'), {
      warnAfterMs: 1_000,
      timeoutMs: 8_000,
      onTimeout,
    }).catch((e: unknown) => e);
    expect(abandonedRequestOf(error)?.requestToken).toBe('tok-8728');
    expect(onTimeout).not.toHaveBeenCalled();
    expect(now - start).toBeLessThan(8_000);
  });

  it('polls a short deadline at least once before abandoning', async () => {
    wire(60 * MINUTE_MS);
    const error = await withResourceDeadline(() => poll('CREATE'), {
      warnAfterMs: 5_000,
      timeoutMs: 20_000,
      onTimeout: () => new Error('deadline'),
    }).catch((e: unknown) => e);
    expect(abandonedRequestOf(error)?.requestToken).toBe('tok-8728');
    expect(
      mockCloudControlSend.mock.calls.filter(
        (c) => (c[0] as { constructor: { name: string } }).constructor.name === 'GetResourceRequestStatusCommand'
      ).length
    ).toBeGreaterThan(0);
  });

  it('does not cut short a CREATE whose caller journals nothing (the Lake Formation role switch)', async () => {
    wire(12 * MINUTE_MS);
    await expect(
      withResourceDeadline(() => provider.waitForOperation('tok-8728', 'Ep', 'CREATE', TYPE), {
        warnAfterMs: MINUTE_MS,
        timeoutMs: 12 * MINUTE_MS + 20_000,
        onTimeout: () => new Error('deadline'),
      })
    ).resolves.toMatchObject({ OperationStatus: 'SUCCESS' });
  });

  it('does not cut an UPDATE short of the enclosing deadline (only a CREATE token is journaled)', async () => {
    wire(12 * MINUTE_MS);
    await expect(
      withResourceDeadline(() => poll('UPDATE'), {
        warnAfterMs: MINUTE_MS,
        timeoutMs: 12 * MINUTE_MS + 20_000,
        onTimeout: () => new Error('deadline'),
      })
    ).resolves.toMatchObject({ OperationStatus: 'SUCCESS' });
  });
});

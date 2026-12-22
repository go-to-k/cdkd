import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import {
  CreateListenerCommand,
  DeleteListenerCommand,
  ModifyListenerCommand,
  ModifyListenerAttributesCommand,
} from '@aws-sdk/client-elastic-load-balancing-v2';
import { isTransientServerError } from '../../../src/deployment/retryable-errors.js';

/** No sleep stub on purpose: it would hide the backoff time of a retry that ignores interrupts. */

const mockSend = vi.fn();

vi.mock('../../../src/utils/logger.js', () => {
  const shared: Record<string, unknown> = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  shared['child'] = () => shared;
  return { getLogger: () => shared };
});

vi.mock('@aws-sdk/client-elastic-load-balancing-v2', async () => {
  const actual =
    await vi.importActual<typeof import('@aws-sdk/client-elastic-load-balancing-v2')>(
      '@aws-sdk/client-elastic-load-balancing-v2'
    );
  return {
    ...actual,
    ElasticLoadBalancingV2Client: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
    waitUntilLoadBalancerAvailable: vi.fn(async () => ({ state: 'SUCCESS' })),
  };
});

import { ELBv2Provider } from '../../../src/provisioning/providers/elbv2-provider.js';
import { getLogger } from '../../../src/utils/logger.js';
import {
  FORGED_CTRL,
  FORGED_QUOTE,
  expectWithheld,
} from './pasteable-aws-command-assert.js';

const logger = getLogger() as unknown as { warn: ReturnType<typeof vi.fn> };
import {
  disarmInterruptWatchForTests,
  interruptWatchTestSeam,
} from '../../../src/provisioning/interrupt-watch.js';

const LISTENER_TYPE = 'AWS::ElasticLoadBalancingV2::Listener';
const LB_ARN = 'arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/my-alb/1';
const LISTENER_ARN =
  'arn:aws:elasticloadbalancing:us-east-1:123456789012:listener/app/my-alb/abc/def';
const ATTR = [{ Key: 'routing.http.response.server.enabled', Value: 'false' }];

/**
 * The watch never installs the first SIGINT listener, so stand one in; disarm because arming and
 * latch are sticky.
 */
function armInterruptWatchForSuite(): void {
  disarmInterruptWatchForTests();
  interruptWatchTestSeam.commandOwnsInterrupts = () => true;
}

let baseline: readonly unknown[] = [];

function transientAwsError(): Error {
  const err = new Error('ServiceUnavailable: try again');
  err.name = 'ServiceUnavailable';
  (err as unknown as Record<string, unknown>)['$metadata'] = { httpStatusCode: 503 };
  return err;
}

let watchersSeenAtFire = -1;

function fireInterrupt(): void {
  const ours = process.listeners('SIGINT').filter((l) => !baseline.includes(l));
  // Recorded, not asserted: a throw inside the SDK mock would become the operation's rejection.
  watchersSeenAtFire = ours.length;
  for (const listener of ours) (listener as unknown as () => void)();
}

describe('ELBv2 ModifyListenerAttributes aborts on Ctrl-C (#2053)', () => {
  let provider: ELBv2Provider;

  beforeEach(() => {
    vi.clearAllMocks();
    armInterruptWatchForSuite();
    baseline = process.listeners('SIGINT');
    watchersSeenAtFire = -1;
    provider = new ELBv2Provider();
  });

  afterEach(() => {
    // The one shared SIGINT listener is deliberately never removed, hence baseline + 1.
    expect(process.listeners('SIGINT').length).toBeLessThanOrEqual(baseline.length + 1);
    disarmInterruptWatchForTests();
    delete interruptWatchTestSeam.commandOwnsInterrupts;
  });

  it('the fixture really is retryable (non-vacuity)', () => {
    expect(isTransientServerError(transientAwsError())).toBe(true);
  });

  it('CREATE: stops at the attempt the signal landed in, not after the whole schedule', async () => {
    let attrAttempts = 0;
    mockSend.mockImplementation((command: unknown) => {
      if (command instanceof CreateListenerCommand) {
        return Promise.resolve({ Listeners: [{ ListenerArn: LISTENER_ARN }] });
      }
      if (command instanceof ModifyListenerAttributesCommand) {
        attrAttempts += 1;
        // Fire on attempt 2: a count of 1 is also what a non-retryable fixture produces.
        if (attrAttempts === 2) fireInterrupt();
        return Promise.reject(transientAwsError());
      }
      if (command instanceof DeleteListenerCommand) return Promise.resolve({});
      return Promise.resolve({});
    });

    await expect(
      provider.create('Listener', LISTENER_TYPE, {
        LoadBalancerArn: LB_ARN,
        Port: 443,
        Protocol: 'HTTPS',
        DefaultActions: [{ Type: 'fixed-response', FixedResponseConfig: { StatusCode: '200' } }],
        ListenerAttributes: ATTR,
      })
    ).rejects.toThrow(/interrupted by user \(SIGINT\)/);

    expect(attrAttempts).toBe(2);
    expect(watchersSeenAtFire).toBe(1);
    // Cleanup must delete on interrupt too: the listener is not in state and would be orphaned.
    expect(mockSend.mock.calls.filter((c) => c[0] instanceof DeleteListenerCommand)).toHaveLength(
      1
    );
    const warned = logger.warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('Interrupted after creating Listener');
    expect(warned).toContain(LISTENER_ARN);
    expect(warned).toContain('aws elbv2 delete-listener --listener-arn');
  }, 120_000);

  it.each([
    ['bare', 'a clean', LISTENER_ARN],
    ['withheld', 'a shell-active', `${LISTENER_ARN}${FORGED_QUOTE}`],
    ['withheld', 'a control-byte', `${LISTENER_ARN}${FORGED_CTRL}`],
  ])('CREATE: both manual-delete commands are %s for %s listener ARN', async (outcome, _label, arn) => {
    mockSend.mockImplementation((command: unknown) => {
      if (command instanceof CreateListenerCommand) {
        return Promise.resolve({ Listeners: [{ ListenerArn: arn }] });
      }
      if (command instanceof ModifyListenerAttributesCommand) {
        fireInterrupt();
        return Promise.reject(transientAwsError());
      }
      if (command instanceof DeleteListenerCommand) {
        return Promise.reject(new Error('DeleteListener also failed'));
      }
      return Promise.resolve({});
    });

    await expect(
      provider.create('Listener', LISTENER_TYPE, {
        LoadBalancerArn: LB_ARN,
        Port: 443,
        Protocol: 'HTTPS',
        DefaultActions: [{ Type: 'fixed-response', FixedResponseConfig: { StatusCode: '200' } }],
        ListenerAttributes: ATTR,
      })
    ).rejects.toThrow(/interrupted by user \(SIGINT\)/);

    const warns = logger.warn.mock.calls.map((c) => String(c[0]));
    const interrupted = warns.find((m) => m.includes('Interrupted after creating Listener'))!;
    const failed = warns.find((m) => m.includes('Failed to clean up partially-created Listener'))!;
    for (const msg of [interrupted, failed]) {
      if (outcome === 'bare') {
        expect(msg).toContain(`aws elbv2 delete-listener --listener-arn ${arn}`);
      } else {
        expectWithheld(msg, 'aws elbv2 delete-listener');
      }
    }
  }, 120_000);

  it('UPDATE: stops at the attempt the signal landed in', async () => {
    let attrAttempts = 0;
    mockSend.mockImplementation((command: unknown) => {
      if (command instanceof ModifyListenerCommand) return Promise.resolve({});
      if (command instanceof ModifyListenerAttributesCommand) {
        attrAttempts += 1;
        if (attrAttempts === 2) fireInterrupt();
        return Promise.reject(transientAwsError());
      }
      return Promise.resolve({});
    });

    await expect(
      provider.update(
        'Listener',
        LISTENER_ARN,
        LISTENER_TYPE,
        { Port: 443, Protocol: 'HTTPS', ListenerAttributes: ATTR },
        { Port: 443, Protocol: 'HTTPS', ListenerAttributes: [] }
      )
    ).rejects.toThrow(/interrupted by user \(SIGINT\)/);

    expect(attrAttempts).toBe(2);
    expect(watchersSeenAtFire).toBe(1);
  }, 120_000);

  it('retries normally when nothing interrupts — the abort is the SIGNAL, not the wiring', async () => {
    let attrAttempts = 0;
    mockSend.mockImplementation((command: unknown) => {
      if (command instanceof ModifyListenerCommand) return Promise.resolve({});
      if (command instanceof ModifyListenerAttributesCommand) {
        attrAttempts += 1;
        return attrAttempts < 3 ? Promise.reject(transientAwsError()) : Promise.resolve({});
      }
      return Promise.resolve({});
    });

    await provider.update(
      'Listener',
      LISTENER_ARN,
      LISTENER_TYPE,
      { Port: 443, Protocol: 'HTTPS', ListenerAttributes: ATTR },
      { Port: 443, Protocol: 'HTTPS', ListenerAttributes: [] }
    );

    expect(attrAttempts).toBe(3);
    // Two real backoffs take about 3s, hence the raised timeout.
  }, 60_000);
});

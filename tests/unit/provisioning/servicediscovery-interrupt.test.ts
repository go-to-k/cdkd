import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import {
  CreateServiceCommand,
  DeleteNamespaceCommand,
  DeleteServiceCommand,
  DeleteServiceAttributesCommand,
  ResourceInUse,
  UpdateServiceAttributesCommand,
} from '@aws-sdk/client-servicediscovery';

/** Backoff is collapsed so a regressed run fails on the attempt count, not as a timeout. */

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-servicediscovery', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-servicediscovery')>(
    '@aws-sdk/client-servicediscovery'
  );
  return {
    ...actual,
    ServiceDiscoveryClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

vi.mock('../../../src/deployment/retry.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/deployment/retry.js')>(
    '../../../src/deployment/retry.js'
  );
  return {
    ...actual,
    withRetry: (<T>(
      operation: () => Promise<T>,
      logicalId: string,
      opts: Record<string, unknown> = {}
    ) =>
      actual.withRetry(operation, logicalId, {
        ...opts,
        sleep: () => Promise.resolve(),
      })) as typeof actual.withRetry,
  };
});

import { ServiceDiscoveryProvider } from '../../../src/provisioning/providers/servicediscovery-provider.js';
import {
  disarmInterruptWatchForTests,
  interruptWatchTestSeam,
} from '../../../src/provisioning/interrupt-watch.js';

const NAMESPACE_TYPE = 'AWS::ServiceDiscovery::PrivateDnsNamespace';
const SERVICE_TYPE = 'AWS::ServiceDiscovery::Service';


/**
 * Vitest has no SIGINT listener and the watch never installs the first; disarm per test because
 * arming and the interrupt latch are sticky.
 */
function armInterruptWatchForSuite(): void {
  disarmInterruptWatchForTests();
  interruptWatchTestSeam.commandOwnsInterrupts = () => true;
}

let baseline: readonly unknown[] = [];
let watchersSeenAtFire = -1;

/**
 * Fire only this call's listeners; record the count, since an assertion inside the SDK mock would
 * become the operation's rejection.
 */
function fireInterrupt(): void {
  const ours = process.listeners('SIGINT').filter((l) => !baseline.includes(l));
  watchersSeenAtFire = ours.length;
  for (const listener of ours) (listener as unknown as () => void)();
}

function inUseError(): Error {
  return new ResourceInUse({
    message: 'Namespace has associated services',
    $metadata: {},
  });
}

function transientAwsError(): Error {
  const err = new Error('ServiceUnavailable: try again');
  err.name = 'ServiceUnavailable';
  (err as unknown as Record<string, unknown>)['$metadata'] = { httpStatusCode: 503 };
  return err;
}

describe('ServiceDiscovery withRetry sites abort on Ctrl-C (#2053)', () => {
  let provider: ServiceDiscoveryProvider;

  beforeEach(() => {
    mockSend.mockReset();
    armInterruptWatchForSuite();
    baseline = process.listeners('SIGINT');
    watchersSeenAtFire = -1;
    provider = new ServiceDiscoveryProvider();
  });

  afterEach(() => {
    expect(process.listeners('SIGINT').length).toBeLessThanOrEqual(baseline.length + 1);
    disarmInterruptWatchForTests();
    delete interruptWatchTestSeam.commandOwnsInterrupts;
  });

  it('DeleteNamespace: stops at the attempt the signal landed in, not after 24 retries', async () => {
    let attempts = 0;
    mockSend.mockImplementation((command: unknown) => {
      if (command instanceof DeleteNamespaceCommand) {
        attempts += 1;
        // Fire on the second attempt: a count of 1 would also match a terminal error, proving no
        // retry.
        if (attempts === 2) fireInterrupt();
        return Promise.reject(inUseError());
      }
      return Promise.resolve({});
    });

    await expect(
      provider.delete('Ns', 'ns-123', NAMESPACE_TYPE, {})
    ).rejects.toThrow(/interrupted by user \(SIGINT\)/);

    expect(attempts).toBe(2);
    expect(watchersSeenAtFire).toBe(1);
  });

  it('CREATE service attributes: stops at the attempt the signal landed in', async () => {
    let attrAttempts = 0;
    mockSend.mockImplementation((command: unknown) => {
      if (command instanceof CreateServiceCommand) {
        return Promise.resolve({ Service: { Id: 'srv-1', Arn: 'arn:aws:servicediscovery:::x' } });
      }
      if (command instanceof UpdateServiceAttributesCommand) {
        attrAttempts += 1;
        if (attrAttempts === 2) fireInterrupt();
        return Promise.reject(transientAwsError());
      }
      if (command instanceof DeleteServiceCommand) return Promise.resolve({});
      return Promise.resolve({});
    });

    await expect(
      provider.create('Svc', SERVICE_TYPE, {
        Name: 'svc',
        NamespaceId: 'ns-123',
        ServiceAttributes: { key: 'value' },
      })
    ).rejects.toThrow(/interrupted by user \(SIGINT\)/);

    expect(attrAttempts).toBe(2);
    expect(watchersSeenAtFire).toBe(1);
    expect(mockSend.mock.calls.filter((c) => c[0] instanceof DeleteServiceCommand)).toHaveLength(1);
  });

  it('UPDATE attribute upsert: stops at the attempt the signal landed in', async () => {
    let attrAttempts = 0;
    mockSend.mockImplementation((command: unknown) => {
      if (command instanceof UpdateServiceAttributesCommand) {
        attrAttempts += 1;
        if (attrAttempts === 2) fireInterrupt();
        return Promise.reject(transientAwsError());
      }
      return Promise.resolve({});
    });

    await expect(
      provider.update(
        'Svc',
        'srv-1',
        SERVICE_TYPE,
        { Name: 'svc', NamespaceId: 'ns-123', ServiceAttributes: { key: 'new' } },
        { Name: 'svc', NamespaceId: 'ns-123', ServiceAttributes: { key: 'old' } }
      )
    ).rejects.toThrow(/interrupted by user \(SIGINT\)/);

    expect(attrAttempts).toBe(2);
    expect(watchersSeenAtFire).toBe(1);
  });

  it('UPDATE attribute removal: shares the upsert`s watch, so one Ctrl-C covers both', async () => {
    let upsertAttempts = 0;
    let removeAttempts = 0;
    mockSend.mockImplementation((command: unknown) => {
      if (command instanceof UpdateServiceAttributesCommand) {
        upsertAttempts += 1;
        if (upsertAttempts === 2) fireInterrupt();
        // Succeed after the signal so control reaches the removal call.
        return upsertAttempts >= 2 ? Promise.resolve({}) : Promise.reject(transientAwsError());
      }
      if (command instanceof DeleteServiceAttributesCommand) {
        removeAttempts += 1;
        return Promise.reject(transientAwsError());
      }
      return Promise.resolve({});
    });

    await expect(
      provider.update(
        'Svc',
        'srv-1',
        SERVICE_TYPE,
        { Name: 'svc', NamespaceId: 'ns-123', ServiceAttributes: { keep: 'new' } },
        { Name: 'svc', NamespaceId: 'ns-123', ServiceAttributes: { keep: 'old', gone: 'x' } }
      )
    ).rejects.toThrow(/interrupted by user \(SIGINT\)/);

    expect(upsertAttempts).toBe(2);
    expect(removeAttempts).toBe(1);
  });

  it('retries normally when nothing interrupts — the abort is the SIGNAL, not the wiring', async () => {
    let attempts = 0;
    mockSend.mockImplementation((command: unknown) => {
      if (command instanceof DeleteNamespaceCommand) {
        attempts += 1;
        return attempts < 4 ? Promise.reject(inUseError()) : Promise.resolve({});
      }
      return Promise.resolve({});
    });

    await provider.delete('Ns', 'ns-123', NAMESPACE_TYPE, {});

    expect(attempts).toBe(4);
  });
});

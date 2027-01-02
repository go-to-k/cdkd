import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import fc from 'fast-check';
import {
  ACMServiceException,
  DeleteCertificateCommand,
  RequestCertificateCommand,
} from '@aws-sdk/client-acm';

const send = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    acm: { send, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

const log = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  setLevel: vi.fn(),
}));
vi.mock('../../../src/utils/logger.js', () => {
  const logger = { ...log, child: () => logger };
  return { getLogger: () => logger };
});

import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import {
  replayRollback,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import {
  beginCommandInterruptScope,
  endCommandInterruptScope,
} from '../../../src/provisioning/interrupt-watch.js';
import { ACMCertificateProvider } from '../../../src/provisioning/providers/acm-certificate-provider.js';
import { DELETE_CONFLICT_RETRY } from '../../../src/provisioning/providers/acm-certificate/shared.js';
import { resetIdempotencyTokensForTests } from '../../../src/provisioning/providers/idempotency-token.js';
import type { ResourceState } from '../../../src/types/state.js';

const TYPE = 'AWS::CertificateManager::Certificate';
const arn = (id: string): string => `arn:aws:acm:us-east-1:123456789012:certificate/${id}`;
const OLD = arn('old');
const NEW = arn('new');

const refusal = (name: string, message: string): ACMServiceException =>
  new ACMServiceException({
    name,
    message,
    $fault: 'client',
    $metadata: { httpStatusCode: 400 },
  });
const busyRefusal = (): ACMServiceException =>
  refusal(
    'ConflictException',
    `Concurrent Delete Certificate request received for this certificate ${NEW}`
  );

const totalWaitMs = Array.from({ length: DELETE_CONFLICT_RETRY.maxRetries }, (_, i) =>
  Math.min(DELETE_CONFLICT_RETRY.initialDelayMs * 2 ** i, DELETE_CONFLICT_RETRY.maxDelayMs)
).reduce((sum, ms) => sum + ms, 0);

/** ACM refuses every delete until `busyMs` from now. */
function acmBusyFor(busyMs: number): void {
  const until = Date.now() + busyMs;
  send.mockReset();
  send.mockImplementation(async (command: { input: { CertificateArn?: string } }) => {
    if (command instanceof DeleteCertificateCommand) {
      if (Date.now() < until) throw busyRefusal();
      return {};
    }
    if (command instanceof RequestCertificateCommand) return { CertificateArn: NEW };
    return { Certificate: { Status: 'FAILED', CertificateArn: command.input.CertificateArn } };
  });
}

const deletes = (): string[] =>
  send.mock.calls
    .filter(([c]) => c instanceof DeleteCertificateCommand)
    .map(([c]) => c.input.CertificateArn);

async function settle<T>(operation: Promise<T>): Promise<T | Error> {
  let done = false;
  const outcome = operation
    .catch((error: unknown) => error as Error)
    .finally(() => {
      done = true;
    });
  while (!done) {
    await vi.advanceTimersByTimeAsync(1_000);
    // A module the replay imports loads on the real event loop.
    await new Promise((resolve) => setImmediate(resolve));
  }
  return await outcome;
}

describe('an ACM certificate delete refused while another operation runs (#9994)', () => {
  let provider: ACMCertificateProvider;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.stubEnv('CDKD_NO_WAIT', '');
    for (const spy of Object.values(log)) spy.mockClear();
    resetIdempotencyTokensForTests();
    provider = new ACMCertificateProvider();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  // Property twin of specs/tla/busy-call/CdkdBusyCall.tla (B-create, B-create-long).
  it('property: succeeds when the other operation ends within the waits, else fails with the refusal', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: totalWaitMs * 2 }), async (busyMs) => {
        acmBusyFor(busyMs);
        const outcome = await settle(provider.delete('Cert', NEW, TYPE));
        if (busyMs <= totalWaitMs) expect(outcome).toBeUndefined();
        else
          expect((outcome as Error).message).toContain(
            'Failed to delete ACM certificate Cert: ConflictException.'
          );
        expect(deletes().length).toBeLessThanOrEqual(1 + DELETE_CONFLICT_RETRY.maxRetries);
      }),
      { examples: [[0], [18_000], [totalWaitMs], [totalWaitMs + 1]] }
    );
  });

  it.each(['ResourceInUseException', 'AccessDeniedException', 'InvalidArnException'])(
    'sends a delete refused with %s once',
    async (name) => {
      send.mockReset();
      send.mockRejectedValue(refusal(name, 'Concurrent Delete Certificate request'));
      expect(await settle(provider.delete('Cert', NEW, TYPE))).toBeInstanceOf(Error);
      expect(deletes()).toEqual([NEW]);
    }
  );

  it('counts a certificate the other operation deleted as deleted', async () => {
    const { ResourceNotFoundException } = await import('@aws-sdk/client-acm');
    send.mockReset();
    send
      .mockRejectedValueOnce(busyRefusal())
      .mockRejectedValue(new ResourceNotFoundException({ message: 'gone', $metadata: {} }));
    expect(await settle(provider.delete('Cert', NEW, TYPE))).toBeUndefined();
    expect(deletes()).toHaveLength(2);
  });

  it('a failed create deletes the certificate it requested, past the refusal', async () => {
    acmBusyFor(18_000);
    const error = (await settle(
      provider.create('Cert', TYPE, { DomainName: 'example.com' })
    )) as Error;
    expect(error.message).toContain('entered terminal status FAILED');
    expect(error.message).not.toContain('could NOT be deleted');
    expect(new Set(deletes())).toEqual(new Set([NEW]));
    expect(log.warn).not.toHaveBeenCalledWith(expect.stringContaining('Could not delete'));
  });

  it('a failed create names the certificate when the refusal outlasts the waits', async () => {
    acmBusyFor(totalWaitMs + 60_000);
    const error = (await settle(
      provider.create('Cert', TYPE, { DomainName: 'example.com' })
    )) as Error;
    expect(error.message).toContain(`The certificate ${NEW} this attempt created could NOT be deleted`);
  });

  it('masks the refusal in the retry log', async () => {
    acmBusyFor(1_000);
    await settle(
      provider.delete('Cert', NEW, TYPE, undefined, {
        maskSecrets: (text: string) => text.split('certificate/new').join('***'),
      })
    );
    const retried = log.debug.mock.calls.map(([m]) => String(m)).filter((m) => m.includes('Retrying'));
    expect(retried).toHaveLength(1);
    expect(retried[0]).not.toContain('certificate/new');
  });

  it('stops waiting on Ctrl-C', async () => {
    acmBusyFor(totalWaitMs * 2);
    beginCommandInterruptScope();
    try {
      const outcome = settle(provider.delete('Cert', NEW, TYPE));
      process.emit('SIGINT');
      expect(((await outcome) as Error).message).toContain('interrupted by user');
      expect(deletes()).toHaveLength(1);
    } finally {
      endCommandInterruptScope();
    }
  });

  it('sends nothing more once --resource-timeout has passed', async () => {
    acmBusyFor(totalWaitMs * 2);
    await settle(
      withResourceDeadline(() => provider.delete('Cert', NEW, TYPE), {
        timeoutMs: 2_500,
        warnAfterMs: 1_000,
        onTimeout: () => new Error('timed out'),
      })
    );
    // The operation itself outlives the deadline's rejection.
    await vi.advanceTimersByTimeAsync(totalWaitMs);
    expect(deletes()).toHaveLength(2);
  });

  it('a rollback re-adopts the old certificate and deletes the refused replacement', async () => {
    acmBusyFor(18_000);
    const record = (physicalId: string, method: string): ResourceState => ({
      physicalId,
      resourceType: TYPE,
      properties: { DomainName: 'example.com', ValidationMethod: method },
      attributes: {},
      dependencies: [],
      provisionedBy: 'sdk',
    });
    const resources: Record<string, ResourceState> = { Cert: record(NEW, 'EMAIL') };
    const ctx = {
      region: 'us-east-1',
      logger: { ...log, child: () => log },
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
    } as unknown as RollbackExecutorContext;
    const result = await settle(
      replayRollback(
        [
          {
            logicalId: 'Cert',
            changeType: 'UPDATE',
            resourceType: TYPE,
            provisionedBy: 'sdk',
            physicalId: NEW,
            previousState: record(OLD, 'DNS'),
            oldResourceRetained: false,
            oldResourceMaySurvive: 'kept',
          },
        ],
        resources,
        'S',
        ctx
      )
    );
    expect(result).toMatchObject({ failures: 0 });
    expect(new Set(deletes())).toEqual(new Set([NEW]));
    expect(resources['Cert']!.physicalId).toBe(OLD);
  });

  it('no source file sends a certificate delete of its own', () => {
    const files = execFileSync('git', ['grep', '-n', 'new DeleteCertificateCommand(', '--', 'src'], {
      encoding: 'utf8',
    });
    expect(files.trim().split('\n').map((l) => l.split(':')[0])).toEqual([
      'src/provisioning/providers/acm-certificate/shared.ts',
    ]);
  });
});

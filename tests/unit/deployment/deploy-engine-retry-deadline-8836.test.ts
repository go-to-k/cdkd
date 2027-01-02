// go-to-k/cdkd#8836: the deploy engine's retry of the operation a
// `--resource-timeout` deadline times is the ONE `withRetry` caller that stops
// at the deadline; every other caller (a provider's cleanup of a failed create)
// keeps its retries. This pins the engine's side of that opt-in.
import { describe, it, expect, vi } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { withDeferredReadinessScope } from '../../../src/provisioning/deferred-readiness.js';
import { isMarkedNotGone } from '../../../src/provisioning/not-gone.js';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

const seen: Array<Record<string, unknown>> = [];
vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return {
    ...actual,
    withRetry: (
      operation: () => Promise<unknown>,
      logicalId: string,
      opts: Record<string, unknown> = {}
    ) => {
      seen.push(opts);
      return actual.withRetry(operation, logicalId, { ...opts, sleep: async () => {} });
    },
  };
});

function makeEngine(): DeployEngine {
  return new DeployEngine(
    { getState: vi.fn(), saveState: vi.fn() } as never,
    { acquireLockWithRetry: vi.fn(), releaseLock: vi.fn() } as never,
    new DagBuilder(),
    new DiffCalculator(),
    {
      getProvider: vi.fn(),
      getProviderFor: vi.fn(),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    } as never,
    { dryRun: false },
    'us-east-1',
    {
      updateForStack: vi.fn(),
      prefetch: vi.fn(),
      lookup: vi.fn(),
      loadCount: 1,
      patchEntry: vi.fn(),
    } as never
  );
}

describe('DeployEngine.withRetry under --resource-timeout (#8836)', () => {
  it('tells withRetry what the resource waits for (#10034)', async () => {
    seen.length = 0;
    const engine = makeEngine() as unknown as {
      withRetry: (op: () => Promise<string>, logicalId: string) => Promise<string>;
    };
    const awaitUpstream = async (): Promise<void> => undefined;
    let read: unknown;
    await withDeferredReadinessScope(
      { logicalId: 'Res', unreadyUpstream: () => awaitUpstream } as never,
      () =>
        engine.withRetry(async () => {
          read = (seen[0]!['unreadyUpstream'] as () => unknown)();
          return 'ok';
        }, 'Res')
    );
    expect(read).toBe(awaitUpstream);
  });

  it('asks withRetry to stop at the enclosing resource deadline', async () => {
    seen.length = 0;
    const engine = makeEngine() as unknown as {
      withRetry: (op: () => Promise<string>, logicalId: string) => Promise<string>;
    };
    await expect(engine.withRetry(async () => 'ok', 'Res')).resolves.toBe('ok');
    expect(seen).toHaveLength(1);
    expect(seen[0]?.['stopAtResourceDeadline']).toBe(true);
  });

  it('starts not even a first attempt once the deadline timing it fired', async () => {
    seen.length = 0;
    const engine = makeEngine() as unknown as {
      withRetry: (op: () => Promise<string>, logicalId: string) => Promise<string>;
    };
    let calls = 0;
    let inner!: Promise<string>;
    await expect(
      withResourceDeadline(
        async () => {
          await new Promise((r) => setTimeout(r, 60));
          inner = engine.withRetry(async () => {
            calls++;
            return 'sent';
          }, 'Res');
          return inner;
        },
        { warnAfterMs: 10, timeoutMs: 30, onTimeout: () => new Error('deadline fired') }
      )
    ).rejects.toThrow('deadline fired');
    await new Promise((r) => setTimeout(r, 80));
    await expect(inner).rejects.toThrow('not started');
    expect(calls).toBe(0);
    await inner.catch((e: unknown) => expect(isMarkedNotGone(e)).toBe(true));
  });
});

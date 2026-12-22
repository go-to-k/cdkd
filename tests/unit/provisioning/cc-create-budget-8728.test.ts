// ObserveWithinExplicit and KeepRequest under an explicit per-type value
// (#8728), specs/tla/cc-create-budget/CdkdCcCreateBudget.tla config X.
import { afterEach, expect, it, vi } from 'vite-plus/test';
import fc from 'fast-check';
import { resourceDeadlineBudget } from '../../../src/deployment/deploy-engine/resource-budget.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { abandonedRequestOf } from '../../../src/provisioning/wait-abandoned.js';
import {
  clearResolvedResourceTimeouts,
  setResolvedResourceTimeouts,
} from '../../../src/provisioning/resource-timeout-registry.js';

const send = vi.fn();
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send, config: { region: async () => 'us-east-1' } },
  }),
}));

afterEach(() => {
  clearResolvedResourceTimeouts();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const TYPE = 'AWS::SQS::Queue';
const MINUTE_MS = 60_000;

/** A CREATE under an explicit per-type `explicitMs`, ending after `readyMs` (or never). */
async function run(explicitMs: number, setupMs: number, readyMs: number | undefined): Promise<unknown> {
  vi.useFakeTimers();
  setResolvedResourceTimeouts({ perTypeMs: { [TYPE]: explicitMs } });
  const start = Date.now();
  send.mockReset().mockImplementation(() =>
    Promise.resolve({
      ProgressEvent:
        readyMs !== undefined && Date.now() - start >= setupMs + readyMs
          ? { OperationStatus: 'SUCCESS', Identifier: 'q-1' }
          : { OperationStatus: 'IN_PROGRESS' },
    })
  );
  const provider = new CloudControlProvider();
  const budget = resourceDeadlineBudget(
    {
      providerRegistry: new ProviderRegistry(),
      options: { resourceTimeoutByType: { [TYPE]: explicitMs } },
    },
    TYPE,
    'CREATE'
  );
  const result = withResourceDeadline(
    async () => {
      await new Promise((resolve) => setTimeout(resolve, setupMs));
      return provider.waitForOperation('tok-8728', 'Q', 'CREATE', TYPE, undefined, true);
    },
    { ...budget, timeoutMs: budget.timeoutMs!, warnAfterMs: Math.min(budget.warnAfterMs, explicitMs / 2), onTimeout: () => new Error('outer timeout') }
  ).catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(explicitMs + MINUTE_MS);
  return result;
}

it('KeepRequest: under any explicit value, a stalled create leaves with its token, never the bare deadline', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 1, max: 90 }),
      fc.integer({ min: 0, max: 20_000 }),
      async (minutes, setupMs) => {
        const error = await run(minutes * MINUTE_MS, setupMs, undefined);
        expect(abandonedRequestOf(error)).toMatchObject({ requestToken: 'tok-8728', operation: 'CREATE' });
      }
    ),
    { numRuns: 25 }
  );
});

it('ObserveWithinExplicit: a create ending inside the explicit value, less setup and the guard, is observed', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 16, max: 90 }),
      fc.integer({ min: 0, max: 20_000 }),
      fc.integer({ min: 0, max: 1000 }),
      async (minutes, setupMs, permille) => {
        const explicitMs = minutes * MINUTE_MS;
        // Up to the explicit value less setup, the 30 s guard and one 10 s poll.
        const readyMs = Math.floor(((explicitMs - 20_000 - 40_000) * permille) / 1000);
        const result = await run(explicitMs, setupMs, readyMs);
        expect(result).toMatchObject({ OperationStatus: 'SUCCESS' });
      }
    ),
    { numRuns: 25 }
  );
});

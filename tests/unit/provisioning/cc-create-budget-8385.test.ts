// ObserveBoundedCreate and KeepRequest, specs/tla/cc-create-budget/CdkdCcCreateBudget.tla.
import { afterEach, expect, it, vi } from 'vite-plus/test';
import fc from 'fast-check';
import { GetResourceRequestStatusCommand } from '@aws-sdk/client-cloudcontrol';
import { resourceDeadlineBudget } from '../../../src/deployment/deploy-engine/resource-budget.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  clearResolvedResourceTimeouts,
  setResolvedResourceTimeouts,
} from '../../../src/provisioning/resource-timeout-registry.js';
import { ccOperationBudget } from '../../../src/provisioning/slow-cc-operation-timeouts.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { abandonedRequestOf } from '../../../src/provisioning/wait-abandoned.js';

const send = vi.fn();
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send, config: { region: async () => 'us-east-1' } },
  }),
}));

afterEach(() => {
  clearResolvedResourceTimeouts();
  vi.restoreAllMocks();
});

/** As the CLI does: an explicit bare value reaches the poll through the registry. */
function setBare(resourceTimeoutMs: number | undefined): void {
  setResolvedResourceTimeouts(resourceTimeoutMs === undefined ? undefined : { globalMs: resourceTimeoutMs });
}

/** The row's deadline once the Cloud Control provider raised a default one (`enterCcOperation`). */
const rowDeadlineMs = (startMs: number, type: string, outer: 'CREATE' | 'UPDATE', explicit?: number): number =>
  explicit === undefined ? Math.max(startMs, ccOperationBudget(type, outer).deadlineMs) : startMs;

async function observeAbandonment(setupMs: number, resourceTimeoutMs?: number, outer: 'CREATE' | 'UPDATE' = 'CREATE') {
  vi.useFakeTimers();
  try {
    const type = 'AWS::EFS::FileSystem';
    setBare(resourceTimeoutMs);
    const provider = new CloudControlProvider();
    send.mockReset().mockResolvedValue({ ProgressEvent: { OperationStatus: 'IN_PROGRESS' } });
    const budget = resourceDeadlineBudget({ providerRegistry: new ProviderRegistry(), options: { resourceTimeoutMs } }, type, outer);
    const timeoutMs = rowDeadlineMs(budget.timeoutMs!, type, outer, resourceTimeoutMs);
    const result = withResourceDeadline(async () => {
      await new Promise((resolve) => setTimeout(resolve, setupMs));
      return provider.waitForOperation('pending-efs', 'Source', 'CREATE', type);
    }, { ...budget, timeoutMs, onTimeout: () => new Error('outer timeout') }).catch(abandonedRequestOf);
    await vi.advanceTimersByTimeAsync(timeoutMs + 60_000);
    expect(await result).toMatchObject({ requestToken: 'pending-efs', operation: 'CREATE' });
  } finally {
    vi.useRealTimers();
  }
}

it('KeepRequest: a stalled create returns its pending request to the journal before the outer deadline', async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 0, max: 20_000 }), fc.constantFrom(undefined, 900_000), fc.constantFrom('CREATE' as const, 'UPDATE' as const), observeAbandonment),
    { seed: 8385, numRuns: 12, examples: [[20_000, undefined, 'CREATE'], [20_000, 900_000, 'CREATE'], [20_000, 900_000, 'UPDATE']] }
  );
});

async function observeCreate(readyMs: number, setupMs: number, resourceTimeoutMs?: number, outer: 'CREATE' | 'UPDATE' = 'CREATE') {
  const type = 'AWS::EFS::FileSystem';
  setBare(resourceTimeoutMs);
  const provider = new CloudControlProvider();
  const budget = resourceDeadlineBudget(
    { providerRegistry: new ProviderRegistry(), options: { resourceTimeoutMs } },
    type,
    outer
  );
  const timeoutMs = rowDeadlineMs(budget.timeoutMs!, type, outer, resourceTimeoutMs);
  let elapsed = 0;
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => elapsed);
  vi.spyOn(provider, 'sleep').mockImplementation(async (ms) => {
    elapsed += ms;
  });
  send.mockReset().mockImplementation(async (command: GetResourceRequestStatusCommand) => {
    expect(command).toBeInstanceOf(GetResourceRequestStatusCommand);
    expect(command.input.RequestToken).toBe('replication');
    return {
      ProgressEvent: elapsed < readyMs
        ? { OperationStatus: 'IN_PROGRESS' }
        : { OperationStatus: 'SUCCESS', Identifier: 'fs-source' },
    };
  });
  try {
    const event = await provider.waitForOperation('replication', 'Source', 'CREATE', type);
    expect(event.Identifier).toBe('fs-source');
    expect(elapsed).toBeGreaterThanOrEqual(readyMs);
    expect(setupMs + elapsed).toBeLessThan(timeoutMs);
  } finally {
    clock.mockRestore();
  }
}

it('observes the EFS source that first succeeded after 943 seconds (#8385)', async () => {
  await observeCreate(943_000, 0);
});

it.each([900_000, 1_800_000])('covers CREATE inside a replacement with a global %i ms deadline', async (global) => {
  await observeCreate(943_000, 20_000, global, 'UPDATE');
  await observeAbandonment(20_000, global, 'UPDATE');
});

it('ObserveBoundedCreate: the poll and outer deadline both cover initial replication', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 0, max: 950_000 }),
      fc.integer({ min: 0, max: 20_000 }),
      fc.constantFrom(undefined, 900_000),
      fc.constantFrom('CREATE' as const, 'UPDATE' as const),
      observeCreate
    ),
    { seed: 8385, numRuns: 32, examples: [[950_000, 20_000, 900_000, 'CREATE']] }
  );
});

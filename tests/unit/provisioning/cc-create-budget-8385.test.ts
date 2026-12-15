// ObserveBoundedCreate, specs/tla/cc-create-budget/CdkdCcCreateBudget.tla:46.
import { afterEach, expect, it, vi } from 'vite-plus/test';
import fc from 'fast-check';
import { GetResourceRequestStatusCommand } from '@aws-sdk/client-cloudcontrol';
import { resourceDeadlineBudget } from '../../../src/deployment/deploy-engine/resource-budget.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';

const send = vi.fn();
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send, config: { region: async () => 'us-east-1' } },
  }),
}));

afterEach(() => vi.restoreAllMocks());

async function observeCreate(readyMs: number, setupMs: number, resourceTimeoutMs?: number) {
  const type = 'AWS::EFS::FileSystem';
  const provider = new CloudControlProvider();
  const { timeoutMs } = resourceDeadlineBudget(
    { providerRegistry: new ProviderRegistry(), options: { resourceTimeoutMs } },
    type,
    'CREATE'
  );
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

it('ObserveBoundedCreate: the poll and outer deadline both cover initial replication', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 0, max: 950_000 }),
      fc.integer({ min: 0, max: 20_000 }),
      fc.constantFrom(undefined, 900_000),
      observeCreate
    ),
    { seed: 8385, numRuns: 32, examples: [[950_000, 20_000, 900_000]] }
  );
});

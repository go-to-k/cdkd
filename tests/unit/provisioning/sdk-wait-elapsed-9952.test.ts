import { AssociateFileSystemAliasesCommand, FileSystemNotFound } from '@aws-sdk/client-fsx';
import { LambdaClient } from '@aws-sdk/client-lambda';
import { putProvisionedConcurrency, waitForVersionSettled } from '../../../src/provisioning/providers/lambda-emulator-qualified.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { EMRClusterProvider } from '../../../src/provisioning/providers/emr-cluster-provider.js';
import { EMRInstanceFleetConfigProvider } from '../../../src/provisioning/providers/emr-instance-fleet-config-provider.js';
import { FSxFileSystemProvider } from '../../../src/provisioning/providers/fsx-filesystem-provider.js';
import {
  clearResolvedResourceTimeouts,
  sdkWaitCapMs,
  sdkWaitDeadline,
  setResolvedResourceTimeouts,
} from '../../../src/provisioning/resource-timeout-registry.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';

const options = { pollIntervalMs: 10_000 };
const fsxType = 'AWS::FSx::FileSystem';
const clusterType = 'AWS::EMR::Cluster';
const fleetType = 'AWS::EMR::InstanceFleetConfig';

const waits = [
  {
    name: 'FSx availability',
    resourceType: fsxType,
    wait: (isReady: () => boolean) => {
      const provider = new FSxFileSystemProvider(options);
      vi.spyOn(provider, 'describeForPoll').mockImplementation(async () => ({
        Lifecycle: isReady() ? 'AVAILABLE' : 'CREATING',
      }));
      return provider.waitForFileSystemAvailable('fs-test', 'FileSystem', fsxType);
    },
  },
  {
    name: 'FSx deletion',
    resourceType: fsxType,
    wait: (isReady: () => boolean) => {
      const provider = new FSxFileSystemProvider(options);
      vi.spyOn(provider.getClient(), 'send').mockImplementation(async () => {
        if (isReady()) throw new FileSystemNotFound({ message: 'File system does not exist.', $metadata: {} });
        return { FileSystems: [{ FileSystemId: 'fs-test', Lifecycle: 'DELETING' }] };
      });
      return provider.waitForFileSystemDeleted('fs-test', 'FileSystem', fsxType);
    },
  },
  {
    name: 'EMR cluster readiness',
    resourceType: clusterType,
    wait: (isReady: () => boolean) => {
      const provider = new EMRClusterProvider(options);
      vi.spyOn(provider, 'describeForPoll').mockImplementation(async () => ({
        Status: { State: isReady() ? 'WAITING' : 'STARTING' },
      }));
      return provider.waitForClusterReady('j-test', 'Cluster', clusterType);
    },
  },
  {
    name: 'EMR cluster termination',
    resourceType: clusterType,
    wait: (isReady: () => boolean) => {
      const provider = new EMRClusterProvider(options);
      vi.spyOn(provider, 'describeForPoll').mockImplementation(async () => ({
        Status: { State: isReady() ? 'TERMINATED' : 'TERMINATING' },
      }));
      return provider.waitForClusterTerminated('j-test', 'Cluster', clusterType);
    },
  },
  {
    name: 'EMR fleet readiness',
    resourceType: fleetType,
    wait: (isReady: () => boolean) => {
      const provider = new EMRInstanceFleetConfigProvider(options);
      vi.spyOn(provider, 'findFleetForPoll').mockImplementation(async () =>
        isReady()
          ? { Status: { State: 'RUNNING' }, ProvisionedOnDemandCapacity: 1 }
          : { Status: { State: 'PROVISIONING' } }
      );
      return provider.waitForFleetReady(
        'j-test',
        'if-test',
        'Fleet',
        fleetType,
        { onDemand: 1, spot: 0 },
        { onDemand: 0, spot: 0 }
      );
    },
  },
];

describe.each(waits)('$name under an explicit resource deadline', ({ resourceType, wait }) => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });

  afterEach(() => {
    clearResolvedResourceTimeouts();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function runWait(timeoutMs: number, readyAtMs: number) {
    const startedAt = Date.now();
    const pollTimes: number[] = [];
    setResolvedResourceTimeouts({ perTypeMs: { [resourceType]: timeoutMs } });
    const result = withResourceDeadline<unknown>(
      () =>
        wait(() => {
          const elapsedMs = Date.now() - startedAt;
          pollTimes.push(elapsedMs);
          return elapsedMs >= readyAtMs;
        }),
      { warnAfterMs: 1_000, timeoutMs, onTimeout: () => new Error('Outer deadline expired') }
    );
    void result.catch(() => undefined);
    return { result, pollTimes };
  }

  it.each([
    { timeoutMs: 40_000, readyAtMs: 0, expectedPollTimes: [0] },
    { timeoutMs: 40_000, readyAtMs: 10_000, expectedPollTimes: [0, 10_000] },
    { timeoutMs: 40_000, readyAtMs: 20_000, expectedPollTimes: [0, 10_000, 20_000] },
    {
      timeoutMs: 120_000,
      readyAtMs: 70_000,
      expectedPollTimes: [0, 10_000, 20_000, 30_000, 40_000, 50_000, 60_000, 70_000],
    },
  ])('succeeds when ready at $readyAtMs ms of $timeoutMs ms', async (testCase) => {
    const { timeoutMs, readyAtMs, expectedPollTimes } = testCase;
    const { result, pollTimes } = runWait(timeoutMs, readyAtMs);
    await vi.advanceTimersByTimeAsync(timeoutMs);
    await result;
    expect(pollTimes).toEqual(expectedPollTimes);
  });

  it('throws the inner timeout without polling at the 30-second cap', async () => {
    const { result, pollTimes } = runWait(40_000, 30_000);
    await vi.advanceTimersByTimeAsync(40_000);
    await expect(result).rejects.toThrow(ProvisioningError);
    await expect(result).rejects.toThrow(/^Timed out waiting for .*\(1 min\)/);
    expect(pollTimes).toEqual([0, 10_000, 20_000]);
  });
});

describe('timeout diagnostics show the original budget, not the remaining headroom', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    setResolvedResourceTimeouts({ globalMs: 150_000 });
  });

  afterEach(() => {
    clearResolvedResourceTimeouts();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function run(operation: () => Promise<unknown>) {
    return withResourceDeadline(operation, {
      warnAfterMs: 140_000,
      timeoutMs: 150_000,
      onTimeout: () => new Error('Outer deadline expired'),
    });
  }

  it.each(['update', 'administrative action', 'alias retry', 'alias poll', 'resize'])(
    'keeps the shared two-minute budget for %s',
    async (phase) => {
      const fsx = new FSxFileSystemProvider(options);
      const ids = ['fs-test', 'FileSystem', fsxType] as const;
      const result = run(async () => {
        const deadline = sdkWaitDeadline(sdkWaitCapMs(phase === 'resize' ? clusterType : fsxType, 600_000));
        vi.advanceTimersByTime(120_000);
        switch (phase) {
          case 'update':
            return fsx.waitForUpdateActionComplete(...ids, 0, true, deadline);
          case 'administrative action':
            return fsx.waitForNoAdministrativeAction(...ids, deadline);
          case 'alias retry': {
            const refusal = Object.assign(new Error('Administrative action in progress'), { name: 'BadRequest' });
            vi.spyOn(fsx, 'describeForPoll').mockResolvedValue({ Lifecycle: 'AVAILABLE' });
            vi.spyOn(fsx.getClient(), 'send').mockRejectedValue(refusal);
            return fsx.sendAliasCall(...ids, () => new AssociateFileSystemAliasesCommand({
              FileSystemId: ids[0], Aliases: ['example.test'],
            }), deadline);
          }
          case 'alias poll':
            return fsx.waitForAliases(...ids, ['example.test'], 'AVAILABLE', deadline);
          default:
            return new EMRClusterProvider(options).applyInstancesResizes(
              'Cluster', 'j-test', {
                groups: [{ id: 'ig-test', resize: { type: 'CORE', path: 'CoreInstanceGroup', prev: {}, next: {} } }],
                fleets: [],
              }, deadline, undefined
            );
        }
      });
      await expect(result).rejects.toThrow(/Timed out .*\(2 min\)/);
    }
  );

  it.each(['Alias', 'Version'])('reports two minutes on a Lambda %s timeout', async (type) => {
    const client = new LambdaClient({});
    vi.spyOn(client, 'send').mockImplementation(async () => ({ Status: 'IN_PROGRESS', State: 'Pending' }));
    const sleep = async () => { vi.advanceTimersByTime(120_000); };
    const result = run(() => type === 'Alias'
      ? putProvisionedConcurrency(client, 'fn', 'live', 1, undefined, sleep)
      : waitForVersionSettled(client, 'arn:aws:lambda:us-east-1:example:function:fn:1', undefined, sleep));
    await expect(result).rejects.toThrow(/(?:after|within) 2 minutes/);
  });
});

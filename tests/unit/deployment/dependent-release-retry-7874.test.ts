/**
 * go-to-k/cdkd#7874: a delete refused while a dependent this run has just
 * deleted still holds the resource is retried, on every delete loop, as
 * CloudFormation waits it out.
 *
 * The population is {@link DEPENDENT_RELEASE_ERROR_MESSAGE_PATTERNS}: every
 * entry must be backed by a refusal AWS actually sent (MEASURED, copied from a
 * real run), every measured refusal must be matched by exactly one entry, and
 * the terminal refusals sharing each entry's closing phrase must stay
 * unmatched. The refusals are then driven through each route's real error
 * shape (the Cloud Control failure, the ACM provider's wrap) and each delete
 * loop (`cdkd destroy`, the deploy engine's `withRetry`, the rollback
 * replay's `deleteWithRollbackRetry`).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

const mockAcmSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(),
  setAwsClients: vi.fn(),
  getAwsClients: () => ({
    acm: { send: mockAcmSend, config: { region: () => Promise.resolve('us-west-2') } },
  }),
}));
vi.mock('../../../src/utils/logger.js', () => {
  const quiet = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  return { getLogger: () => ({ ...quiet, child: () => quiet }) };
});
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(),
}));
vi.mock('../../../src/utils/live-renderer.js', () => ({
  getLiveRenderer: () => ({
    start: vi.fn(),
    stop: vi.fn(),
    addTask: vi.fn(),
    removeTask: vi.fn(),
    updateTaskLabel: vi.fn(),
    printAbove: (write: () => void) => write(),
  }),
}));

import {
  DEPENDENT_RELEASE_ERROR_MESSAGE_PATTERNS,
  isRetryableTransientError,
  retryClassificationText,
} from '../../../src/deployment/retryable-errors.js';
import { isInUseRefusal } from '../../../src/deployment/superseded-resources.js';
import { withRetry } from '../../../src/deployment/retry.js';
import { CloudControlOperationFailedError } from '../../../src/provisioning/cloud-control-provider.js';
import { ACMCertificateProvider } from '../../../src/provisioning/providers/acm-certificate-provider.js';
import { runDestroyForStack } from '../../../src/cli/commands/destroy-runner.js';
import { deleteWithRollbackRetry } from '../../../src/deployment/rollback-executor/replay-retry.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { LockManager } from '../../../src/state/lock-manager.js';
import type { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';

const TS_ARN =
  'arn:aws:elasticloadbalancing:us-west-2:123456789012:truststore/b7-t-ts-cdkd/0d3f620a58d5ed6f';
const CERT_ARN =
  'arn:aws:acm:us-west-2:123456789012:certificate/c4d62113-b2a1-413e-9f69-1100935f4004';

/**
 * AWS's refusals, verbatim from the us-west-2 measurement of 2026-12-08 (the
 * batch-7 destroy log for the trust store's Cloud Control text; raw
 * `DeleteTrustStore` / `DeleteCertificate` sent right after `DeleteListener`
 * returned for the bare service text), the account id replaced.
 */
const MEASURED = {
  trustStore: `Trust store with ARN '${TS_ARN}' is currently associated`,
  trustStoreViaCloudControl:
    `DELETE failed for Ts: Trust store with ARN '${TS_ARN}' is currently associated ` +
    '(Service: ElasticLoadBalancingV2, Status Code: 400, Request ID: a78705f8-a6d0-4a4d-a635-8a46d88da323) (SDK Attempt Count: 1)',
  certificate: `Certificate ${CERT_ARN} in account 123456789012 is in use.`,
  // Verbatim as far as the measurement log kept it (it cut the sentence after
  // "Please remove it first before deleti").
  serverCertificate:
    'Certificate: ASCAXXXJN2LNRPNQ2QDL6 is currently in use by ' +
    'arn:aws:elasticloadbalancing:us-west-2:123456789012:loadbalancer/app/b7-fix-7874-alb2/6b99b8fdecb2189b. ' +
    'Please remove it first before deleti',
  // go-to-k/cdkd#9106: the first destroy of a system whose service had just been deleted
  // (us-east-1, 2026-12-24). AWS words a standing hold the same way, so one spends the budget.
  resilienceHubSystem:
    "Resource of type 'AWS::ResilienceHubV2::System' with identifier " +
    "'arn:aws:resiliencehub:us-east-1:123456789012:system/b16-l05-sys-k:87x700' has a conflict. " +
    'Reason: Cannot delete system with associated services: 87x700 ' +
    '(Service: Resiliencehubv2, Status Code: 409, Request ID: 3ecdd86a-7fbf-43ea-8b42-0b052ace7fa1) (SDK Attempt Count: 1)',
  latticeTargetGroup:
    'DELETE failed for TargetGroup: TargetGroup has targets registered with it. ' +
    '(Service: VpcLattice, Status Code: 409, Request ID: 7bc61a95-c8ce-46c4-8533-17087d77cae9) (SDK Attempt Count: 1)',
} as const;

/**
 * Refusals ending in the same phrase that must NOT be retried as this class:
 * a standing hold, or a refusal another site deliberately budgets itself.
 */
const MUST_NOT_MATCH: Array<[string, string]> = [
  [
    'ELBv2 load balancer another service holds (no lag measured after it lets go)',
    "Load balancer 'arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/x/1' cannot be deleted because it is currently associated with another service",
  ],
  [
    'DynamoDB ResourceInUseException (dynamodb-index-busy-delete budgets it)',
    'The resource which you are attempting to change is in use.',
  ],
  ['EC2 address held by another interface', 'Address 10.0.0.9 is in use.'],
  [
    'ELBv2 target group a live listener or rule still uses',
    "Target group 'arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/tg/1' is currently in use by a listener or a rule",
  ],
];

const classifies = (error: unknown): boolean =>
  isRetryableTransientError(error, retryClassificationText(error));

describe('the dependent-release population', () => {
  it.each(DEPENDENT_RELEASE_ERROR_MESSAGE_PATTERNS.map((p) => [String(p), p] as const))(
    'entry %s is backed by a measured refusal',
    (_label, pattern) => {
      expect(Object.values(MEASURED).some((m) => pattern.test(m))).toBe(true);
    }
  );

  it.each(Object.entries(MEASURED))('measured %s is matched by exactly one entry', (_k, text) => {
    expect(DEPENDENT_RELEASE_ERROR_MESSAGE_PATTERNS.filter((p) => p.test(text))).toHaveLength(1);
    expect(isRetryableTransientError(undefined, text)).toBe(true);
  });

  it.each(MUST_NOT_MATCH)('%s stays unmatched', (_label, text) => {
    expect(DEPENDENT_RELEASE_ERROR_MESSAGE_PATTERNS.some((p) => p.test(text))).toBe(false);
    expect(isRetryableTransientError(undefined, text)).toBe(false);
  });
});

/** The trust store's refusal as the Cloud Control route throws it. */
function trustStoreRefusal(): CloudControlOperationFailedError {
  return new CloudControlOperationFailedError(
    MEASURED.trustStoreViaCloudControl,
    'AWS::ElasticLoadBalancingV2::TrustStore',
    'Ts',
    TS_ARN,
    'ResourceConflict',
    'DELETE'
  );
}

/** The IAM server certificate's refusal as the Cloud Control route throws it. */
function serverCertificateRefusal(): CloudControlOperationFailedError {
  return new CloudControlOperationFailedError(
    `DELETE failed for Sc: ${MEASURED.serverCertificate}`,
    'AWS::IAM::ServerCertificate',
    'Sc',
    'b7-fix-7874-sc',
    'ResourceConflict',
    'DELETE'
  );
}

/** The Resilience Hub system's refusal as the Cloud Control route throws it. */
function resilienceHubSystemRefusal(): CloudControlOperationFailedError {
  return new CloudControlOperationFailedError(
    `DELETE failed for Sys: ${MEASURED.resilienceHubSystem}`,
    'AWS::ResilienceHubV2::System',
    'Sys',
    'arn:aws:resiliencehub:us-east-1:123456789012:system/b16f-sys:xfjkbp',
    'ResourceConflict',
    'DELETE'
  );
}

/** The certificate's refusal as the ACM provider's delete throws it (the real wrap). */
async function certificateRefusal(): Promise<unknown> {
  const sdk = new Error(MEASURED.certificate);
  sdk.name = 'ResourceInUseException';
  mockAcmSend.mockRejectedValueOnce(sdk);
  try {
    await new ACMCertificateProvider().delete(
      'Cert',
      CERT_ARN,
      'AWS::CertificateManager::Certificate',
      {},
      { expectedRegion: 'us-west-2' }
    );
  } catch (error) {
    return error;
  }
  throw new Error('the ACM delete did not refuse');
}

describe('each route keeps the refusal classifiable', () => {
  beforeEach(() => mockAcmSend.mockReset());

  it('the Cloud Control failure (trust store)', () => {
    expect(classifies(trustStoreRefusal())).toBe(true);
  });

  it('the Cloud Control failure (IAM server certificate)', () => {
    expect(classifies(serverCertificateRefusal())).toBe(true);
  });

  it('the Cloud Control failure (Resilience Hub system)', () => {
    expect(classifies(resilienceHubSystemRefusal())).toBe(true);
  });

  it("the ACM provider's wrapped refusal (certificate)", async () => {
    expect(classifies(await certificateRefusal())).toBe(true);
  });
});

const ROUTES: Array<[string, () => Promise<unknown>]> = [
  ['trust store (Cloud Control)', async () => trustStoreRefusal()],
  ['certificate (ACM provider)', certificateRefusal],
  ['IAM server certificate (Cloud Control)', async () => serverCertificateRefusal()],
  ['Resilience Hub system (Cloud Control)', async () => resilienceHubSystemRefusal()],
  ['VPC Lattice target group (Cloud Control)', async () => new Error(MEASURED.latticeTargetGroup)],
];

it('the delete of a replaced VPC Lattice target group is retried as in use', () => {
  expect(isInUseRefusal(new Error(MEASURED.latticeTargetGroup))).toBe(true);
});

describe("the deploy engine's and rollback's delete loop (withRetry)", () => {
  beforeEach(() => mockAcmSend.mockReset());

  it.each(ROUTES)('%s: refused once, then deleted', async (_label, refusal) => {
    const error = await refusal();
    let calls = 0;
    const sleeps: number[] = [];
    await withRetry(
      async () => {
        if (calls++ === 0) throw error;
        return undefined;
      },
      'Res',
      { sleep: async (ms: number) => void sleeps.push(ms) }
    );
    expect(calls).toBe(2);
    expect(sleeps.length).toBeGreaterThan(0);
  });
});

describe("the rollback replay's delete loop (deleteWithRollbackRetry)", () => {
  beforeEach(() => {
    mockAcmSend.mockReset();
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it.each(ROUTES)('%s: refused once, then deleted', async (_label, refusal) => {
    const error = await refusal();
    let calls = 0;
    const run = deleteWithRollbackRetry(
      {},
      async () => {
        if (calls++ === 0) throw error;
        return 'deleted';
      },
      'Res',
      {
        logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
        isInterrupted: undefined,
        mask: (text: string) => text,
      }
    );
    let settled = false;
    void run.then(
      () => (settled = true),
      () => (settled = true)
    );
    for (let i = 0; i < 20 && !settled; i++) await vi.advanceTimersByTimeAsync(5_000);
    await expect(run).resolves.toBe('deleted');
    expect(calls).toBe(2);
  });
});

describe('`cdkd destroy` (destroy-runner delete loop)', () => {
  beforeEach(() => {
    mockAcmSend.mockReset();
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  const record = (physicalId: string, resourceType: string, deps: string[] = []): ResourceState => ({
    physicalId,
    resourceType,
    properties: {},
    attributes: {},
    dependencies: deps,
  });

  it.each(ROUTES)(
    '%s refused once after the listener is deleted: the destroy completes in one pass',
    async (_label, refusal) => {
      const error = await refusal();
      const held = 'held-1';
      const deletes: string[] = [];
      let refused = false;
      const state: StackState = {
        version: 15,
        stackName: 'TestStack',
        region: 'us-west-2',
        resources: {
          Held: record(held, 'AWS::ElasticLoadBalancingV2::TrustStore'),
          Listener: record('lst-1', 'AWS::ElasticLoadBalancingV2::Listener', ['Held']),
        },
        outputs: {},
        lastModified: 1,
      };
      const deleteState = vi.fn().mockResolvedValue(undefined);
      const run = runDestroyForStack('TestStack', state, {
        stateBackend: {
          saveState: vi.fn().mockResolvedValue('"etag"'),
          loadCreateTokenLedger: vi.fn(async () => null),
          deleteState,
          getState: vi.fn(async () => ({ state, etag: 'e' })),
          listStacks: vi.fn().mockResolvedValue([]),
        } as unknown as S3StateBackend,
        lockManager: {
          acquireLock: vi.fn().mockResolvedValue(true),
          releaseLock: vi.fn(),
        } as unknown as LockManager,
        providerRegistry: {
          getProviderFor: () => ({
            provider: {
              delete: vi.fn(async (_logicalId: string, physicalId: string) => {
                deletes.push(physicalId);
                if (physicalId === held && !refused) {
                  refused = true;
                  throw error;
                }
                return undefined;
              }),
            },
          }),
        } as unknown as ProviderRegistry,
        baseAwsClients: {} as AwsClients,
        baseRegion: 'us-west-2',
        stateBucket: 'test-bucket',
        exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
        skipConfirmation: true,
      } as never);
      let settled = false;
      void run.finally(() => (settled = true));
      for (let i = 0; i < 20 && !settled; i++) {
        await vi.dynamicImportSettled();
        await vi.advanceTimersByTimeAsync(5_000);
      }
      const result = await run;

      expect(deletes).toEqual(['lst-1', held, held]);
      expect(result.errorCount).toBe(0);
      expect(deleteState).toHaveBeenCalledTimes(1);
    }
  );
});

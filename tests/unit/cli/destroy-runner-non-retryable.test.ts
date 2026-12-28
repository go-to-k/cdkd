import { describe, it, expect, vi, afterEach } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { LockManager } from '../../../src/state/lock-manager.js';
import type { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
}));

vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(),
  setAwsClients: vi.fn(),
  getAwsClients: vi.fn(),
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

import { runDestroyForStack } from '../../../src/cli/commands/destroy-runner.js';
import { THROTTLED_DELETE_BUDGET_MS } from '../../../src/cli/commands/destroy-runner/delete-retry.js';
import {
  markNonRetryable,
  markRedactedCause,
} from '../../../src/deployment/retryable-errors.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';

const REGION = 'us-east-1';
/** Must contain 'Too Many Requests': the runner's raw-message retry arm matches on it. */
const THROTTLE_MESSAGE = 'Failed to delete MyTable: Too Many Requests';

function makeState(): StackState {
  const resource: ResourceState = {
    physicalId: 'phys-id',
    resourceType: 'AWS::Glue::Table',
    properties: {},
    attributes: {},
    dependencies: [],
  };
  return {
    version: 8,
    stackName: 'TestStack',
    region: REGION,
    resources: { Table: resource },
    outputs: {},
    lastModified: 1,
  };
}

describe('runDestroyForStack honors the non-retryable marker (issue #1778)', () => {
  // Per-test spy, not shared: a regressed retry loop outlives its test timeout and leaks calls
  // into the next test.
  function makeCtx(mockProviderDelete: ReturnType<typeof vi.fn>) {
    return {
      stateBackend: {
        saveState: vi.fn().mockResolvedValue('"etag"'),
        deleteState: vi.fn().mockResolvedValue(undefined),
        getState: vi.fn(async () => ({ state: makeState(), etag: 'e' })),
        listStacks: vi.fn().mockResolvedValue([]),
      } as unknown as S3StateBackend,
      lockManager: {
        acquireLock: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn(),
      } as unknown as LockManager,
      providerRegistry: {
        getProviderFor: () => ({ provider: { delete: mockProviderDelete } }),
      } as unknown as ProviderRegistry,
      baseAwsClients: {} as AwsClients,
      baseRegion: REGION,
      stateBucket: 'test-bucket',
      exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) } as never,
      skipConfirmation: true,
    };
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it('attempts a MARKED throttle-worded refusal exactly ONCE', async () => {
    const mockProviderDelete = vi
      .fn()
      .mockRejectedValue(markNonRetryable(new Error(THROTTLE_MESSAGE)));

    const result = await runDestroyForStack('TestStack', makeState(), makeCtx(mockProviderDelete));

    expect(mockProviderDelete).toHaveBeenCalledTimes(1);
    expect(result.errorCount).toBe(1);
  });

  function redactedS3Wrap(
    awsName: string,
    awsText: string,
    /**
     * Deliberately no default: a 429 satisfies isThrottlingError and makes the 'Too Many Requests'
     * case pass vacuously.
     */
    metadata?: { httpStatusCode: number }
  ): Error {
    const cause = Object.assign(new Error(awsText), {
      name: awsName,
      ...(metadata === undefined ? {} : { $metadata: metadata }),
    });
    return markRedactedCause(
      new ProvisioningError(
        `Failed to delete S3 bucket Table: ${awsName}. Re-run with --verbose for AWS's own message.`,
        'AWS::S3::Bucket',
        'Table',
        'phys-id',
        cause
      )
    );
  }

  it('retries a REDACTED wrap whose withheld text is the only retryable signal', async () => {
    const mockProviderDelete = vi
      .fn()
      .mockRejectedValue(
        redactedS3Wrap(
          'OperationAborted',
          'A conflicting conditional operation is currently in progress against this resource.',
          // 409 is not a retryable HTTP status and `OperationAborted` is not a throttle name, so
          // only the withheld message can trigger the retry.
          { httpStatusCode: 409 }
        )
      );
    vi.useFakeTimers();

    const pending = runDestroyForStack('TestStack', makeState(), makeCtx(mockProviderDelete));
    for (const delay of [5_000, 10_000, 20_000]) {
      await vi.advanceTimersByTimeAsync(delay);
    }
    const result = await pending;

    expect(mockProviderDelete).toHaveBeenCalledTimes(4);
    expect(result.errorCount).toBe(1);
  });

  it("retries a REDACTED wrap whose withheld text is the 'Too Many Requests' arm", async () => {
    const mockProviderDelete = vi
      .fn()
      .mockRejectedValue(redactedS3Wrap('Error', 'Too Many Requests'));
    vi.useFakeTimers();

    const pending = runDestroyForStack('TestStack', makeState(), makeCtx(mockProviderDelete));
    // The budget of throttled deletes, short of the 30 min per-resource deadline.
    await vi.advanceTimersByTimeAsync(THROTTLED_DELETE_BUDGET_MS);
    const result = await pending;

    expect(mockProviderDelete.mock.calls.length).toBeGreaterThan(4);
    expect(result.errorCount).toBe(1);
  });

  it('NEGATIVE CONTROL — an UNSTAMPED wrap hiding a retryable cause stays terminal', async () => {
    const cause = Object.assign(
      new Error('A conflicting conditional operation is currently in progress against this resource.'),
      { name: 'OperationAborted', $metadata: { httpStatusCode: 409 } }
    );
    const mockProviderDelete = vi
      .fn()
      .mockRejectedValue(
        new ProvisioningError(
          'Failed to delete resource Table',
          'AWS::S3::Bucket',
          'Table',
          'phys-id',
          cause
        )
      );

    const result = await runDestroyForStack('TestStack', makeState(), makeCtx(mockProviderDelete));

    expect(mockProviderDelete).toHaveBeenCalledTimes(1);
    expect(result.errorCount).toBe(1);
  });

  it('INVERTED CONTROL — the same UNMARKED message is retried past the 3 of a refusal', async () => {
    const mockProviderDelete = vi.fn().mockRejectedValue(new Error(THROTTLE_MESSAGE));
    vi.useFakeTimers();

    const pending = runDestroyForStack('TestStack', makeState(), makeCtx(mockProviderDelete));

    // The budget of throttled deletes, short of the 30 min per-resource deadline.
    await vi.advanceTimersByTimeAsync(THROTTLED_DELETE_BUDGET_MS);

    const result = await pending;

    expect(mockProviderDelete.mock.calls.length).toBeGreaterThan(4);
    expect(result.errorCount).toBe(1);
  });
});

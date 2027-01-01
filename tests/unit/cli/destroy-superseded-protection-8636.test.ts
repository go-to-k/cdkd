import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { StackState, SupersededResourceRecord } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { LockManager } from '../../../src/state/lock-manager.js';
import type { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';

// go-to-k/cdkd#8636: a superseded entry's delete AWS refused for deletion
// protection printed only AWS's error code and "a re-run of the destroy
// retries it", which fails the same way. Its line now names the cause and
// --remove-protection, as the destroy's own resources' line does (#6855).

const warnSpy = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnSpy,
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

import { NestedCleanupQueue, withNestedCleanupQueue } from '../../../src/deployment/nested-cleanup-scope.js';
import { runDestroyForStack } from '../../../src/cli/commands/destroy-runner.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';

const REGION = 'us-east-1';
const HINT = 'Re-run the destroy with --remove-protection';
const PLAIN = 'a re-run of the destroy retries it';

const entry: SupersededResourceRecord = {
  logicalId: 'Table',
  supersededAt: 1,
  state: {
    physicalId: 'old-table',
    resourceType: 'AWS::DynamoDB::Table',
    properties: {},
    attributes: {},
  },
};

function state(): StackState {
  return {
    version: 8,
    stackName: 'TestStack',
    region: REGION,
    resources: {},
    supersededResources: [entry],
    outputs: {},
    lastModified: 1,
  };
}

/** The DynamoDB provider's throw, with AWS's error as `cause` (measured text). */
function providerError(awsMessage: string): ProvisioningError {
  const aws = new Error(awsMessage);
  aws.name = 'ValidationException';
  (aws as Error & { $metadata: unknown }).$metadata = { httpStatusCode: 400 };
  return new ProvisioningError(
    "Failed to delete DynamoDB table Table: ValidationException. Re-run with --verbose for AWS's own message.",
    'AWS::DynamoDB::Table',
    'Table',
    'old-table',
    aws
  );
}

const PROTECTED = 'Resource cannot be deleted as it is currently protected against deletion. Disable deletion protection first.';

describe("runDestroyForStack names deletion protection on a superseded entry's refused delete (#8636)", () => {
  const providerDelete = vi.fn();

  function ctx(removeProtection?: boolean) {
    const s = state();
    return {
      stateBackend: {
        saveState: vi.fn().mockResolvedValue('"etag"'),
        loadCreateTokenLedger: vi.fn(async () => null),
        deleteState: vi.fn().mockResolvedValue(undefined),
        getState: vi.fn(async () => ({ state: s, etag: 'e' })),
        listStacks: vi.fn().mockResolvedValue([]),
      } as unknown as S3StateBackend,
      lockManager: {
        acquireLock: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn(),
      } as unknown as LockManager,
      providerRegistry: {
        getProviderFor: () => ({ provider: { delete: providerDelete, disableOuterRetry: true } }),
        getProvider: () => ({ delete: providerDelete }),
      } as unknown as ProviderRegistry,
      baseAwsClients: {} as AwsClients,
      baseRegion: REGION,
      stateBucket: 'test-bucket',
      exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) } as never,
      skipConfirmation: true,
      ...(removeProtection !== undefined && { removeProtection }),
      state: s,
    };
  }

  const keptLine = (): string | undefined =>
    warnSpy.mock.calls
      .map((c) => c.map(String).join(' '))
      .find((l) => l.includes("Table's superseded AWS::DynamoDB::Table") && l.includes('was not deleted'));

  beforeEach(() => {
    warnSpy.mockReset();
    providerDelete.mockReset();
  });

  it('shows the other stacks of a deploy what it has not deleted or keeps in AWS (#9983)', async () => {
    providerDelete.mockResolvedValue(undefined);
    const c = ctx();
    c.state.resources = { Kept: { ...entry.state, deletionPolicy: 'Retain' }, Table: { ...entry.state, physicalId: 'new' } };
    c.state.supersededResources = [];
    const queue = new NestedCleanupQueue();
    await withNestedCleanupQueue(queue, () => runDestroyForStack('TestStack', c.state, c));
    expect(queue.tree.rewound.get('TestStack')?.().map(([id]) => id)).toEqual(['Kept']);
  });

  it('names the cause and --remove-protection, never a plain re-run', async () => {
    providerDelete.mockRejectedValue(providerError(PROTECTED));
    const c = ctx();
    const result = await runDestroyForStack('TestStack', c.state, c);
    expect(result.errorCount).toBe(1);
    const line = keptLine();
    expect(line, warnSpy.mock.calls.join('\n')).toBeDefined();
    expect(line).toContain('deletion protection is on for this resource');
    expect(line).toContain(HINT);
    expect(line).not.toContain(PLAIN);
  });

  it('names the console, never a plain re-run, once --remove-protection was passed', async () => {
    providerDelete.mockRejectedValue(providerError(PROTECTED));
    const c = ctx(true);
    await runDestroyForStack('TestStack', c.state, c);
    expect(keptLine()).toContain('deletion protection is on for this resource');
    expect(keptLine()).toContain('in the console');
    expect(keptLine()).not.toContain(PLAIN);
    expect(keptLine()).not.toContain(HINT);
  });

  it('keeps the plain re-run remedy for a refusal with another cause', async () => {
    providerDelete.mockRejectedValue(providerError('Table is being updated.'));
    const c = ctx();
    await runDestroyForStack('TestStack', c.state, c);
    expect(keptLine()).toContain(PLAIN);
    expect(keptLine()).not.toContain(HINT);
  });
});

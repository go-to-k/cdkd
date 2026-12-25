import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';

// go-to-k/cdkd#4438: a Retain that keeps the old resource rotates the stack's
// create-token nonce for its logical id (the type filter is in the module).
const noteRetained = vi.hoisted(() =>
  vi.fn(async (_resourceType: string, _logicalId: string) => undefined)
);
const forgetRecorded = vi.hoisted(() =>
  vi.fn(async (_settled: readonly unknown[], _unknown: readonly unknown[]) => undefined)
);
const noteDeployState = vi.hoisted(() => vi.fn((_exists: boolean) => undefined));
vi.mock('../../../src/provisioning/providers/create-token-ledger.js', async () => {
  const actual = await vi.importActual<
    typeof import('../../../src/provisioning/providers/create-token-ledger.js')
  >('../../../src/provisioning/providers/create-token-ledger.js');
  return {
    ...actual,
    noteRetainedResource: noteRetained,
    forgetRecordedCreateTokens: forgetRecorded,
    noteDeployStateRecord: noteDeployState,
  };
});

// No real AWS client: the create-only DescribeType prefetch reads the
// process-global client factory (see _inert-cloudformation-client.ts).
vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

// Mock logger
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  }),
}));

// Mock IntrinsicFunctionResolver - resolve returns properties as-is, others are no-ops
vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn().mockReturnValue(0),
    resetPhysicalIdFallbackCount: vi.fn(),
    resolve: vi.fn().mockImplementation((props: unknown) => Promise.resolve(props)),
    resolveParameters: vi.fn().mockReturnValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
  })),
}));

// Mock p-limit to just run the function immediately
vi.mock('p-limit', () => ({
  default: vi.fn(() => <T>(fn: () => T) => fn()),
}));

/**
 * Every `code` on the error's cause chain. The engine wraps a per-resource
 * refusal in its own `PROVISIONING_ERROR`, so the first code found is the
 * wrapper's — the refusal's own sits deeper, and the assertion has to look for
 * it rather than take whichever comes first.
 */
function codesInCauseChain(error: Error): string[] {
  const codes: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current instanceof Error; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') codes.push(code);
    current = (current as { cause?: unknown }).cause;
  }
  return codes;
}

describe('DeployEngine - Resource Replacement', () => {
  // Shared mocks
  let mockProvider: {
    create: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
    getAttribute: ReturnType<typeof vi.fn>;
  };

  let mockStateBackend: {
    getState: ReturnType<typeof vi.fn>;
    saveState: ReturnType<typeof vi.fn>;
    stackInstanceIdForFirstWrite: ReturnType<typeof vi.fn>;
    loadCreateTokenLedger: ReturnType<typeof vi.fn>;
  };

  let mockLockManager: {
    acquireLockWithRetry: ReturnType<typeof vi.fn>;
    releaseLock: ReturnType<typeof vi.fn>;
  };

  let mockDagBuilder: {
    buildGraph: ReturnType<typeof vi.fn>;
    getExecutionLevels: ReturnType<typeof vi.fn>;
    getDirectDependencies: ReturnType<typeof vi.fn>;
  };

  let mockDiffCalculator: {
    calculateDiff: ReturnType<typeof vi.fn>;
    hasChanges: ReturnType<typeof vi.fn>;
    filterByType: ReturnType<typeof vi.fn>;
  };

  let mockProviderRegistry: {
    getProvider: ReturnType<typeof vi.fn>;
    getProviderFor: ReturnType<typeof vi.fn>;
    getRegisteredTypes: ReturnType<typeof vi.fn>;
    validateResourceTypes: ReturnType<typeof vi.fn>;
    validateResourceProperties: ReturnType<typeof vi.fn>;
  };

  const stackName = 'test-stack';

  const template: CloudFormationTemplate = {
    Resources: {
      MyBucket: {
        Type: 'AWS::S3::Bucket',
        Properties: {
          BucketName: 'new-bucket-name',
        },
      },
    },
  };

  const currentState: StackState = {
    version: 1,
    stackName,
    resources: {
      MyBucket: {
        physicalId: 'old-bucket-physical-id',
        resourceType: 'AWS::S3::Bucket',
        properties: { BucketName: 'old-bucket-name' },
      },
    },
    outputs: {},
    lastModified: Date.now(),
  };

  beforeEach(() => {
    vi.clearAllMocks();

    mockProvider = {
      create: vi.fn().mockResolvedValue({
        physicalId: 'new-bucket-physical-id',
        attributes: { Arn: 'arn:aws:s3:::new-bucket-name' },
      }),
      update: vi.fn().mockResolvedValue({
        physicalId: 'old-bucket-physical-id',
        wasReplaced: false,
      }),
      delete: vi.fn().mockResolvedValue(undefined),
      getAttribute: vi.fn(),
    };

    mockStateBackend = {
      getState: vi.fn().mockResolvedValue({
        state: { ...currentState, resources: { ...currentState.resources } },
        etag: 'etag-123',
      }),
      saveState: vi.fn().mockResolvedValue('etag-456'),
      stackInstanceIdForFirstWrite: vi
        .fn()
        .mockResolvedValue('00000000-0000-4000-8000-000000000000'),
      loadCreateTokenLedger: vi.fn().mockResolvedValue(null),
    };

    mockLockManager = {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    };

    mockDagBuilder = {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi.fn().mockReturnValue([['MyBucket']]),
      getDirectDependencies: vi.fn().mockReturnValue([]),
    };

    mockDiffCalculator = {
      calculateDiff: vi.fn(),
      hasChanges: vi.fn().mockReturnValue(true),
      filterByType: vi.fn().mockImplementation(
        (changes: Map<string, ResourceChange>, type: string) => {
          return Array.from(changes.values()).filter((c) => c.changeType === type);
        }
      ),
    };

    mockProviderRegistry = {
      getProvider: vi.fn().mockReturnValue(mockProvider),
      // #614 routing: tests in this file exercise SDK-Provider paths only,
      // so getProviderFor always returns the mock provider tagged as 'sdk'.
      getProviderFor: vi.fn().mockReturnValue({ provider: mockProvider, provisionedBy: 'sdk' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    };
  });

  it('should replace resource when propertyChanges has requiresReplacement: true', async () => {
    const changes = new Map<string, ResourceChange>([
      [
        'MyBucket',
        {
          logicalId: 'MyBucket',
          changeType: 'UPDATE',
          resourceType: 'AWS::S3::Bucket',
          currentProperties: { BucketName: 'old-bucket-name' },
          desiredProperties: { BucketName: 'new-bucket-name' },
          propertyChanges: [
            {
              path: 'BucketName',
              oldValue: 'old-bucket-name',
              newValue: 'new-bucket-name',
              requiresReplacement: true,
            },
          ],
        },
      ],
    ]);

    mockDiffCalculator.calculateDiff.mockResolvedValue(changes);

    const engine = new DeployEngine(
      mockStateBackend as any,
      mockLockManager as any,
      mockDagBuilder as any,
      mockDiffCalculator as any,
      mockProviderRegistry as any,
      // AWS::S3::Bucket is stateful; property-driven replacement (an immutable
      // property changed) now requires --force-stateful-recreation to confirm
      // the data-losing DELETE+CREATE (the stateful-replace guard).
      { forceStatefulRecreation: true },
      'us-east-1'
    );

    const result = await engine.deploy(stackName, template);

    // 1. provider.create() should be called first (new resource)
    expect(mockProvider.create).toHaveBeenCalledWith(
      'MyBucket',
      'AWS::S3::Bucket',
      expect.objectContaining({ BucketName: 'new-bucket-name' }),
      // EXACT object, not `objectContaining`: `toHaveBeenCalledWith(a, b, c)`
      // was itself an ARITY-STRICT #1463 fence (no 4th argument at all), and
      // `objectContaining` would admit `replayingState: true` — the exact leak
      // those fences exist to catch. This site and the property-driven
      // replacement are the ONLY fences covering the main CREATE path, so the
      // loose form would have removed cover from the most-travelled site.
      { maskSecrets: expect.any(Function) }
    );

    // 2. provider.delete() should be called second (old resource)
    expect(mockProvider.delete).toHaveBeenCalledWith(
      'MyBucket',
      'old-bucket-physical-id',
      'AWS::S3::Bucket',
      expect.objectContaining({ BucketName: 'old-bucket-name' }),
      // PR-2: DeployEngine threads stack region through provider.delete so
      // providers can refuse to swallow `*NotFound` when the AWS client's
      // region does not match the region the resource was deployed to.
      // PR-1 (#57) made stackRegion required on DeployEngine, so this test's
      // engine is constructed with 'us-east-1' (line 181) and that value
      // flows through.
      expect.objectContaining({ expectedRegion: 'us-east-1' })
    );

    // Verify create was called before delete (CFn order: CREATE new → DELETE old)
    const createOrder = mockProvider.create.mock.invocationCallOrder[0];
    const deleteOrder = mockProvider.delete.mock.invocationCallOrder[0];
    expect(createOrder).toBeLessThan(deleteOrder);

    // 3. State should be updated with new physicalId
    // saveState is called: partial save after level + final save
    expect(mockStateBackend.saveState).toHaveBeenCalled();
    // saveState is now (stackName, region, state, options) — state is index 2.
    const savedState = mockStateBackend.saveState.mock.calls[0][2] as StackState;
    expect(savedState.resources['MyBucket'].physicalId).toBe('new-bucket-physical-id');
    expect(savedState.resources['MyBucket'].attributes).toEqual({
      Arn: 'arn:aws:s3:::new-bucket-name',
    });

    // provider.update() should NOT be called during replacement
    expect(mockProvider.update).not.toHaveBeenCalled();

    // Result should count as an update
    expect(result.updated).toBe(1);
    expect(result.created).toBe(0);
    expect(result.deleted).toBe(0);
  });

  it('should perform in-place update when no property requires replacement', async () => {
    const changes = new Map<string, ResourceChange>([
      [
        'MyBucket',
        {
          logicalId: 'MyBucket',
          changeType: 'UPDATE',
          resourceType: 'AWS::S3::Bucket',
          currentProperties: { Tags: [{ Key: 'env', Value: 'old' }] },
          desiredProperties: { Tags: [{ Key: 'env', Value: 'new' }] },
          propertyChanges: [
            {
              path: 'Tags',
              oldValue: [{ Key: 'env', Value: 'old' }],
              newValue: [{ Key: 'env', Value: 'new' }],
              requiresReplacement: false,
            },
          ],
        },
      ],
    ]);

    mockDiffCalculator.calculateDiff.mockResolvedValue(changes);

    const engine = new DeployEngine(
      mockStateBackend as any,
      mockLockManager as any,
      mockDagBuilder as any,
      mockDiffCalculator as any,
      mockProviderRegistry as any,
      // AWS::S3::Bucket is stateful; property-driven replacement (an immutable
      // property changed) now requires --force-stateful-recreation to confirm
      // the data-losing DELETE+CREATE (the stateful-replace guard).
      { forceStatefulRecreation: true },
      'us-east-1'
    );

    await engine.deploy(stackName, template);

    // In-place update: provider.update() should be called, not create+delete
    expect(mockProvider.update).toHaveBeenCalledTimes(1);
    expect(mockProvider.create).not.toHaveBeenCalled();
    expect(mockProvider.delete).not.toHaveBeenCalled();
  });

  it('should still update state even if delete of old resource fails during replacement', async () => {
    mockProvider.delete.mockRejectedValue(new Error('Delete failed'));

    const changes = new Map<string, ResourceChange>([
      [
        'MyBucket',
        {
          logicalId: 'MyBucket',
          changeType: 'UPDATE',
          resourceType: 'AWS::S3::Bucket',
          currentProperties: { BucketName: 'old-bucket-name' },
          desiredProperties: { BucketName: 'new-bucket-name' },
          propertyChanges: [
            {
              path: 'BucketName',
              oldValue: 'old-bucket-name',
              newValue: 'new-bucket-name',
              requiresReplacement: true,
            },
          ],
        },
      ],
    ]);

    mockDiffCalculator.calculateDiff.mockResolvedValue(changes);

    const engine = new DeployEngine(
      mockStateBackend as any,
      mockLockManager as any,
      mockDagBuilder as any,
      mockDiffCalculator as any,
      mockProviderRegistry as any,
      // AWS::S3::Bucket is stateful; property-driven replacement (an immutable
      // property changed) now requires --force-stateful-recreation to confirm
      // the data-losing DELETE+CREATE (the stateful-replace guard).
      { forceStatefulRecreation: true },
      'us-east-1'
    );

    // Should NOT throw even though delete failed - the code catches delete errors as warnings
    const result = await engine.deploy(stackName, template);

    // Create should have succeeded
    expect(mockProvider.create).toHaveBeenCalledTimes(1);

    // Delete was sent once, by the cleanup phase after the DAG (go-to-k/cdkd#6374), and failed
    expect(mockProvider.delete).toHaveBeenCalledTimes(1);

    // State should still be saved with the new physicalId
    // saveState is now (stackName, region, state, options) — state is index 2.
    const savedState = mockStateBackend.saveState.mock.calls[0][2] as StackState;
    expect(savedState.resources['MyBucket'].physicalId).toBe('new-bucket-physical-id');

    expect(result.updated).toBe(1);
  });

  it('should handle replacement with multiple property changes where only some require replacement', async () => {
    const changes = new Map<string, ResourceChange>([
      [
        'MyBucket',
        {
          logicalId: 'MyBucket',
          changeType: 'UPDATE',
          resourceType: 'AWS::S3::Bucket',
          currentProperties: { BucketName: 'old-name', Tags: [] },
          desiredProperties: { BucketName: 'new-name', Tags: [{ Key: 'env', Value: 'prod' }] },
          propertyChanges: [
            {
              path: 'BucketName',
              oldValue: 'old-name',
              newValue: 'new-name',
              requiresReplacement: true,
            },
            {
              path: 'Tags',
              oldValue: [],
              newValue: [{ Key: 'env', Value: 'prod' }],
              requiresReplacement: false,
            },
          ],
        },
      ],
    ]);

    mockDiffCalculator.calculateDiff.mockResolvedValue(changes);

    const engine = new DeployEngine(
      mockStateBackend as any,
      mockLockManager as any,
      mockDagBuilder as any,
      mockDiffCalculator as any,
      mockProviderRegistry as any,
      // AWS::S3::Bucket is stateful; property-driven replacement (an immutable
      // property changed) now requires --force-stateful-recreation to confirm
      // the data-losing DELETE+CREATE (the stateful-replace guard).
      { forceStatefulRecreation: true },
      'us-east-1'
    );

    await engine.deploy(stackName, template);

    // Should do replacement (create+delete), not in-place update
    expect(mockProvider.create).toHaveBeenCalledTimes(1);
    expect(mockProvider.delete).toHaveBeenCalledTimes(1);
    expect(mockProvider.update).not.toHaveBeenCalled();
  });

  it('should always release lock even when deployment fails', async () => {
    mockProvider.create.mockRejectedValue(new Error('Create failed'));

    const changes = new Map<string, ResourceChange>([
      [
        'MyBucket',
        {
          logicalId: 'MyBucket',
          changeType: 'UPDATE',
          resourceType: 'AWS::S3::Bucket',
          currentProperties: { BucketName: 'old-name' },
          desiredProperties: { BucketName: 'new-name' },
          propertyChanges: [
            {
              path: 'BucketName',
              oldValue: 'old-name',
              newValue: 'new-name',
              requiresReplacement: true,
            },
          ],
        },
      ],
    ]);

    mockDiffCalculator.calculateDiff.mockResolvedValue(changes);

    const engine = new DeployEngine(
      mockStateBackend as any,
      mockLockManager as any,
      mockDagBuilder as any,
      mockDiffCalculator as any,
      mockProviderRegistry as any,
      // AWS::S3::Bucket is stateful; property-driven replacement (an immutable
      // property changed) now requires --force-stateful-recreation to confirm
      // the data-losing DELETE+CREATE (the stateful-replace guard).
      { forceStatefulRecreation: true },
      'us-east-1'
    );

    await expect(engine.deploy(stackName, template)).rejects.toThrow();

    // Lock should still be released
    expect(mockLockManager.releaseLock).toHaveBeenCalledWith(stackName, 'us-east-1');
  });

  it('BLOCKS a property-driven replacement of a stateful type without --force-stateful-recreation', async () => {
    // S3::Bucket is stateful. An immutable-property change (BucketName) drives a
    // replacement; without --force-stateful-recreation cdkd must refuse the
    // data-losing DELETE+CREATE rather than silently destroy the bucket
    // (matching the --replace / --recreate-via-* guard).
    const changes = new Map<string, ResourceChange>([
      [
        'MyBucket',
        {
          logicalId: 'MyBucket',
          changeType: 'UPDATE',
          resourceType: 'AWS::S3::Bucket',
          currentProperties: { BucketName: 'old-bucket-name' },
          desiredProperties: { BucketName: 'new-bucket-name' },
          propertyChanges: [
            {
              path: 'BucketName',
              oldValue: 'old-bucket-name',
              newValue: 'new-bucket-name',
              requiresReplacement: true,
            },
          ],
        },
      ],
    ]);
    mockDiffCalculator.calculateDiff.mockResolvedValue(changes);

    const engine = new DeployEngine(
      mockStateBackend as any,
      mockLockManager as any,
      mockDagBuilder as any,
      mockDiffCalculator as any,
      mockProviderRegistry as any,
      {}, // NO forceStatefulRecreation -> the guard must fire
      'us-east-1'
    );

    // The deploy fails (the guard throws STATEFUL_REPLACE_BLOCKED, which the
    // engine aggregates into a per-resource failure). The load-bearing proof is
    // that the bucket was NOT replaced — create / delete were never called,
    // i.e. the guard fired BEFORE any destructive op (contrast the parallel
    // "ALLOWS a non-stateful type" test, which DOES create + delete).
    const deployError = await engine.deploy(stackName, template).then(
      () => null,
      (e) => e as Error
    );
    expect(deployError).not.toBeNull();
    // The refusal is terminal by construction: a CLI flag and a state-recorded
    // property bag decide it, and no retry can change either — while the
    // message interpolates a template-controlled logical id into text the
    // retry classifiers match by SUBSTRING. Pinned here because the twin guard
    // on the update-failure fallback carries the same marker
    // (`tests/unit/deployment/deploy-engine-replace.test.ts`), and an
    // unmarked one of the pair is the hole the marker exists to close.
    expect(isMarkedNonRetryable(deployError!)).toBe(true);
    // ...and it is THIS refusal, not some other terminal failure: the marker
    // alone is satisfied by any non-retryable error the deploy could raise.
    expect(codesInCauseChain(deployError!)).toContain('STATEFUL_REPLACE_BLOCKED');

    expect(mockProvider.create).not.toHaveBeenCalled();
    expect(mockProvider.delete).not.toHaveBeenCalled();
    expect(mockProvider.update).not.toHaveBeenCalled();
    expect(mockLockManager.releaseLock).toHaveBeenCalledWith(stackName, 'us-east-1');
  });

  it('ALLOWS a property-driven replacement of a stateful type when UpdateReplacePolicy is Retain', async () => {
    // A stateful S3::Bucket with UpdateReplacePolicy: Retain is ORPHANED (not
    // deleted) on a property-driven replacement, so there is NO data loss and
    // the stateful guard must NOT block it even without --force-stateful-
    // recreation. The old bucket survives (create called, delete NOT called),
    // matching the "Retaining old ... - UpdateReplacePolicy: Retain" path.
    const retainTemplate: CloudFormationTemplate = {
      Resources: {
        MyBucket: {
          Type: 'AWS::S3::Bucket',
          UpdateReplacePolicy: 'Retain',
          Properties: { BucketName: 'new-bucket-name' },
        },
      },
    };
    const changes = new Map<string, ResourceChange>([
      [
        'MyBucket',
        {
          logicalId: 'MyBucket',
          changeType: 'UPDATE',
          resourceType: 'AWS::S3::Bucket',
          currentProperties: { BucketName: 'old-bucket-name' },
          desiredProperties: { BucketName: 'new-bucket-name' },
          propertyChanges: [
            {
              path: 'BucketName',
              oldValue: 'old-bucket-name',
              newValue: 'new-bucket-name',
              requiresReplacement: true,
            },
          ],
        },
      ],
    ]);
    mockDiffCalculator.calculateDiff.mockResolvedValue(changes);

    const engine = new DeployEngine(
      mockStateBackend as any,
      mockLockManager as any,
      mockDagBuilder as any,
      mockDiffCalculator as any,
      mockProviderRegistry as any,
      {}, // NO forceStatefulRecreation -> Retain still exempts the guard
      'us-east-1'
    );

    mockStateBackend.loadCreateTokenLedger.mockResolvedValue({
      ledgerVersion: 1,
      nonce: 'n',
      stateRecorded: true,
      sent: { MyBucket: { base: 'adopt-by-name:AWS::S3::Bucket', token: 'tok', firstSentAt: 1 } },
    });
    await engine.deploy(stackName, retainTemplate);

    // Replacement proceeded (guard did NOT fire): new bucket created, and the
    // old one was RETAINED (delete never called).
    expect(mockProvider.create).toHaveBeenCalledTimes(1);
    expect(mockProvider.delete).not.toHaveBeenCalled();
    // go-to-k/cdkd#4438: the kept old resource holds this stack's create token.
    expect(noteRetained).toHaveBeenCalledWith('AWS::S3::Bucket', 'MyBucket', 'old-bucket-physical-id');
    // ...and the deploy SUCCEEDED, so the entries of what its final record
    // names are forgotten -- after that record is saved.
    expect(forgetRecorded).toHaveBeenCalledWith([{ logicalId: 'MyBucket', token: 'tok' }], []);
    expect(forgetRecorded.mock.invocationCallOrder[0]).toBeGreaterThan(
      mockStateBackend.saveState.mock.invocationCallOrder.at(-1)!
    );
    // The ledger learned, before the create, that this stack has a record.
    expect(noteDeployState).toHaveBeenCalledWith(true);
    expect(noteDeployState.mock.invocationCallOrder[0]).toBeLessThan(
      mockProvider.create.mock.invocationCallOrder[0]!
    );
  });

  it("tells the create-token ledger, before the first create, that a first deploy found no state record (go-to-k/cdkd#4438)", async () => {
    // Without it, a ledger an older cdkd's destroy left behind is resumed and
    // its creates hand back the resources that destroy kept.
    mockStateBackend.getState.mockResolvedValue(null);
    mockDiffCalculator.calculateDiff.mockResolvedValue(
      new Map<string, ResourceChange>([
        [
          'MyBucket',
          {
            logicalId: 'MyBucket',
            changeType: 'CREATE',
            resourceType: 'AWS::S3::Bucket',
            desiredProperties: { BucketName: 'old-bucket-name' },
          },
        ],
      ])
    );
    const engine = new DeployEngine(
      mockStateBackend as any,
      mockLockManager as any,
      mockDagBuilder as any,
      mockDiffCalculator as any,
      mockProviderRegistry as any,
      {},
      'us-east-1'
    );
    await engine.deploy(stackName, template);
    expect(mockProvider.create).toHaveBeenCalledTimes(1);
    expect(noteDeployState.mock.calls).toEqual([[false]]);
    expect(noteDeployState.mock.invocationCallOrder[0]).toBeLessThan(
      mockProvider.create.mock.invocationCallOrder[0]!
    );
  });

  it('ALLOWS a property-driven replacement of a NON-stateful type without the flag', async () => {
    // AWS::Lambda::Function is NOT stateful — an immutable-property change
    // replaces it freely (no --force-stateful-recreation needed), matching the
    // pre-existing behavior for ephemeral types.
    const lambdaState: StackState = {
      version: 1,
      stackName,
      resources: {
        MyFn: {
          physicalId: 'old-fn',
          resourceType: 'AWS::Lambda::Function',
          properties: { FunctionName: 'old-fn' },
        },
      },
      outputs: {},
      lastModified: Date.now(),
    };
    mockStateBackend.getState.mockResolvedValue({
      state: { ...lambdaState, resources: { ...lambdaState.resources } },
      etag: 'etag-123',
    });
    mockDagBuilder.getExecutionLevels.mockReturnValue([['MyFn']]);
    mockProvider.create.mockResolvedValue({ physicalId: 'new-fn', attributes: {} });

    const lambdaTemplate: CloudFormationTemplate = {
      Resources: {
        MyFn: { Type: 'AWS::Lambda::Function', Properties: { FunctionName: 'new-fn' } },
      },
    };
    const changes = new Map<string, ResourceChange>([
      [
        'MyFn',
        {
          logicalId: 'MyFn',
          changeType: 'UPDATE',
          resourceType: 'AWS::Lambda::Function',
          currentProperties: { FunctionName: 'old-fn' },
          desiredProperties: { FunctionName: 'new-fn' },
          propertyChanges: [
            {
              path: 'FunctionName',
              oldValue: 'old-fn',
              newValue: 'new-fn',
              requiresReplacement: true,
            },
          ],
        },
      ],
    ]);
    mockDiffCalculator.calculateDiff.mockResolvedValue(changes);

    const engine = new DeployEngine(
      mockStateBackend as any,
      mockLockManager as any,
      mockDagBuilder as any,
      mockDiffCalculator as any,
      mockProviderRegistry as any,
      {}, // no flag — non-stateful types replace freely
      'us-east-1'
    );

    await engine.deploy(stackName, lambdaTemplate);

    expect(mockProvider.create).toHaveBeenCalledTimes(1);
    expect(mockProvider.delete).toHaveBeenCalledTimes(1);
  });

  describe('the property-driven guard reads the RECORDED property bag, not the desired one', () => {
    // Mirror of the same-named block in `deploy-engine-replace.test.ts`, which
    // pinned the bag argument for the update-failure fallback's guard site but
    // left the property-driven twin's argument unpinned. Every other stateful
    // case in THIS file uses `AWS::S3::Bucket`, whose verdict is decided by the
    // TYPE alone (`has-objects`, since a mid-deploy site cannot probe object
    // count), so swapping the call site's second argument for `{}`, for the
    // resolved desired bag, or for `change.desiredProperties` left all of them
    // green while a real `AWS::Logs::LogGroup` with recorded retention would
    // have been DELETE + CREATEd on a plain `cdkd deploy` with no consent.
    //
    // `AWS::Logs::LogGroup` is the discriminator, because its verdict is
    // computed from the bag: `has-retention` iff the bag it reads carries
    // `RetentionInDays > 0`, and `has-log-events` otherwise (issue #2558 — an
    // unset retention is CloudWatch's never-expire, so the mid-deploy sites
    // treat the deferral as stateful). Putting the retention in exactly one bag
    // and asserting which REASON is rendered makes any bag swap red in one
    // direction or the other.
    // The state record and `change.currentProperties` are built from ONE bag
    // per case, because production cannot make them diverge: the diff derives
    // `currentProperties` FROM the state record. Seeding a retention into the
    // record that the change's bag lacks would make the ALLOWS case red on a
    // swap to `currentResource.properties` — a behaviourally identical spelling
    // of "recorded" — which is an over-strict false RED rather than a real
    // discrimination. The twin makes the same point explicitly.
    //
    // `observedProperties` is a THIRD bag and the paragraph above does not
    // constrain it (issue #2521): it lives ONLY on the state record, so the
    // diff has no counterpart it could be made to diverge from. It is what
    // AWS reported at the last deploy, which is where an out-of-band
    // `aws logs put-retention-policy` lands and nowhere else.
    const makeLogGroupState = (
      properties: Record<string, unknown>,
      observedProperties?: Record<string, unknown>
    ): StackState => ({
      version: 1,
      stackName,
      resources: {
        MyLogGroup: {
          physicalId: 'old-log-group',
          resourceType: 'AWS::Logs::LogGroup',
          properties,
          ...(observedProperties !== undefined && { observedProperties }),
        },
      },
      outputs: {},
      lastModified: Date.now(),
    });

    const logGroupTemplate: CloudFormationTemplate = {
      Resources: {
        MyLogGroup: {
          Type: 'AWS::Logs::LogGroup',
          Properties: { LogGroupName: 'new-log-group' },
        },
      },
    };

    /** A `LogGroupName` change is create-only, so it drives a replacement. */
    const makeChanges = (
      currentProperties: Record<string, unknown>,
      desiredProperties: Record<string, unknown>
    ): Map<string, ResourceChange> =>
      new Map<string, ResourceChange>([
        [
          'MyLogGroup',
          {
            logicalId: 'MyLogGroup',
            changeType: 'UPDATE',
            resourceType: 'AWS::Logs::LogGroup',
            currentProperties,
            desiredProperties,
            propertyChanges: [
              {
                path: 'LogGroupName',
                oldValue: 'old-log-group',
                newValue: 'new-log-group',
                requiresReplacement: true,
              },
            ],
          },
        ],
      ]);

    /**
     * Seeds the recorded bag on BOTH sides at once, as production does, and
     * the desired bag in the same call — so neither can be re-stated at a call
     * site and drift from the other.
     */
    const seedCase = (
      recorded: Record<string, unknown>,
      desired: Record<string, unknown>,
      observed?: Record<string, unknown>
    ): void => {
      mockStateBackend.getState.mockResolvedValue({
        state: makeLogGroupState(recorded, observed),
        etag: 'etag-123',
      });
      mockDiffCalculator.calculateDiff.mockResolvedValue(makeChanges(recorded, desired));
    };

    beforeEach(() => {
      mockDagBuilder.getExecutionLevels.mockReturnValue([['MyLogGroup']]);
      mockProvider.create.mockResolvedValue({ physicalId: 'new-log-group', attributes: {} });
    });

    it('BLOCKS when the RECORDED bag carries the retention and the desired bag does not', async () => {
      seedCase(
        { LogGroupName: 'old-log-group', RetentionInDays: 30 },
        { LogGroupName: 'new-log-group' }
      );

      const engine = new DeployEngine(
        mockStateBackend as any,
        mockLockManager as any,
        mockDagBuilder as any,
        mockDiffCalculator as any,
        mockProviderRegistry as any,
        {}, // NO forceStatefulRecreation -> the guard must fire
        'us-east-1'
      );

      const deployError = await engine.deploy(stackName, logGroupTemplate).then(
        () => null,
        (e) => e as Error
      );
      expect(deployError).not.toBeNull();
      expect(codesInCauseChain(deployError!)).toContain('STATEFUL_REPLACE_BLOCKED');
      // The reason renders the retention branch specifically, so this also pins
      // that the guard reached the CONDITIONAL arm off the bag rather than some
      // type-keyed shortcut that would survive a bag swap.
      expect(deployError!.message + String(deployError!.cause)).toMatch(/log group retains data/);
      // The load-bearing half: the guard fired BEFORE any destructive op.
      expect(mockProvider.create).not.toHaveBeenCalled();
      expect(mockProvider.delete).not.toHaveBeenCalled();
    });

    it('BLOCKS with the NOT-PROVABLY-EMPTY reason when only the DESIRED bag carries the retention', async () => {
      // The other polarity, and the one that kills a swap to the desired bag.
      //
      // Both polarities BLOCK since issue #2558: an unset or zero RECORDED
      // retention is CloudWatch Logs' "never expire", so on a plain
      // `cdkd deploy` a renamed log group used to be DELETE + CREATEd with no
      // consent flag and no warning. What still pins BAG SELECTION is the
      // REASON each renders — `has-retention` ("log group retains data") from
      // the recorded bag above, `has-log-events` ("log group is not provably
      // empty") from the deferral here — so a swap to the desired bag reds one
      // direction or the other exactly as before.
      // The template ADDS retention, so only the DESIRED bag carries it.
      seedCase(
        { LogGroupName: 'old-log-group' },
        { LogGroupName: 'new-log-group', RetentionInDays: 30 }
      );

      const engine = new DeployEngine(
        mockStateBackend as any,
        mockLockManager as any,
        mockDagBuilder as any,
        mockDiffCalculator as any,
        mockProviderRegistry as any,
        {}, // NO forceStatefulRecreation -> the guard must fire
        'us-east-1'
      );

      const deployError = await engine.deploy(stackName, logGroupTemplate).then(
        () => null,
        (e) => e as Error
      );
      expect(deployError).not.toBeNull();
      expect(codesInCauseChain(deployError!)).toContain('STATEFUL_REPLACE_BLOCKED');
      const rendered = deployError!.message + String(deployError!.cause);
      expect(rendered).toMatch(/log group is not provably empty/);
      expect(rendered).not.toMatch(/log group retains data/);
      // The load-bearing half: nothing destructive ran.
      expect(mockProvider.create).not.toHaveBeenCalled();
      expect(mockProvider.delete).not.toHaveBeenCalled();
    });

    it('reads the OBSERVED bag when only it carries the retention (#2521)', async () => {
      // The property-driven guard's OWN wiring of the third argument, and it
      // needed its own case: the twin in `deploy-engine-replace.test.ts`
      // covers the update-failure fallback's call site, and dropping the
      // observed bag HERE left that suite green (measured by mutation probe --
      // the two guards are separate call sites in the same method).
      //
      // The retention was set out of band, so it is in what the last deploy
      // read back and in neither template bag. Reading `currentProps` alone
      // still refuses this rename -- the deferral is stateful mid-deploy --
      // so the REASON is the discriminator, exactly as in the two cases above.
      seedCase(
        { LogGroupName: 'old-log-group' },
        { LogGroupName: 'new-log-group' },
        { LogGroupName: 'old-log-group', RetentionInDays: 30 }
      );

      const engine = new DeployEngine(
        mockStateBackend as any,
        mockLockManager as any,
        mockDagBuilder as any,
        mockDiffCalculator as any,
        mockProviderRegistry as any,
        {}, // NO forceStatefulRecreation -> the guard must fire
        'us-east-1'
      );

      const deployError = await engine.deploy(stackName, logGroupTemplate).then(
        () => null,
        (e) => e as Error
      );
      expect(deployError).not.toBeNull();
      expect(codesInCauseChain(deployError!)).toContain('STATEFUL_REPLACE_BLOCKED');
      const rendered = deployError!.message + String(deployError!.cause);
      expect(rendered).toMatch(/log group retains data/);
      expect(rendered).not.toMatch(/log group is not provably empty/);
      expect(mockProvider.create).not.toHaveBeenCalled();
      expect(mockProvider.delete).not.toHaveBeenCalled();
    });

    it('a ZERO observed retention does not veto a positive RECORDED one (#2521)', async () => {
      // `readCurrentState` writes `RetentionInDays: 0` for a group with no
      // retention policy, so the observed bag almost always CARRIES the key.
      // Reading it as authoritative on presence would drop the `has-retention`
      // verdict the recorded bag proves -- the case above's inverse, and the
      // reason the guard takes a positive from EITHER bag rather than letting
      // the observed one win outright.
      seedCase(
        { LogGroupName: 'old-log-group', RetentionInDays: 30 },
        { LogGroupName: 'new-log-group' },
        { LogGroupName: 'old-log-group', RetentionInDays: 0 }
      );

      const engine = new DeployEngine(
        mockStateBackend as any,
        mockLockManager as any,
        mockDagBuilder as any,
        mockDiffCalculator as any,
        mockProviderRegistry as any,
        {},
        'us-east-1'
      );

      const deployError = await engine.deploy(stackName, logGroupTemplate).then(
        () => null,
        (e) => e as Error
      );
      expect(deployError).not.toBeNull();
      expect(deployError!.message + String(deployError!.cause)).toMatch(/log group retains data/);
    });

    it('replaces the deferred log group under --force-stateful-recreation', async () => {
      // Without this the predicate could refuse unconditionally — ignoring the
      // consent flag — and both cases above would still pass. Asserting the
      // DELETE specifically: the guard refuses ahead of it, so the delete is
      // the only proof the replacement really ran.
      seedCase(
        { LogGroupName: 'old-log-group' },
        { LogGroupName: 'new-log-group', RetentionInDays: 30 }
      );

      const engine = new DeployEngine(
        mockStateBackend as any,
        mockLockManager as any,
        mockDagBuilder as any,
        mockDiffCalculator as any,
        mockProviderRegistry as any,
        { forceStatefulRecreation: true },
        'us-east-1'
      );

      await engine.deploy(stackName, logGroupTemplate);

      expect(mockProvider.create).toHaveBeenCalledTimes(1);
      expect(mockProvider.delete).toHaveBeenCalledTimes(1);
    });
  });
});

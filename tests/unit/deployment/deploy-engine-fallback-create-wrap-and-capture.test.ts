import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { provisionResource } from '../../../src/deployment/deploy-engine/provision.js';
import { printingSecretsFor } from '../../../src/deployment/deploy-engine/masking.js';
import type { CloudFormationTemplate, ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceChange } from '../../../src/types/state.js';
import { markWaitAbandoned } from '../../../src/provisioning/wait-abandoned.js';
import { markNotGone } from '../../../src/provisioning/not-gone.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { ccUpdateUnsupportedRejection } from '../_cc-unsupported-action.js';
import { awsSdkError } from '../_aws-sdk-error.js';

const noteRetained = vi.hoisted(() =>
  vi.fn(async (_resourceType: string, _logicalId: string) => undefined)
);
vi.mock('../../../src/provisioning/providers/create-token-ledger.js', async () => {
  const actual = await vi.importActual<
    typeof import('../../../src/provisioning/providers/create-token-ledger.js')
  >('../../../src/provisioning/providers/create-token-ledger.js');
  return { ...actual, noteRetainedResource: noteRetained };
});
vi.mock('../../../src/deployment/deploy-engine/masking.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/deployment/deploy-engine/masking.js')>();
  return { ...actual, printingSecretsFor: vi.fn(actual.printingSecretsFor) };
});
beforeEach(() => {
  noteRetained.mockClear();
  vi.mocked(printingSecretsFor).mockReset();
});

type InnerError = Error & { code?: string; cause?: unknown };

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

vi.mock('p-limit', () => ({
  default: vi.fn(() => <T>(fn: () => T) => fn()),
}));

/**
 * The resolver mock below must record these into the context's `recordedSecretValues` in place, as
 * the real resolver does.
 */
let secretsToRecord: Array<[string, string]> = [];

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn().mockReturnValue(0),
    resetPhysicalIdFallbackCount: vi.fn(),
    resolve: vi
      .fn()
      .mockImplementation(
        (value: unknown, context?: { recordedSecretValues?: Map<string, string> }) => {
          if (context?.recordedSecretValues) {
            for (const [plaintext, expression] of secretsToRecord) {
              context.recordedSecretValues.set(plaintext, expression);
            }
          }
          return Promise.resolve(value);
        }
      ),
    resolveParameters: vi.fn().mockReturnValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
  })),
}));

vi.mock('../../../src/deployment/resource-deadline.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/resource-deadline.js')>()),
  withResourceDeadline: vi.fn(async (operation: () => Promise<unknown>) => operation()),
}));

/** A type with no data to lose, so the stateful guard never fires. */
const TYPE = 'AWS::Glue::SecurityConfiguration';

describe('the UPDATE-not-supported replacement fallback: create-failure wrap + observed capture', () => {
  let updateProvider: ResourceProvider & { readCurrentState: ReturnType<typeof vi.fn> };
  let replProvider: ResourceProvider & { readCurrentState: ReturnType<typeof vi.fn> };
  let createRejection: (() => unknown) | undefined;
  let deleteRejection: (() => unknown) | undefined;
  let deleteCalls: string[];

  beforeEach(() => {
    secretsToRecord = [];
    createRejection = undefined;
    deleteRejection = undefined;
    deleteCalls = [];
    updateProvider = {
      create: vi.fn(),
      update: vi.fn().mockImplementation(async (logicalId: string) => {
        throw ccUpdateUnsupportedRejection(TYPE, logicalId);
      }),
      delete: vi.fn().mockImplementation(async (_lid: string, physicalId: string) => {
        deleteCalls.push(physicalId);
        if (deleteRejection) throw deleteRejection();
      }),
      getAttribute: vi.fn(),
      readCurrentState: vi.fn().mockResolvedValue({ readBy: 'update-provider' }),
    };
    replProvider = {
      create: vi.fn().mockImplementation(async () => {
        if (createRejection) throw createRejection();
        return { physicalId: 'new-pid', attributes: {} };
      }),
      update: vi.fn(),
      delete: vi.fn(),
      getAttribute: vi.fn(),
      readCurrentState: vi.fn().mockResolvedValue({ readBy: 'repl-provider' }),
    };
  });

  function makeEngine(): InstanceType<typeof DeployEngine> {
    const mockProviderRegistry = {
      // Only `cc-api` is sticky in the real registry; `sdk` and absent route alike, so split on
      // `cc-api`.
      getProviderFor: vi
        .fn()
        .mockImplementation((input: { provisionedBy?: 'sdk' | 'cc-api' }) =>
          input.provisionedBy === 'cc-api'
            ? { provider: updateProvider, provisionedBy: 'cc-api' as const }
            : { provider: replProvider, provisionedBy: 'sdk' as const }
        ),
      getProvider: vi.fn().mockReturnValue(updateProvider),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    };
    return new DeployEngine(
      { getState: vi.fn(), saveState: vi.fn() } as unknown as never,
      {
        acquireLockWithRetry: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn().mockResolvedValue(undefined),
      } as unknown as never,
      {
        buildGraph: vi.fn().mockReturnValue({}),
        getExecutionLevels: vi.fn().mockReturnValue([]),
        getDirectDependencies: vi.fn().mockReturnValue([]),
      } as unknown as never,
      {
        calculateDiff: vi.fn().mockResolvedValue(new Map<string, ResourceChange>()),
        hasChanges: vi.fn().mockReturnValue(false),
        filterByType: vi.fn().mockReturnValue([]),
      } as unknown as never,
      mockProviderRegistry as unknown as never,
      { captureObservedState: true },
      'us-east-1'
    );
  }

  async function invokeProvision(
    engine: InstanceType<typeof DeployEngine>,
    updateReplacePolicy?: 'Retain',
    ids = { logical: 'MyResource', physical: 'old-pid' }
  ): Promise<Record<string, { physicalId: string; provisionedBy?: string }>> {
    const change: ResourceChange = {
      logicalId: ids.logical,
      changeType: 'UPDATE',
      resourceType: TYPE,
      currentProperties: { Mode: 'a' },
      desiredProperties: { Mode: 'b' },
      propertyChanges: [
        { path: 'Mode', oldValue: 'a', newValue: 'b', requiresReplacement: false },
      ],
    };
    const stateResources = {
      [ids.logical]: {
        physicalId: ids.physical,
        resourceType: TYPE,
        properties: { Mode: 'a' },
        attributes: {},
        dependencies: [],
        provisionedBy: 'cc-api' as const,
      },
    };
    const template: CloudFormationTemplate = {
      Resources: {
        [ids.logical]: {
          Type: TYPE,
          Properties: { Mode: 'a' },
          ...(updateReplacePolicy && { UpdateReplacePolicy: updateReplacePolicy }),
        },
      },
    };
    await provisionResource(engine, ids.logical, change, stateResources, 'MyStack', template);
    return stateResources as unknown as Record<
      string,
      { physicalId: string; provisionedBy?: string }
    >;
  }

  function invokeExpectingFailure(
    engine: InstanceType<typeof DeployEngine>,
    updateReplacePolicy?: 'Retain',
    ids?: { logical: string; physical: string }
  ): Promise<InnerError | null> {
    return invokeProvision(engine, updateReplacePolicy, ids).then(
      () => null,
      (e) => (e as { cause?: unknown }).cause as InnerError
    );
  }

  it("runs the replacement provider's refuseCreate before the delete: a refusal keeps the old resource (go-to-k/cdkd#7619)", async () => {
    const refusal = new Error('the template declares a shape the create refuses');
    replProvider.refuseCreate = vi.fn(() => {
      throw refusal;
    });

    const err = await invokeExpectingFailure(makeEngine());

    expect(err).toBe(refusal);
    expect(deleteCalls).toEqual([]);
    expect(replProvider.create).not.toHaveBeenCalled();
    expect(replProvider.refuseCreate).toHaveBeenCalledWith(
      'MyResource',
      TYPE,
      { Mode: 'b' },
      expect.objectContaining({ maskSecrets: expect.any(Function) })
    );
  });

  describe('the create failure names the already-deleted old resource (issue #2616)', () => {
    it('wraps the DELETE-first arm: logical id, deleted physical id, cause text, re-run instruction', async () => {
      // Avoid "is not authorized to perform" text: it is IAM-propagation retried and the test
      // would time out.
      const raw = new Error('ValidationException: EncryptionConfiguration is invalid');
      createRejection = () => raw;

      const err = await invokeExpectingFailure(makeEngine());

      expect(deleteCalls).toEqual(['old-pid']);
      expect(err).not.toBeNull();
      expect(err!.message).toContain(
        'Failed to create MyResource after the UPDATE-not-supported replacement: the old resource (old-pid) is now gone.'
      );
      expect(err!.message).toContain('EncryptionConfiguration is invalid');
      expect(err!.message).toContain('Re-run the deploy to create it fresh.');
      expect(err!.cause).toBe(raw);
    });

    it('names NO actor when the old resource was already gone before the delete', async () => {
      deleteRejection = () => new Error('EntityNotFoundException: does not exist');
      createRejection = () => new Error('ValidationException: bad config');

      const err = await invokeExpectingFailure(makeEngine());

      expect(err).not.toBeNull();
      expect(deleteCalls).toEqual(['old-pid']);
      expect(err!.message).toContain('the old resource (old-pid) is now gone');
      expect(err!.message).not.toContain('replacement removed');
      expect(err!.message).not.toContain('already deleted');
    });

    it('REFUSES to read an abandoned wait as "already gone", so no replacement is created beside it (#3236)', async () => {
      const abandoned = markWaitAbandoned(
        new Error(
          'DELETE of HandlePageNotFound was accepted by Cloud Control API, but cdkd stopped waiting for it'
        )
      );
      expect(abandoned.message).toContain('NotFound');
      expect(isMarkedNonRetryable(abandoned)).toBe(false);
      deleteRejection = () => abandoned;

      const err = await invokeExpectingFailure(makeEngine());

      expect(err).not.toBeNull();
      expect(deleteCalls).toEqual(['old-pid']);
      expect(err!.message).toContain('stopped waiting for it');
      expect(err!.message).not.toContain('is now gone');
      expect(replProvider.create).not.toHaveBeenCalled();
    });

    it('REFUSES to read a not-gone-marked failure as "already gone" (go-to-k/cdkd#5228)', async () => {
      const notGone = markNotGone(
        new Error('Failed to delete ECS service HandlePageNotFound: KeyNotFoundFault')
      );
      expect(notGone.message).toContain('NotFound');
      expect(isMarkedNonRetryable(notGone)).toBe(false);
      deleteRejection = () => notGone;

      const err = await invokeExpectingFailure(makeEngine());

      expect(err).not.toBeNull();
      expect(deleteCalls).toEqual(['old-pid']);
      expect(err!.message).toContain('KeyNotFoundFault');
      expect(err!.message).not.toContain('is now gone');
      expect(replProvider.create).not.toHaveBeenCalled();
    });

    it.each([
      { logical: 'PageNotFound', physical: 'old-pid' },
      { logical: 'MyResource', physical: 'orders-NotFound' },
    ])('REFUSES to read its own id $logical / $physical as "already gone" (#8947)', async (ids) => {
      deleteRejection = () =>
        new Error(`Failed to delete ${ids.logical} (${ids.physical}): AccessDeniedException`);

      const err = await invokeExpectingFailure(makeEngine(), undefined, ids);

      expect(err!.message).toContain('AccessDeniedException');
      expect(replProvider.create).not.toHaveBeenCalled();
    });

    it('puts no resolved-secret plaintext on the failure, wherever the mask runs', async () => {
      secretsToRecord = [['s3cr3t-p4ssw0rd-value', '{{resolve:secretsmanager:db:SecretString:pw}}']];
      createRejection = () =>
        new Error(`ValidationException: Value 's3cr3t-p4ssw0rd-value' at 'config' failed`);

      const err = await invokeExpectingFailure(makeEngine());

      expect(err).not.toBeNull();
      expect(err!.message).not.toContain('s3cr3t-p4ssw0rd-value');
      expect(err!.message).toContain(`Value '***' at 'config' failed`);
      expect(err!.message).toContain('the old resource (old-pid) is now gone');
    });

    it('masks a MULTI-LINE secret in the embedded message (#2676)', async () => {
      const multiLine = 'pem-line-one-2676\npem-line-two-2676';
      secretsToRecord = [[multiLine, '{{resolve:secretsmanager:db:SecretString:pw}}']];
      createRejection = () =>
        new Error(`ValidationException: Value '${multiLine}' at 'config' failed\n[ERROR] forged`);

      const err = await invokeExpectingFailure(makeEngine());

      expect(err).not.toBeNull();
      expect(err!.message).toContain(`Value '***' at 'config' failed\n[ERROR] forged`);
      expect(err!.message).not.toContain('pem-line-one-2676');
      expect(err!.message).not.toContain('pem-line-two-2676');
      expect(err!.message).toContain('the old resource (old-pid) is now gone');
    });

    // Stub the printing bag by CALLER, not call count, or the outer boundary mask hides a lost
    // argument here.
    it('masks a multi-line needle only the printing bag holds (#2676)', async () => {
      const multiLine = 'prev-noecho-one-2676\nprev-noecho-two-2676';
      createRejection = () => new Error(`Handler failed: '${multiLine}' is still referenced`);
      const engine = makeEngine();
      vi.mocked(printingSecretsFor).mockImplementation(() =>
        (new Error().stack ?? '').includes('replace-fallback.ts')
          ? new Map([[multiLine, '{{resolve:secretsmanager:prev:SecretString:pw}}']])
          : undefined
      );

      const err = await invokeExpectingFailure(engine);

      expect(printingSecretsFor).toHaveBeenCalledWith(engine.secretsRun, 'MyResource');
      expect(err).not.toBeNull();
      expect(err!.message).toContain(`Handler failed: '***' is still referenced`);
      expect(err!.message).not.toContain('prev-noecho-one-2676');
      expect(err!.message).not.toContain('prev-noecho-two-2676');
    });

    it('wraps a NAME COLLISION on the delete-first arm too — the Retain translation stays Retain-only', async () => {
      createRejection = () => awsSdkError('Security configuration already exists: MyResource');

      const err = await invokeExpectingFailure(makeEngine());

      expect(err).not.toBeNull();
      expect(err!.message).toContain('the old resource (old-pid) is now gone');
      expect(err!.message).not.toContain('UpdateReplacePolicy: Retain pins');
      expect(err!.code).toBeUndefined();
    });

    it('leaves the Retain arm’s issue #2518 collision refusal untouched', async () => {
      createRejection = () => awsSdkError('Security configuration already exists: MyResource');

      const err = await invokeExpectingFailure(makeEngine(), 'Retain');

      expect(err).not.toBeNull();
      expect(err!.code).toBe('NAMED_REPLACEMENT_COLLISION');
      expect(deleteCalls).toEqual([]);
      expect(JSON.stringify(err)).not.toContain('the old resource (old-pid) is now gone');
    });

    it('leaves a NON-collision Retain create failure as a raw rethrow', async () => {
      const raw = new Error('ValidationException: EncryptionConfiguration is invalid');
      createRejection = () => raw;

      const err = await invokeExpectingFailure(makeEngine(), 'Retain');

      expect(err).toBe(raw);
      expect(deleteCalls).toEqual([]);
    });
  });

  describe('the UPDATE-not-supported Retain arm records the retain verdict (issue #2603)', () => {
    const retainedSet = (engine: InstanceType<typeof DeployEngine>): Set<string> =>
      (engine as unknown as { replacementRun: { retainedOldOnReplacement: Set<string> } })
        .replacementRun.retainedOldOnReplacement;

    it('records the logical id when Retain makes the fallback create-ONLY', async () => {
      const engine = makeEngine();
      await invokeProvision(engine, 'Retain');
      expect([...retainedSet(engine)]).toEqual(['MyResource']);
      expect(noteRetained).toHaveBeenCalledTimes(1);
      expect(deleteCalls).toEqual([]);
    });

    it('records NOTHING when the same arm deletes the old resource', async () => {
      const engine = makeEngine();
      await invokeProvision(engine);
      expect([...retainedSet(engine)]).toEqual([]);
      expect(noteRetained).not.toHaveBeenCalled();
      expect(deleteCalls).toEqual(['old-pid']);
    });
  });

  describe('the observed capture runs against the layer state was stamped with (issue #2608)', () => {
    it('a re-routed replacement captures through the provider that CREATED the resource', async () => {
      const state = await invokeProvision(makeEngine());

      expect(state['MyResource']?.physicalId).toBe('new-pid');
      expect(state['MyResource']?.provisionedBy).toBe('sdk');
      expect(replProvider.readCurrentState).toHaveBeenCalledTimes(1);
      expect(updateProvider.readCurrentState).not.toHaveBeenCalled();
      expect(replProvider.readCurrentState).toHaveBeenCalledWith(
        'new-pid',
        'MyResource',
        TYPE,
        { Mode: 'b' },
        { afterOwnWrite: true, unreadKeys: new Set() }
      );
    });

    it('a plain in-place update still captures through the update provider', async () => {
      updateProvider.update = vi
        .fn()
        .mockResolvedValue({ physicalId: 'old-pid', wasReplaced: false });

      const state = await invokeProvision(makeEngine());

      expect(state['MyResource']?.provisionedBy).toBe('cc-api');
      expect(updateProvider.readCurrentState).toHaveBeenCalledTimes(1);
      expect(replProvider.readCurrentState).not.toHaveBeenCalled();
    });
  });
});

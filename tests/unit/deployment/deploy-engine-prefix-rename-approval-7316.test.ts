/**
 * go-to-k/cdkd#7316: the deploy's own plan marks a role its provider renames
 * once the run drops the stack-name prefix, so `--require-approval destructive`
 * asks about the replacement `cdkd diff` shows. The engine's REAL diff
 * calculator, in the `withSkipPrefix` scope `cdkd deploy` sets. Harness:
 * `deploy-engine-require-approval.test.ts`.
 */

import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import type { DeploymentApprovalRequest } from '../../../src/deployment/deploy-engine/options.js';
import { withSkipPrefix } from '../../../src/provisioning/resource-name.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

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

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn().mockReturnValue(0),
    resetPhysicalIdFallbackCount: vi.fn(),
    resolve: vi.fn().mockImplementation((props: unknown) => Promise.resolve(props)),
    resolveParameters: vi.fn().mockResolvedValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
  })),
}));

vi.mock('p-limit', () => ({
  default: vi.fn(() => <T>(fn: () => T) => fn()),
}));

vi.mock('node:readline/promises', () => ({ createInterface: vi.fn() }));

import * as readline from 'node:readline/promises';
import { createPrefixMigrationGate } from '../../../src/cli/commands/prefix-migration-check.js';
import { DeployCancelledError } from '../../../src/utils/error-handler.js';
import { composeDestructivePlanHooks } from '../../../src/cli/commands/cross-prefix-gate.js';
import { GeneratedNameGuard } from '../../../src/deployment/generated-name-guard.js';

const STACK_NAME = 'MyStack';
const TRUST = { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: 'sts:AssumeRole' }] };

describe('DeployEngine --require-approval destructive and the prefix migration (#7316)', () => {
  let getState: ReturnType<typeof vi.fn>;
  let approve: ReturnType<typeof vi.fn<(r: DeploymentApprovalRequest) => Promise<boolean>>>;
  let provider: { create: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn>; delete: ReturnType<typeof vi.fn>; getAttribute: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    vi.clearAllMocks();
    // As `cdkd deploy --prefix-user-supplied-names` recorded the role.
    const state: StackState = {
      version: STATE_SCHEMA_VERSION_CURRENT,
      region: 'us-east-1',
      stackName: STACK_NAME,
      resources: {
        NamedRole: {
          physicalId: `${STACK_NAME}-my-role`,
          resourceType: 'AWS::IAM::Role',
          properties: { RoleName: 'my-role', AssumeRolePolicyDocument: TRUST, Description: 'v1' },
          attributes: {},
          dependencies: [],
        },
      },
      outputs: {},
      lastModified: 0,
    };
    getState = vi.fn().mockResolvedValue({ state, etag: 'etag-old' });
    approve = vi.fn().mockResolvedValue(false);
    provider = {
      // go-to-k/cdkd#7324: the engine replaces the rename create-first.
      create: vi.fn().mockResolvedValue({ physicalId: 'my-role', attributes: {} }),
      update: vi.fn().mockResolvedValue({ physicalId: 'my-role' }),
      delete: vi.fn(),
      getAttribute: vi.fn(),
    };
  });

  function makeEngine(extra: Record<string, unknown> = {}) {
    return new DeployEngine(
      { getState, listStacks: vi.fn().mockResolvedValue([]), saveState: vi.fn().mockResolvedValue('etag-new') } as never,
      {
        acquireLockWithRetry: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn().mockResolvedValue(undefined),
      } as never,
      {
        buildGraph: vi.fn().mockReturnValue({}),
        getExecutionLevels: vi.fn().mockReturnValue([]),
        getDirectDependencies: vi.fn().mockReturnValue([]),
      } as never,
      new DiffCalculator(),
      {
        getProvider: vi.fn().mockReturnValue(provider),
        getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' as const }),
        getRegisteredTypes: vi.fn().mockReturnValue([]),
        validateResourceTypes: vi.fn(),
        validateResourceProperties: vi.fn(),
      } as never,
      { dryRun: false, approveDeployment: approve, requireApproval: 'destructive', ...extra } as never,
      'us-east-1',
      {
        updateForStack: vi.fn().mockResolvedValue(undefined),
        prefetch: vi.fn().mockResolvedValue(undefined),
        lookup: vi.fn().mockResolvedValue(null),
        loadCount: 1,
        patchEntry: vi.fn().mockResolvedValue(undefined),
      } as never
    );
  }

  const template = (): CloudFormationTemplate =>
    ({
      Resources: {
        NamedRole: {
          Type: 'AWS::IAM::Role',
          Properties: { RoleName: 'my-role', AssumeRolePolicyDocument: TRUST, Description: 'v2' },
        },
      },
    }) as CloudFormationTemplate;

  it('asks about the rename of an updated prefixed role under the default naming, and a decline changes nothing', async () => {
    await expect(
      withSkipPrefix(true, () => makeEngine().deploy(STACK_NAME, template()))
    ).rejects.toThrow();
    expect(approve).toHaveBeenCalledTimes(1);
    expect(approve.mock.calls[0]![0].destructiveChanges).toEqual([
      {
        stackName: STACK_NAME,
        logicalId: 'NamedRole',
        resourceType: 'AWS::IAM::Role',
        impact: 'WILL_REPLACE',
        // go-to-k/cdkd#7324: replaced create-first, the old role deleted in
        // the cleanup phase, so no early-delete note.
      },
    ]);
    expect(provider.update).not.toHaveBeenCalled();
  });

  it('does not ask when the run keeps the prefix (--prefix-user-supplied-names): an in-place update', async () => {
    await withSkipPrefix(false, () => makeEngine().deploy(STACK_NAME, template()));
    expect(approve).not.toHaveBeenCalled();
  });

  // The deploy CLI's prefix-migration check, on the engine's two hooks.
  describe('the migration question at the plan', () => {
    const gateOptions = () => {
      const gate = createPrefixMigrationGate({ stackName: STACK_NAME, skipPrefix: true })!;
      return { onCurrentStateLoaded: gate.stateLoaded, onDestructivePlan: gate.destructivePlan };
    };
    const withTty = async (fn: () => Promise<void>) => {
      const original = process.stdin.isTTY;
      Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
      try {
        await fn();
      } finally {
        Object.defineProperty(process.stdin, 'isTTY', { value: original, configurable: true });
      }
    };

    it('a decline unwinds as DeployCancelledError before any provider call', async () => {
      vi.mocked(readline.createInterface).mockReturnValue({
        question: vi.fn().mockResolvedValue('n'),
        close: vi.fn(),
      } as unknown as ReturnType<typeof readline.createInterface>);
      await withTty(async () => {
        await expect(
          withSkipPrefix(true, () => makeEngine(gateOptions()).deploy(STACK_NAME, template()))
        ).rejects.toBeInstanceOf(DeployCancelledError);
      });
      expect(provider.update).not.toHaveBeenCalled();
    });

    it('after a yes, reads the generated-name lookups again, as after --require-approval', async () => {
      vi.mocked(readline.createInterface).mockReturnValue({
        question: vi.fn().mockResolvedValue('y'),
        close: vi.fn(),
      } as unknown as ReturnType<typeof readline.createInterface>);
      // The stack plans no generated-name create, so no real guard exists:
      // stand one in, every member a no-op, to see the engine's call.
      const noted = vi.fn();
      const stub = new Proxy(
        { noteApprovalPrompted: noted },
        {
          // Not a thenable: an awaited guard must not hang the test.
          get: (target, key) =>
            key === 'then'
              ? undefined
              : key in target
                ? target[key as 'noteApprovalPrompted']
                : vi.fn(),
        }
      );
      const start = vi
        .spyOn(GeneratedNameGuard, 'start')
        .mockReturnValue(stub as unknown as ReturnType<typeof GeneratedNameGuard.start>);
      try {
        const gate = createPrefixMigrationGate({ stackName: STACK_NAME, skipPrefix: true })!;
        await withTty(async () => {
          await withSkipPrefix(true, () =>
            makeEngine({
              requireApproval: undefined,
              onCurrentStateLoaded: gate.stateLoaded,
              onDestructivePlan: composeDestructivePlanHooks(async () => undefined, gate),
            }).deploy(STACK_NAME, template())
          );
        });
        expect(vi.mocked(readline.createInterface)).toHaveBeenCalledTimes(1);
        expect(noted).toHaveBeenCalled();
      } finally {
        start.mockRestore();
      }
    });

    it('is not asked when the plan leaves the prefixed role unchanged, so a non-interactive deploy goes on', async () => {
      const unchanged = template();
      unchanged.Resources['NamedRole']!.Properties!['Description'] = 'v1';
      await withSkipPrefix(true, () => makeEngine(gateOptions()).deploy(STACK_NAME, unchanged));
      expect(vi.mocked(readline.createInterface)).not.toHaveBeenCalled();
    });
  });
});

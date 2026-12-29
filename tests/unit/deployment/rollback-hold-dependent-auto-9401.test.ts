/**
 * go-to-k/cdkd#9401 through the automatic rollback (`performRollback`): a failed delete-first
 * replacement whose re-create of its deleted old copy runs after the completed replay (L) is not
 * re-created while T, the replacement its old record depends on, stays on its new copy.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { performRollback } from '../../../src/deployment/deploy-engine/rollback/perform.js';
import type {
  CompletedOperation,
  FailedOperation,
} from '../../../src/deployment/rollback-executor.js';
import { markNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

const warnings = vi.hoisted((): string[] => []);
vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    debug: () => undefined,
    info: () => undefined,
    warn: (message: unknown) => warnings.push(String(message)),
    error: () => undefined,
    setLevel: () => undefined,
    child: () => fns,
  };
  return { getLogger: () => fns };
});

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const TYPE = 'AWS::SNS::Topic';

function rec(physicalId: string, dependencies: string[] = []): ResourceState {
  return {
    physicalId,
    resourceType: TYPE,
    properties: { DisplayName: physicalId },
    attributes: {},
    dependencies,
    provisionedBy: 'sdk',
  };
}

describe('the automatic rollback holds a late re-create behind a reversal that failed (#9401)', () => {
  for (const held of [false, true]) {
    it(`sends no create for L and keeps its failed op${held ? ' (T held for a listed copy)' : ''}`, async () => {
      const live = new Set(['t-new', ...(held ? ['k-listed'] : [])]);
      const creates: string[] = [];
      const provider = {
        create: vi.fn(async (logicalId: string) => {
          creates.push(logicalId);
          if (logicalId === 'T' && !held) {
            throw markNonRetryable(
              new ProvisioningError('InvalidParameter: the create failed', TYPE, logicalId)
            );
          }
          live.add(`${logicalId.toLowerCase()}-old-2`);
          return { physicalId: `${logicalId.toLowerCase()}-old-2`, attributes: {} };
        }),
        delete: vi.fn(async (_l: string, physicalId: string) => {
          live.delete(physicalId);
        }),
        update: vi.fn(async (_l: string, physicalId: string) => ({
          physicalId,
          wasReplaced: false,
        })),
        readCurrentState: vi.fn(async (physicalId: string) =>
          live.has(physicalId) ? { DisplayName: physicalId } : RESOURCE_NOT_FOUND
        ),
      };
      const registry = {
        getProvider: vi.fn().mockReturnValue(provider),
        getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
        getCloudControlProvider: vi.fn().mockReturnValue(provider),
        getRegisteredTypes: vi.fn().mockReturnValue([]),
        validateResourceTypes: vi.fn(),
        validateResourceProperties: vi.fn(),
      };
      const engine = new DeployEngine(
        { getState: vi.fn(), saveState: vi.fn() } as unknown as never,
        { acquireLockWithRetry: vi.fn(), releaseLock: vi.fn() } as unknown as never,
        {
          buildGraph: vi.fn(),
          getExecutionLevels: vi.fn(),
          getDirectDependencies: vi.fn(),
        } as never,
        { calculateDiff: vi.fn(), hasChanges: vi.fn(), filterByType: vi.fn() } as never,
        registry as unknown as never,
        {},
        'us-east-1'
      );
      const t: CompletedOperation = {
        logicalId: 'T',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 't-new',
        previousState: rec('t-old'),
        oldResourceRetained: false,
        oldDeletedBeforeCreate: true,
      };
      // Its delete-first replacement deleted the old copy, then its create failed.
      const l: FailedOperation = {
        logicalId: 'L',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'l-old',
        oldDeletedBeforeCreate: true,
        previousState: rec('l-old', ['T']),
      };
      const stateResources: Record<string, ResourceState> = {
        T: rec('t-new'),
        L: rec('l-old', ['T']),
      };
      const result = await performRollback(
        engine.rollbackDeps(),
        [t],
        stateResources,
        'S',
        {
          version: 19,
          stackName: 'S',
          region: 'us-east-1',
          resources: { T: rec('t-old'), L: rec('l-old', ['T']) },
          outputs: {},
          lastModified: 1,
          // A copy an earlier run listed, which reads T's new copy: it stays on every re-run.
          ...(held && {
            supersededResources: [
              { logicalId: 'K', supersededAt: 1, state: rec('k-listed', ['T']) },
            ],
          }),
        },
        [l]
      );
      if (held) {
        expect(creates).toEqual([]);
        expect(result.failures).toBe(0);
        expect(result.remainingFailedOps.map((op) => op.logicalId)).toEqual(['L']);
        // Only an op actually held is left out of the end-of-rollback --revert-failed read.
        expect(result.heldLogicalIds).toEqual(new Set(['L']));
        expect(warnings).toContainEqual(
          expect.stringContaining('Rollback: leaving L as the deploy left it')
        );
        return;
      }
      expect(creates).toEqual(['T']);
      expect(result.remainingFailedOps.map((op) => op.logicalId)).toEqual(['L']);
      expect(result.failures).toBeGreaterThanOrEqual(2);
      expect(result.heldLogicalIds).toEqual(new Set(['L']));
      expect(warnings).toContainEqual(
        expect.stringContaining(
          'Rollback failed for failed-op L (UPDATE): Not reverting L: its configuration before the deploy names the copy of T from before it, and the reversal of T failed above'
        )
      );
    });
  }
});

describe('the automatic rollback holds a failed update its unsettled-revert passes send (#9401)', () => {
  const SECRET = 'AWS::SecretsManager::Secret';
  const SECRET_ARN = 'arn:aws:secretsmanager:us-east-1:000000000000:secret:s-1';
  type Pass = 'handler' | 'deferred';

  async function run(pass: Pass) {
    warnings.length = 0;
    const sent: string[] = [];
    const provider = {
      create: vi.fn(async (logicalId: string) => {
        sent.push(`create ${logicalId}`);
        if (logicalId === 'T') {
          throw markNonRetryable(
            new ProvisioningError('InvalidParameter: the create failed', TYPE, logicalId)
          );
        }
        return { physicalId: `${logicalId.toLowerCase()}-re`, attributes: {} };
      }),
      delete: vi.fn(async () => undefined),
      update: vi.fn(async (logicalId: string, physicalId: string) => {
        sent.push(`update ${logicalId}`);
        return { physicalId, wasReplaced: false };
      }),
      readCurrentState: vi.fn(async () => ({})),
    };
    const registry = {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
      getCloudControlProvider: vi.fn().mockReturnValue(provider),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    };
    const engine = new DeployEngine(
      { getState: vi.fn(), saveState: vi.fn() } as unknown as never,
      { acquireLockWithRetry: vi.fn(), releaseLock: vi.fn() } as unknown as never,
      { buildGraph: vi.fn(), getExecutionLevels: vi.fn(), getDirectDependencies: vi.fn() } as never,
      { calculateDiff: vi.fn(), hasChanges: vi.fn(), filterByType: vi.fn() } as never,
      registry as unknown as never,
      {},
      'us-east-1'
    );
    const t: CompletedOperation = {
      logicalId: 'T',
      changeType: 'UPDATE',
      resourceType: TYPE,
      provisionedBy: 'sdk',
      physicalId: 't-new',
      previousState: rec('t-old'),
      oldResourceRetained: false,
      oldDeletedBeforeCreate: true,
    };
    // `handler`: L is a custom resource whose handler H the deploy updated, so L waits for H.
    // `deferred`: L reads secret S, whose revert generates a new value, so L waits for the replay.
    const other: CompletedOperation =
      pass === 'handler'
        ? {
            logicalId: 'H',
            changeType: 'UPDATE',
            resourceType: 'AWS::Lambda::Function',
            provisionedBy: 'sdk',
            physicalId: 'h-fn',
            previousState: { ...rec('h-fn'), resourceType: 'AWS::Lambda::Function' },
          }
        : {
            logicalId: 'S',
            changeType: 'UPDATE',
            resourceType: SECRET,
            provisionedBy: 'sdk',
            physicalId: SECRET_ARN,
            properties: { GenerateSecretString: { PasswordLength: 32 } },
            previousState: {
              physicalId: SECRET_ARN,
              resourceType: SECRET,
              properties: { GenerateSecretString: { PasswordLength: 16 } },
              attributes: {},
              dependencies: [],
              provisionedBy: 'sdk',
            },
          };
    const lType = pass === 'handler' ? 'Custom::Thing' : TYPE;
    const forward =
      pass === 'handler'
        ? { ServiceToken: 'h-fn', Size: 'big' }
        : { DisplayName: `{{resolve:secretsmanager:${SECRET_ARN}:SecretString}}` };
    const before =
      pass === 'handler' ? { ServiceToken: 'h-fn', Size: 'small' } : { DisplayName: 'l' };
    const lRecord = (properties: Record<string, unknown>): ResourceState => ({
      physicalId: 'l-1',
      resourceType: lType,
      properties,
      attributes: {},
      dependencies: [other.logicalId, 'T'],
      provisionedBy: 'sdk',
    });
    const l: FailedOperation = {
      logicalId: 'L',
      changeType: 'UPDATE',
      resourceType: lType,
      provisionedBy: 'sdk',
      physicalId: 'l-1',
      previousState: lRecord(before),
      attemptedProperties: forward,
    };
    const marked = Object.keys(forward)[pass === 'handler' ? 1 : 0]!;
    const stateResources: Record<string, ResourceState> = {
      T: rec('t-new'),
      [other.logicalId]: {
        ...other.previousState!,
        ...(pass === 'deferred' && { properties: other.properties! }),
      },
      // The failed update's own unsettled mark: what its unsettled-revert pass converges.
      L: { ...lRecord(forward), unsettledProperties: [marked] },
    };
    const hooks = {
      runMarks: (logicalId: string) => ({
        names: new Set(logicalId === 'L' ? [marked] : []),
        items: new Map(),
      }),
      stillRunning: () => undefined,
      recordMarks: vi.fn(),
      onReverted: vi.fn(),
    };
    const result = await performRollback(
      engine.rollbackDeps(),
      [t, other],
      stateResources,
      'S',
      {
        version: 19,
        stackName: 'S',
        region: 'us-east-1',
        resources: { T: rec('t-old'), L: lRecord(before) },
        outputs: {},
        lastModified: 1,
      },
      [l],
      [],
      hooks
    );
    return { result, sent };
  }

  // L's unreverted attempt may read T's new copy, so T's delete-first reversal keeps it and names L.
  for (const pass of ['handler', 'deferred'] as const) {
    it(`${pass}: keeps T's new copy for L's unreverted attempt and sends nothing for either`, async () => {
      const { result, sent } = await run(pass);
      expect(sent.filter((c) => c.endsWith(' T') || c.endsWith(' L'))).toEqual([]);
      expect(result.heldLogicalIds).toEqual(new Set(['L']));
      expect(result.remainingFailedOps.map((op) => op.logicalId)).toEqual(['L']);
      expect(warnings).toContainEqual(
        expect.stringContaining(
          'not reversing the replacement of T: L, whose failed update this rollback has not reverted, still uses its new resource (t-new)'
        )
      );
    });
  }
});

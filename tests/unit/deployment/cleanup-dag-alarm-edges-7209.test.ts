/**
 * go-to-k/cdkd#7209: a deploy replacing a composite alarm and the alarm its
 * rule names deletes the OLD composite before the OLD alarm in the cleanup
 * pass, by the per-resource delete edge (`computeImplicitDeleteEdges`) read
 * off the old records' properties, which each deferred entry carries. No
 * recorded dependency links the two here (the rule names the alarm by a
 * literal name), so only that edge orders them. CloudWatch refuses to delete
 * an alarm a composite alarm's rule still names.
 *
 * Both deferral routes of `deleteReplacedAfterCreate`: the cleanup-phase
 * deferral (go-to-k/cdkd#6374) through `executeDeployment`, and the retry of
 * an inline delete that failed (go-to-k/cdkd#4900). An alarm's delete goes
 * inline only when the new copy holds the old id and type, which a deploy
 * of a renamed alarm never produces, so that route calls the function
 * directly, as the deploy's replacement does.
 */

import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { executeDeployment } from '../../../src/deployment/deploy-engine/execute.js';
import {
  deleteReplacedAfterCreate,
  retryDeferredReplacedDeletes,
} from '../../../src/deployment/deploy-engine/replacement.js';
import type { CloudFormationTemplate, ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';

vi.mock('../../../src/utils/logger.js', async () => {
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
    resolve: vi.fn().mockImplementation((value: unknown) => Promise.resolve(value)),
    resolveParameters: vi.fn().mockReturnValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
  })),
}));

vi.mock('../../../src/deployment/resource-deadline.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/resource-deadline.js')>()),
  withResourceDeadline: vi.fn(async (operation: () => Promise<unknown>) => operation()),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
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

const ALARM = 'AWS::CloudWatch::Alarm';
const COMPOSITE = 'AWS::CloudWatch::CompositeAlarm';

describe('the cleanup pass orders replaced alarms by their old records (go-to-k/cdkd#7209)', () => {
  let provider: ResourceProvider;
  let deleted: string[];
  /** Old ids whose FIRST delete AWS refuses (the inline attempt). */
  let refuseOnce: Set<string>;

  beforeEach(() => {
    deleted = [];
    refuseOnce = new Set();
    provider = {
      create: vi.fn(async (logicalId: string) => ({
        physicalId: logicalId === 'Child' ? 'child-v2' : 'parent-v2',
        attributes: {},
      })),
      update: vi.fn(),
      delete: vi.fn(async (_logicalId: string, physicalId: string) => {
        if (refuseOnce.delete(physicalId)) {
          const error = new Error('ResourceInUse: the alarm is referenced');
          error.name = 'ResourceInUse';
          throw error;
        }
        deleted.push(physicalId);
      }),
      getAttribute: vi.fn(),
      disableOuterRetry: true,
    } as unknown as ResourceProvider;
  });

  function makeEngine(): InstanceType<typeof DeployEngine> {
    const registry = {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' as const }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
      ccRouteUnavailableReason: vi.fn().mockReturnValue(undefined),
    };
    return new DeployEngine(
      {
        getState: vi.fn(),
        saveState: vi.fn().mockResolvedValue('etag'),
        loadRollbackJournal: vi.fn().mockResolvedValue(null),
        saveRollbackJournal: vi.fn().mockResolvedValue(undefined),
        deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
        purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
        rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
        warmConnections: vi.fn().mockResolvedValue(undefined),
      } as unknown as never,
      {} as unknown as never,
      { getDirectDependencies: () => [] } as unknown as never,
      {} as unknown as never,
      registry as unknown as never,
      { concurrency: 4, noRollback: true } as never,
      'us-east-1'
    );
  }

  async function deploy(): Promise<void> {
    const childNew = { AlarmName: 'child-v2', Threshold: 1 };
    const parentNew = { AlarmName: 'parent-v2', AlarmRule: 'ALARM("child-v2")' };
    const childOld = { AlarmName: 'child-v1', Threshold: 1 };
    const parentOld = { AlarmName: 'parent-v1', AlarmRule: 'ALARM("child-v1")' };
    const template = {
      Resources: {
        Child: { Type: ALARM, Properties: childNew },
        Parent: { Type: COMPOSITE, Properties: parentNew },
      },
    } as unknown as CloudFormationTemplate;
    const record = (physicalId: string, resourceType: string, properties: Record<string, unknown>) =>
      ({
        physicalId,
        resourceType,
        properties,
        attributes: {},
        dependencies: [],
        provisionedBy: 'sdk',
      }) as ResourceState;
    const currentState = {
      version: 12,
      stackName: 'MyStack',
      region: 'us-east-1',
      resources: {
        Child: record('child-v1', ALARM, childOld),
        Parent: record('parent-v1', COMPOSITE, parentOld),
      },
      outputs: {},
      lastModified: 0,
    } as unknown as StackState;
    const change = (
      logicalId: string,
      resourceType: string,
      currentProperties: Record<string, unknown>,
      desiredProperties: Record<string, unknown>
    ): [string, ResourceChange] => [
      logicalId,
      {
        logicalId,
        changeType: 'UPDATE',
        resourceType,
        currentProperties,
        desiredProperties,
        propertyChanges: [
          {
            path: 'AlarmName',
            oldValue: currentProperties['AlarmName'],
            newValue: desiredProperties['AlarmName'],
            requiresReplacement: true,
          },
        ],
      } as unknown as ResourceChange,
    ];
    const changes = new Map<string, ResourceChange>([
      change('Child', ALARM, childOld, childNew),
      change('Parent', COMPOSITE, parentOld, parentNew),
    ]);
    await executeDeployment(
      makeEngine(),
      template,
      currentState,
      changes,
      {} as never,
      // The child replaces first, so unordered its old copy would go first too.
      [['Child'], ['Parent']],
      'MyStack',
      template,
      undefined,
      undefined,
      'etag-0'
    );
  }

  it('deferred to the cleanup phase: the old composite goes before the old alarm', async () => {
    await deploy();
    expect(deleted).toEqual(['parent-v1', 'child-v1']);
  });

  it.each([false, true])('keeps only retained ARNs (inline retry %s, #8260)', async (retry) => {
    const engine = makeEngine();
    const run = engine.replacementRun;
    run.deferredReplacedDeletes = new Map();
    run.supersededHost = {};
    const arn = 'arn:aws:iam::<ACCOUNT_ID>:role/reader';
    if (retry) {
      const inUse = () => Object.assign(new Error('still associated'), { ccErrorCode: 'ResourceConflict' });
      vi.mocked(provider.delete).mockRejectedValueOnce(inUse()).mockRejectedValueOnce(inUse());
    }
    const defer = (logicalId: string, record: ResourceState) =>
      deleteReplacedAfterCreate(
        run,
        engine.replacementDeps(),
        logicalId,
        record.resourceType,
        record,
        provider,
        record.properties,
        undefined,
        undefined,
        new Map(),
        'cc-api',
        undefined,
        false,
        retry
      );
    await defer('Role', {
      resourceType: 'AWS::IAM::Role', physicalId: 'reader', properties: {},
      attributes: { Arn: arn, RoleId: 'unrelated' },
    });
    await defer('Integration', {
      resourceType: 'AWS::CloudWatch::Integration',
      physicalId: 'app',
      properties: {},
      observedProperties: { RoleArn: arn },
    });
    expect([...run.deferredReplacedDeletes.keys()]).toEqual(['Role', 'Integration']);
    expect(run.deferredReplacedDeletes.get('Role')).not.toHaveProperty('attributes');
    const deferredApp = run.deferredReplacedDeletes.get('Integration');
    expect(deferredApp?.retainedRefs).toEqual(new Set([arn]));
    expect(deferredApp).not.toHaveProperty('observedProperties');
    await retryDeferredReplacedDeletes(run, engine.replacementDeps(), 'MyStack', {
      updated: 2,
      updatePartial: 0,
    });
    expect(deleted).toEqual(['app', 'reader']);
  });

  it('a failed inline delete retried in the cleanup phase: the old composite goes first', async () => {
    const engine = makeEngine();
    const run = engine.replacementRun;
    run.deferredReplacedDeletes = new Map();
    run.supersededHost = {};
    refuseOnce = new Set(['child', 'parent']);
    const old = (physicalId: string, resourceType: string, properties: Record<string, unknown>) =>
      ({ physicalId, resourceType, properties, attributes: {} }) as unknown as ResourceState;
    const inline = (logicalId: string, record: ResourceState) =>
      deleteReplacedAfterCreate(
        run,
        engine.replacementDeps(),
        logicalId,
        record.resourceType,
        record,
        provider,
        record.properties,
        undefined,
        undefined,
        new Map(),
        'sdk',
        undefined,
        false,
        true
      );
    await inline('Child', old('child', ALARM, { AlarmName: 'child' }));
    await inline('Parent', old('parent', COMPOSITE, { AlarmRule: 'ALARM("child")' }));
    expect(deleted).toEqual([]);
    expect([...run.deferredReplacedDeletes.keys()]).toEqual(['Child', 'Parent']);
    await retryDeferredReplacedDeletes(run, engine.replacementDeps(), 'MyStack', {
      updated: 2,
      updatePartial: 0,
    });
    expect(deleted).toEqual(['parent', 'child']);
  });
});

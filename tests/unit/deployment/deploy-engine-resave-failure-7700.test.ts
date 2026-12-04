/**
 * go-to-k/cdkd#7700: when every resource was provisioned but the last state
 * save failed, the run saves the live records once more before the force-quit
 * flush is unregistered. When that save fails too, it journals its ops, runs
 * the output-failure path's cleanups and throws a `StateError` whose remedy
 * depends on whether the journal write landed. Driven through
 * `DeployEngine.deploy` with every state save failing.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { startForceQuitFlushes } from '../../../src/deployment/force-quit-journal.js';
import { NestedCleanupQueue } from '../../../src/deployment/nested-cleanup-scope.js';
import { StateError } from '../../../src/utils/error-handler.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

vi.mock('../../../src/utils/logger.js', () => {
  const l = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => l,
  };
  return { getLogger: () => l };
});

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn().mockReturnValue(0),
    resetPhysicalIdFallbackCount: vi.fn(),
    resolve: vi.fn().mockImplementation((props: unknown) => Promise.resolve(props)),
    resolveParameters: vi.fn().mockReturnValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
  })),
}));

vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: { isSupportedResourceType: vi.fn(() => true) },
}));

const spies = vi.hoisted(() => ({ warnDeletes: [] as unknown[][], prune: 0 }));
vi.mock('../../../src/deployment/deploy-engine/replacement.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/deployment/deploy-engine/replacement.js')>();
  return {
    ...actual,
    warnUnretriedReplacedDeletes: (...args: Parameters<typeof actual.warnUnretriedReplacedDeletes>) => {
      spies.warnDeletes.push(args);
      return actual.warnUnretriedReplacedDeletes(...args);
    },
  };
});
vi.mock('../../../src/deployment/deploy-engine/observed-capture.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/deployment/deploy-engine/observed-capture.js')>();
  return {
    ...actual,
    pruneStoppedSiblingMembersBestEffort: (
      ...args: Parameters<typeof actual.pruneStoppedSiblingMembersBestEffort>
    ) => {
      spies.prune++;
      return actual.pruneStoppedSiblingMembersBestEffort(...args);
    },
  };
});

const TYPE = 'AWS::AppSync::Resolver';
const STACK = 'resave-failure-7700-test';
const ID = 'Res';

function buildEngine(journalFails: boolean): {
  engine: DeployEngine;
  appendRollbackJournalSegment: ReturnType<typeof vi.fn>;
} {
  const provider = {
    create: vi.fn(async () => ({ physicalId: 'phys-res', attributes: {} })),
    update: vi.fn(),
    delete: vi.fn(async () => undefined),
  };
  const currentState: StackState = {
    version: 8,
    stackName: STACK,
    region: 'us-east-1',
    resources: {},
    outputs: {},
    lastModified: Date.now(),
  };
  const appendRollbackJournalSegment = vi.fn(async () => {
    if (journalFails) throw new Error('journal write failed');
  });
  const change = {
    logicalId: ID,
    changeType: 'CREATE',
    resourceType: TYPE,
    desiredProperties: {},
    propertyChanges: [],
  } as unknown as ResourceChange;
  const engine = new DeployEngine(
    {
      getState: vi.fn().mockResolvedValue({ state: currentState, etag: 'e0' }),
      // Every save fails, the re-save's own-write retry included.
      saveState: vi.fn().mockRejectedValue(new Error('S3 is unavailable')),
      readOwnStateWrite: vi.fn().mockResolvedValue({ kind: 'foreign' }),
      stackRef: vi.fn((name: string, region: string) => `${name} (${region})`),
      stackInstanceIdForFirstWrite: vi.fn().mockResolvedValue('00000000-0000-4000-8000-000000000000'),
      listStacks: vi.fn().mockResolvedValue([]),
      appendRollbackJournalSegment,
      deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
      loadRollbackJournal: vi.fn().mockResolvedValue(null),
      purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
      rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
      warmConnections: vi.fn().mockResolvedValue(undefined),
      popRollbackJournalSegment: vi.fn().mockResolvedValue(0),
    } as never,
    {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    } as never,
    {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi.fn().mockReturnValue([[ID]]),
      getDirectDependencies: vi.fn().mockReturnValue([]),
    } as never,
    {
      calculateDiff: vi.fn().mockResolvedValue(new Map([[ID, change]])),
      hasChanges: vi.fn().mockReturnValue(true),
      filterByType: vi
        .fn()
        .mockImplementation((all: Map<string, ResourceChange>, type: string) =>
          [...all.values()].filter((c) => c.changeType === type)
        ),
    } as never,
    {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      getCloudControlProvider: vi.fn().mockReturnValue(provider),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    } as never,
    { concurrency: 2, noRollback: false },
    'us-east-1'
  );
  return { engine, appendRollbackJournalSegment };
}

const template: CloudFormationTemplate = { Resources: { [ID]: { Type: TYPE, Properties: {} } } };

describe('the re-save failing too (go-to-k/cdkd#7700)', () => {
  let abandon: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    void startForceQuitFlushes().done;
    spies.warnDeletes = [];
    spies.prune = 0;
    abandon = vi.spyOn(NestedCleanupQueue.prototype, 'abandon');
  });

  it('journals every op, runs the output-failure cleanups and names cdkd rollback', async () => {
    const { engine, appendRollbackJournalSegment } = buildEngine(false);
    const error = await engine.deploy(STACK, template).then(
      () => undefined,
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(StateError);
    const message = (error as Error).message;
    expect(message).toContain('State could not be saved after every resource was provisioned');
    expect(message).toContain('recorded in the rollback journal');
    expect(message).toContain('cdkd rollback');
    expect(message).not.toContain('recorded nowhere');
    // The retry's own reason, not the first save's.
    expect(message).toContain('Did not overwrite the state');

    expect(appendRollbackJournalSegment).toHaveBeenCalledOnce();
    const segment = appendRollbackJournalSegment.mock.calls[0]![2] as {
      reason: string;
      operations: Array<Record<string, unknown>>;
    };
    expect(segment.reason).toBe('no-rollback-failure');
    expect(segment.operations).toEqual([
      expect.objectContaining({ logicalId: ID, changeType: 'CREATE', physicalId: 'phys-res' }),
    ]);

    expect(spies.warnDeletes.map((args) => args[2])).toEqual(['failed']);
    expect(spies.prune).toBe(1);
    expect(abandon).toHaveBeenCalledWith('failed');
  });

  it('says the resources are recorded nowhere when the journal write fails too', async () => {
    const { engine, appendRollbackJournalSegment } = buildEngine(true);
    const error = await engine.deploy(STACK, template).then(
      () => undefined,
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(StateError);
    const message = (error as Error).message;
    expect(message).toContain('Writing the rollback journal failed too');
    expect(message).toContain('recorded nowhere');
    expect(message).not.toContain('recorded in the rollback journal');
    expect(appendRollbackJournalSegment).toHaveBeenCalledOnce();
  });
});

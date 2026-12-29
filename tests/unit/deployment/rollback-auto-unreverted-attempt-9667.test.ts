/**
 * go-to-k/cdkd#9667 through the automatic rollback (`performRollback`): T, created by the deploy,
 * is read by a failed in-place update X whose write AWS took. T is deleted once X's revert lands,
 * and kept, naming X, when that revert fails.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { performRollback } from '../../../src/deployment/deploy-engine/rollback/perform.js';
import { RevertWriteMarks } from '../../../src/deployment/rollback-executor/revert-write-marks.js';
import type { LeftLiveRead } from '../../../src/types/rollback-journal.js';
import type {
  CompletedOperation,
  FailedOperation,
} from '../../../src/deployment/rollback-executor.js';
import { markNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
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

const TYPE = 'AWS::SSM::Parameter';

const x = (value: string, dependencies: string[]): ResourceState => ({
  physicalId: 'x-1',
  resourceType: TYPE,
  properties: { Type: 'String', Value: value },
  attributes: {},
  dependencies,
  provisionedBy: 'sdk',
});

async function run(revertFails: boolean) {
  const sent: string[] = [];
  const provider = {
    create: vi.fn(async (logicalId: string) => ({ physicalId: `${logicalId.toLowerCase()}-1`, attributes: {} })),
    delete: vi.fn(async (logicalId: string, physicalId: string) => {
      sent.push(`delete ${logicalId} ${physicalId}`);
    }),
    update: vi.fn(async (logicalId: string, physicalId: string) => {
      sent.push(`update ${logicalId} ${physicalId}`);
      if (revertFails) {
        throw markNonRetryable(new ProvisioningError('InvalidParameter: refused', TYPE, logicalId));
      }
      return { physicalId, wasReplaced: false };
    }),
    readCurrentState: vi.fn(async () => ({ Type: 'String', Value: 'b' })),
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
    changeType: 'CREATE',
    resourceType: TYPE,
    provisionedBy: 'sdk',
    physicalId: 't-1',
    properties: { Type: 'String', Value: 't' },
  };
  const failed: FailedOperation = {
    logicalId: 'X',
    changeType: 'UPDATE',
    resourceType: TYPE,
    provisionedBy: 'sdk',
    physicalId: 'x-1',
    previousState: x('a', []),
    attemptedProperties: { Type: 'String', Value: 'b' },
    acceptedWrite: true,
    reads: ['T'],
  };
  const stateResources: Record<string, ResourceState> = {
    T: { physicalId: 't-1', resourceType: TYPE, properties: t.properties!, attributes: {}, dependencies: [], provisionedBy: 'sdk' },
    // A failed in-place update leaves the record at the configuration before it.
    X: x('a', []),
  };
  const result = await performRollback(
    engine.rollbackDeps(),
    [t],
    stateResources,
    'S',
    { version: 19, stackName: 'S', region: 'us-east-1', resources: { X: x('a', []) }, outputs: {}, lastModified: 1 },
    [failed],
    [],
    {
      runMarks: () => ({ names: new Set(), items: new Map() }),
      stillRunning: () => undefined,
      recordMarks: vi.fn(),
      acceptedWrite: (logicalId: string) => logicalId === 'X',
      onReverted: vi.fn(),
    }
  );
  return { result, sent };
}

describe('the automatic rollback holds what an unreverted failed update reads (#9667)', () => {
  beforeEach(() => {
    warnings.length = 0;
  });

  it('deletes T once the revert of X lands', async () => {
    const { sent } = await run(false);
    expect(sent).toEqual(['update X x-1', 'delete T t-1']);
    expect(warnings.filter((w) => w.includes('may still use it'))).toEqual([]);
  });

  it('keeps T, naming X, when the revert of X fails', async () => {
    const { sent } = await run(true);
    expect(sent).toContain('update X x-1');
    expect(sent.filter((c) => c.startsWith('delete T'))).toEqual([]);
    expect(warnings).toContainEqual(
      expect.stringContaining('X, whose failed update this rollback has not reverted')
    );
  });
});

/** X's revert is sent but AWS still reads back what the attempt sent, so X stays unproven. */
async function savedReads(replacedT: boolean, olderSegment = false): Promise<LeftLiveRead[]> {
  const provider = {
    create: vi.fn(async () => ({ physicalId: 't-re', attributes: {} })),
    delete: vi.fn(async () => undefined),
    update: vi.fn(async (_l: string, physicalId: string) => ({ physicalId, wasReplaced: false })),
    readCurrentState: vi.fn(async () => ({ Type: 'String', Value: 'b' })),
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
  // `olderSegment`: the spelled copy is a failed CREATE of T only an earlier pending segment names.
  if (olderSegment) {
    engine.replacementRun.ccCreateSegments = [
      {
        timestamp: 1,
        reason: 'no-rollback-failure',
        initialDeploy: false,
        operations: [],
        failedOperations: [
          { logicalId: 'T', changeType: 'CREATE', resourceType: TYPE, provisionedBy: 'sdk', physicalId: 't-older' },
        ],
      },
    ] as never;
  }
  const param = (physicalId: string): ResourceState => ({
    physicalId,
    resourceType: TYPE,
    properties: { Type: 'String', Value: 'v' },
    attributes: {},
    dependencies: [],
    provisionedBy: 'sdk',
  });
  // `replacedT`: the attempt spells T's old copy, which only the journal names, and reads nothing.
  const t: CompletedOperation = replacedT
    ? {
        logicalId: 'T',
        changeType: 'UPDATE',
        resourceType: TYPE,
        previousResourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 't-new',
        properties: { Type: 'String', Value: 'v' },
        previousState: param('t-old'),
        wasReplaced: true,
        oldResourceRetained: false,
        oldDeletedBeforeCreate: false,
      }
    : {
        logicalId: 'T',
        changeType: 'CREATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 't-1',
        properties: { Type: 'String', Value: 'v' },
      };
  const failed: FailedOperation = {
    logicalId: 'X',
    changeType: 'UPDATE',
    resourceType: TYPE,
    provisionedBy: 'sdk',
    physicalId: 'x-1',
    previousState: x('a', []),
    attemptedProperties: { Type: 'String', Value: olderSegment ? 't-older' : replacedT ? 't-old' : 'b' },
    acceptedWrite: true,
    reads: replacedT || olderSegment ? [] : ['T'],
  };
  const stateResources: Record<string, ResourceState> = {
    T: param(t.physicalId!),
    X: { ...x('a', []), unsettledProperties: ['Value'] },
  };
  const saved: LeftLiveRead[] = [];
  await performRollback(
    engine.rollbackDeps(),
    [t],
    stateResources,
    'S',
    { version: 19, stackName: 'S', region: 'us-east-1', resources: { X: x('a', []) }, outputs: {}, lastModified: 1 },
    [failed],
    [],
    {
      runMarks: () => ({ names: new Set(['Value']), items: new Map() }),
      stillRunning: () => undefined,
      recordMarks: vi.fn(),
      acceptedWrite: (logicalId: string) => logicalId === 'X',
      onReverted: vi.fn(),
    },
    true,
    {
      host: {},
      stackName: 'S',
      reverts: new RevertWriteMarks([t], stateResources),
      save: async () => true,
      saveRecreatedCopies: async (progress) => void saved.push(...(progress.leftLiveReads?.() ?? [])),
    }
  );
  expect(provider.update).toHaveBeenCalled();
  return saved;
}

describe('the automatic rollback saves the reads of a failed update it leaves unproven (#9667)', () => {
  const readOfT = expect.objectContaining({
    logicalId: 'T',
    leftBy: [expect.objectContaining({ logicalId: 'X' })],
  });

  it('saves what the attempt reads once its op leaves the journal', async () => {
    expect(await savedReads(false)).toContainEqual(readOfT);
  });

  it('saves the resource whose copy, named only by the journal, the sent value spells', async () => {
    expect(await savedReads(true)).toContainEqual(readOfT);
  });

  it('saves the resource whose copy only an earlier pending segment names, when the sent value spells it', async () => {
    expect(await savedReads(false, true)).toContainEqual(readOfT);
  });
});

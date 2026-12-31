/**
 * go-to-k/cdkd#9767 through a failed deploy's automatic rollback: a replacement whose new copy
 * `UpdateReplacePolicy: Retain` keeps as the rollback re-adopts the old one leaves that copy live,
 * named by no record. The step's own journal write puts it on the older segment, so a stop before
 * the pop loses nothing; with no older segment the pop is handed it. Keeping nothing hands none.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);
vi.mock('../../../src/utils/logger.js', () => {
  const l = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), setLevel: vi.fn(), child: () => l };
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
vi.mock('../../../src/provisioning/cloud-control-provider.js', async (importOriginal) => ({
  CloudControlOperationFailedError: (
    await importOriginal<typeof import('../../../src/provisioning/cloud-control-provider.js')>()
  ).CloudControlOperationFailedError,
  CloudControlProvider: { isSupportedResourceType: vi.fn(() => true) },
}));

const TYPE = 'AWS::SNS::Topic';
const STACK = 'kept-copies';

async function deployFailing(policy: 'Retain' | undefined, olderSegment = true) {
  const provider = {
    create: vi.fn(async (logicalId: string) => {
      if (logicalId === 'B') throw new Error('create failed: B');
      return { physicalId: `phys-${logicalId}-new`, attributes: {} };
    }),
    update: vi.fn().mockResolvedValue({ physicalId: 'phys-x', wasReplaced: false }),
    delete: vi.fn().mockResolvedValue(undefined),
    resourceIdentity: vi.fn().mockResolvedValue('created-token'),
  };
  const old: ResourceState = {
    physicalId: 'phys-A-old',
    resourceType: TYPE,
    properties: { Mode: 'a' },
    attributes: {},
    dependencies: [],
  };
  const current: StackState = {
    version: 8,
    stackName: STACK,
    region: 'us-east-1',
    resources: { A: old },
    outputs: {},
    lastModified: 1,
  };
  const pop = vi.fn().mockResolvedValue(olderSegment ? 1 : 0);
  // The backend answers false when no older segment holds the copies it was handed.
  const evidence = vi.fn(async (_s: string, _r: string, e: { leftLiveCopies?: unknown[] }) =>
    olderSegment || (e.leftLiveCopies ?? []).length === 0
  );
  const backend = {
    getState: vi.fn().mockResolvedValue({ state: current, etag: 'e0' }),
    saveState: vi.fn().mockResolvedValue('etag-1'),
    readOwnStateWrite: vi.fn().mockResolvedValue({ kind: 'own', etag: 'etag-own' }),
    stackRef: vi.fn((stack: string, region: string) => `${stack} (${region})`),
    stackInstanceIdForFirstWrite: vi.fn().mockResolvedValue('00000000-0000-4000-8000-000000000000'),
    listStacks: vi.fn().mockResolvedValue([]),
    appendRollbackJournalSegment: vi.fn().mockResolvedValue(undefined),
    deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
    // An older segment is the journal the deploy started on.
    loadRollbackJournal: vi.fn().mockResolvedValue(
      olderSegment
        ? {
            journalVersion: 1,
            stackName: STACK,
            region: 'us-east-1',
            segments: [{ timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [] }],
          }
        : null
    ),
    purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
    rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
    warmConnections: vi.fn().mockResolvedValue(undefined),
    markRollbackJournalSuperseded: vi.fn().mockResolvedValue(undefined),
    popRollbackJournalSegment: pop,
    addRollbackJournalEvidence: evidence,
    reduceRollbackJournalToFailedOperations: vi.fn().mockResolvedValue(1),
    dropRollbackJournalFailedOperations: vi.fn().mockResolvedValue(1),
    rewriteRollbackJournalFailedOperations: vi.fn().mockResolvedValue(1),
  };
  const changeA = {
    logicalId: 'A',
    changeType: 'UPDATE',
    resourceType: TYPE,
    currentProperties: { Mode: 'a' },
    desiredProperties: { Mode: 'b' },
    propertyChanges: [{ path: 'Mode', oldValue: 'a', newValue: 'b', requiresReplacement: true }],
  } as unknown as ResourceChange;
  const changeB = {
    logicalId: 'B',
    changeType: 'CREATE',
    resourceType: TYPE,
    desiredProperties: {},
    propertyChanges: [],
  } as unknown as ResourceChange;
  const changes = new Map([
    ['A', changeA],
    ['B', changeB],
  ]);
  const deps: Record<string, string[]> = { A: [], B: ['A'] };
  const engine = new DeployEngine(
    backend as never,
    {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      listRetiringExports: vi.fn(async () => undefined),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    } as never,
    {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi.fn().mockReturnValue([['A'], ['B']]),
      getDirectDependencies: vi.fn((_dag: unknown, id: string) => deps[id] ?? []),
    } as never,
    {
      calculateDiff: vi.fn().mockResolvedValue(changes),
      hasChanges: vi.fn().mockReturnValue(true),
      filterByType: vi.fn((c: Map<string, ResourceChange>, type: string) =>
        [...c.values()].filter((x) => x.changeType === type)
      ),
    } as never,
    {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      getCloudControlProvider: vi.fn(),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    } as never,
    { concurrency: 4, noRollback: false, roleArn: 'arn:aws:iam::1:role/r', forceStatefulRecreation: true },
    'us-east-1'
  );
  const template: CloudFormationTemplate = {
    Resources: {
      A: { Type: TYPE, Properties: { Mode: 'b' }, ...(policy && { UpdateReplacePolicy: policy }) },
      B: { Type: TYPE, Properties: {}, DependsOn: ['A'] },
    },
  } as CloudFormationTemplate;
  const error = await engine.deploy(STACK, template).then(
    () => undefined,
    (e: unknown) => String((e as Error).message)
  );
  const savedCopies = evidence.mock.calls.flatMap((c) => c[2].leftLiveCopies ?? []);
  const copyWrites = evidence.mock.calls.filter((c) => (c[2].leftLiveCopies ?? []).length > 0).length;
  const writes = evidence.mock.calls.length;
  return { pop, provider, error, savedCopies, copyWrites, writes };
}

describe("the automatic rollback saves the copies a policy kept (#9767)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const copyA = expect.objectContaining({
    logicalId: 'A',
    physicalId: 'phys-A-new',
    resourceType: TYPE,
  });

  it('saves the new copy UpdateReplacePolicy: Retain kept at the step, before the pop', async () => {
    const { pop, provider, error, savedCopies } = await deployFailing('Retain');
    expect(error).toContain('Failed to create resource B');
    expect(provider.delete.mock.calls.map((c: unknown[]) => c[1])).not.toContain('phys-A-new');
    expect(savedCopies).toContainEqual(copyA);
    expect(pop).toHaveBeenCalledTimes(1);
    expect(pop.mock.calls[0]![6] ?? []).toEqual([]);
  });

  it('writes no copy at the steps of a rollback whose journal has no older segment', async () => {
    const { pop, copyWrites } = await deployFailing('Retain', false);
    // The deploy started on no journal: no step save writes the copy.
    expect(copyWrites).toBe(0);
    expect(pop).toHaveBeenCalledTimes(1);
    expect(pop.mock.calls[0]![6]).toEqual([copyA]);
  });

  it('pops with no copy where the rollback deletes the new one', async () => {
    const { pop, provider, error } = await deployFailing(undefined);
    expect(error).toContain('Failed to create resource B');
    expect(provider.delete.mock.calls.map((c: unknown[]) => c[1])).toContain('phys-A-new');
    expect(pop).toHaveBeenCalledTimes(1);
    expect(pop.mock.calls[0]!.length).toBeLessThan(7);
    expect((await deployFailing(undefined)).savedCopies).toEqual([]);
  });
});

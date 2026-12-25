/**
 * go-to-k/cdkd#8841: a deploy reads each kept rotated key in IAM once, beside its work: a key IAM
 * reports gone is dropped and saved, every other one is warned about even when the deploy then
 * fails, and a deploy with no kept key makes no read.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { setGoneRereadDelayMs } from '../../../src/deployment/held-copy-gone.js';
import { getLogger } from '../../../src/utils/logger.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource/read-state.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, StackState, SupersededResourceRecord } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import { NestedCleanupQueue } from '../../../src/deployment/nested-cleanup-scope.js';

// No real AWS client: the create-only DescribeType prefetch reads the
// process-global client factory (see _inert-cloudformation-client.ts).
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

const STACK = 'HeldStart';
const TYPE = 'AWS::Test::Thing8841';

describe('the kept-key read at the deploy start', () => {
  const saveState = vi.fn();
  const getState = vi.fn();
  const readKey = vi.fn();
  const calculateDiff = vi.fn();

  function makeEngine(options: object = {}) {
    const provider = { create: vi.fn(), update: vi.fn(), delete: vi.fn(), getAttribute: vi.fn(), readCurrentState: readKey, readHeldKey: (id: string, props: unknown) => readKey(id, 'Key', 'AWS::IAM::AccessKey', props) };
    return new DeployEngine(
      {
        getState,
        saveState,
        loadRollbackJournal: vi.fn().mockResolvedValue(null),
        purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
        rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
        warmConnections: vi.fn().mockResolvedValue(undefined),
        deleteRollbackJournal: vi.fn().mockResolvedValue(true),
        listStacks: vi.fn().mockResolvedValue([]),
      } as never,
      {
        acquireLockWithRetry: vi.fn().mockResolvedValue(true),
        listRetiringExports: vi.fn().mockResolvedValue(undefined),
        releaseLock: vi.fn().mockResolvedValue(undefined),
      } as never,
      {
        buildGraph: vi.fn().mockReturnValue({}),
        getExecutionLevels: vi.fn().mockReturnValue([]),
        getDirectDependencies: vi.fn().mockReturnValue([]),
      } as never,
      { calculateDiff, hasChanges: vi.fn().mockReturnValue(false), filterByType: vi.fn().mockReturnValue([]) } as never,
      {
        getProvider: vi.fn().mockReturnValue(provider),
        getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
        getRegisteredTypes: vi.fn().mockReturnValue([]),
        validateResourceTypes: vi.fn(),
        validateResourceProperties: vi.fn(),
        ccRouteUnavailableReason: vi.fn().mockReturnValue(undefined),
      } as never,
      options as never,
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

  const heldKey: SupersededResourceRecord = {
    logicalId: 'Key',
    supersededAt: 1,
    state: {
      physicalId: 'AKIAHELDEXAMPLE',
      resourceType: 'AWS::IAM::AccessKey',
      provisionedBy: 'sdk',
      properties: { UserName: 'u' },
      attributes: {},
      dependencies: [],
    },
    heldForCredentialReaders: { holders: [{ logicalId: 'Param' }] },
  };
  const template = { Resources: { Thing: { Type: TYPE, Properties: { Name: 'a' } } } } as unknown as CloudFormationTemplate;

  function load(rows: SupersededResourceRecord[], settled = false): void {
    const state: StackState = {
      version: STATE_SCHEMA_VERSION_CURRENT,
      region: 'us-east-1',
      stackName: STACK,
      resources: {
        Thing: { physicalId: 't', resourceType: TYPE, properties: { Name: 'a' }, attributes: {}, dependencies: [], ...(settled && { observedProperties: { Name: 'a' } }) },
      },
      outputs: {},
      ...(settled && { exportNames: [] }),
      lastModified: 0,
      ...(rows.length > 0 && { supersededResources: structuredClone(rows) }),
    };
    getState.mockReset().mockResolvedValue({ state, etag: 'etag-old' });
  }
  const keyReads = () => readKey.mock.calls.filter((c) => c[0] === 'AKIAHELDEXAMPLE').length;
  const keptWarnings = () =>
    vi.mocked(getLogger().warn).mock.calls.map((c) => String(c[0])).filter((l) => l.includes('AKIAHELDEXAMPLE'));

  beforeEach(() => {
    vi.clearAllMocks();
    setGoneRereadDelayMs(0);
    saveState.mockReset().mockResolvedValue('etag-new');
    readKey.mockReset().mockResolvedValue({ Name: 'a' });
    calculateDiff.mockReset().mockResolvedValue(
      new Map<string, ResourceChange>([
        ['Thing', { logicalId: 'Thing', changeType: 'NO_CHANGE', resourceType: TYPE, currentProperties: { Name: 'a' }, desiredProperties: { Name: 'a' } }],
      ])
    );
  });

  it('a deploy with no kept key reads nothing', async () => {
    load([]);
    await makeEngine().deploy(STACK, template);
    expect(keyReads()).toBe(0);
  });

  it('a key IAM reports gone is not warned about, and its record is dropped and saved', async () => {
    readKey.mockImplementation(async (id: string) => (id === 'AKIAHELDEXAMPLE' ? RESOURCE_NOT_FOUND : { Name: 'a' }));
    load([heldKey]);
    await makeEngine().deploy(STACK, template);
    expect(keptWarnings()).toEqual([]);
    expect(keyReads()).toBe(2);
    const saved = saveState.mock.calls.at(-1)?.[2] as StackState | undefined;
    expect(saved?.supersededResources ?? []).toEqual([]);
  });

  it('a live key is warned about once, read once, and kept', async () => {
    readKey.mockResolvedValue({ UserName: 'u' });
    load([heldKey]);
    await makeEngine().deploy(STACK, template);
    expect(keptWarnings()).toHaveLength(1);
    expect(keyReads()).toBe(1);
    const saved = saveState.mock.calls.at(-1)?.[2] as StackState | undefined;
    expect(saved?.supersededResources?.map((r) => r.state.physicalId) ?? ['AKIAHELDEXAMPLE']).toEqual(['AKIAHELDEXAMPLE']);
  });

  it("a no-change deploy saves a kept key's owner its start read bound, and saves nothing otherwise", async () => {
    const marked: SupersededResourceRecord = { ...heldKey, heldForConsumers: true };
    // Answers after the plan, as a slow IAM read does.
    const keyRead = (key: object) =>
      readKey.mockImplementation((id: string) =>
        id === 'AKIAHELDEXAMPLE' ? new Promise((resolve) => setTimeout(() => resolve(key), 30)) : Promise.resolve({ Name: 'a' })
      );
    keyRead({ UserName: 'u' });
    load([marked], true);
    await makeEngine({ consumerCleanupQueue: new NestedCleanupQueue() }).deploy(STACK, template);
    expect(saveState).not.toHaveBeenCalled();
    keyRead({ UserName: 'u', ownerUserId: 'AIDAOWNER' });
    load([marked], true);
    await makeEngine({ consumerCleanupQueue: new NestedCleanupQueue() }).deploy(STACK, template);
    const saved = saveState.mock.calls.at(-1)?.[2] as StackState | undefined;
    expect(saved?.supersededResources?.[0]?.heldForCredentialReaders?.ownerUserId).toBe('AIDAOWNER');
  });

  it('the warning prints though the deploy then fails before the read answers', async () => {
    readKey.mockImplementation(
      (id: string) => new Promise((resolve) => setTimeout(() => resolve(id === 'AKIAHELDEXAMPLE' ? { UserName: 'u' } : { Name: 'a' }), 30))
    );
    calculateDiff.mockReset().mockRejectedValue(new Error('plan failed'));
    load([heldKey]);
    await expect(makeEngine().deploy(STACK, template)).rejects.toThrow('plan failed');
    expect(keptWarnings()).toHaveLength(1);
  });
});

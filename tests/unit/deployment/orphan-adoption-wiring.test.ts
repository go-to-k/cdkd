import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { adoptRollbackOrphans } from '../../../src/deployment/deploy-engine/rollback.js';
import { explicitNamePropertyFor } from '../../../src/provisioning/resource-name.js';
import { makeSiblingClaimReader } from '../../../src/deployment/orphan-adoption.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState, StackOrphanRecord } from '../../../src/types/state.js';
import { withStackAccessKeys } from '../../../src/deployment/stack-access-keys.js';

vi.mock('../../../src/utils/logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/utils/logger.js')>();
  const quiet = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: (): unknown => quiet,
  };
  return { ...actual, logger: quiet, getLogger: () => quiet };
});

function orphanRecord(logicalId = 'KeptRole', physicalId = 'MyStack-KeptRole'): StackOrphanRecord {
  const state: ResourceState = {
    physicalId,
    resourceType: 'AWS::IAM::Role',
    properties: { Path: '/svc/' },
    deletionPolicy: 'Retain',
  };
  return { logicalId, orphanedAt: 1, state };
}

function stackState(orphans: StackOrphanRecord[]): StackState {
  return {
    version: 9,
    stackName: 'MyStack',
    region: 'us-east-1',
    resources: {},
    outputs: {},
    orphans,
    lastModified: 1,
  } as StackState;
}

const declaringTemplate = {
  Resources: { KeptRole: { Type: 'AWS::IAM::Role', Properties: { Path: '/svc/' } } },
} as unknown as CloudFormationTemplate;

type Backend = {
  getState: ReturnType<typeof vi.fn>;
  saveState: ReturnType<typeof vi.fn>;
  listStacks: ReturnType<typeof vi.fn>;
};

let backend: Backend;
let importFn: ReturnType<typeof vi.fn>;

beforeEach(() => {
  backend = {
    getState: vi.fn(),
    saveState: vi.fn().mockResolvedValue('etag'),
    listStacks: vi.fn().mockResolvedValue([]),
  };
  importFn = vi.fn(async () => ({ physicalId: 'MyStack-KeptRole' }));
});

function makeEngine(): InstanceType<typeof DeployEngine> {
  const provider = { import: importFn };
  return new DeployEngine(
    backend as unknown as never,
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
      calculateDiff: vi.fn().mockResolvedValue(new Map()),
      hasChanges: vi.fn().mockReturnValue(false),
      filterByType: vi.fn().mockReturnValue([]),
    } as unknown as never,
    {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' as const }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    } as unknown as never,
    {},
    'us-east-1'
  );
}

function adopt(
  engine: InstanceType<typeof DeployEngine>,
  state: StackState,
  template = declaringTemplate
): Promise<unknown> {
  return adoptRollbackOrphans(engine.rollbackDeps(), state, template);
}

function readSiblings(
  _engine: InstanceType<typeof DeployEngine>,
  self = 'MyStack'
): Promise<ReadonlySet<string>> {
  return makeSiblingClaimReader({
    stateBackend: backend as unknown as never,
    selfStackName: self,
    selfRegion: 'us-east-1',
    logger: { debug: () => {} },
  })();
}

describe('adoptRollbackOrphans MUTATES the state the diff will read (#2934)', () => {
  it('splices the adopted record into `resources`', async () => {
    const state = stackState([orphanRecord()]);
    await adopt(makeEngine(), state);

    expect(state.resources['KeptRole']?.physicalId).toBe('MyStack-KeptRole');
    expect(state.resources['KeptRole']?.properties).toEqual({ Path: '/svc/' });
  });

  it('REPLACES the record set with the survivors, so an adopted record is consumed', async () => {
    const state = stackState([orphanRecord()]);
    await adopt(makeEngine(), state);

    expect(state.orphans).toEqual([]);
  });

  it('THROWS when the pre-pass refuses, naming the resource', async () => {
    backend.listStacks.mockResolvedValue([{ stackName: 'Other', region: 'us-east-1' }]);
    backend.getState.mockResolvedValue({
      state: { resources: { X: { physicalId: 'MyStack-KeptRole' } } },
    });
    const state = stackState([orphanRecord()]);

    await expect(adopt(makeEngine(), state)).rejects.toThrow(/KeptRole/);
    expect(state.resources['KeptRole']).toBeUndefined();
  });

  it('leaves a record-free state untouched — no AWS calls, no field invented', async () => {
    const state = { ...stackState([]), orphans: undefined } as StackState;
    await adopt(makeEngine(), state);

    expect('orphans' in state && state.orphans !== undefined).toBe(false);
    expect(importFn).not.toHaveBeenCalled();
    expect(backend.listStacks).not.toHaveBeenCalled();
  });

  it('passes the REAL name-property lookup, not an always-empty list', async () => {
    expect(explicitNamePropertyFor('AWS::IAM::Role')).toBe('RoleName');

    const named = {
      Resources: {
        KeptRole: { Type: 'AWS::IAM::Role', Properties: { RoleName: 'chosen-by-hand' } },
      },
    } as unknown as CloudFormationTemplate;
    const state = stackState([orphanRecord()]);
    await adopt(makeEngine(), state, named);

    expect(state.resources['KeptRole']).toBeUndefined();
    expect(state.orphans).toHaveLength(1);
  });
});

describe('readSiblingPhysicalIds (#2934)', () => {
  it('collects the ids other stacks record', async () => {
    backend.listStacks.mockResolvedValue([{ stackName: 'Other', region: 'us-east-1' }]);
    backend.getState.mockResolvedValue({
      state: { resources: { A: { physicalId: 'other-a' }, B: { physicalId: 'other-b' } } },
    });

    expect([...(await readSiblings(makeEngine()))].sort()).toEqual(['other-a', 'other-b']);
    expect(backend.getState).toHaveBeenCalledWith('Other', 'us-east-1', { readOnly: true });
  });

  it('skips THIS stack, so its own record cannot refuse its own adoption', async () => {
    backend.listStacks.mockResolvedValue([{ stackName: 'MyStack', region: 'us-east-1' }]);
    backend.getState.mockResolvedValue({ state: { resources: { A: { physicalId: 'mine' } } } });

    expect(await readSiblings(makeEngine())).toEqual(new Set());
    expect(backend.getState).not.toHaveBeenCalled();
  });

  it('skips a region-less ref for THIS stack, which the name+region skip cannot catch', async () => {
    backend.listStacks.mockResolvedValue([{ stackName: 'MyStack' }]);

    // The ref has no region on purpose: the self-skip needs a region match, so only the
    // region-less skip covers this.
    expect(await readSiblings(makeEngine())).toEqual(new Set());
    expect(backend.getState).not.toHaveBeenCalled();
  });

  it('skips a legacy region-less ref rather than calling getState with undefined', async () => {
    backend.listStacks.mockResolvedValue([{ stackName: 'Legacy' }]);

    expect(await readSiblings(makeEngine())).toEqual(new Set());
    expect(backend.getState).not.toHaveBeenCalled();
  });

  it('a failed listing yields an EMPTY set — fail-open, deliberately', async () => {
    backend.listStacks.mockRejectedValue(new Error('AccessDenied'));

    await expect(readSiblings(makeEngine())).resolves.toEqual(new Set());
  });

  it('does NOT skip a same-named stack in a DIFFERENT region', async () => {
    backend.listStacks.mockResolvedValue([{ stackName: 'MyStack', region: 'eu-west-1' }]);
    backend.getState.mockResolvedValue({
      state: { resources: { A: { physicalId: 'global-name' } } },
    });

    expect([...(await readSiblings(makeEngine()))]).toEqual(['global-name']);
  });

  it('one unreadable sibling does not lose the others, and does not fail the deploy', async () => {
    backend.listStacks.mockResolvedValue([
      { stackName: 'Broken', region: 'us-east-1' },
      { stackName: 'Fine', region: 'us-east-1' },
    ]);
    backend.getState
      .mockRejectedValueOnce(new Error('corrupt state.json'))
      .mockResolvedValueOnce({ state: { resources: { A: { physicalId: 'fine-a' } } } });

    expect([...(await readSiblings(makeEngine()))]).toEqual(['fine-a']);
  });

  /** `Bad` must stay first: the test checks that ids AFTER an unreadable row are still claimed. */
  it('keeps collecting a sibling`s ids past an unreadable ROW, rather than stopping at it', async () => {
    backend.listStacks.mockResolvedValue([{ stackName: 'Other', region: 'us-east-1' }]);
    backend.getState.mockResolvedValue({
      state: {
        resources: {
          Bad: null,
          Typeless: { physicalId: 'after-typeless' },
          Str: 'abc',
          Empty: { physicalId: '' },
          Num: { physicalId: 42 },
          Fine: { physicalId: 'after-bad' },
        },
      },
    });

    const claimed = await readSiblings(makeEngine());
    expect([...claimed].sort()).toEqual(['after-bad', 'after-typeless']);
    expect(claimed.has(42 as unknown as string)).toBe(false);
  });

  it('still walks a LIST-shaped sibling bag, so its ids stay claimed (fail-closed)', async () => {
    backend.listStacks.mockResolvedValue([{ stackName: 'Other', region: 'us-east-1' }]);
    backend.getState.mockResolvedValue({
      state: { resources: [{ physicalId: 'from-list' }, null, { physicalId: '' }] },
    });
    const debug = vi.fn();
    const claimed = await makeSiblingClaimReader({
      stateBackend: backend as unknown as never,
      selfStackName: 'MyStack',
      selfRegion: 'us-east-1',
      logger: { debug },
    })();
    expect([...claimed]).toEqual(['from-list']);
    const said = debug.mock.calls.map((c) => String(c[0])).join('\n');
    expect(said).toMatch(/2 resource record\(s\) with no readable physical id/);
    expect(said).not.toContain("no readable 'resources' map");
  });

  it('skips a NULL sibling bag with the bag diagnosis, and keeps collecting from the next sibling', async () => {
    backend.listStacks.mockResolvedValue([
      { stackName: 'NullBag', region: 'us-east-1' },
      { stackName: 'Fine', region: 'us-east-1' },
    ]);
    backend.getState
      .mockResolvedValueOnce({ state: { resources: null } })
      .mockResolvedValueOnce({ state: { resources: { A: { physicalId: 'fine-a' } } } });
    const debug = vi.fn();
    const claimed = await makeSiblingClaimReader({
      stateBackend: backend as unknown as never,
      selfStackName: 'MyStack',
      selfRegion: 'us-east-1',
      logger: { debug },
    })();
    expect([...claimed]).toEqual(['fine-a']);
    const said = debug.mock.calls.map((c) => String(c[0])).join('\n');
    expect(said).toContain('NullBag');
    expect(said).toContain("no readable 'resources' map");
    expect(said, 'the null bag fell into the catch instead of the bag diagnosis').not.toContain(
      'skipping unreadable state'
    );
  });

  it('skips a sibling whose resources BAG is unreadable, and claims no fabricated id from it', async () => {
    backend.listStacks.mockResolvedValue([
      { stackName: 'Broken', region: 'us-east-1' },
      { stackName: 'Fine', region: 'us-east-1' },
    ]);
    backend.getState
      .mockResolvedValueOnce({ state: { resources: 'abc' } })
      .mockResolvedValueOnce({ state: { resources: { A: { physicalId: 'fine-a' } } } });

    const claimed = await readSiblings(makeEngine());
    expect([...claimed]).toEqual(['fine-a']);
    expect(claimed.has(undefined as unknown as string)).toBe(false);
  });

  it('says at DEBUG which sibling record, and which rows, it could not read', async () => {
    backend.listStacks.mockResolvedValue([
      { stackName: 'BagBroken', region: 'us-east-1' },
      { stackName: 'RowBroken', region: 'us-east-1' },
    ]);
    backend.getState
      .mockResolvedValueOnce({ state: { resources: 'abc' } })
      .mockResolvedValueOnce({
        state: {
          resources: { Bad: null, Fine: { physicalId: 'fine' }, Typeless: {}, Num: { physicalId: 42 } },
        },
      });
    const debug = vi.fn();
    const claimed = await makeSiblingClaimReader({
      stateBackend: backend as unknown as never,
      selfStackName: 'MyStack',
      selfRegion: 'us-east-1',
      logger: { debug },
    })();
    expect([...claimed]).toEqual(['fine']);
    const said = debug.mock.calls.map((c) => String(c[0])).join('\n');
    expect(said).toContain('BagBroken');
    expect(said).toContain("no readable 'resources' map");
    expect(said).not.toMatch(/\b0\b.*\b1\b.*\b2\b/);
    expect(said).toContain('RowBroken');
    expect(said).toMatch(/3 resource record\(s\) with no readable physical id/);
    expect(said).toContain('Bad');
    expect(said).toContain('Typeless');
    expect(said).toContain('Num');
    expect(said).not.toContain('Fine');
  });

  it('caps the rows the debug line names at five, and counts the rest', async () => {
    const resources: Record<string, unknown> = {};
    for (let i = 0; i < 8; i++) resources[`Torn${i}`] = null;
    backend.listStacks.mockResolvedValue([{ stackName: 'Other', region: 'us-east-1' }]);
    backend.getState.mockResolvedValue({ state: { resources } });
    const debug = vi.fn();
    await makeSiblingClaimReader({
      stateBackend: backend as unknown as never,
      selfStackName: 'MyStack',
      selfRegion: 'us-east-1',
      logger: { debug },
    })();
    const said = debug.mock.calls.map((c) => String(c[0])).join('\n');
    expect(said).toContain('8 resource record(s)');
    for (let i = 0; i < 5; i++) expect(said).toContain(`Torn${i}`);
    expect(said).not.toContain('Torn5');
    expect(said).toContain('and 3 more');
  });
});

describe('a dropped orphan row naming a kept access key is recorded first', () => {
  const KEY = 'AWS::IAM::AccessKey';
  const keyOrphan = (physicalId: string): StackOrphanRecord => ({
    logicalId: 'Key',
    orphanedAt: 1,
    state: { physicalId, resourceType: KEY, properties: {} },
  });
  const managed = (state: StackState, physicalId: string): StackState => ({
    ...state,
    resources: { Key: { physicalId, resourceType: KEY, properties: {} } },
  });

  it.each([
    ['another key of the managed logical id is written before its row goes', 'AKIANEWEXAMPLE', ['AKIAOLDEXAMPLE']],
    ['the managed key itself is not', 'AKIAOLDEXAMPLE', []],
  ])('%s', async (_l, current, expected) => {
    const written: string[] = [];
    const state = managed(stackState([keyOrphan('AKIAOLDEXAMPLE')]), current);
    await withStackAccessKeys(
      false,
      () => adopt(makeEngine(), state),
      undefined,
      async (e) => void written.push(e.physicalId)
    );
    expect(written).toEqual(expected);
    expect(state.orphans).toEqual([]);
  });

  it('a failed write fails the deploy and keeps the row', async () => {
    const state = managed(stackState([keyOrphan('AKIAOLDEXAMPLE')]), 'AKIANEWEXAMPLE');
    await expect(
      withStackAccessKeys(
        false,
        () => adopt(makeEngine(), state),
        undefined,
        async () => {
          throw new Error('SlowDown');
        }
      )
    ).rejects.toThrow('SlowDown');
    expect(state.orphans?.map((o) => o.state.physicalId)).toEqual(['AKIAOLDEXAMPLE']);
  });
});

import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import type {
  ResourceState,
  StackState,
  SupersededResourceRecord,
} from '../../../src/types/state.js';
import { supersededInUseRetry } from '../../../src/deployment/superseded-resources.js';
import { isTerminalDeleteFailure } from '../../../src/provisioning/providers/deletion-protection-compensation/flip-record.js';
import {
  getStackRecords,
  type StackRecordsView,
  withStackRecords,
} from '../../../src/deployment/stack-records-scope.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { LockManager } from '../../../src/state/lock-manager.js';
import type { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';

// go-to-k/cdkd#5111: `cdkd destroy` deletes the superseded resources a
// replacement left to delete (`StackState.supersededResources`), AFTER the
// stack's own resources (one of which may still use it), and keeps the state
// while one of them fails, rather than dropping the only record of a live
// resource.

const warnSpy = vi.hoisted(() => vi.fn());
const debugSpy = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: debugSpy,
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    child: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  }),
}));

// Keep the import graph light: the runner only touches these for the
// cross-region path, which these tests never exercise.
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(),
  setAwsClients: vi.fn(),
  getAwsClients: vi.fn(),
}));

const snapshotSpy = vi.hoisted(() => vi.fn());
vi.mock('../../../src/provisioning/final-snapshot.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createPreDeleteFinalSnapshot: snapshotSpy,
}));

// Live renderer is TTY plumbing — replace with inert stubs.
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

import { runDestroyForStack } from '../../../src/cli/commands/destroy-runner.js';

const REGION = 'us-east-1';

function res(dependencies: string[] = [], extra: Partial<ResourceState> = {}): ResourceState {
  return {
    physicalId: 'phys-id',
    resourceType: 'AWS::S3::Bucket',
    properties: {},
    attributes: {},
    dependencies,
    ...extra,
  };
}

function makeState(
  resources: Record<string, ResourceState>,
  extra: Partial<StackState> = {}
): StackState {
  return {
    version: 8,
    stackName: 'TestStack',
    region: REGION,
    resources,
    outputs: {},
    lastModified: 1,
    ...extra,
  };
}

const OLD_TG = 'arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/Tg-gen1/aaa';

const entry: SupersededResourceRecord = {
  logicalId: 'Tg',
  supersededAt: 1,
  state: {
    physicalId: OLD_TG,
    resourceType: 'AWS::ElasticLoadBalancingV2::TargetGroup',
    properties: {},
    attributes: {},
  },
};

describe('runDestroyForStack deletes the superseded resources too (#5111)', () => {
  const mockSaveState = vi.fn();
  const mockDeleteState = vi.fn();
  const mockProviderDelete = vi.fn();

  // `current` is what the under-lock re-read (#5220) sees. Pass the same
  // StackState the case hands to `runDestroyForStack` so the re-read matches
  // it (nothing changed); omit it only for a case that takes the EMPTY
  // fast path, which has its own separate re-read untouched by #5220.
  function makeCtx(current?: StackState) {
    return {
      stateBackend: {
        saveState: mockSaveState,
        // go-to-k/cdkd#7710: no create-token ledger.
        loadCreateTokenLedger: vi.fn(async () => null),
        deleteState: mockDeleteState,
        getState: vi.fn(async () => (current ? { state: current, etag: 'e' } : null)),
        listStacks: vi.fn().mockResolvedValue([]),
      } as unknown as S3StateBackend,
      lockManager: {
        acquireLock: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn(),
      } as unknown as LockManager,
      providerRegistry: {
        getProviderFor: () => ({ provider: { delete: mockProviderDelete } }),
      } as unknown as ProviderRegistry,
      baseAwsClients: {} as AwsClients,
      baseRegion: REGION,
      stateBucket: 'test-bucket',
      exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) } as never,
      skipConfirmation: true,
    };
  }

  const retryDefaults = { ...supersededInUseRetry };
  beforeEach(() => {
    mockSaveState.mockReset().mockResolvedValue('"etag"');
    mockDeleteState.mockReset().mockResolvedValue(undefined);
    mockProviderDelete.mockReset();
    snapshotSpy.mockReset();
    warnSpy.mockReset();
    debugSpy.mockReset();
    supersededInUseRetry.delayMs = 0;
  });
  afterEach(() => {
    Object.assign(supersededInUseRetry, retryDefaults);
  });

  it("deletes it after the stack's own resources, then the state file", async () => {
    const order: string[] = [];
    mockProviderDelete.mockImplementation(async (_logicalId: string, physicalId: string) => {
      order.push(physicalId);
    });
    const state = makeState({ Listener: res([], { physicalId: 'listener-arn' }) }, {
      supersededResources: [entry],
    });

    const result = await runDestroyForStack('TestStack', state, makeCtx(state));

    expect(order).toEqual(['listener-arn', OLD_TG]);
    expect(result.errorCount).toBe(0);
    expect(result.deletedCount).toBe(2);
    expect(mockDeleteState).toHaveBeenCalledTimes(1);
  });

  it.each([[undefined], [true as const]])(
    'marks its records view as a destroy, inside a rollback: %s',
    async (replaying) => {
      let view: StackRecordsView | undefined;
      mockProviderDelete.mockImplementation(async (_logicalId: string, physicalId: string) => {
        if (physicalId === OLD_TG) view = getStackRecords();
      });
      const state = makeState({}, { supersededResources: [entry] });
      const outer = { ...(replaying && { replaying }), live: () => [], survivors: () => [] };
      await withStackRecords(outer, () => runDestroyForStack('TestStack', state, makeCtx(state)));
      expect(view?.destroying).toBe(true);
      expect(view?.replaying).toBe(replaying);
    }
  );

  it('deletes an entry held for credential readers too (go-to-k/cdkd#8841), reading none of them', async () => {
    const deleted: string[] = [];
    mockProviderDelete.mockImplementation(async (_logicalId: string, physicalId: string) => {
      deleted.push(physicalId);
    });
    const held = {
      ...entry,
      heldForCredentialReaders: {
        macs: {},
        holders: [{ logicalId: 'Param', attribute: 'SecretAccessKey' }],
      },
    };
    const state = makeState({}, { supersededResources: [held] });

    const result = await runDestroyForStack('TestStack', state, makeCtx(state));

    expect(deleted).toEqual([OLD_TG]);
    expect(result.errorCount).toBe(0);
    expect(mockDeleteState).toHaveBeenCalledTimes(1);
  });

  it('keeps the state, and the entry, when its delete fails', async () => {
    supersededInUseRetry.attempts = 2;
    mockProviderDelete.mockImplementation(async (_logicalId: string, physicalId: string) => {
      if (physicalId === OLD_TG) {
        const error = new Error('Target group is currently in use by a listener or a rule');
        error.name = 'ResourceInUseException';
        throw error;
      }
    });
    const state = makeState({ Listener: res([], { physicalId: 'listener-arn' }) }, {
      supersededResources: [entry],
    });

    const result = await runDestroyForStack('TestStack', state, makeCtx(state));

    expect(result.errorCount).toBe(1);
    expect(mockDeleteState).not.toHaveBeenCalled();
    // The in-use wait, then the failure.
    expect(mockProviderDelete.mock.calls.filter((c) => c[1] === OLD_TG)).toHaveLength(2);
    const last = mockSaveState.mock.calls.at(-1)![2] as StackState;
    expect(Object.keys(last.resources)).toEqual([]);
    expect(last.supersededResources).toEqual([entry]);
  });

  it('a record holding ONLY superseded resources is not deleted unacted on', async () => {
    mockProviderDelete.mockResolvedValue(undefined);
    const state = makeState({}, { supersededResources: [entry] });

    const result = await runDestroyForStack('TestStack', state, makeCtx(state));

    expect(mockProviderDelete).toHaveBeenCalledTimes(1);
    expect(mockProviderDelete.mock.calls[0]![1]).toBe(OLD_TG);
    expect(result.deletedCount).toBe(1);
    expect(mockDeleteState).toHaveBeenCalledTimes(1);
  });

  // A row cdkd cannot read may still name a live resource: it never makes the
  // record "empty", and the destroy that cannot act on it keeps the state.
  it.each([
    ['a malformed row', [{ logicalId: 'Tg' }]],
    ['a non-list field', 'garbage'],
  ])('a record holding only %s keeps its state, as a skip', async (_label, rows) => {
    const state = makeState({}, { supersededResources: rows as never });

    const result = await runDestroyForStack('TestStack', state, makeCtx(state));

    expect(mockDeleteState).not.toHaveBeenCalled();
    expect(mockProviderDelete).not.toHaveBeenCalled();
    expect(result.skippedCount).toBe(1);
    expect(warnSpy.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(
      /1 superseded resource entry in state could not be read/
    );
  });

  it('deletes a well-formed entry beside a malformed one, and keeps the malformed one recorded', async () => {
    mockProviderDelete.mockResolvedValue(undefined);
    const bad = { logicalId: 'Tg' };
    const state = makeState({}, { supersededResources: [entry, bad] as never });

    const result = await runDestroyForStack('TestStack', state, makeCtx(state));

    expect(mockProviderDelete.mock.calls.map((c) => c[1])).toEqual([OLD_TG]);
    expect(result.deletedCount).toBe(1);
    expect(mockDeleteState).not.toHaveBeenCalled();
    const last = mockSaveState.mock.calls.at(-1)![2] as StackState;
    expect(last.supersededResources).toEqual([bad]);
  });

  it('an empty record that gained only a malformed row under the lock is not deleted', async () => {
    const ctx = makeCtx();
    (ctx.stateBackend as unknown as { getState: ReturnType<typeof vi.fn> }).getState = vi.fn(
      async () => ({
        state: makeState({}, { supersededResources: [{ logicalId: 'Tg' }] as never }),
        etag: '"e"',
      })
    );

    await expect(runDestroyForStack('TestStack', makeState({}), ctx)).rejects.toThrow(
      /another cdkd process wrote to it/
    );
    expect(mockDeleteState).not.toHaveBeenCalled();
  });

  it('does not delete twice an entry a record holds again (a rollback took it back)', async () => {
    mockProviderDelete.mockResolvedValue(undefined);
    const state = makeState(
      { Tg: res([], { physicalId: OLD_TG, resourceType: entry.state.resourceType }) },
      { supersededResources: [entry] }
    );

    const result = await runDestroyForStack('TestStack', state, makeCtx(state));

    expect(mockProviderDelete.mock.calls.map((c) => [c[0], c[1]])).toEqual([['Tg', OLD_TG]]);
    expect(result.deletedCount).toBe(1);
    expect(mockDeleteState).toHaveBeenCalledTimes(1);
  });

  it('drops, with a warning, an entry the provider will not address', async () => {
    mockProviderDelete.mockImplementation(async (_l: string, physicalId: string) => {
      if (physicalId === OLD_TG) return { outcome: 'skipped', reason: 'malformed physicalId in state' };
      throw new Error('boom'); // a failing sibling keeps the state
    });
    const state = makeState(
      { Failing: res([], { physicalId: 'failing-id' }) },
      { supersededResources: [entry] }
    );

    const result = await runDestroyForStack('TestStack', state, makeCtx(state));

    expect(result.skippedCount).toBe(1);
    expect(mockDeleteState).not.toHaveBeenCalled();
    // Not kept: a re-run would refuse it forever.
    const last = mockSaveState.mock.calls.at(-1)![2] as StackState;
    expect(Object.keys(last.resources)).toEqual(['Failing']);
    expect(last.supersededResources).toBeUndefined();
    expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('no longer tracked'))).toBe(true);
  });

  it('deletes superseded rows dependents first: a replaced profile before its replaced role (go-to-k/cdkd#6770)', async () => {
    mockProviderDelete.mockResolvedValue(undefined);
    const role: SupersededResourceRecord = {
      logicalId: 'Role',
      supersededAt: 1,
      state: { ...res([], { physicalId: 'old-role', resourceType: 'AWS::IAM::Role' }) },
    };
    const profile: SupersededResourceRecord = {
      logicalId: 'Profile',
      supersededAt: 2,
      state: {
        ...res(['Role'], { physicalId: 'old-profile', resourceType: 'AWS::IAM::InstanceProfile' }),
      },
    };
    const state = makeState({}, { supersededResources: [role, profile] });

    await runDestroyForStack('TestStack', state, makeCtx(state));

    expect(mockProviderDelete.mock.calls.map((call) => call[1])).toEqual([
      'old-profile',
      'old-role',
    ]);
  });

  it('passes --remove-protection to the delete', async () => {
    mockProviderDelete.mockResolvedValue(undefined);
    const state = makeState({}, { supersededResources: [entry] });

    await runDestroyForStack('TestStack', state, { ...makeCtx(state), removeProtection: true });

    expect(mockProviderDelete.mock.calls[0]![4]).toHaveProperty('removeProtection', true);
  });

  it.each([
    ['a throttle', () => Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' })],
    ['an in-use refusal', () => Object.assign(new Error('in use'), { name: 'ResourceInUseException' })],
  ])(
    'under --remove-protection, a failed attempt reads FINAL to the flip compensation: %s (go-to-k/cdkd#8790)',
    async (_label, make) => {
      const saved = { ...supersededInUseRetry };
      supersededInUseRetry.attempts = 2;
      supersededInUseRetry.delayMs = 0;
      const seen: boolean[] = [];
      mockProviderDelete.mockImplementation(() => {
        const error = make();
        // What the provider's compensation asks before re-enabling.
        seen.push(isTerminalDeleteFailure(error));
        return Promise.reject(error);
      });
      const state = makeState({}, { supersededResources: [entry] });
      try {
        await runDestroyForStack('TestStack', state, { ...makeCtx(state), removeProtection: true });
      } finally {
        Object.assign(supersededInUseRetry, saved);
      }
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every((terminal) => terminal)).toBe(true);
    }
  );

  describe('an entry another TYPE of record names (go-to-k/cdkd#9676)', () => {
    const holder = (extra: Partial<ResourceState> = {}, dependencies: string[] = []) =>
      makeState(
        { Pol: res(dependencies, { physicalId: OLD_TG, resourceType: 'AWS::Test::Policy', ...extra }) },
        { supersededResources: [entry] }
      );
    const sameIdWarnings = () =>
      warnSpy.mock.calls.filter((c) =>
        String(c[0]).includes('record of this stack has the same physical id')
      ).length;

    it.each([[[]], [['Tg']]])('is deleted after that record, depending on %j', async (deps) => {
      mockProviderDelete.mockResolvedValue(undefined);
      const state = holder({}, deps);

      const result = await runDestroyForStack('TestStack', state, makeCtx(state));

      expect(mockProviderDelete.mock.calls.map((c) => [c[0], c[1]])).toEqual([
        ['Pol', OLD_TG],
        ['Tg', OLD_TG],
      ]);
      expect(sameIdWarnings()).toBe(0);
      expect(result.deletedCount).toBe(2);
      expect(mockDeleteState).toHaveBeenCalled();
    });

    it('is not deleted, with a warning, when that record is retained', async () => {
      const state = holder({ deletionPolicy: 'Retain' });

      await runDestroyForStack('TestStack', state, makeCtx(state));

      expect(mockProviderDelete).not.toHaveBeenCalled();
      expect(sameIdWarnings()).toBe(1);
    });

    // The entry's slot follows Reader, one level before the record that holds its id.
    it('waits for that record where its own turn comes first', async () => {
      mockProviderDelete.mockResolvedValue(undefined);
      const waiting = { ...entry, state: { ...entry.state, dependencies: ['Reader'] } };
      const state = makeState(
        {
          Base: res([], { physicalId: 'base', resourceType: 'AWS::Test::Base' }),
          Pol: res(['Base'], { physicalId: OLD_TG, resourceType: 'AWS::Test::Policy' }),
          Reader: res(['Pol'], { physicalId: 'reader', resourceType: 'AWS::Test::Reader' }),
        },
        { supersededResources: [waiting] }
      );

      await runDestroyForStack('TestStack', state, makeCtx(state));

      expect(mockProviderDelete.mock.calls.map((c) => c[0])).toEqual(['Reader', 'Pol', 'Base', 'Tg']);
      expect(sameIdWarnings()).toBe(0);
      expect(mockDeleteState).toHaveBeenCalled();
    });

    it.each([[['Handler']], [undefined]])('of a custom resource is deleted right after that record, before the handler, depending on %j', async (dependencies) => {
      mockProviderDelete.mockResolvedValue(undefined);
      const old = {
        ...entry,
        logicalId: 'A',
        state: { ...entry.state, resourceType: 'Custom::A', ...(dependencies && { dependencies }) },
      };
      const state = makeState(
        {
          Handler: res([], { physicalId: 'fn', resourceType: 'AWS::Lambda::Function' }),
          B: res(['Handler'], { physicalId: OLD_TG, resourceType: 'Custom::B' }),
        },
        { supersededResources: [old] }
      );

      await runDestroyForStack('TestStack', state, makeCtx(state));

      expect(mockProviderDelete.mock.calls.map((c) => c[0])).toEqual(['B', 'A', 'Handler']);
    });

    it('of a custom resource goes before what its handler needs, which its record does not name', async () => {
      mockProviderDelete.mockResolvedValue(undefined);
      const old = {
        ...entry,
        logicalId: 'A',
        state: { ...entry.state, resourceType: 'Custom::A', dependencies: ['Handler'] },
      };
      const state = makeState(
        {
          Handler: res([], { physicalId: 'fn', resourceType: 'AWS::Lambda::Function' }),
          Grant: res(['Handler'], { physicalId: 'grant', resourceType: 'AWS::Test::Grant' }),
          P: res(['Grant'], { physicalId: OLD_TG, resourceType: 'AWS::Test::Parameter' }),
        },
        { supersededResources: [old] }
      );

      await runDestroyForStack('TestStack', state, makeCtx(state));

      expect(mockProviderDelete.mock.calls.map((c) => c[0])).toEqual(['P', 'A', 'Grant', 'Handler']);
    });

    it('goes last when nothing it uses is recorded and it is no custom resource', async () => {
      mockProviderDelete.mockResolvedValue(undefined);
      const state = makeState(
        {
          Base: res([], { physicalId: 'base', resourceType: 'AWS::Test::Base' }),
          Pol: res(['Base'], { physicalId: OLD_TG, resourceType: 'AWS::Test::Policy' }),
        },
        { supersededResources: [entry] }
      );

      await runDestroyForStack('TestStack', state, makeCtx(state));

      expect(mockProviderDelete.mock.calls.map((c) => c[0])).toEqual(['Pol', 'Base', 'Tg']);
    });

    it('of a custom resource goes before its handler where another old copy depends on it', async () => {
      mockProviderDelete.mockResolvedValue(undefined);
      const copy = (logicalId: string, physicalId: string, resourceType: string, dependencies: string[]) => ({
        ...entry,
        logicalId,
        state: { ...entry.state, physicalId, resourceType, dependencies },
      });
      const state = makeState(
        {
          Handler: res([], { physicalId: 'fn', resourceType: 'AWS::Lambda::Function' }),
          Late: res(['X', 'Handler'], { physicalId: 'late', resourceType: 'AWS::Test::Late' }),
          B: res(['Late'], { physicalId: OLD_TG, resourceType: 'AWS::Test::Policy' }),
        },
        {
          supersededResources: [
            copy('A', OLD_TG, 'Custom::A', ['Handler']),
            copy('X', 'x-old', 'AWS::Test::X', ['A']),
          ],
        }
      );

      await runDestroyForStack('TestStack', state, makeCtx(state));

      expect(mockProviderDelete.mock.calls.map((c) => c[0])).toEqual(['B', 'Late', 'X', 'A', 'Handler']);
    });

    it.each([
      ['Custom::B', ['HandlerA']],
      ['AWS::Test::Policy', ['HandlerA']],
      ['Custom::B', ['HandlerA', 'B']],
    ])('goes before what it depends on, which nothing ties to the %s record: %j', async (type, dependencies) => {
      mockProviderDelete.mockResolvedValue(undefined);
      const old = {
        ...entry,
        logicalId: 'A',
        state: {
          ...entry.state,
          resourceType: type === 'Custom::B' ? 'Custom::A' : entry.state.resourceType,
          dependencies,
        },
      };
      const state = makeState(
        {
          Base: res([], { physicalId: 'base', resourceType: 'AWS::Test::Base' }),
          B: res(['Base'], { physicalId: OLD_TG, resourceType: type }),
          HandlerA: res(['Base'], { physicalId: 'fn-a', resourceType: 'AWS::Lambda::Function' }),
        },
        { supersededResources: [old] }
      );

      await runDestroyForStack('TestStack', state, makeCtx(state));

      expect(mockProviderDelete.mock.calls.map((c) => c[0])).toEqual(['B', 'A', 'HandlerA', 'Base']);
    });

    it.each([true, false])('stays recorded while a resource that needs its logical id could not be deleted, the policy still there: %s', async (policy) => {
      mockProviderDelete.mockImplementation(async (id: string) => {
        if (id === 'Reader') throw new Error('denied');
      });
      const state = makeState(
        {
          Tg: res([], { physicalId: 'tg-new' }),
          ...(policy && { Pol: res(['Tg'], { physicalId: OLD_TG, resourceType: 'AWS::Test::Policy' }) }),
          Reader: res(['Tg'], { physicalId: 'reader', resourceType: 'AWS::Test::Reader' }),
        },
        { supersededResources: [entry] }
      );

      await runDestroyForStack('TestStack', state, makeCtx(state));

      expect(mockProviderDelete.mock.calls.some((c) => c[1] === OLD_TG && c[0] === 'Tg')).toBe(false);
      const saved = mockSaveState.mock.calls.at(-1)![2] as StackState;
      expect(saved.supersededResources).toEqual([entry]);
    });

    it.each([['of that record', 'B', ['B', 'Other']], ['of the copy itself', 'A', ['A', 'B', 'Other']]])('keeps what it depends on when the delete %s fails', async (_what, failing, sent) => {
      mockProviderDelete.mockImplementation(async (id: string) => {
        if (id === failing) throw new Error('denied');
      });
      const old = {
        ...entry,
        logicalId: 'A',
        state: { ...entry.state, resourceType: 'Custom::A', dependencies: ['HandlerA', 'Gone'] },
      };
      const state = makeState(
        {
          Role: res([], { physicalId: 'role', resourceType: 'AWS::IAM::Role' }),
          Other: res([], { physicalId: 'other', resourceType: 'AWS::Test::Other' }),
          B: res([], { physicalId: OLD_TG, resourceType: 'AWS::Test::Policy' }),
          HandlerA: res(['Role'], { physicalId: 'fn-a', resourceType: 'AWS::Lambda::Function' }),
        },
        { supersededResources: [old] }
      );

      await runDestroyForStack('TestStack', state, makeCtx(state));

      expect([...new Set(mockProviderDelete.mock.calls.map((c) => c[0]))].sort()).toEqual(sent);
      const saved = mockSaveState.mock.calls.at(-1)![2] as StackState;
      expect(saved.supersededResources).toEqual([old]);
      expect(Object.keys(saved.resources).sort()).toEqual([...(failing === 'B' ? ['B'] : []), 'HandlerA', 'Role']);
      expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('deletes it once that record is gone'))).toBe(failing === 'B');
    });

    it('stays recorded when the delete of that record fails', async () => {
      mockProviderDelete.mockRejectedValue(new Error('denied'));
      const state = holder();

      await runDestroyForStack('TestStack', state, makeCtx(state));

      expect(mockProviderDelete.mock.calls.every((c) => c[0] === 'Pol')).toBe(true);
      expect(mockDeleteState).not.toHaveBeenCalled();
      const saved = mockSaveState.mock.calls.at(-1)![2] as StackState;
      expect(saved.supersededResources).toEqual([entry]);
    });
  });

  // go-to-k/cdkd#6463: a deferred create-first replacement of a
  // pre-delete-snapshot type records its owed snapshot; the destroy takes it
  // with the stack's clients before the delete.
  it('takes an owed pre-delete snapshot before the delete, with the stack clients', async () => {
    const order: string[] = [];
    snapshotSpy.mockImplementation(async (_t: string, physicalId: string) => {
      order.push(`snapshot ${physicalId}`);
      return 'snap-1';
    });
    mockProviderDelete.mockImplementation(async (_l: string, physicalId: string) => {
      order.push(`delete ${physicalId}`);
    });
    const volume: SupersededResourceRecord = {
      logicalId: 'Vol',
      supersededAt: 1,
      state: { physicalId: 'vol-old', resourceType: 'AWS::EC2::Volume', properties: {}, attributes: {} },
      updateReplacePolicy: 'Snapshot',
      finalSnapshotIdentifier: 'vol-old-final-20261117-000000',
    };
    const state = makeState({}, { supersededResources: [volume] });
    const ctx = makeCtx(state);

    const result = await runDestroyForStack('TestStack', state, ctx);

    expect(order).toEqual(['snapshot vol-old', 'delete vol-old']);
    expect(snapshotSpy.mock.calls[0]![3]).toBe(ctx.baseAwsClients);
    expect(mockProviderDelete.mock.calls[0]![4]).not.toHaveProperty('finalSnapshotIdentifier');
    expect(result.errorCount).toBe(0);
  });

  it("takes a cross-region stack's owed snapshot with the stack region's clients, not the base ones", async () => {
    const { ProviderRegistry } = await import('../../../src/provisioning/provider-registry.js');
    const { AwsClients } = await import('../../../src/utils/aws-clients.js');
    vi.mocked(ProviderRegistry).mockImplementationOnce(
      () =>
        ({
          getProviderFor: () => ({ provider: { delete: mockProviderDelete } }),
          setCustomResourceResponseBucket: vi.fn(),
          allowUnsupportedTypes: vi.fn(),
        }) as never
    );
    snapshotSpy.mockResolvedValue('snap-1');
    mockProviderDelete.mockResolvedValue(undefined);
    const volume: SupersededResourceRecord = {
      logicalId: 'Vol',
      supersededAt: 1,
      state: { physicalId: 'vol-old', resourceType: 'AWS::EC2::Volume', properties: {}, attributes: {} },
      updateReplacePolicy: 'Snapshot',
      finalSnapshotIdentifier: 'vol-old-final-20261117-000000',
    };
    const state = makeState({}, { region: 'us-west-2', supersededResources: [volume] });
    const ctx = makeCtx(state);

    await runDestroyForStack('TestStack', state, ctx);

    expect(snapshotSpy).toHaveBeenCalledTimes(1);
    const clients = snapshotSpy.mock.calls[0]![3];
    expect(clients).not.toBe(ctx.baseAwsClients);
    expect(clients).toBe(vi.mocked(AwsClients).mock.instances.at(-1));
    expect(vi.mocked(AwsClients).mock.calls.at(-1)![0]).toMatchObject({ region: 'us-west-2' });
  });

  it('keeps the entry owing no snapshot when its delete fails after the snapshot', async () => {
    snapshotSpy.mockResolvedValue('snap-1');
    mockProviderDelete.mockRejectedValue(new Error('IncorrectState: busy'));
    supersededInUseRetry.attempts = 1;
    const volume: SupersededResourceRecord = {
      logicalId: 'Vol',
      supersededAt: 1,
      state: { physicalId: 'vol-old', resourceType: 'AWS::EC2::Volume', properties: {}, attributes: {} },
      updateReplacePolicy: 'Snapshot',
      finalSnapshotIdentifier: 'vol-old-final-20261117-000000',
    };
    const state = makeState({}, { supersededResources: [volume] });

    const result = await runDestroyForStack('TestStack', state, makeCtx(state));

    expect(result.errorCount).toBe(1);
    const last = mockSaveState.mock.calls.at(-1)![2] as StackState;
    expect(last.supersededResources).toHaveLength(1);
    expect(last.supersededResources![0]!.state.physicalId).toBe('vol-old');
    expect(last.supersededResources![0]).not.toHaveProperty('finalSnapshotIdentifier');
  });

  it('keeps the entry, unsent, when the owed snapshot fails', async () => {
    snapshotSpy.mockRejectedValue(new Error('SnapshotQuotaExceeded'));
    const volume: SupersededResourceRecord = {
      logicalId: 'Vol',
      supersededAt: 1,
      state: { physicalId: 'vol-old', resourceType: 'AWS::EC2::Volume', properties: {}, attributes: {} },
      updateReplacePolicy: 'Snapshot',
      finalSnapshotIdentifier: 'vol-old-final-20261117-000000',
    };
    const state = makeState({}, { supersededResources: [volume] });

    const result = await runDestroyForStack('TestStack', state, makeCtx(state));

    expect(mockProviderDelete).not.toHaveBeenCalled();
    expect(result.errorCount).toBe(1);
    expect(mockDeleteState).not.toHaveBeenCalled();
  });
});

/**
 * go-to-k/cdkd#8841 (Codex M40): `cdkd rollback` holds every started rotation's new key before any
 * replay pass, so a newer segment or a failed-op pass reaching the key's user cannot strip it.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { StackState } from '../../../src/types/state.js';
import { readAtKeyRegion } from '../_state-read-double.js';

const logger = vi.hoisted(() => {
  const l: Record<string, unknown> = {};
  Object.assign(l, {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => l,
  });
  return l;
});
vi.mock('../../../src/utils/logger.js', () => ({ getLogger: () => logger }));
const bagFails = vi.hoisted(() => ({ on: false }));
vi.mock('../../../src/deployment/superseded-resources.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/deployment/superseded-resources.js')>();
  return {
    ...real,
    supersededAfterRollback: (...args: Parameters<typeof real.supersededAfterRollback>) => {
      if (bagFails.on) throw new Error('the bag could not be built');
      return real.supersededAfterRollback(...args);
    },
  };
});
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));

const provider = vi.hoisted(() => ({
  create: vi.fn(),
  update: vi.fn(),
  delete: vi.fn(),
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));
vi.mock('../../../src/cli/commands/deployment-events-run.js', () => ({
  startRunRecorder: () => ({ record: vi.fn(), finalize: vi.fn().mockResolvedValue(undefined) }),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({ destroy: vi.fn() })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_c: unknown, fn: () => unknown) => fn(),
  getAwsClients: vi.fn(() => ({})),
}));
vi.mock('../../../src/provisioning/nested-stack-context.js', () => ({
  withNestedStackContext: (_ctx: unknown, fn: () => unknown) => fn(),
}));
vi.mock('../../../src/provisioning/resource-name.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  withNameGeneration: (_binding: unknown, fn: () => unknown) => fn(),
  isNameGeneration: (value: unknown) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0,
  stackInstanceNameSuffix: () => '000000000000',
  withStackScope: (_name: string, fn: () => unknown) => fn(),
  withSkipPrefix: (_skip: boolean, fn: () => unknown) => fn(),
  getCurrentSkipPrefix: () => true,
  explicitNamePropertyFor: () => undefined,
}));

const setupMock = vi.fn();
vi.mock('../../../src/cli/commands/state.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/cli/commands/state.js')>(
    '../../../src/cli/commands/state.js'
  );
  return { ...actual, setupStateBackend: (...args: unknown[]) => setupMock(...args) };
});

import { rollbackCommand } from '../../../src/cli/commands/rollback.js';
import { accessKeyDeleteRefusal } from '../../../src/deployment/stack-access-keys.js';
import { parseRollbackJournal } from '../../../src/types/rollback-journal.js';

const REGION = 'us-east-1';
const STACK = 'S';
const KEY = 'AWS::IAM::AccessKey';
const USER = 'AWS::IAM::User';

const rotation = {
  logicalId: 'Key',
  changeType: 'UPDATE',
  resourceType: KEY,
  physicalId: 'AKIANEWEXAMPLE',
  wasReplaced: true,
  provisionedBy: 'sdk',
  readersPresent: true,
  readerStarted: true,
  startedReaders: ['Fn'],
  previousState: {
    physicalId: 'AKIAOLDEXAMPLE',
    resourceType: KEY,
    properties: { UserName: 'u' },
    provisionedBy: 'sdk',
  },
};
const keyCreate = {
  logicalId: 'Key',
  changeType: 'CREATE',
  resourceType: KEY,
  physicalId: 'AKIANEWEXAMPLE',
  properties: { UserName: 'u' },
  provisionedBy: 'sdk',
};
const userCreate = {
  logicalId: 'User',
  changeType: 'CREATE',
  resourceType: USER,
  physicalId: 'u',
  properties: { UserName: 'u' },
  provisionedBy: 'sdk',
};

function install(
  segments: Record<string, unknown>[],
  keyDeps = true,
  keyPolicy?: string
): { saveState: ReturnType<typeof vi.fn> } {
  const record: StackState = {
    version: 19,
    stackName: STACK,
    region: REGION,
    resources: {
      Key: {
        physicalId: 'AKIANEWEXAMPLE',
        resourceType: KEY,
        properties: { UserName: 'u' },
        provisionedBy: 'sdk',
        ...(keyDeps && { dependencies: ['User'] }),
        ...(keyPolicy !== undefined && { deletionPolicy: keyPolicy }),
      },
      User: { physicalId: 'u', resourceType: USER, properties: { UserName: 'u' }, provisionedBy: 'sdk' },
    } as StackState['resources'],
    outputs: {},
    lastModified: 1,
  };
  const backend = {
    listTopLevelPrefixes: vi.fn().mockResolvedValue([]),
    getRegistryMarker: vi.fn().mockResolvedValue(null),
    claimRegistryMarker: vi.fn().mockResolvedValue('claimed'),
    listStacks: vi.fn().mockResolvedValue([{ stackName: STACK, region: REGION }]),
    listRawKeys: vi.fn().mockResolvedValue([]),
    getState: vi.fn().mockResolvedValue(readAtKeyRegion(record, REGION)),
    loadRollbackJournal: vi.fn().mockResolvedValue({
      journalVersion: 1,
      stackName: STACK,
      region: REGION,
      segments: structuredClone(segments),
    }),
    saveState: vi.fn().mockResolvedValue('etag-2'),
    popRollbackJournalSegment: vi.fn().mockResolvedValue(0),
    setRollbackJournalFailedOperations: vi.fn().mockResolvedValue(undefined),
    deleteState: vi.fn().mockResolvedValue(undefined),
    deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
  };
  setupMock.mockResolvedValue({
    stateBackend: backend,
    lockManager: {
      acquireLockWithRetry: vi.fn().mockResolvedValue(undefined),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    },
    awsClients: {},
    region: REGION,
    bucket: 'b',
    prefix: 'cdkd',
    exportIndexStore: {},
    dispose: vi.fn(),
  });
  return backend;
}

describe('cdkd rollback holds a started rotation before its first destructive step (go-to-k/cdkd#8841)', () => {
  let strippableAtUserDelete: boolean[];

  beforeEach(() => {
    vi.clearAllMocks();
    strippableAtUserDelete = [];
    provider.update.mockResolvedValue({ physicalId: 'x', wasReplaced: false });
    provider.create.mockResolvedValue({ physicalId: 'x' });
    provider.delete.mockImplementation(async (_l: string, _id: string, type: string) => {
      if (type === USER) {
        strippableAtUserDelete.push(accessKeyDeleteRefusal('AKIANEWEXAMPLE', 'u') === undefined);
      }
      return undefined;
    });
  });

  it.each([
    ["a newer segment reaching the key's user first", [{ operations: [rotation] }, { operations: [userCreate] }]],
  ])('%s', async (_l, segments) => {
    install(segments as Record<string, unknown>[]);
    await rollbackCommand(STACK, { yes: true, stateBucket: 'b', region: REGION } as never).catch(
      () => undefined
    );
    expect(strippableAtUserDelete.length).toBeGreaterThan(0);
    expect(strippableAtUserDelete.every((strippable) => !strippable)).toBe(true);
  });

  it.each([
    ['user first', [{ operations: [userCreate, keyCreate] }]],
    ['key first', [{ operations: [keyCreate, userCreate] }]],
  ])('a created key naming its user by a literal name is deleted before the user: %s', async (_l, segments) => {
    install(segments as Record<string, unknown>[], false);
    await rollbackCommand(STACK, { yes: true, stateBucket: 'b', region: REGION } as never).catch(
      () => undefined
    );
    const deleted = provider.delete.mock.calls.map((c) => c[1]);
    expect(deleted).toEqual(['AKIANEWEXAMPLE', 'u']);
  });

  it.each([
    ['saved', true],
    ['not saved', false],
  ])('the journal step of a rollback that keeps a new key is dropped only when the hold is %s', async (_l, saves) => {
    const backend = install([{ operations: [rotation] }]) as unknown as Record<string, ReturnType<typeof vi.fn>>;
    if (!saves) {
      backend['saveState']!.mockRejectedValue(new Error('S3 unavailable'));
      backend['readOwnStateWrite'] = vi.fn().mockRejectedValue(new Error('S3 unavailable'));
    }
    const outcome = await rollbackCommand(STACK, { yes: true, stateBucket: 'b', region: REGION } as never).then(
      () => 'ok',
      () => 'failed'
    );
    const saved = backend['saveState']!.mock.calls.map((c) => c[2] as StackState);
    expect(saved.some((s) => s.supersededResources?.some((r) => r.heldForCredentialReaders !== undefined))).toBe(true);
    expect(backend['popRollbackJournalSegment']!.mock.calls.length > 0).toBe(saves);
    if (!saves) expect(outcome).toBe('failed');
  });

  it("a Retain orphan replacing an earlier kept key's orphan records that key in retained.json before the save drops it", async () => {
    const backend = install([{ operations: [keyCreate] }], false, 'Retain') as unknown as Record<string, ReturnType<typeof vi.fn>>;
    const record = structuredClone(await (backend['getState'] as unknown as () => Promise<unknown>)()) as {
      state: StackState;
    };
    record.state.orphans = [
      { logicalId: 'Key', orphanedAt: 1, state: { physicalId: 'AKIAEARLIEREXAMPLE', resourceType: KEY, properties: {} } },
    ];
    backend['getState']!.mockResolvedValue(record);
    const order: string[] = [];
    backend['loadRetainedRecord'] = vi.fn().mockResolvedValue(null);
    backend['saveRetainedResources'] = vi.fn(async (_s: string, _r: string, entries: Array<{ physicalId: string }>) => {
      order.push(`retained:${entries.map((e) => e.physicalId).join(',')}`);
    });
    backend['saveState']!.mockImplementation(async (_s: string, _r: string, state: StackState) => {
      order.push(`state:${(state.orphans ?? []).map((o) => o.state.physicalId).join(',')}`);
      return 'etag-2';
    });
    await rollbackCommand(STACK, { yes: true, stateBucket: 'b', region: REGION } as never).catch(() => undefined);
    expect(provider.delete.mock.calls.map((c) => c[1])).not.toContain('AKIANEWEXAMPLE');
    // The kept key itself, then the displaced one, both before the save that drops the earlier row.
    expect(order.slice(0, 3)).toEqual([
      'retained:AKIANEWEXAMPLE',
      'retained:AKIAEARLIEREXAMPLE',
      'state:AKIANEWEXAMPLE',
    ]);
  });

  it("a failed write of the displaced key saves no state over its row and keeps the journal step", async () => {
    const backend = install([{ operations: [keyCreate] }], false, 'Retain') as unknown as Record<string, ReturnType<typeof vi.fn>>;
    const record = structuredClone(await (backend['getState'] as unknown as () => Promise<unknown>)()) as {
      state: StackState;
    };
    record.state.orphans = [
      { logicalId: 'Key', orphanedAt: 1, state: { physicalId: 'AKIAEARLIEREXAMPLE', resourceType: KEY, properties: {} } },
    ];
    backend['getState']!.mockResolvedValue(record);
    backend['loadRetainedRecord'] = vi.fn().mockResolvedValue(null);
    backend['saveRetainedResources'] = vi.fn(async (_s: string, _r: string, entries: Array<{ physicalId: string }>) => {
      if (entries.some((e) => e.physicalId === 'AKIAEARLIEREXAMPLE')) throw new Error('SlowDown');
    });
    const outcome = await rollbackCommand(STACK, { yes: true, stateBucket: 'b', region: REGION } as never).then(
      () => 'ok',
      () => 'failed'
    );
    const saved = backend['saveState']!.mock.calls.map((c) => c[2] as StackState);
    expect(saved.some((st) => !(st.orphans ?? []).some((o) => o.state.physicalId === 'AKIAEARLIEREXAMPLE'))).toBe(false);
    expect(backend['popRollbackJournalSegment']).not.toHaveBeenCalled();
    expect(outcome).toBe('failed');
  });

  it('a save whose state bag cannot even be built counts its hold as unsaved and keeps the journal step', async () => {
    const backend = install([{ operations: [rotation] }]) as unknown as Record<string, ReturnType<typeof vi.fn>>;
    bagFails.on = true;
    try {
      const outcome = await rollbackCommand(STACK, { yes: true, stateBucket: 'b', region: REGION } as never).then(
        () => 'ok',
        () => 'failed'
      );
      expect(backend['popRollbackJournalSegment']).not.toHaveBeenCalled();
      expect(outcome).toBe('failed');
      // The build failure goes through the save's own retry and warning, never around them.
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Failed to persist state after a rollback operation')
      );
    } finally {
      bagFails.on = false;
    }
  });

  const holdsKey = (st: StackState): boolean =>
    (st.supersededResources ?? []).some(
      (r) => r.state.physicalId === 'AKIANEWEXAMPLE' && r.heldForCredentialReaders !== undefined
    );

  const currentKey = (st: StackState): boolean => st.resources['Key']?.physicalId === 'AKIANEWEXAMPLE';
  const run = (): Promise<{ code?: string; message?: string } | undefined> =>
    rollbackCommand(STACK, { yes: true, stateBucket: 'b', region: REGION } as never).then(
      () => undefined,
      (e: unknown) => e as { code?: string; message?: string }
    );

  it('saves the hold beside the current record before the first provider call, and drops it from the last save', async () => {
    const backend = install([{ operations: [rotation] }]) as unknown as Record<string, ReturnType<typeof vi.fn>>;
    await run();
    const save = backend['saveState']!;
    const first = save.mock.calls[0]![2] as StackState;
    expect(holdsKey(first) && currentKey(first)).toBe(true);
    const calls = [provider.create, provider.update, provider.delete].flatMap((m) => m.mock.invocationCallOrder);
    expect(calls.length).toBeGreaterThan(0);
    expect(Math.min(...calls)).toBeGreaterThan(save.mock.invocationCallOrder[0]!);
    const last = save.mock.calls.at(-1)![2] as StackState;
    expect(holdsKey(last)).toBe(true);
    expect(currentKey(last)).toBe(false);
  });

  it.each([
    ['cannot be written', 'SlowDown', { kind: 'absent' }],
    ['is refused over another write', 'PreconditionFailed', { kind: 'foreign' }],
  ])('reverts nothing and keeps the journal when the hold %s', async (_l, message, own) => {
    const backend = install([{ operations: [rotation] }]) as unknown as Record<string, ReturnType<typeof vi.fn>>;
    backend['saveState']!.mockRejectedValue(new Error(message));
    backend['readOwnStateWrite'] = vi.fn().mockResolvedValue(own);
    backend['stackRef'] = vi.fn().mockReturnValue(STACK);
    const thrown = await run();
    expect(thrown?.code).toBe('ROLLBACK_KEY_HOLD_UNSAVED');
    expect(thrown?.message).toContain('Nothing was reverted');
    expect(provider.create).not.toHaveBeenCalled();
    expect(provider.update).not.toHaveBeenCalled();
    expect(provider.delete).not.toHaveBeenCalled();
    expect(backend['popRollbackJournalSegment']).not.toHaveBeenCalled();
    expect(backend['deleteRollbackJournal']).not.toHaveBeenCalled();
  });

  it('a rotation it fails to revert ends as the current key alone, so no later command stops on it', async () => {
    const backend = install([
      { operations: [{ ...rotation, oldDeletedBeforeCreate: true }] },
    ]) as unknown as Record<string, ReturnType<typeof vi.fn>>;
    provider.create.mockRejectedValue(new Error('AccessDenied'));
    expect(await run()).toBeDefined();
    const saves = backend['saveState']!.mock.calls.map((c) => c[2] as StackState);
    expect(holdsKey(saves[0]!) && currentKey(saves[0]!)).toBe(true);
    expect(currentKey(saves.at(-1)!)).toBe(true);
    expect(holdsKey(saves.at(-1)!)).toBe(false);
    expect(backend['popRollbackJournalSegment']).not.toHaveBeenCalled();
  });

  /** A rollback that ran every step and kept a key says so with exit 2. */
  const KEPT = 'PARTIAL_FAILURE';

  /** Each S3 write of the rollback, in order, failing alone, with every later one, or with every later state save. */
  it.each(
    Array.from({ length: 8 }, (_, n) => n).flatMap((n) =>
      (['alone', 'and every later one', 'and every later state save'] as const).map((kind) => [n, kind] as const)
    )
  )('with S3 write %i failing %s, no provider call runs before the held key is saved, and it is never lost (#9008)', async (n, kind) => {
    const backend = install([
      { operations: [rotation] },
      { operations: [userCreate] },
    ]) as unknown as Record<string, ReturnType<typeof vi.fn>>;
    let writes = 0;
    let segments = 2;
    let stored: StackState | undefined;
    const seen: boolean[] = [];
    const protectedNow = (): boolean => stored !== undefined && holdsKey(stored);
    const write = (isState: boolean, land: (args: unknown[]) => unknown) =>
      async (...args: unknown[]): Promise<unknown> => {
        const at = writes++;
        const fails = kind === 'alone' ? at === n : at >= n && (isState || kind === 'and every later one');
        if (fails) throw new Error('SlowDown');
        return land(args);
      };
    backend['saveState']!.mockImplementation(write(true, (a) => ((stored = structuredClone(a[2]) as StackState), 'e')));
    backend['deleteRollbackJournal']!.mockImplementation(write(false, () => void (segments = 0)));
    backend['popRollbackJournalSegment']!.mockImplementation(write(false, () => --segments));
    backend['readOwnStateWrite'] = vi.fn().mockResolvedValue({ kind: 'own', etag: 'e' });
    for (const [m, value] of [
      [provider.create, { physicalId: 'x' }],
      [provider.update, { physicalId: 'x', wasReplaced: false }],
      [provider.delete, undefined],
    ] as const) {
      m.mockImplementation(async () => (seen.push(protectedNow()), value));
    }
    const thrown = await run();
    expect(seen).not.toContain(false);
    if (seen.length === 0) expect(thrown?.code).toBe('ROLLBACK_KEY_HOLD_UNSAVED');
    else expect(protectedNow() || currentKey(stored!)).toBe(true);
    // One failed write is retried: the rollback itself always starts.
    if (kind === 'alone') expect(seen.length).toBeGreaterThan(0);
    // The journal goes only once the state's own save settled the key.
    if (segments === 0) {
      expect(currentKey(stored!)).toBe(false);
      expect(holdsKey(stored!)).toBe(true);
    }
  });

  it('fails when only the save that settles the hold is lost, after the journal is empty (#9008)', async () => {
    // An imported row runs no step, so nothing else makes this rollback warn.
    const backend = install([
      {
        operations: [rotation],
        importedResources: [{ logicalId: 'Key', physicalId: 'AKIANEWEXAMPLE', resourceType: KEY }],
      },
    ]) as unknown as Record<string, ReturnType<typeof vi.fn>>;
    let segments = 1;
    backend['popRollbackJournalSegment']!.mockImplementation(async () => --segments);
    backend['readOwnStateWrite'] = vi.fn().mockResolvedValue({ kind: 'own', etag: 'e' });
    backend['saveState']!.mockImplementation(async () => {
      if (segments === 0) throw new Error('SlowDown');
      return 'e';
    });
    const thrown = await run();
    expect(segments).toBe(0);
    expect(thrown?.code).toBe('PARTIAL_FAILURE');
  });

  it('empties the journal and settles the key when every write lands', async () => {
    const backend = install([{ operations: [rotation] }, { operations: [userCreate] }]) as unknown as Record<string, ReturnType<typeof vi.fn>>;
    expect((await run())?.code).toBe(KEPT);
    expect(backend['popRollbackJournalSegment']).toHaveBeenCalledTimes(2);
    const last = backend['saveState']!.mock.calls.at(-1)![2] as StackState;
    expect([currentKey(last), holdsKey(last)]).toEqual([false, true]);
  });

  describe('over a state an earlier run left with its hold unsaved', () => {
    const KEY_ROW = { physicalId: 'AKIANEWEXAMPLE', resourceType: KEY, properties: { UserName: 'u' }, provisionedBy: 'sdk' };
    const heldBy = (logicalId: string) => ({
      logicalId: 'Key',
      supersededAt: 1,
      state: KEY_ROW,
      heldForCredentialReaders: { holders: [{ logicalId }] },
    });
    async function unsavedHold(
      segments: Record<string, unknown>[],
      edit: (state: StackState) => void = () => {}
    ): Promise<Record<string, ReturnType<typeof vi.fn>>> {
      const backend = install(segments) as unknown as Record<string, ReturnType<typeof vi.fn>>;
      const loaded = (await (backend['getState'] as unknown as () => Promise<unknown>)()) as { state: StackState };
      loaded.state.supersededResources = [heldBy('Fn')] as never;
      edit(loaded.state);
      backend['getState']!.mockResolvedValue(loaded);
      return backend;
    }
    const states = (backend: Record<string, ReturnType<typeof vi.fn>>): StackState[] =>
      backend['saveState']!.mock.calls.map((c) => c[2] as StackState);

    it('the re-run reverts the rotation and settles the hold', async () => {
      const backend = await unsavedHold([{ operations: [rotation] }]);
      expect((await run())?.code).toBe(KEPT);
      const all = states(backend);
      expect(holdsKey(all[0]!) && currentKey(all[0]!)).toBe(true);
      expect(holdsKey(all.at(-1)!)).toBe(true);
      expect(currentKey(all.at(-1)!)).toBe(false);
      expect(backend['popRollbackJournalSegment']).toHaveBeenCalledTimes(1);
    });

    it('a re-run that fails keeps it, in every save', async () => {
      const backend = await unsavedHold([{ operations: [{ ...rotation, oldDeletedBeforeCreate: true }] }]);
      provider.create.mockRejectedValue(new Error('AccessDenied'));
      expect(await run()).toBeDefined();
      const all = states(backend);
      expect(all.length).toBeGreaterThan(1);
      expect(all.every((st) => holdsKey(st) && currentKey(st))).toBe(true);
      expect(backend['popRollbackJournalSegment']).not.toHaveBeenCalled();
    });

    it('a failure in a newer segment, before the key, keeps it', async () => {
      const backend = await unsavedHold([{ operations: [rotation] }, { operations: [userCreate] }]);
      provider.delete.mockRejectedValue(new Error('AccessDenied'));
      expect(await run()).toBeDefined();
      expect(states(backend).every((st) => holdsKey(st) && currentKey(st))).toBe(true);
    });

    it('an in-place revert of the same key does not let go of it', async () => {
      const inPlace = {
        ...rotation,
        wasReplaced: false,
        readersPresent: undefined,
        readerStarted: undefined,
        startedReaders: undefined,
        properties: { UserName: 'u', Status: 'Inactive' },
        previousState: { ...rotation.previousState, physicalId: 'AKIANEWEXAMPLE' },
      };
      const backend = await unsavedHold([{ operations: [{ ...rotation, oldDeletedBeforeCreate: true }] }, { operations: [inPlace] }]);
      provider.create.mockRejectedValue(new Error('AccessDenied'));
      expect(await run()).toBeDefined();
      const last = states(backend).at(-1)!;
      expect([holdsKey(last), currentKey(last)]).toEqual([true, true]);
    });

    it('keeps the key for a holder the journal does not call a started reader', async () => {
      const published = { ...rotation, readerStarted: false, startedReaders: undefined, newCredentialOutputReads: ['Secret'] };
      const backend = await unsavedHold([{ operations: [published] }], (state) => {
        state.supersededResources = [heldBy('Outputs.Secret')] as never;
      });
      expect((await run())?.code).toBe(KEPT);
      const last = states(backend).at(-1)!;
      expect(last.supersededResources!.flatMap((r) => r.heldForCredentialReaders?.holders ?? []).map((h) => h.logicalId)).toEqual(['Outputs.Secret']);
      expect(provider.delete.mock.calls.map((c) => c[1])).not.toContain('AKIANEWEXAMPLE');
    });

    it('a chain of rotations ends with both new keys held and none current', async () => {
      const next = {
        ...rotation,
        physicalId: 'AKIANEXTEXAMPLE',
        startedReaders: ['Later'],
        previousState: { ...rotation.previousState, physicalId: 'AKIANEWEXAMPLE' },
      };
      const backend = await unsavedHold([{ operations: [rotation] }, { operations: [next] }], (state) => {
        state.resources['Key']!.physicalId = 'AKIANEXTEXAMPLE';
      });
      expect((await run())?.code).toBe(KEPT);
      const heldIds = (st: StackState): string[] =>
        (st.supersededResources ?? [])
          .filter((r) => r.heldForCredentialReaders !== undefined)
          .map((r) => r.state.physicalId)
          .sort();
      const all = states(backend);
      expect(heldIds(all[0]!)).toEqual(['AKIANEWEXAMPLE', 'AKIANEXTEXAMPLE']);
      expect(heldIds(all.at(-1)!)).toEqual(['AKIANEWEXAMPLE', 'AKIANEXTEXAMPLE']);
      expect(['AKIANEWEXAMPLE', 'AKIANEXTEXAMPLE']).not.toContain(all.at(-1)!.resources['Key']?.physicalId);
      expect(provider.delete.mock.calls.map((c) => c[1])).not.toContain('AKIANEWEXAMPLE');
      expect(provider.delete.mock.calls.map((c) => c[1])).not.toContain('AKIANEXTEXAMPLE');
    });
  });

  it("a rotation no state save recorded is held, though the state still names the old key", async () => {
    const backend = install([{ operations: [rotation] }]) as unknown as Record<string, ReturnType<typeof vi.fn>>;
    const loaded = (await (backend['getState'] as unknown as () => Promise<unknown>)()) as { state: StackState };
    loaded.state.resources['Key']!.physicalId = 'AKIAOLDEXAMPLE';
    backend['getState']!.mockResolvedValue(loaded);
    await run();
    const saves = backend['saveState']!.mock.calls.map((c) => c[2] as StackState);
    expect(saves.length).toBeGreaterThan(0);
    expect(saves.every((st) => holdsKey(st) && !currentKey(st))).toBe(true);
    expect(provider.delete.mock.calls.map((c) => c[1])).not.toContain('AKIANEWEXAMPLE');
  });

  it('a stack whose journal keeps no key takes no hold save', async () => {
    const backend = install([{ operations: [keyCreate] }]) as unknown as Record<string, ReturnType<typeof vi.fn>>;
    await run();
    expect(backend['saveState']!.mock.calls.some((c) => holdsKey(c[2] as StackState))).toBe(false);
    expect(Math.min(...provider.delete.mock.invocationCallOrder)).toBeLessThan(
      backend['saveState']!.mock.invocationCallOrder[0]!
    );
  });

  it("a malformed journal of a stack recording an access key stops with the keep-the-journal remedy", async () => {
    const backend = install([{ operations: [rotation] }]) as unknown as Record<string, ReturnType<typeof vi.fn>>;
    let malformed: unknown;
    try {
      parseRollbackJournal(JSON.stringify({ journalVersion: 1, segments: [{ operations: [], failedOperations: 7 }] }), STACK);
    } catch (error) {
      malformed = error;
    }
    backend['loadRollbackJournal']!.mockRejectedValue(malformed);
    const thrown = (await rollbackCommand(STACK, { yes: true, stateBucket: 'b', region: REGION } as never).catch(
      (e: unknown) => e
    )) as { code?: string; message?: string };
    expect(thrown.code).toBe('UNREADABLE_ACCESS_KEY_JOURNAL');
    expect(thrown.message).toContain('failedOperations must be an array');
    expect(thrown.message).not.toContain("Remove the stack's rollback-journal.json");
    expect(thrown.message).toContain('https://cdkd.dev/rollback/#an-unreadable-rollback-journal');
    expect(backend['saveState']).not.toHaveBeenCalled();
  });

  it('--orphan of a rotation a reader may hold refuses before any write or AWS call', async () => {
    const backend = install([{ operations: [rotation] }]);
    await expect(
      rollbackCommand(STACK, { yes: true, stateBucket: 'b', region: REGION, orphan: ['Key'] } as never)
    ).rejects.toMatchObject({ code: 'ORPHAN_HELD_ROTATION' });
    expect(backend.saveState).not.toHaveBeenCalled();
    expect(provider.delete).not.toHaveBeenCalled();
    expect(provider.create).not.toHaveBeenCalled();
    expect(provider.update).not.toHaveBeenCalled();
  });
});

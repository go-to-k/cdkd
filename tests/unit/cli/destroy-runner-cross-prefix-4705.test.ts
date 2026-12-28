/**
 * go-to-k/cdkd#4705: `cdkd destroy` / `cdkd state destroy` refuse a stack the
 * bucket also records under ANOTHER state prefix, before any lock, prompt or
 * delete; a nested child's destroy (no `crossPrefixCheck`) never scans.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { LockManager } from '../../../src/state/lock-manager.js';
import type { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';

const { warn, info, createInterface } = vi.hoisted(() => ({
  warn: vi.fn(),
  info: vi.fn(),
  createInterface: vi.fn(() => ({ question: vi.fn(async () => 'y'), close: vi.fn() })),
}));
vi.mock('node:readline/promises', () => ({ createInterface }));
vi.mock('../../../src/utils/logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/utils/logger.js')>();
  const quiet = {
    info,
    warn,
    error: vi.fn(),
    debug: vi.fn(),
    setLevel: vi.fn(),
    child: (): unknown => quiet,
  };
  return { ...actual, getLogger: () => quiet };
});
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({ getProviderFor: vi.fn() })),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({ destroy: vi.fn() })),
  setAwsClients: vi.fn(),
  getAwsClients: vi.fn(),
}));
vi.mock('../../../src/utils/live-renderer.js', () => {
  const renderer = {
    start: vi.fn(),
    stop: vi.fn(),
    addTask: vi.fn(),
    removeTask: vi.fn(),
    updateTaskLabel: vi.fn(),
    printAbove: (write: () => void) => write(),
  };
  return { getLiveRenderer: () => renderer };
});

import { runDestroyForStack } from '../../../src/cli/commands/destroy-runner.js';
import { RetainedTimeUnconfirmedError } from '../../../src/state/retained-time.js';
import { CrossPrefixScanCache } from '../../../src/state/cross-prefix-stack-scan.js';

const REGION = 'us-east-1';

function emptyState(): StackState {
  return {
    version: 8,
    stackName: 'App',
    region: REGION,
    resources: {},
    outputs: {},
    lastModified: 1,
  };
}

function makeCtx(opts: {
  crossPrefixCheck?: boolean;
  skipConfirmation?: boolean;
  prefixes?: string[] | Error;
  holders?: Record<string, boolean>;
  retained?: Array<{ logicalId: string; resourceType: string; physicalId: string }>;
}) {
  const acquireLock = vi.fn().mockResolvedValue(true);
  const deleteState = vi.fn().mockResolvedValue(undefined);
  const listTopLevelPrefixes = vi.fn(async () => {
    if (opts.prefixes instanceof Error) throw opts.prefixes;
    return opts.prefixes ?? [];
  });
  const recordUnderPrefix = vi.fn(async (p: string) => (opts.holders?.[p] ? 'holder' : 'absent'));
  const saveRetainedResources = vi.fn(async () => undefined);
  const releaseRegistryMarker = vi.fn(
    async (_s: string, _r: string, _known?: unknown) => 'released' as const
  );
  const ensureRetainedTombstone = vi.fn(async (_s: string, _r: string) => undefined);
  const stateBackend = {
    prefix: 'cdkd',
    getState: vi.fn().mockResolvedValue(null),
    // go-to-k/cdkd#7710: no create-token ledger.
    loadCreateTokenLedger: vi.fn(async () => null),
    deleteState,
    saveState: vi.fn(),
    listStacks: vi.fn().mockResolvedValue([]),
    loadRollbackJournal: vi.fn().mockResolvedValue(null),
    purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
    rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
    warmConnections: vi.fn().mockResolvedValue(undefined),
    listTopLevelPrefixes,
    recordUnderPrefix,
    loadRetainedResources: vi.fn(async () => opts.retained ?? []),
    loadRetainedRecord: vi.fn(async () => opts.retained ?? null),
    ensureRetainedTombstone,
    saveRetainedResources,
    releaseRegistryMarker,
  };
  return {
    acquireLock,
    deleteState,
    listTopLevelPrefixes,
    recordUnderPrefix,
    saveRetainedResources,
    releaseRegistryMarker,
    ensureRetainedTombstone,
    ctx: {
      stateBackend: stateBackend as unknown as S3StateBackend,
      lockManager: {
        acquireLock,
        releaseLock: vi.fn().mockResolvedValue(undefined),
        getLockInfo: vi.fn().mockResolvedValue(null),
      } as unknown as LockManager,
      providerRegistry: { getProviderFor: vi.fn() } as unknown as ProviderRegistry,
      baseAwsClients: {} as AwsClients,
      baseRegion: REGION,
      stateBucket: 'cdkd-state-123456789012',
      exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) } as never,
      skipConfirmation: opts.skipConfirmation ?? true,
      ...(opts.crossPrefixCheck === true && {
        crossPrefixCheck: { cache: new CrossPrefixScanCache(stateBackend) },
      }),
    } as unknown as Parameters<typeof runDestroyForStack>[2],
  };
}

describe('runDestroyForStack — another state prefix records the stack (go-to-k/cdkd#4705)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('refuses before any lock or delete', async () => {
    const h = makeCtx({ crossPrefixCheck: true, prefixes: ['cdkd', 'team-b'], holders: { 'team-b': true } });
    await expect(runDestroyForStack('App', emptyState(), h.ctx)).rejects.toThrow(
      /Refusing to destroy stack App \(us-east-1\): it is also recorded under another state prefix .*\(team-b\)/
    );
    expect(h.acquireLock).not.toHaveBeenCalled();
    expect(h.deleteState).not.toHaveBeenCalled();
    // Its own prefix is never probed as "another".
    const probed = h.recordUnderPrefix.mock.calls.map((c) => c[0]);
    expect(probed).toContain('team-b');
    expect(probed).not.toContain('cdkd');
  });

  it('proceeds when no other prefix records the stack', async () => {
    const h = makeCtx({ crossPrefixCheck: true, prefixes: ['cdkd', 'team-b'] });
    const result = await runDestroyForStack('App', emptyState(), h.ctx);
    expect(result.skippedEmpty).toBe(true);
    expect(h.deleteState).toHaveBeenCalledWith('App', REGION);
  });

  it('refuses a NON-empty record before the prompt and the lock (no --yes)', async () => {
    const h = makeCtx({
      crossPrefixCheck: true,
      skipConfirmation: false,
      prefixes: ['cdkd', 'team-b'],
      holders: { 'team-b': true },
    });
    const state = {
      ...emptyState(),
      resources: {
        Q: {
          physicalId: 'q',
          resourceType: 'AWS::SQS::Queue',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    } as StackState;
    const original = process.stdin.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    try {
      await expect(runDestroyForStack('App', state, h.ctx)).rejects.toThrow(
        /Refusing to destroy stack App \(us-east-1\)/
      );
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', { value: original, configurable: true });
    }
    expect(createInterface).not.toHaveBeenCalled();
    expect(h.acquireLock).not.toHaveBeenCalled();
    expect(h.deleteState).not.toHaveBeenCalled();
  });

  it('warns and proceeds when S3 denies the LISTING', async () => {
    const h = makeCtx({
      crossPrefixCheck: true,
      prefixes: Object.assign(new Error('Access Denied'), { name: 'AccessDenied' }),
    });
    const result = await runDestroyForStack('App', emptyState(), h.ctx);
    expect(result.skippedEmpty).toBe(true);
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
      'S3 refused to list bucket'
    );
  });

  it('never scans without crossPrefixCheck (a nested child, a deploy-time removal)', async () => {
    const h = makeCtx({ prefixes: ['team-b'], holders: { 'team-b': true } });
    const result = await runDestroyForStack('App', emptyState(), h.ctx);
    expect(result.skippedEmpty).toBe(true);
    expect(h.listTopLevelPrefixes).not.toHaveBeenCalled();
  });
});

describe('runDestroyForStack -- what a destroy keeps, and the registry marker (go-to-k/cdkd#4705)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /**
   * The under-lock re-read (go-to-k/cdkd#5220) must see the same record this
   * run is handed -- nothing changed -- so it must not pre-empt the
   * kept-resource / tombstone / marker behavior every case here is actually
   * about. `h.ctx.stateBackend` is shared by reference through every
   * `{ ...h.ctx, ... }` spread in this block, so setting it on `h` always
   * reaches the `ctx` object the case actually passes.
   */
  function primeReread(h: ReturnType<typeof makeCtx>, state: StackState): void {
    (h.ctx.stateBackend.getState as ReturnType<typeof vi.fn>).mockResolvedValue({
      state,
      etag: 'e',
    });
  }

  const retainedState = (): StackState => ({
    ...emptyState(),
    resources: {
      Bucket: {
        physicalId: 'app-bucket-x',
        resourceType: 'AWS::S3::Bucket',
        properties: {},
        deletionPolicy: 'Retain',
        provisionedBy: 'sdk',
      },
      Logs: {
        physicalId: '/cdkd/App-Logs',
        resourceType: 'AWS::Logs::LogGroup',
        properties: { RetentionInDays: 7 },
        deletionPolicy: 'Retain',
        provisionedBy: 'sdk',
      },
      Named: {
        physicalId: 'mine',
        resourceType: 'AWS::S3::Bucket',
        properties: { BucketName: 'mine' },
        deletionPolicy: 'Retain',
        provisionedBy: 'sdk',
      },
      Role: {
        physicalId: 'App-Role',
        resourceType: 'AWS::IAM::Role',
        properties: {},
        deletionPolicy: 'Retain',
        provisionedBy: 'sdk',
      },
      // A name-adopting type made through Cloud Control: never taken back,
      // so never recorded (an entry licenses by type and id alone).
      CcQueue: {
        physicalId: 'https://q/App-CcQueue',
        resourceType: 'AWS::SQS::Queue',
        properties: {},
        deletionPolicy: 'Retain',
        provisionedBy: 'cc-api',
      },
    } as unknown as StackState['resources'],
  });

  it('records the kept resources a later create takes back by their GENERATED name, in the tail once the record is gone', async () => {
    const h = makeCtx({ crossPrefixCheck: true, prefixes: ['cdkd'] });
    primeReread(h, retainedState());
    await runDestroyForStack('App', retainedState(), h.ctx);
    expect(h.saveRetainedResources).toHaveBeenCalledTimes(1);
    const [, , entries] = h.saveRetainedResources.mock.calls[0]! as unknown as [string, string, unknown[]];
    // Every kept resource under a generated name, a Role included
    // (go-to-k/cdkd#5064: the next lifetime's first deploy names `cdkd import`
    // for it); not the explicitly named bucket, which keeps its name, nor
    // the Cloud Control queue, which no create takes back.
    expect(entries).toEqual([
      { logicalId: 'Bucket', resourceType: 'AWS::S3::Bucket', physicalId: 'app-bucket-x' },
      { logicalId: 'Logs', resourceType: 'AWS::Logs::LogGroup', physicalId: '/cdkd/App-Logs' },
      { logicalId: 'Role', resourceType: 'AWS::IAM::Role', physicalId: 'App-Role' },
    ]);
    // (h): after the record's delete, and never a tombstone over a kept list.
    expect(h.deleteState.mock.invocationCallOrder[0]!).toBeLessThan(
      h.saveRetainedResources.mock.invocationCallOrder[0]!
    );
    expect(h.ensureRetainedTombstone).not.toHaveBeenCalled();
  });

  it('perf (--all): with deferRegistryTail the runner returns before its tombstone / marker writes; the lock is held until they settle', async () => {
    const h = makeCtx({ crossPrefixCheck: true, prefixes: ['cdkd'] });
    let finish!: () => void;
    const gate = new Promise<void>((r) => (finish = r));
    h.ensureRetainedTombstone.mockImplementation(async () => {
      await gate;
    });
    const removeStack = vi.fn(async (..._args: unknown[]) => ({ ok: true, heldIn: [] }));
    const deferred: Array<Promise<void>> = [];
    const provider = { delete: vi.fn(async () => undefined) };
    const ctx = {
      ...h.ctx,
      providerRegistry: {
        getProviderFor: vi.fn(() => ({ provider, provisionedBy: 'sdk' })),
        getProvider: vi.fn(() => provider),
      },
      exportIndexStore: { removeStack },
      deferRegistryTail: (p: Promise<void>) => deferred.push(p),
    } as unknown as Parameters<typeof runDestroyForStack>[2];
    const releaseLock = (h.ctx.lockManager as unknown as { releaseLock: ReturnType<typeof vi.fn> }).releaseLock;
    const withResource: StackState = {
      ...emptyState(),
      resources: {
        Queue: { physicalId: 'https://q/App-Queue', resourceType: 'AWS::SQS::Queue', properties: {}, provisionedBy: 'sdk' },
      } as unknown as StackState['resources'],
    };
    primeReread(h, withResource);
    const result = await runDestroyForStack('App', withResource, ctx);
    expect(result.errorCount).toBe(0);
    // Returned with the tombstone still in flight: the next stack is not held.
    expect(h.deleteState).toHaveBeenCalledTimes(1);
    expect(removeStack.mock.calls).toEqual([
      ['App', REGION],
      ['App', REGION, { recordIs: 'deleted', rewriteIn: [REGION] }],
    ]);
    expect(deferred).toHaveLength(1);
    expect(releaseLock).not.toHaveBeenCalled();
    // Deferred, so serialized: no marker release while the tombstone is open.
    expect(h.releaseRegistryMarker).not.toHaveBeenCalled();
    finish();
    await deferred[0];
    expect(h.ensureRetainedTombstone.mock.invocationCallOrder[0]!).toBeLessThan(
      h.releaseRegistryMarker.mock.invocationCallOrder[0]!
    );
    // Record, tombstone and marker, THEN the lock.
    expect(h.releaseRegistryMarker).toHaveBeenCalledTimes(1);
    expect(releaseLock).toHaveBeenCalledTimes(1);
    expect(h.deleteState.mock.invocationCallOrder[0]!).toBeLessThan(
      h.ensureRetainedTombstone.mock.invocationCallOrder[0]!
    );
    expect(h.releaseRegistryMarker.mock.invocationCallOrder[0]!).toBeLessThan(
      releaseLock.mock.invocationCallOrder[0]!
    );
  });

  it('perf: without deferRegistryTail (a single destroy) the tail is awaited before the runner returns', async () => {
    const h = makeCtx({ crossPrefixCheck: true, prefixes: ['cdkd'] });
    const releaseLock = (h.ctx.lockManager as unknown as { releaseLock: ReturnType<typeof vi.fn> }).releaseLock;
    const provider = { delete: vi.fn(async () => undefined) };
    (h.ctx as unknown as { providerRegistry: unknown }).providerRegistry = {
      getProviderFor: vi.fn(() => ({ provider, provisionedBy: 'sdk' })),
      getProvider: vi.fn(() => provider),
    };
    const withQueue: StackState = {
      ...emptyState(),
      resources: {
        Queue: { physicalId: 'https://q/App-Queue', resourceType: 'AWS::SQS::Queue', properties: {}, provisionedBy: 'sdk' },
      } as unknown as StackState['resources'],
    };
    primeReread(h, withQueue);
    await runDestroyForStack('App', withQueue, h.ctx);
    expect(h.releaseRegistryMarker).toHaveBeenCalledTimes(1);
    expect(releaseLock).toHaveBeenCalledTimes(1);
  });

  it('H-2/(h): the kept-resource write runs in the tail beside the marker release, adding no round trip', async () => {
    const h = makeCtx({ crossPrefixCheck: true, prefixes: ['cdkd'] });
    let started = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    h.saveRetainedResources.mockImplementation(async () => {
      started++;
      await gate;
    });
    h.releaseRegistryMarker.mockImplementation(async () => {
      started++;
      await gate;
      return 'released' as const;
    });
    primeReread(h, retainedState());
    const run = runDestroyForStack('App', retainedState(), h.ctx);
    for (let i = 0; i < 200 && started < 2; i++) await new Promise((r) => setImmediate(r));
    expect(started).toBe(2);
    expect(h.deleteState).toHaveBeenCalledTimes(1);
    release();
    await run;
    expect(h.ensureRetainedTombstone).not.toHaveBeenCalled();
    // The record's read started with the first kept entry is reused: the
    // tail reads nothing again.
    const loadRetainedRecord = (h.ctx.stateBackend as unknown as { loadRetainedRecord: ReturnType<typeof vi.fn> })
      .loadRetainedRecord;
    expect(loadRetainedRecord).toHaveBeenCalledTimes(1);
    expect(loadRetainedRecord.mock.invocationCallOrder[0]!).toBeLessThan(
      h.deleteState.mock.invocationCallOrder[0]!
    );
  });

  it('F-1: a record written whose S3 time could not be confirmed warns that it was RECORDED, not that it failed', async () => {
    const h = makeCtx({ crossPrefixCheck: true, prefixes: ['cdkd'] });
    h.saveRetainedResources.mockRejectedValueOnce(new RetainedTimeUnconfirmedError(new Error('HEAD 503')));
    primeReread(h, retainedState());
    await runDestroyForStack('App', retainedState(), h.ctx);
    const text = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(text).toMatch(/Recorded the 3 kept resource\(s\) of App, .*their time could not be confirmed from S3/);
    expect(text).not.toMatch(/Could not record the/);
  });

  it('merges with what an earlier destroy or rollback kept, replacing only an entry of the same copy (#9594)', async () => {
    const h = makeCtx({
      crossPrefixCheck: true,
      prefixes: ['cdkd'],
      retained: [
        { logicalId: 'Old', resourceType: 'AWS::SQS::Queue', physicalId: 'https://q/App-Old' },
        { logicalId: 'Bucket', resourceType: 'AWS::S3::Bucket', physicalId: 'stale' },
        { logicalId: 'Bucket', resourceType: 'AWS::S3::Bucket', physicalId: 'app-bucket-x' },
      ],
    });
    primeReread(h, retainedState());
    await runDestroyForStack('App', retainedState(), h.ctx);
    const [, , entries] = h.saveRetainedResources.mock.calls[0]! as unknown as [string, string, Array<{ logicalId: string; physicalId: string }>];
    expect(entries.map((e) => `${e.logicalId}=${e.physicalId}`)).toEqual([
      'Old=https://q/App-Old',
      'Bucket=stale',
      'Bucket=app-bucket-x',
      'Logs=/cdkd/App-Logs',
      'Role=App-Role',
    ]);
  });

  it('a kept equal-id copy carries its parent only from a record a v11+ deploy masked (#9594)', async () => {
    const state = (): StackState => ({
      ...emptyState(),
      resources: {
        Rule: {
          physicalId: 'sgr-1',
          resourceType: 'AWS::EC2::SecurityGroupIngress',
          properties: { CidrIp: '203.0.113.7/32' },
          deletionPolicy: 'Retain',
          provisionedBy: 'sdk',
        },
        Nightly: {
          physicalId: 'nightly',
          resourceType: 'AWS::Scheduler::Schedule',
          properties: { GroupName: 'g' },
          deletionPolicy: 'Retain',
          provisionedBy: 'sdk',
          noEchoLeaves: [],
        },
      },
    });
    const h = makeCtx({ crossPrefixCheck: true, prefixes: ['cdkd'] });
    primeReread(h, state());
    await runDestroyForStack('App', state(), h.ctx);
    const [, , entries] = h.saveRetainedResources.mock.calls[0]! as unknown as [string, string, unknown[]];
    expect(entries).toEqual([
      { logicalId: 'Rule', resourceType: 'AWS::EC2::SecurityGroupIngress', physicalId: 'sgr-1' },
      {
        logicalId: 'Nightly',
        resourceType: 'AWS::Scheduler::Schedule',
        physicalId: 'nightly',
        identity: { properties: { GroupName: 'g' } },
      },
    ]);
    expect(JSON.stringify(entries)).not.toContain('203.0.113.7');
  });

  it('releases the registry marker AFTER the record is deleted, for a top-level stack', async () => {
    const h = makeCtx({ crossPrefixCheck: true, prefixes: ['cdkd'] });
    primeReread(h, retainedState());
    await runDestroyForStack('App', retainedState(), h.ctx);
    expect(h.releaseRegistryMarker).toHaveBeenCalledWith('App', REGION, undefined);
    expect(h.releaseRegistryMarker.mock.invocationCallOrder[0]!).toBeGreaterThan(
      h.deleteState.mock.invocationCallOrder[0]!
    );
  });

  it('G5: the empty-state path releases the marker too, after its record is deleted', async () => {
    const h = makeCtx({ crossPrefixCheck: true, prefixes: ['cdkd'] });
    primeReread(h, emptyState());
    const result = await runDestroyForStack('App', emptyState(), h.ctx);
    expect(result.skippedEmpty).toBe(true);
    expect(h.deleteState).toHaveBeenCalledTimes(1);
    // D-1: kept nothing and no record yet: the empty tombstone is written.
    expect(h.ensureRetainedTombstone).toHaveBeenCalledWith('App', REGION);
    expect(h.releaseRegistryMarker).toHaveBeenCalledWith('App', REGION, undefined);
    expect(h.releaseRegistryMarker.mock.invocationCallOrder[0]!).toBeGreaterThan(
      h.deleteState.mock.invocationCallOrder[0]!
    );
  });

  it('E-6: the main path (resources, none Retain) writes the empty tombstone when no record exists yet', async () => {
    const h = makeCtx({ crossPrefixCheck: true, prefixes: ['cdkd'] });
    const deleted: StackState = {
      ...emptyState(),
      resources: {
        Queue: { physicalId: 'https://q/App-Queue', resourceType: 'AWS::SQS::Queue', properties: {}, provisionedBy: 'sdk' },
      } as unknown as StackState['resources'],
    };
    const provider = { delete: vi.fn(async () => undefined) };
    (h.ctx as unknown as { providerRegistry: unknown }).providerRegistry = {
      getProviderFor: vi.fn(() => ({ provider, provisionedBy: 'sdk' })),
      getProvider: vi.fn(() => provider),
    };
    primeReread(h, deleted);
    const result = await runDestroyForStack('App', deleted, h.ctx);
    expect(result.errorCount).toBe(0);
    expect(h.deleteState).toHaveBeenCalledTimes(1);
    expect(h.ensureRetainedTombstone).toHaveBeenCalledWith('App', REGION);
  });

  it('E-7: a destroy whose tombstone write fails warns (never silent)', async () => {
    const h = makeCtx({ crossPrefixCheck: true, prefixes: ['cdkd'] });
    h.ensureRetainedTombstone.mockRejectedValueOnce(new Error('AccessDenied'));
    primeReread(h, emptyState());
    await runDestroyForStack('App', emptyState(), h.ctx);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/Could not write the empty kept-resource record of App/));
  });

  it('P3: the destroy tail is the tombstone PUT and the marker DELETE, started together, with the marker read earlier', async () => {
    const h = makeCtx({ crossPrefixCheck: true, prefixes: ['cdkd'] });
    const known = { prefix: 'cdkd', etag: '"e7"' };
    (h.ctx.crossPrefixCheck as unknown as { cache: { knownMarker: unknown } }).cache.knownMarker = vi.fn(
      async () => known
    );
    let started = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    h.ensureRetainedTombstone.mockImplementation(async () => {
      started++;
      await gate;
    });
    h.releaseRegistryMarker.mockImplementation(async () => {
      started++;
      await gate;
      return 'released' as const;
    });
    primeReread(h, emptyState());
    const run = runDestroyForStack('App', emptyState(), h.ctx);
    // Both in flight before either finished: one round trip, not two.
    for (let i = 0; i < 50 && started < 2; i++) await new Promise((r) => setImmediate(r));
    expect(started).toBe(2);
    release();
    await run;
    expect(h.releaseRegistryMarker).toHaveBeenCalledWith('App', REGION, known);
    expect(h.ensureRetainedTombstone).toHaveBeenCalledTimes(1);
  });

  it('G-5 / perf: the MAIN destroy path starts the tombstone, the release AND the exports-index update together', async () => {
    const h = makeCtx({ crossPrefixCheck: true, prefixes: ['cdkd'] });
    const provider = { delete: vi.fn(async () => undefined) };
    (h.ctx as unknown as { providerRegistry: unknown }).providerRegistry = {
      getProviderFor: vi.fn(() => ({ provider, provisionedBy: 'sdk' })),
      getProvider: vi.fn(() => provider),
    };
    let started = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    h.ensureRetainedTombstone.mockImplementation(async () => {
      started++;
      await gate;
    });
    h.releaseRegistryMarker.mockImplementation(async () => {
      started++;
      await gate;
      return 'released' as const;
    });
    const removeStack = vi.fn(async (_stack: string, _region?: string, opts?: { recordIs?: string }) => {
      if (opts?.recordIs === 'deleted') {
        started++;
        await gate;
      }
      return { ok: true, heldIn: [] };
    });
    (h.ctx as unknown as { exportIndexStore: unknown }).exportIndexStore = { removeStack };
    const deleted: StackState = {
      ...emptyState(),
      resources: {
        Queue: { physicalId: 'https://q/App-Queue', resourceType: 'AWS::SQS::Queue', properties: {}, provisionedBy: 'sdk' },
      } as unknown as StackState['resources'],
    };
    primeReread(h, deleted);
    const run = runDestroyForStack('App', deleted, h.ctx);
    for (let i = 0; i < 200 && started < 3; i++) await new Promise((r) => setImmediate(r));
    // All three in flight before any of them settles: the tail adds no round
    // trip beyond the exports-index update the destroy already waited for.
    expect(started).toBe(3);
    expect(h.deleteState).toHaveBeenCalledTimes(1);
    expect(h.deleteState.mock.invocationCallOrder[0]).toBeLessThan(
      h.releaseRegistryMarker.mock.invocationCallOrder[0]!
    );
    release();
    const result = await run;
    expect(result.errorCount).toBe(0);
    expect(provider.delete).toHaveBeenCalledTimes(1);
    expect(removeStack).toHaveBeenCalledTimes(2);
  });

  it('G5: a destroy that keeps the record (a delete failed) keeps the marker', async () => {
    const h = makeCtx({ crossPrefixCheck: true, prefixes: ['cdkd'] });
    const failing: StackState = {
      ...emptyState(),
      resources: {
        Queue: {
          physicalId: 'https://q/App-Queue',
          resourceType: 'AWS::SQS::Queue',
          properties: {},
          provisionedBy: 'sdk',
        },
      } as unknown as StackState['resources'],
    };
    primeReread(h, failing);
    const result = await runDestroyForStack('App', failing, h.ctx);
    // The delete failed (no provider answers), so the record is preserved.
    expect(result.errorCount).toBeGreaterThan(0);
    expect(h.acquireLock).toHaveBeenCalled();
    expect(h.deleteState).not.toHaveBeenCalled();
    expect(h.releaseRegistryMarker).not.toHaveBeenCalled();
  });

  it('a nested child (no crossPrefixCheck) never touches the registry marker', async () => {
    const h = makeCtx({});
    primeReread(h, retainedState());
    await runDestroyForStack('App~Child', retainedState(), h.ctx);
    expect(h.releaseRegistryMarker).not.toHaveBeenCalled();
  });
});

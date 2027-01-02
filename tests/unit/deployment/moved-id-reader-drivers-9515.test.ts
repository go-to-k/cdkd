/**
 * go-to-k/cdkd#9515, through the real drivers: the automatic rollback (`performRollback`) selects
 * which failed ops' attempts reach the moved-id cleanup, and how its failed-op passes share the
 * run's notes. Its #9470 shape, a reader whose update AWS refused, still deletes the id.
 *
 * NoReaderOnDeletedId (CdkdMovedIdCleanup.tla) -> the `keeps` cases.
 * NoNeedlessKeep (CdkdMovedIdCleanup.tla) -> the `deletes` cases.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const printed = vi.hoisted(() => ({ warn: [] as string[] }));
vi.mock('../../../src/utils/logger.js', () => {
  const logger: Record<string, unknown> = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn((m: unknown) => printed.warn.push(String(m))),
    error: vi.fn(),
    setLevel: vi.fn(),
  };
  logger['child'] = () => logger;
  return { getLogger: () => logger };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));
vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

const early = vi.hoisted(() => ({ off: false }));
vi.mock('../../../src/deployment/rollback-executor/ready-moved-id-cleanups.js', async (original) => {
  const actual =
    await original<typeof import('../../../src/deployment/rollback-executor/ready-moved-id-cleanups.js')>();
  return {
    ...actual,
    readyMovedIdCleanups: (...args: Parameters<typeof actual.readyMovedIdCleanups>) =>
      early.off
        ? { beforeStep: () => Promise.resolve(), stepDone: () => undefined }
        : actual.readyMovedIdCleanups(...args),
  };
});

import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { performRollback } from '../../../src/deployment/deploy-engine/rollback.js';
import { rollbackStepSaves } from '../../../src/deployment/deploy-engine/execute/rollback-step-save.js';
import { settleJournalAfterCleanRollback } from '../../../src/deployment/deploy-engine/rollback/settle.js';
import type { CompletedOperation, FailedOperation } from '../../../src/deployment/rollback-executor.js';
import type { ResourceProvider, ResourceUpdateResult } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const CR = 'Custom::Thing';
const SSM = 'AWS::SSM::Parameter';
const TOKEN = 'arn:aws:lambda:us-east-1:123456789012:function:handler';

const record = (
  physicalId: string,
  properties: Record<string, unknown>,
  extra: Partial<ResourceState> = {}
): ResourceState => ({
  physicalId,
  resourceType: CR,
  properties,
  attributes: {},
  dependencies: [],
  provisionedBy: 'sdk',
  ...extra,
});
const ssm = (id: string, value: string, extra: Partial<ResourceState> = {}): ResourceState =>
  record(id, { Type: 'String', Value: value }, { resourceType: SSM, dependencies: ['Res'], ...extra });

const movedOp = (): CompletedOperation => ({
  logicalId: 'Res',
  changeType: 'UPDATE',
  resourceType: CR,
  provisionedBy: 'sdk',
  physicalId: 'name-2',
  properties: { ServiceToken: TOKEN, Name: 'name-2' },
  previousState: record('name-1', { ServiceToken: TOKEN, Name: 'name-1' }),
  previousResourceType: CR,
  oldResourceRetained: false,
  oldDeletedBeforeCreate: false,
  wasReplaced: true,
  oldPhysicalIdLeftForCleanup: true,
});

/** `M`'s update onto name-2 failed; `acceptedWrite` says AWS may hold it. */
const failedUpdate = (accepted: boolean): FailedOperation => ({
  logicalId: 'M',
  changeType: 'UPDATE',
  resourceType: SSM,
  provisionedBy: 'sdk',
  physicalId: '/app/m',
  previousState: ssm('/app/m', 'name-1'),
  attemptedProperties: { Type: 'String', Value: 'name-2' },
  ...(accepted && { acceptedWrite: true as const }),
});

/** A proven orphan of a failed CREATE reading name-2, kept by `DeletionPolicy: Retain`. */
const retainedOrphan = (): FailedOperation => ({
  logicalId: 'N',
  changeType: 'CREATE',
  resourceType: SSM,
  provisionedBy: 'sdk',
  physicalId: '/app/n',
  attemptedProperties: { Type: 'String', Value: 'name-2' },
  deletionPolicy: 'Retain',
  physicalIdRecoveredFromError: true,
});

describe('the automatic rollback feeds the moved-id cleanup (#9515)', () => {
  let calls: string[];
  let provider: ResourceProvider;

  beforeEach(() => {
    calls = [];
    evidence = [];
    early.off = false;
    printed.warn.length = 0;
    provider = {
      create: vi.fn(),
      update: vi.fn(async (logicalId: string, physicalId: string): Promise<ResourceUpdateResult> => {
        calls.push(`update ${logicalId} ${physicalId}`);
        if (logicalId !== 'Res') return { physicalId, wasReplaced: false };
        return { physicalId: 'name-1', wasReplaced: true, oldPhysicalIdLeftForCleanup: true };
      }),
      delete: vi.fn(async (logicalId: string, physicalId: string) => {
        calls.push(`delete ${logicalId} ${physicalId}`);
      }),
      getAttribute: vi.fn(),
    } as unknown as ResourceProvider;
  });

  let evidence: unknown[];
  function engine(
    saveState: (...args: unknown[]) => Promise<string> = async () => 'etag',
    ownWrite: unknown = { kind: 'foreign' }
  ): InstanceType<typeof DeployEngine> {
    const registry = {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    };
    return new DeployEngine(
      {
        getState: vi.fn(),
        saveState: vi.fn(saveState),
        readOwnStateWrite: vi.fn().mockResolvedValue(ownWrite),
        stackRef: (stack: string, region: string) => `${stack} (${region})`,
        addRollbackJournalEvidence: vi.fn(async (_s: string, _r: string, e: unknown) => {
          evidence.push(e);
        }),
        popRollbackJournalSegment: vi.fn(async () => 0),
        appendRollbackJournalSegment: vi.fn(async (_s: string, _r: string, segment: unknown) => {
          evidence.push({ appended: segment });
        }),
      } as unknown as never,
      { acquireLockWithRetry: vi.fn(), releaseLock: vi.fn() } as unknown as never,
      { buildGraph: vi.fn(), getExecutionLevels: vi.fn(), getDirectDependencies: vi.fn() } as never,
      { calculateDiff: vi.fn(), hasChanges: vi.fn(), filterByType: vi.fn() } as never,
      registry as unknown as never,
      { eventRecorder: { runId: 'run-1', record: vi.fn() } } as never,
      'us-east-1'
    );
  }

  const previousState = (resources: Record<string, ResourceState>): StackState =>
    ({
      version: 19,
      stackName: 'S',
      region: 'us-east-1',
      resources,
      outputs: {},
      lastModified: 1,
    }) as unknown as StackState;

  const deleted = (): boolean => calls.includes('delete Res name-2');
  const keptFor = (who: string): boolean =>
    printed.warn.some(
      (l) => l.includes('moved off (name-2) is not sent a Delete') &&
        (l.includes(`${who} still read`) ||
          l.includes(`of ${who} may have written it`) ||
          l.includes(`left ${who} in AWS, which may still read it`))
    );

  const cases: Array<{ name: string; failed: FailedOperation[]; reader?: string }> = [
    { name: 'keeps the id a failed update AWS may have taken names', failed: [failedUpdate(true)], reader: 'M' },
    { name: 'deletes the id a failed update AWS refused would have named', failed: [failedUpdate(false)] },
    { name: 'keeps the id a Retain-kept failed create names', failed: [retainedOrphan()], reader: 'N' },
    {
      name: 'keeps, for the run, the id a failed create named even once it is deleted',
      failed: [{ ...retainedOrphan(), deletionPolicy: 'Delete' }],
      reader: 'N',
    },
  ];
  for (const { name, failed, reader } of cases) {
    it(name, async () => {
      const state: Record<string, ResourceState> = {
        Res: record('name-2', { ServiceToken: TOKEN, Name: 'name-2' }),
        M: ssm('/app/m', 'name-1'),
      };
      const before = structuredClone(state);
      before['Res'] = record('name-1', { ServiceToken: TOKEN, Name: 'name-1' });
      await performRollback(
        engine().rollbackDeps(),
        [movedOp()],
        state,
        'S',
        previousState(before),
        failed,
        [],
        undefined,
        false,
        undefined
      );
      expect(state['Res']?.physicalId).toBe('name-1');
      expect(deleted()).toBe(reader === undefined);
      if (reader !== undefined) expect(keptFor(reader)).toBe(true);
    });
  }

  it('reverts at most `--concurrency` resources at once (#9995)', async () => {
    let running = 0;
    let most = 0;
    provider.update = vi.fn(async (_id: string, physicalId: string) => {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 2));
      running--;
      return { physicalId, wasReplaced: false };
    });
    const ids = ['P0', 'P1', 'P2', 'P3', 'P4', 'P5'];
    const own = (value: string) =>
      Object.fromEntries(ids.map((id) => [id, ssm(`/app/${id}`, value, { dependencies: [] })]));
    const state = own('new');
    const before = own('old');
    const ops = ids.map(
      (id): CompletedOperation => ({
        logicalId: id,
        changeType: 'UPDATE',
        resourceType: SSM,
        provisionedBy: 'sdk',
        physicalId: `/app/${id}`,
        properties: state[id]!.properties,
        previousState: before[id]!,
      })
    );
    const deps = engine().rollbackDeps();
    Object.assign(deps.options, { concurrency: 2 });
    await performRollback(deps, ops, state, 'S', previousState(before), [], [], undefined, false, undefined);
    expect(provider.update).toHaveBeenCalledTimes(6);
    expect(most).toBe(2);
  });

  it('keeps the id an update call it abandoned, still running, may write', async () => {
    const state: Record<string, ResourceState> = {
      Res: record('name-2', { ServiceToken: TOKEN, Name: 'name-2' }),
      M: ssm('/app/m', 'name-1'),
    };
    const before = { ...structuredClone(state), Res: record('name-1', { ServiceToken: TOKEN, Name: 'name-1' }) };
    const hooks = {
      runMarks: () => ({ names: new Set<string>(), items: new Map<string, ReadonlySet<string>>() }),
      stillRunning: (logicalId: string) => (logicalId === 'M' ? Promise.resolve(false) : undefined),
      recordMarks: vi.fn(),
      onReverted: vi.fn(),
    };
    await performRollback(engine().rollbackDeps(), [movedOp()], state, 'S', previousState(before), [failedUpdate(false)], [], hooks, false, undefined);
    expect(state['Res']?.physicalId).toBe('name-1');
    expect(deleted()).toBe(false);
    expect(keptFor('M')).toBe(true);
  });

  for (const [name, view] of [
    ['a write AWS accepted after the failed ops were stamped', { acceptedWrite: (id: string) => id === 'M' }],
    ['marks the failed update left on its record', { marks: ['Value'] }],
  ] as const) {
    it(`keeps the id for ${name}, read live from the run`, async () => {
      const state: Record<string, ResourceState> = {
        Res: record('name-2', { ServiceToken: TOKEN, Name: 'name-2' }),
        M: ssm('/app/m', 'name-1'),
      };
      const before = { ...structuredClone(state), Res: record('name-1', { ServiceToken: TOKEN, Name: 'name-1' }) };
      const names = new Set<string>('marks' in view ? view.marks : []);
      const hooks = {
        runMarks: () => ({ names, items: new Map<string, ReadonlySet<string>>() }),
        stillRunning: () => undefined,
        recordMarks: vi.fn(),
        onReverted: vi.fn(),
        ...('acceptedWrite' in view && { acceptedWrite: view.acceptedWrite }),
      };
      // The op itself carries no flag: the run learned of the write after stamping it.
      await performRollback(engine().rollbackDeps(), [movedOp()], state, 'S', previousState(before), [failedUpdate(false)], [], hooks, false, undefined);
      expect(deleted()).toBe(false);
      expect(keptFor('M')).toBe(true);
    });
  }

  it("saves what it left live on its journal segment from the driver's own step saves", async () => {
    const state: Record<string, ResourceState> = {
      Res: record('name-2', { ServiceToken: TOKEN, Name: 'name-2' }),
    };
    const before = { Res: record('name-1', { ServiceToken: TOKEN, Name: 'name-1' }) };
    const e = engine();
    const current = previousState(before);
    const steps = rollbackStepSaves(e as never, 'S', current, state, [movedOp()], [], { current: undefined }, 7);
    await performRollback(e.rollbackDeps(), [movedOp()], state, 'S', current, [retainedOrphan()], [], undefined, true, steps);
    expect(evidence).toContainEqual({
      leftLiveReads: [{ logicalId: 'Res', physicalId: 'name-2', readers: ['N'] }],
    });
    expect(deleted()).toBe(false);
  });

  it('#9641: a failure-free automatic rollback makes the saves and calls main makes', async () => {
    const run = async (off: boolean): Promise<{ order: string[]; saves: number }> => {
      early.off = off;
      calls = [];
      let saves = 0;
      const state: Record<string, ResourceState> = {
        Res: record('name-2', { ServiceToken: TOKEN, Name: 'name-2' }),
        P: ssm('/app/p', 'v2', { dependencies: [] }),
      };
      const before = {
        Res: record('name-1', { ServiceToken: TOKEN, Name: 'name-1' }),
        P: ssm('/app/p', 'v1', { dependencies: [] }),
      };
      const pOp = {
        logicalId: 'P',
        changeType: 'UPDATE',
        resourceType: SSM,
        provisionedBy: 'sdk',
        physicalId: '/app/p',
        properties: { Type: 'String', Value: 'v2' },
        previousState: before.P,
        previousResourceType: SSM,
        wasReplaced: false,
      } as CompletedOperation;
      const e = engine(async () => {
        saves++;
        return 'etag';
      });
      const current = previousState(before);
      const ops = [pOp, movedOp()];
      const steps = rollbackStepSaves(e as never, 'S', current, state, ops, [], { current: undefined }, 7);
      await performRollback(e.rollbackDeps(), ops, state, 'S', current, [], [], undefined, true, steps);
      return { order: [...calls], saves };
    };
    const main = await run(true);
    const now = await run(false);
    expect(now.saves).toBe(main.saves);
    expect([...now.order].sort()).toEqual([...main.order].sort());
    expect(main.order.indexOf('delete Res name-2')).toBeGreaterThan(main.order.indexOf('update P /app/p'));
    expect(now.order.indexOf('delete Res name-2')).toBeLessThan(now.order.indexOf('update P /app/p'));
  });

  it('#9641: sends the moved-off id its Delete after the replay while no step save landed', async () => {
    const state: Record<string, ResourceState> = {
      Res: record('name-2', { ServiceToken: TOKEN, Name: 'name-2' }),
      P: ssm('/app/p', 'v2', { dependencies: [] }),
    };
    const before = {
      Res: record('name-1', { ServiceToken: TOKEN, Name: 'name-1' }),
      P: ssm('/app/p', 'v1', { dependencies: [] }),
    };
    const pOp: CompletedOperation = {
      logicalId: 'P',
      changeType: 'UPDATE',
      resourceType: SSM,
      provisionedBy: 'sdk',
      physicalId: '/app/p',
      properties: { Type: 'String', Value: 'v2' },
      previousState: before.P,
      previousResourceType: SSM,
      wasReplaced: false,
    } as CompletedOperation;
    let failing: number | undefined;
    const e = engine(async (...args: unknown[]) => {
      const body = args[2] as StackState;
      // The save after Res's revert fails, its retry too; a later one lands.
      if (failing === undefined && body.resources?.['Res']?.physicalId === 'name-1') failing = 2;
      if (failing !== undefined && failing > 0) {
        failing--;
        throw new Error('ServiceUnavailable: state bucket');
      }
      return 'etag';
    }, { kind: 'own', etag: 'etag' });
    const current = previousState(before);
    const ops = [pOp, movedOp()];
    const steps = rollbackStepSaves(e as never, 'S', current, state, ops, [], { current: undefined }, 7);
    await performRollback(e.rollbackDeps(), ops, state, 'S', current, [], [], undefined, true, steps);
    expect(failing).toBe(0);
    expect(calls.filter((c) => c.startsWith('update P') || c === 'delete Res name-2')).toEqual([
      'update P /app/p',
      'delete Res name-2',
    ]);
  });

  // #9656: B (a bucket whose identity cannot be read, so no entry lists it) replaced with a copy
  // reading X; its new copy's delete fails, and nothing saves state after that failure.
  const BUCKET = 'AWS::S3::Bucket';
  const bucket = (id: string, deps: string[] = []): ResourceState =>
    record(id, { BucketName: id }, { resourceType: BUCKET, dependencies: deps });
  const param = (id: string): ResourceState => record(id, { Name: id }, { resourceType: SSM });
  const replacedOp = (logicalId: string, prev: ResourceState, to: string, reads: string[]): CompletedOperation => ({
    logicalId,
    changeType: 'UPDATE',
    resourceType: prev.resourceType,
    provisionedBy: 'sdk',
    physicalId: to,
    properties: prev.resourceType === BUCKET ? { BucketName: to } : { Name: to },
    previousState: prev,
    previousResourceType: prev.resourceType,
    oldResourceRetained: false,
    oldDeletedBeforeCreate: false,
    wasReplaced: true,
    reads,
  });
  const failBucketDelete = (): void => {
    vi.mocked(provider.create).mockImplementation(async (logicalId: string, _t: string, props: Record<string, unknown>) => {
      calls.push(`create ${logicalId}`);
      return { physicalId: String(props['BucketName'] ?? props['Name']), attributes: {} };
    });
    vi.mocked(provider.delete).mockImplementation(async (logicalId: string, physicalId: string) => {
      calls.push(`delete ${logicalId} ${physicalId}`);
      if (physicalId === 'b-2') throw new Error('deliberate');
    });
  };
  const leftByB = (logicalId: string, physicalId: string): boolean =>
    evidence.some((e) =>
      ((e as { leftLiveReads?: Array<{ logicalId: string; physicalId: string; leftBy?: Array<{ logicalId: string }> }> })
        .leftLiveReads ?? []
      ).some((r) => r.logicalId === logicalId && r.physicalId === physicalId && (r.leftBy ?? []).some((c) => c.logicalId === 'B'))
    );

  it('saves, after its last step, what a failed delete in that step left live (#9656)', async () => {
    failBucketDelete();
    const state: Record<string, ResourceState> = { X: param('/x-2'), B: bucket('b-2', ['X']) };
    const e = engine();
    const current = previousState({ X: param('/x-2'), B: bucket('b-1') });
    const ops = [replacedOp('B', bucket('b-1'), 'b-2', ['X'])];
    const steps = rollbackStepSaves(e as never, 'S', current, state, ops, [], { current: undefined }, 7);
    await performRollback(e.rollbackDeps(), ops, state, 'S', current, [], [], undefined, true, steps);
    expect(calls).toContain('delete B b-2');
    expect(leftByB('X', '/x-2')).toBe(true);
  });

  it('a failed write of those reads after the last step marks them unsaved (#9656)', async () => {
    failBucketDelete();
    const state: Record<string, ResourceState> = { X: param('/x-2'), B: bucket('b-2', ['X']) };
    const e = engine();
    vi.mocked(e.stateBackend.addRollbackJournalEvidence).mockImplementation(async (_s, _r, ev) => {
      if ((ev as { leftLiveReads?: unknown }).leftLiveReads !== undefined) throw new Error('deliberate write');
      evidence.push(ev);
    });
    const current = previousState({ X: param('/x-2'), B: bucket('b-1') });
    const ops = [replacedOp('B', bucket('b-1'), 'b-2', ['X'])];
    const steps = rollbackStepSaves(e as never, 'S', current, state, ops, [], { current: undefined }, 7);
    await performRollback(e.rollbackDeps(), ops, state, 'S', current, [], [], undefined, true, steps);
    expect(calls).toContain('delete B b-2');
    expect(leftByB('X', '/x-2')).toBe(false);
    expect(steps.readsUnsaved?.()).toBe(true);
  });

  it('saves a read of the copy a row this rollback listed names (#9656)', async () => {
    failBucketDelete();
    const state: Record<string, ResourceState> = { X: param('/x-2'), B: bucket('b-2', ['X']) };
    const e = engine();
    const current = previousState({ X: param('/x-1'), B: bucket('b-1') });
    const ops = [replacedOp('X', param('/x-1'), '/x-2', []), replacedOp('B', bucket('b-1'), 'b-2', ['X'])];
    const steps = rollbackStepSaves(e as never, 'S', current, state, ops, [], { current: undefined }, 7);
    await performRollback(e.rollbackDeps(), ops, state, 'S', current, [], [], undefined, true, steps);
    // X's new copy is kept listed for B; state is back on /x-1, so only the row names /x-2.
    expect(calls).not.toContain('delete X /x-2');
    expect(state['X']?.physicalId).toBe('/x-1');
    expect(leftByB('X', '/x-2')).toBe(true);
  });

  it("a clean rollback's settle carries the reads onto the segment it writes for the ops left", async () => {
    const reads = [{ logicalId: 'Res', physicalId: 'name-2', readers: ['N'] }];
    const kept = await settleJournalAfterCleanRollback(
      engine().rollbackDeps(),
      'S',
      [failedUpdate(true)],
      false,
      undefined,
      () => true,
      undefined,
      reads
    );
    expect(kept).toBe(true);
    const appended = evidence.find((e) => typeof e === 'object' && e !== null && 'appended' in e) as
      | { appended: { reason: string; leftLiveReads?: unknown } }
      | undefined;
    expect(appended?.appended.reason).toBe('auto-rollback-clean');
    expect(appended?.appended.leftLiveReads).toEqual(reads);
  });
});

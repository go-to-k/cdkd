/**
 * go-to-k/cdkd#9514: `cdkd rollback` re-creates the old copy a failed delete-first replacement
 * deleted under the id the record still names. A run stopped at any write after that re-create
 * (another op failing, a kill before the strip, a settle save that does not land) must leave a
 * re-run that neither creates the copy again nor keeps its `destroyUnsettled` mark. Each case
 * records every write of one run, then re-runs from the world as each write left it.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { StackState } from '../../../src/types/state.js';
import type { FailedOperation } from '../../../src/deployment/rollback-executor/types.js';
import type { RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import { readAtKeyRegion } from '../_state-read-double.js';
import { rollbackJournalFake, type RollbackJournalFakeShape } from '../_rollback-journal-fake.js';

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
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));

const provider = vi.hoisted(() => ({
  create: vi.fn(),
  update: vi.fn(),
  delete: vi.fn(),
  readCurrentState: vi.fn(),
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
  getCurrentNestedStackContext: () => undefined,
  withNestedStackContext: (_ctx: unknown, fn: () => unknown) => fn(),
}));
vi.mock('../../../src/provisioning/resource-name.js', () => ({
  fallbackNamePathFor: () => undefined,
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
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import { classifyFailedOp } from '../../../src/deployment/rollback-executor/plan/failed-ops.js';
import { parseRollbackJournal } from '../../../src/types/rollback-journal.js';
import type { RollbackJournal } from '../../../src/types/rollback-journal.js';
import {
  journalRecreateStamp,
  sameJournalSegment,
} from '../../../src/deployment/rollback-executor/recreate-stamp.js';

const REGION = 'us-east-1';
const STACK = 'S';
const TYPE = 'AWS::SNS::Subscription';

const awsFailure = (name: string, message: string, status: number, logicalId: string, physicalId: string) =>
  new ProvisioningError(
    `${name}: ${message}`,
    TYPE,
    logicalId,
    physicalId,
    Object.assign(new Error(message), { name, $metadata: { httpStatusCode: status } })
  );

const rec = (physicalId: string, properties: Record<string, unknown> = { Protocol: 'sqs' }) => ({
  physicalId,
  resourceType: TYPE,
  properties,
  attributes: {},
  dependencies: [],
  provisionedBy: 'sdk' as const,
});

const deleteFirstOp = (): FailedOperation => ({
  logicalId: 'R',
  changeType: 'UPDATE',
  resourceType: TYPE,
  provisionedBy: 'sdk',
  physicalId: 'r-old',
  previousState: rec('r-old'),
  attemptedProperties: { Protocol: 'sqs', FilterPolicy: {} },
  oldDeletedBeforeCreate: true,
  // As the engine journals it: the template dependencies its copy may read.
  reads: [],
});

interface World {
  state: StackState;
  segments: Array<Record<string, unknown>>;
  /** Physical ids AWS holds. */
  live: Set<string>;
  /** Creates sent for an id AWS already held. */
  collisions: number;
}

interface Snapshot {
  after: string;
  state: StackState;
  segments: Array<Record<string, unknown>>;
  live: string[];
}

let world: World;
let snapshots: Snapshot[];
let refuseSave: (state: StackState) => boolean;
let refuseCompletedDelete: boolean;
let failNextRewrite = false;
let confirmOwnWrite = false;

const snap = (after: string): void => {
  snapshots.push({
    after,
    state: structuredClone(world.state),
    segments: structuredClone(world.segments),
    live: [...world.live],
  });
};

function install(withCompletedOp: boolean, withFailedCreate = false): void {
  world = {
    state: {
      version: 9,
      stackName: STACK,
      region: REGION,
      resources: {
        R: rec('r-old'),
        ...(withCompletedOp && { C: rec('c-1') }),
        ...(withFailedCreate && { N: rec('n-1') }),
      },
      outputs: {},
      lastModified: 1,
      destroyUnsettled: { since: 1, inFlight: ['R'], by: 'deploy', markedAt: { R: 1 } },
    } as StackState,
    segments: [
      {
        runId: 'run-1',
        timestamp: 1,
        operations: withCompletedOp
          ? [{ logicalId: 'C', changeType: 'CREATE', resourceType: TYPE, physicalId: 'c-1' }]
          : [],
        failedOperations: [
          ...(withFailedCreate
            ? [{ logicalId: 'N', changeType: 'CREATE', resourceType: TYPE, physicalId: 'n-1' }]
            : []),
          deleteFirstOp(),
        ],
      },
    ],
    live: new Set([...(withCompletedOp ? ['c-1'] : []), ...(withFailedCreate ? ['n-1'] : [])]),
    collisions: 0,
  };
  snapshots = [];
}

function restore(s: Snapshot): void {
  world.state = structuredClone(s.state);
  world.segments = structuredClone(s.segments);
  world.live = new Set(s.live);
}

function wire(): void {
  const backend = {
    ...rollbackJournalFake(),
    getRegistryMarker: vi.fn().mockResolvedValue(null),
    claimRegistryMarker: vi.fn().mockResolvedValue('claimed'),
    lockUnderPrefix: vi.fn().mockResolvedValue(false),
    listTopLevelPrefixes: vi.fn().mockResolvedValue([]),
    recordUnderPrefix: vi.fn().mockResolvedValue('absent'),
    listStacks: vi.fn().mockResolvedValue([{ stackName: STACK, region: REGION }]),
    listRawKeys: vi.fn().mockResolvedValue([]),
    getState: vi.fn(async () => readAtKeyRegion(structuredClone(world.state), REGION)),
    loadRollbackJournal: vi.fn(async () =>
      (
      world.segments.length === 0
        ? null
        : {
            journalVersion: 1,
            stackName: STACK,
            region: REGION,
            segments: structuredClone(world.segments),
          }
      ) as unknown as RollbackJournal | null
    ),
    saveState: vi.fn(async (_stack: string, _region: string, state: StackState) => {
      if (refuseSave(state)) throw new Error('AccessDenied: cannot write the state');
      world.state = structuredClone(state);
      snap('save');
      return 'etag';
    }),
    ...(confirmOwnWrite && {
      readOwnStateWrite: vi.fn(async () => ({ kind: 'own', etag: 'etag-own' })),
    }),
    stackRef: (stack: string, region: string) => `${stack} (${region})`,
    addRollbackJournalEvidence: vi.fn(async () => undefined),
    popRollbackJournalSegment: vi.fn(async () => {
      world.segments.pop();
      snap('pop');
      return world.segments.length;
    }),
    setRollbackJournalFailedOperations: vi.fn(async (_s: string, _r: string, ops: unknown[]) => {
      const segment = world.segments.at(-1)!;
      if (ops.length === 0) delete segment['failedOperations'];
      else segment['failedOperations'] = structuredClone(ops);
      snap('strip');
    }),
    rewriteRollbackJournalFailedOperations: vi.fn(
      async (
        _s: string,
        _r: string,
        rewrite: (op: FailedOperation, segment: RollbackJournalSegment) => FailedOperation | null
      ) => {
        if (failNextRewrite) {
          failNextRewrite = false;
          throw new Error('SlowDown');
        }
        let changed = 0;
        for (const segment of world.segments) {
          const ops = (segment['failedOperations'] as FailedOperation[] | undefined) ?? [];
          const next = ops.flatMap((op) => {
            const out = rewrite(op, segment as unknown as RollbackJournalSegment);
            if (out !== op) changed++;
            return out === null ? [] : [structuredClone(out)];
          });
          segment['failedOperations'] = next;
        }
        snap('stamp');
        return changed;
      }
    ),
    deleteState: vi.fn().mockResolvedValue(undefined),
    deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
  } satisfies RollbackJournalFakeShape;
  setupMock.mockResolvedValue({
    stateBackend: { ...backend, prefix: 'cdkd' },
    lockManager: {
      acquireLockWithRetry: vi.fn().mockResolvedValue(undefined),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    },
    awsClients: {},
    region: REGION,
    bucket: 'b',
    prefix: 'cdkd',
    exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
    dispose: vi.fn(),
  });
}

let revertFailed = false;
const run = async (): Promise<unknown> => {
  wire();
  return await rollbackCommand(STACK, {
    yes: true,
    stateBucket: 'b',
    region: REGION,
    ...(revertFailed && { revertFailed: true }),
  } as unknown as Parameters<typeof rollbackCommand>[1]).then(
    () => undefined,
    (error: unknown) => error
  );
};

const markNames = (id: string): boolean =>
  (world.state.destroyUnsettled?.inFlight ?? []).includes(id);

beforeEach(() => {
  vi.clearAllMocks();
  refuseSave = () => false;
  refuseCompletedDelete = false;
  failNextRewrite = false;
  confirmOwnWrite = false;
  revertFailed = false;
  provider.create.mockImplementation(async (logicalId: string) => {
    if (world.live.has('r-old')) {
      world.collisions++;
      throw awsFailure('InvalidParameterException', 'Subscription already exists', 400, logicalId, 'r-old');
    }
    world.live.add('r-old');
    snap('create');
    return { physicalId: 'r-old', attributes: {} };
  });
  provider.delete.mockImplementation(async (logicalId: string, physicalId: string) => {
    if (refuseCompletedDelete && physicalId === 'c-1') {
      throw awsFailure('ValidationError', 'the delete was refused', 400, logicalId, physicalId);
    }
    world.live.delete(physicalId);
  });
  provider.readCurrentState.mockImplementation(async (physicalId: string) =>
    world.live.has(physicalId) ? { Protocol: 'sqs' } : RESOURCE_NOT_FOUND
  );
});

/** The first run's stops: another op failing, the settle's save not landing, or none. */
const firstRunStops = [
  { name: 'runs clean', completed: false, failCompleted: false, settleUnsaved: false, failedCreate: false },
  { name: 'runs clean beside a completed op', completed: true, failCompleted: false, settleUnsaved: false, failedCreate: false },
  { name: "fails on the completed op's revert", completed: true, failCompleted: true, settleUnsaved: false, failedCreate: false },
  { name: "has the settle's save refused", completed: false, failCompleted: false, settleUnsaved: true, failedCreate: false },
  { name: 'strips a handled failed create beside it', completed: true, failCompleted: true, settleUnsaved: false, failedCreate: true },
] as const;

describe('a copy cdkd rollback re-created under its old id is created once (#9514)', () => {
  for (const stop of firstRunStops) {
    it(`re-runs from every write of a first run that ${stop.name}`, async () => {
      install(stop.completed, stop.failedCreate);
      revertFailed = stop.failedCreate;
      refuseCompletedDelete = stop.failCompleted;
      refuseSave = stop.settleUnsaved ? (state) => state.destroyUnsettled === undefined : () => false;
      await run();
      expect(provider.create).toHaveBeenCalledTimes(1);
      const writes = [...snapshots];
      const created = writes.findIndex((s) => s.after === 'create');
      expect(created).toBeGreaterThanOrEqual(0);
      // The step's save, then the stamp: the record names the copy before the journal says so.
      expect(writes.slice(created + 1, created + 3).map((w) => w.after)).toEqual(['save', 'stamp']);
      // Every kill point from the stamp on (create to stamp is the documented residual).
      const killPoints = writes.slice(created + 2);
      expect(killPoints.length).toBeGreaterThanOrEqual(stop.failCompleted || stop.settleUnsaved ? 1 : 3);
      for (const point of killPoints) {
        restore(point);
        world.collisions = 0;
        refuseCompletedDelete = false;
        refuseSave = () => false;
        for (let attempt = 0; attempt < 2 && world.segments.length > 0; attempt++) await run();
        expect({ after: point.after, collisions: world.collisions }).toEqual({
          after: point.after,
          collisions: 0,
        });
        expect(world.segments).toEqual([]);
        expect(world.live.has('r-old')).toBe(true);
        expect(world.state.resources['R']?.physicalId).toBe('r-old');
        expect(markNames('R')).toBe(false);
      }
    });
  }

  it("keeps the op journaled, stamped, until the settle's save lands", async () => {
    install(false);
    refuseSave = (state) => state.destroyUnsettled === undefined;
    expect(await run()).toBeInstanceOf(Error);
    const journaled = world.segments.at(-1)?.['failedOperations'] as FailedOperation[];
    expect(journaled.map((op) => [op.logicalId, op.recreatedPhysicalId])).toEqual([['R', 'r-old']]);
    refuseSave = () => false;
    expect(await run()).toBeUndefined();
    expect(provider.create).toHaveBeenCalledTimes(1);
    expect(world.segments).toEqual([]);
    expect(markNames('R')).toBe(false);
  });

  it('stamps nothing while the step save naming the copy has not landed', async () => {
    install(true);
    refuseCompletedDelete = true;
    // A save that fails and is retried over its own write, so the run is not a declined rewrite.
    confirmOwnWrite = true;
    refuseSave = (state) => state.resources['R']?.attributes?.['Arn'] === 'arn:new';
    provider.create.mockImplementation(async () => {
      world.live.add('r-old');
      return { physicalId: 'r-old', attributes: { Arn: 'arn:new' } };
    });
    await run();
    const journaled = world.segments.at(-1)?.['failedOperations'] as FailedOperation[];
    expect(journaled.map((op) => op.recreatedPhysicalId)).toEqual([undefined]);
  });

  it('adds no journal rewrite once the stamp landed', async () => {
    install(true);
    refuseCompletedDelete = true;
    await run();
    expect(snapshots.filter((w) => w.after === 'stamp')).toHaveLength(1);
    expect(snapshots.filter((w) => w.after === 'strip')).toHaveLength(0);
  });

  it('re-runs from every write after a lost stamp with no create and no mark left (#9548)', async () => {
    install(false);
    failNextRewrite = true;
    expect(await run()).toBeUndefined();
    expect(provider.create).toHaveBeenCalledTimes(1);
    const created = snapshots.findIndex((w) => w.after === 'create');
    const points = snapshots.slice(created + 2).filter((w) => w.segments.length > 0);
    // The strip writes the stamp the lost write held, with the op kept for the settle.
    expect(points.map((w) => w.after)).toContain('strip');
    for (const point of points) {
      restore(point);
      world.collisions = 0;
      expect({ after: point.after, error: await run() }).toEqual({ after: point.after, error: undefined });
      expect({ after: point.after, collisions: world.collisions, marked: markNames('R') }).toEqual({
        after: point.after,
        collisions: 0,
        marked: false,
      });
      expect(world.segments).toEqual([]);
    }
  });

  it('writes a stamp whose own write failed with the next rewrite of the segment', async () => {
    install(true);
    refuseCompletedDelete = true;
    failNextRewrite = true;
    await run();
    expect(failNextRewrite).toBe(false);
    const journaled = world.segments.at(-1)?.['failedOperations'] as FailedOperation[];
    expect(journaled.map((op) => [op.logicalId, op.recreatedPhysicalId])).toEqual([['R', 'r-old']]);
    refuseCompletedDelete = false;
    expect(await run()).toBeUndefined();
    expect(world.collisions).toBe(0);
    expect(provider.create).toHaveBeenCalledTimes(1);
  });

  it("stamps only the replayed segment's op, not an older segment's op of the same resource", async () => {
    install(false);
    world.segments.unshift({
      runId: 'run-0',
      timestamp: 0,
      operations: [],
      failedOperations: [deleteFirstOp()],
    });
    refuseSave = (state) => state.destroyUnsettled === undefined;
    await run();
    expect(
      world.segments.map((seg) =>
        ((seg['failedOperations'] as FailedOperation[] | undefined) ?? []).map(
          (op) => op.recreatedPhysicalId
        )
      )
    ).toEqual([[undefined], ['r-old']]);
  });

  it('a re-run leaves a stamped copy another command deleted to the next deploy', async () => {
    install(false);
    refuseSave = (state) => state.destroyUnsettled === undefined;
    await run();
    world.live.delete('r-old');
    refuseSave = () => false;
    expect(await run()).toBeUndefined();
    expect(provider.create).toHaveBeenCalledTimes(1);
    expect(markNames('R')).toBe(true);
  });

  it('an unstamped journal (an older binary, or a stamp that did not land) re-creates as before', async () => {
    install(false);
    world.live.clear();
    expect(await run()).toBeUndefined();
    expect(provider.create).toHaveBeenCalledTimes(1);
    expect(world.collisions).toBe(0);
  });
});

describe('the stamp classifies only the copy it names (#9514)', () => {
  const op = (stamp?: string): FailedOperation => ({
    ...deleteFirstOp(),
    ...(stamp !== undefined && { recreatedPhysicalId: stamp }),
  });
  const cases: Array<[string, FailedOperation, ReturnType<typeof rec> | undefined, string]> = [
    ['unstamped', op(), rec('r-old'), 'recreate-failed-replaced-deleted'],
    ['stamped with the record id', op('r-old'), rec('r-old'), 'skip-failed-noop'],
    ['stamped with another id', op('r-x'), rec('r-old'), 'recreate-failed-replaced-deleted'],
    ['stamped, record of another type', op('r-old'), { ...rec('r-old'), resourceType: 'AWS::SQS::Queue' }, 'recreate-failed-replaced-deleted'],
    ['stamped, empty', op(''), rec('r-old'), 'recreate-failed-replaced-deleted'],
    [
      'stamped with the record id, which is not the op id',
      { ...op('r-x'), physicalId: 'r-old2' },
      rec('r-x', { Protocol: 'http' }),
      'skip-failed-mismatch',
    ],
  ];
  for (const [name, failed, record, expected] of cases) {
    it(name, () => {
      expect(classifyFailedOp(failed, record ? { R: record } : {})).toBe(expected);
    });
  }

  it('a stamp on an op the deploy did not delete first changes nothing', () => {
    const plain: FailedOperation = { ...op('r-old'), oldDeletedBeforeCreate: false };
    expect(classifyFailedOp(plain, { R: rec('r-old') })).toBe(
      classifyFailedOp({ ...plain, recreatedPhysicalId: undefined }, { R: rec('r-old') })
    );
  });

  it('the journal parser refuses a malformed stamp and reads an absent one', () => {
    const journal = (stamp: unknown) => ({
      journalVersion: 1,
      stackName: STACK,
      region: REGION,
      segments: [
        {
          timestamp: 1,
          operations: [],
          failedOperations: [{ ...deleteFirstOp(), ...(stamp !== undefined && { recreatedPhysicalId: stamp }) }],
        },
      ],
    });
    expect(() => parseRollbackJournal(JSON.stringify(journal(undefined)), STACK)).not.toThrow();
    expect(() => parseRollbackJournal(JSON.stringify(journal('r-old')), STACK)).not.toThrow();
    expect(() => parseRollbackJournal(JSON.stringify(journal('')), STACK)).toThrow(/recreatedPhysicalId/);
    expect(() => parseRollbackJournal(JSON.stringify(journal(7)), STACK)).toThrow(/recreatedPhysicalId/);
  });
});

describe('journalRecreateStamp writes only the op of its segment (#9514)', () => {
  const segments = (): Array<{ runId: string; timestamp: number; failedOperations: FailedOperation[] }> => [
    { runId: 'a', timestamp: 1, failedOperations: [deleteFirstOp()] },
    { runId: 'b', timestamp: 2, failedOperations: [deleteFirstOp(), { ...deleteFirstOp(), logicalId: 'Q' }] },
  ];
  const backendOver = (held: ReturnType<typeof segments>) => ({
    rewriteRollbackJournalFailedOperations: vi.fn(
      async (
        _s: string,
        _r: string,
        rewrite: (op: FailedOperation, segment: RollbackJournalSegment) => FailedOperation | null
      ) => {
        for (const segment of held) {
          segment.failedOperations = segment.failedOperations.map(
            (o) => rewrite(o, segment as unknown as RollbackJournalSegment)!
          );
        }
        return 0;
      }
    ),
  });

  it('stamps the matching op of the matching segment, and the op in memory', async () => {
    const held = segments();
    const warn = vi.fn();
    const inMemory = deleteFirstOp();
    const stamp = journalRecreateStamp(
      { backend: backendOver(held), stackName: STACK, region: REGION, logger: { warn }, saved: () => true },
      (segment) => segment.runId === 'b'
    );
    expect(await stamp(inMemory, 'r-old')).toBe(true);
    expect(inMemory.recreatedPhysicalId).toBe('r-old');
    expect(held.map((s) => s.failedOperations.map((o) => o.recreatedPhysicalId))).toEqual([
      [undefined],
      ['r-old', undefined],
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('finds the loaded segment again by its run and timestamp only', () => {
    const ours = sameJournalSegment({ runId: 'b', timestamp: 2 });
    const seg = (runId: string | undefined, timestamp: number) =>
      ({ runId, timestamp, operations: [] }) as unknown as RollbackJournalSegment;
    expect(ours(seg('b', 2))).toBe(true);
    expect(ours(seg('b', 1))).toBe(false);
    expect(ours(seg('a', 2))).toBe(false);
    expect(ours(seg(undefined, 2))).toBe(false);
    expect(sameJournalSegment({ timestamp: 2 })(seg(undefined, 2))).toBe(true);
  });

  for (const [name, change] of [
    ['an op the deploy did not delete first', { oldDeletedBeforeCreate: false }],
    ['a CREATE', { changeType: 'CREATE' as const }],
    ['a re-create under a new id', { physicalId: 'r-other' }],
  ] as const) {
    it(`stamps nothing, in memory or in the journal, for ${name}`, async () => {
      const held = segments();
      const inMemory = { ...deleteFirstOp(), ...change } as FailedOperation;
      const backend = backendOver(held);
      const stamp = journalRecreateStamp(
        { backend, stackName: STACK, region: REGION, logger: { warn: vi.fn() }, saved: () => true },
        () => true
      );
      expect(await stamp(inMemory, 'r-old')).toBe(false);
      expect(inMemory.recreatedPhysicalId).toBeUndefined();
      expect(backend.rewriteRollbackJournalFailedOperations).not.toHaveBeenCalled();
    });
  }

  it('stamps nothing while the step save has not landed', async () => {
    const backend = backendOver(segments());
    const inMemory = deleteFirstOp();
    const stamp = journalRecreateStamp(
      { backend, stackName: STACK, region: REGION, logger: { warn: vi.fn() }, saved: () => false },
      () => true
    );
    expect(await stamp(inMemory, 'r-old')).toBe(false);
    expect(inMemory.recreatedPhysicalId).toBeUndefined();
    expect(backend.rewriteRollbackJournalFailedOperations).not.toHaveBeenCalled();
  });

  it('leaves a journaled op of another kind or id of the same resource unstamped', async () => {
    const held = [
      {
        runId: 'b',
        timestamp: 2,
        failedOperations: [
          { ...deleteFirstOp(), oldDeletedBeforeCreate: false },
          { ...deleteFirstOp(), changeType: 'CREATE' as const },
          { ...deleteFirstOp(), physicalId: 'r-other' },
          deleteFirstOp(),
        ],
      },
    ];
    const stamp = journalRecreateStamp(
      {
        backend: backendOver(held),
        stackName: STACK,
        region: REGION,
        logger: { warn: vi.fn() },
        saved: () => true,
      },
      () => true
    );
    expect(await stamp(deleteFirstOp(), 'r-old')).toBe(true);
    expect(held[0]!.failedOperations.map((o) => o.recreatedPhysicalId)).toEqual([
      undefined,
      undefined,
      undefined,
      'r-old',
    ]);
  });

  it('answers false when no journaled op matches, the journal is not writable, or the write fails', async () => {
    const warn = vi.fn();
    const target = { stackName: STACK, region: REGION, logger: { warn }, saved: () => true };
    expect(
      await journalRecreateStamp({ ...target, backend: backendOver(segments()) }, () => false)(
        deleteFirstOp(),
        'r-old'
      )
    ).toBe(false);
    const unwritable = backendOver(segments());
    expect(
      await journalRecreateStamp(
        { ...target, backend: unwritable, writable: () => false },
        () => true
      )(deleteFirstOp(), 'r-old')
    ).toBe(false);
    expect(unwritable.rewriteRollbackJournalFailedOperations).not.toHaveBeenCalled();
    const failing = {
      rewriteRollbackJournalFailedOperations: vi.fn().mockRejectedValue(new Error('SlowDown')),
    };
    expect(
      await journalRecreateStamp({ ...target, backend: failing }, () => true)(deleteFirstOp(), 'r-old')
    ).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

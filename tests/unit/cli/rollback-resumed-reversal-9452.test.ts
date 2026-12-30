/**
 * go-to-k/cdkd#9452: a completed reversal `cdkd rollback` finished is stamped in its journal
 * segment once its step's save landed. A re-run after the settle's save failed classifies the op
 * done, and the stamp lets it note the restored copy for the settle again, so the segment does not
 * pop with the mark kept. Driven through the real command and the real executor.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { StackState } from '../../../src/types/state.js';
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
  withNestedStackContext: (_ctx: unknown, fn: () => unknown) => fn(),
  getCurrentNestedStackContext: () => undefined,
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
import type { RollbackJournal } from '../../../src/types/rollback-journal.js';

const REGION = 'us-east-1';
const STACK = 'S';
const TYPE = 'AWS::SNS::Subscription';

/** What a provider throws: its wrapper around the SDK error, as the real call does. */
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

const deleteFirstOp = () => ({
  logicalId: 'R',
  changeType: 'UPDATE',
  resourceType: TYPE,
  provisionedBy: 'sdk',
  physicalId: 'r-old',
  previousState: rec('r-old'),
  attemptedProperties: { Protocol: 'sqs', FilterPolicy: {} },
  oldDeletedBeforeCreate: true,
});

interface World {
  state: StackState;
  segments: Array<Record<string, unknown>>;
  saved: StackState[];
  pops: number;
  /** The body saved last when each pop ran. */
  atPop: Array<StackState | undefined>;
}

let world: World;
let refuseSave: (state: StackState) => boolean;
let confirmOwnWrite: boolean;
let failStamp: boolean;
let stampWrites = 0;

function install(
  opts: {
    resources?: StackState['resources'];
    inFlight?: string[];
    operations?: unknown[];
    failedOperations?: unknown[];
    /** Oldest first; replaces the one segment `operations` / `failedOperations` build. */
    segments?: Array<Record<string, unknown>>;
  } = {}
): void {
  world = {
    state: {
      version: 9,
      stackName: STACK,
      region: REGION,
      resources: opts.resources ?? { R: rec('r-old') },
      outputs: {},
      lastModified: 1,
      destroyUnsettled: {
        since: 1,
        inFlight: opts.inFlight ?? ['R'],
        by: 'deploy',
        markedAt: Object.fromEntries((opts.inFlight ?? ['R']).map((id) => [id, 1])),
      },
    } as StackState,
    segments: opts.segments ?? [
      {
        runId: 'run-1',
        timestamp: 1,
        operations: opts.operations ?? [],
        failedOperations: opts.failedOperations ?? [deleteFirstOp()],
      },
    ],
    saved: [],
    pops: 0,
    atPop: [],
  };
}

/** Each run reads the state and journal the previous one left. */
function wire(): void {
  const save = async (_stack: string, _region: string, state: StackState) => {
    if (refuseSave(state)) throw new Error('AccessDenied: cannot write the state');
    world.saved.push(structuredClone(state));
    world.state = structuredClone(state);
    return `etag-${world.saved.length + 1}`;
  };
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
    saveState: vi.fn(save),
    ...(confirmOwnWrite && {
      readOwnStateWrite: vi.fn(async () => ({ kind: 'own', etag: 'etag-own' })),
    }),
    stackRef: (stack: string, region: string) => `${stack} (${region})`,
    addRollbackJournalEvidence: vi.fn(async () => undefined),
    popRollbackJournalSegment: vi.fn(async () => {
      world.atPop.push(world.saved.at(-1));
      world.pops++;
      world.segments.pop();
      return world.segments.length;
    }),
    setRollbackJournalFailedOperations: vi.fn(async (_s: string, _r: string, ops: unknown[]) => {
      const segment = world.segments.at(-1)!;
      segment['failedOperations'] = structuredClone(ops);
    }),
    rewriteRollbackJournalFailedOperations: vi.fn(
      async (_s: string, _r: string, rewrite: (op: never, segment: never) => unknown) => {
        for (const segment of world.segments) {
          const ops = (segment['failedOperations'] as never[] | undefined) ?? [];
          segment['failedOperations'] = ops.map((op) => structuredClone(rewrite(op, segment as never)));
        }
        return 0;
      }
    ),
    rewriteRollbackJournalOperations: vi.fn(
      async (_s: string, _r: string, rewrite: (op: never, segment: never) => unknown) => {
        stampWrites++;
        if (failStamp) throw new Error('SlowDown: please reduce your request rate');
        for (const segment of world.segments) {
          const ops = (segment['operations'] as never[] | undefined) ?? [];
          segment['operations'] = ops.map((op) => structuredClone(rewrite(op, segment as never)));
        }
        return 0;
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

const run = async (revertFailed = false): Promise<unknown> => {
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

const journaledFailedIds = (): string[] =>
  ((world.segments.at(-1)?.['failedOperations'] as Array<{ logicalId: string }>) ?? []).map(
    (op) => op.logicalId
  );

const reversal = () => ({
  logicalId: 'X',
  changeType: 'UPDATE',
  resourceType: TYPE,
  provisionedBy: 'sdk',
  physicalId: 'x-new',
  properties: { Protocol: 'sqs' },
  previousState: rec('x-old'),
});

const journaledOp = (logicalId = 'X'): Record<string, unknown> =>
  (world.segments.at(-1)?.['operations'] as Array<Record<string, unknown>>).find(
    (op) => op['logicalId'] === logicalId
  )!;

/** The first run reverses X and its settle's save does not land. */
async function interruptedSettle(): Promise<void> {
  install({ resources: { X: rec('x-new') }, inFlight: ['X'], operations: [reversal()], failedOperations: [] });
  refuseSave = (state) => state.destroyUnsettled === undefined;
  expect(await run()).toBeInstanceOf(Error);
  expect(world.pops).toBe(0);
  expect(world.state.resources['X']?.physicalId).toBe('x-old');
  expect(world.state.destroyUnsettled?.inFlight).toEqual(['X']);
  refuseSave = () => false;
  provider.create.mockClear();
  provider.readCurrentState.mockClear();
}

describe('a re-run settles what a completed reversal of an earlier run re-created (#9452)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    refuseSave = () => false;
    confirmOwnWrite = false;
    failStamp = false;
    provider.create.mockResolvedValue({ physicalId: 'x-old', attributes: {} });
    provider.delete.mockResolvedValue(undefined);
    provider.readCurrentState.mockResolvedValue({ Protocol: 'sqs' });
  });

  it('stamps the reversal once its step save landed, and once more when its delete lands (#9579)', async () => {
    stampWrites = 0;
    await interruptedSettle();
    expect(journaledOp()['reversal']).toEqual({
      newCopy: 'deleted',
      newCopyId: 'x-new',
      oldCopy: 'recreated',
      newCopyDeleted: 'after',
    });
    expect(stampWrites).toBe(2);
  });

  it('a re-run notes the restored copy again and pops the segment with the mark settled', async () => {
    await interruptedSettle();
    expect(await run()).toBeUndefined();
    expect(provider.create).not.toHaveBeenCalled();
    expect(world.pops).toBe(1);
    expect(world.atPop[0]).not.toHaveProperty('destroyUnsettled');
    expect(world.state).not.toHaveProperty('destroyUnsettled');
  });

  it('a re-run keeps the mark when AWS no longer holds the restored copy', async () => {
    await interruptedSettle();
    provider.readCurrentState.mockResolvedValue(RESOURCE_NOT_FOUND);
    expect(await run()).toBeUndefined();
    expect(world.state.destroyUnsettled?.inFlight).toEqual(['X']);
  });

  it('without the stamp (an older journal, or its write failed) a re-run reads nothing and keeps the mark', async () => {
    failStamp = true;
    await interruptedSettle();
    expect(journaledOp()).not.toHaveProperty('reversal');
    expect(await run()).toBeUndefined();
    expect(provider.readCurrentState).not.toHaveBeenCalled();
    expect(world.pops).toBe(1);
    expect(world.state.destroyUnsettled?.inFlight).toEqual(['X']);
  });

  it("stamps after a later op's save carries the restored record its own saves failed to land", async () => {
    install({
      resources: { X: rec('x-new'), C: rec('c-1') },
      inFlight: ['X'],
      operations: [
        { logicalId: 'C', changeType: 'CREATE', resourceType: TYPE, physicalId: 'c-1' },
        reversal(),
      ],
      failedOperations: [],
    });
    // Every save fails until the one marking C's delete: X's own saves all fail.
    confirmOwnWrite = true;
    let cMarked = false;
    refuseSave = (state) => {
      cMarked ||= (state.destroyUnsettled?.inFlight ?? []).includes('C');
      return state.destroyUnsettled === undefined || !cMarked;
    };
    expect(await run()).toBeInstanceOf(Error);
    expect(world.saved.at(-1)?.resources['X']?.physicalId).toBe('x-old');
    expect(journaledOp('X')['reversal']).toEqual({ newCopy: 'deleted', newCopyId: 'x-new', oldCopy: 'recreated' });
  });

  it("stamps only the replayed segment's op, not an identical op of an older segment", async () => {
    install({
      resources: { X: rec('x-new') },
      inFlight: ['X'],
      segments: [
        { runId: 'run-0', timestamp: 0, operations: [reversal()], failedOperations: [] },
        { runId: 'run-1', timestamp: 1, operations: [reversal()], failedOperations: [] },
      ],
    });
    refuseSave = (state) => state.destroyUnsettled === undefined;
    expect(await run()).toBeInstanceOf(Error);
    expect(world.segments.map((s) => (s['operations'] as Array<Record<string, unknown>>)[0]!['reversal'])).toEqual([
      undefined,
      { newCopy: 'deleted', newCopyId: 'x-new', oldCopy: 'recreated', newCopyDeleted: 'after' },
    ]);
  });

  it('stamps after the step save naming the restored copy landed, though a later save fails', async () => {
    install({ resources: { X: rec('x-new') }, inFlight: ['X'], operations: [reversal()], failedOperations: [] });
    let landed = 0;
    refuseSave = (state) => state.resources['X']?.physicalId === 'x-old' && landed++ > 0;
    expect(await run()).toBeInstanceOf(Error);
    expect(provider.delete).not.toHaveBeenCalled();
    expect(journaledOp()['reversal']).toEqual({ newCopy: 'deleted', newCopyId: 'x-new', oldCopy: 'recreated' });
  });

  it('stamps nothing when the step save naming the restored copy did not land', async () => {
    install({ resources: { X: rec('x-new') }, inFlight: ['X'], operations: [reversal()], failedOperations: [] });
    refuseSave = (state) => state.resources['X']?.physicalId === 'x-old';
    expect(await run()).toBeInstanceOf(Error);
    expect(provider.create).toHaveBeenCalledTimes(1);
    expect(journaledOp()).not.toHaveProperty('reversal');
  });
});

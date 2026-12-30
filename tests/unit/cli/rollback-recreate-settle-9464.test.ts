/**
 * go-to-k/cdkd#9464: `cdkd rollback` re-creates the old resource a failed delete-first
 * replacement deleted, and once the segment is clean drops it from the `destroyUnsettled`
 * marker before the segment is popped. A failed or refused save of that settle keeps the
 * segment, and the op with it, so a re-run recognises the restored copy and settles it.
 * Driven through the real command and the real executor.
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
import { replayDeleteMarks } from '../../../src/deployment/rollback-executor/replay-delete-marks.js';
import {
  markerAfterRemovals,
  markerWithRemovals,
} from '../../../src/state/destroy-unsettled.js';
import { destroyMarkerNow } from '../../../src/cli/commands/destroy-runner/unsettled-marker.js';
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
  // As the engine journals it: the template dependencies its copy may read.
  reads: [],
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

describe('cdkd rollback settles the marker of a resource it re-created (#9464)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    refuseSave = () => false;
    confirmOwnWrite = false;
    provider.create.mockResolvedValue({ physicalId: 'r-new', attributes: {} });
    provider.delete.mockResolvedValue(undefined);
    provider.readCurrentState.mockResolvedValue({ Protocol: 'sqs' });
  });

  it('drops the re-created id from the marker in a save before the pop', async () => {
    install();
    expect(await run()).toBeUndefined();
    expect(provider.create).toHaveBeenCalledTimes(1);
    expect(world.state.resources['R']?.physicalId).toBe('r-new');
    expect(world.state).not.toHaveProperty('destroyUnsettled');
    expect(world.pops).toBe(1);
    expect(world.atPop[0]).not.toHaveProperty('destroyUnsettled');
  });

  it('keeps a suspect the re-create does not name', async () => {
    install({ resources: { R: rec('r-old'), Q: rec('q-1') }, inFlight: ['Q', 'R'] });
    expect(await run()).toBeUndefined();
    expect(world.state.destroyUnsettled?.inFlight).toEqual(['Q']);
    expect(world.pops).toBe(1);
  });

  it('keeps the mark while another op of the segment failed', async () => {
    install({
      resources: { R: rec('r-old'), C: rec('c-1') },
      operations: [
        { logicalId: 'C', changeType: 'CREATE', resourceType: TYPE, physicalId: 'c-1' },
      ],
    });
    provider.delete.mockRejectedValue(awsFailure('ValidationError', 'the delete was refused', 400, 'C', 'c-1'));
    expect(await run()).toBeInstanceOf(Error);
    expect(world.state.resources['R']?.physicalId).toBe('r-new');
    expect(world.state.destroyUnsettled?.inFlight).toContain('R');
    expect(world.pops).toBe(0);
  });

  for (const [how, own] of [
    ['fails', true],
    ['is refused', false],
  ] as const) {
    it(`keeps the segment and its op when the settle's save ${how}`, async () => {
      install();
      confirmOwnWrite = own;
      refuseSave = (state) => state.destroyUnsettled === undefined;
      expect(await run()).toBeInstanceOf(Error);
      expect(provider.create).toHaveBeenCalledTimes(1);
      expect(world.pops).toBe(0);
      expect(world.state.resources['R']?.physicalId).toBe('r-new');
      expect(world.state.destroyUnsettled?.inFlight).toEqual(['R']);
      expect(journaledFailedIds()).toEqual(['R']);
    });
  }

  it('a re-run after an unsaved settle recognises the restored copy and settles it', async () => {
    install();
    refuseSave = (state) => state.destroyUnsettled === undefined;
    expect(await run()).toBeInstanceOf(Error);
    refuseSave = () => false;
    provider.create.mockClear();
    expect(await run()).toBeUndefined();
    expect(provider.create).not.toHaveBeenCalled();
    expect(world.state.resources['R']?.physicalId).toBe('r-new');
    expect(world.state).not.toHaveProperty('destroyUnsettled');
    expect(world.pops).toBe(1);
    expect(world.atPop[0]).not.toHaveProperty('destroyUnsettled');
  });

  it('a re-run after a kill between the re-create and the settle settles it', async () => {
    install({ resources: { R: rec('r-new') } });
    expect(await run()).toBeUndefined();
    expect(provider.create).not.toHaveBeenCalled();
    expect(world.state).not.toHaveProperty('destroyUnsettled');
    expect(world.pops).toBe(1);
  });

  it('a re-run keeps the mark when AWS no longer holds the restored copy', async () => {
    install({ resources: { R: rec('r-new') } });
    provider.readCurrentState.mockResolvedValue(RESOURCE_NOT_FOUND);
    expect(await run()).toBeUndefined();
    expect(provider.create).not.toHaveBeenCalled();
    expect(world.state.destroyUnsettled?.inFlight).toEqual(['R']);
  });

  it('a re-run keeps the mark when AWS cannot read the restored copy', async () => {
    install({ resources: { R: rec('r-new') } });
    provider.readCurrentState.mockRejectedValue(
      Object.assign(new Error('User is not authorized'), {
        name: 'AccessDeniedException',
        $metadata: { httpStatusCode: 403 },
      })
    );
    expect(await run()).toBeUndefined();
    expect(world.state.destroyUnsettled?.inFlight).toEqual(['R']);
  });

  it("a re-run reads nothing and keeps a destroy's mark of the restored copy", async () => {
    install({ resources: { R: rec('r-new') } });
    world.state.destroyUnsettled = destroyMarkerNow(
      2,
      undefined,
      world.state.resources,
      { inFlight: new Set(['R']), settled: new Set(), notGone: new Set() }
    );
    expect(await run()).toBeUndefined();
    expect(provider.readCurrentState).not.toHaveBeenCalled();
    expect(world.state.destroyUnsettled?.inFlight).toEqual(['R']);
  });

  it("a re-run reads nothing and keeps a later deploy's mark of the restored copy", async () => {
    install({ resources: { R: rec('r-new') } });
    world.state.destroyUnsettled = markerWithRemovals(world.state.destroyUnsettled, ['R'], 4);
    expect(await run()).toBeUndefined();
    expect(provider.readCurrentState).not.toHaveBeenCalled();
    expect(world.state.destroyUnsettled?.inFlight).toEqual(['R']);
  });

  it('a re-run keeps the mark a later deploy wrote again for a suspect it already held', async () => {
    install({ resources: { R: rec('r-new') } });
    // A removal pass's force-quit flush over the marker it started from: its since stays 1.
    world.state.destroyUnsettled = markerAfterRemovals(
      world.state.destroyUnsettled,
      ['R'],
      world.state.resources,
      4
    );
    expect(world.state.destroyUnsettled?.since).toBe(1);
    expect(await run()).toBeUndefined();
    expect(provider.readCurrentState).not.toHaveBeenCalled();
    expect(world.state.destroyUnsettled?.inFlight).toEqual(['R']);
  });

  it('a re-run declines a mark an older binary wrote with no stamp', async () => {
    install({ resources: { R: rec('r-new') } });
    world.state.destroyUnsettled = { since: 1, inFlight: ['R'], by: 'deploy' };
    expect(await run()).toBeUndefined();
    expect(provider.readCurrentState).not.toHaveBeenCalled();
    expect(world.state.destroyUnsettled?.inFlight).toEqual(['R']);
  });

  it("a re-run settles the restored copy after the first run's own delete failed elsewhere", async () => {
    install({
      resources: { R: rec('r-old'), C: rec('c-1') },
      operations: [
        { logicalId: 'C', changeType: 'CREATE', resourceType: TYPE, physicalId: 'c-1' },
      ],
    });
    provider.delete.mockRejectedValue(
      awsFailure('ValidationError', 'the delete was refused', 400, 'C', 'c-1')
    );
    expect(await run()).toBeInstanceOf(Error);
    expect(world.state.destroyUnsettled?.inFlight).toEqual(['C', 'R']);
    expect(world.state.destroyUnsettled?.markedAt?.['R']).toBe(1);
    provider.delete.mockResolvedValue(undefined);
    provider.create.mockClear();
    expect(await run()).toBeUndefined();
    expect(provider.create).not.toHaveBeenCalled();
    expect(world.pops).toBe(1);
    expect(world.state.resources['R']?.physicalId).toBe('r-new');
    expect(world.state.destroyUnsettled?.inFlight ?? []).not.toContain('R');
  });

  it('settles each clean segment before its pop, and keeps what an older failed segment re-created', async () => {
    const op = (id: string) => ({
      ...deleteFirstOp(),
      logicalId: id,
      physicalId: `${id.toLowerCase()}-old`,
      previousState: rec(`${id.toLowerCase()}-old`),
    });
    install({
      resources: { R1: rec('r1-old'), R2: rec('r2-old'), U: rec('u-1', { Tag: 'v2' }) },
      inFlight: ['R1', 'R2'],
      segments: [
        {
          runId: 'run-1',
          timestamp: 1,
          operations: [
            {
              logicalId: 'U',
              changeType: 'UPDATE',
              resourceType: TYPE,
              provisionedBy: 'sdk',
              physicalId: 'u-1',
              properties: { Tag: 'v2' },
              previousState: rec('u-1', { Tag: 'v1' }),
            },
          ],
          failedOperations: [op('R2')],
        },
        { runId: 'run-2', timestamp: 2, operations: [], failedOperations: [op('R1')] },
      ],
    });
    provider.create.mockImplementation(async (logicalId: string) => ({
      physicalId: `${logicalId.toLowerCase()}-new`,
      attributes: {},
    }));
    provider.update.mockRejectedValue(
      awsFailure('ValidationError', 'the update was refused', 400, 'U', 'u-1')
    );
    expect(await run()).toBeInstanceOf(Error);
    expect(world.pops).toBe(1);
    expect(world.atPop[0]?.destroyUnsettled?.inFlight).toEqual(['R2']);
    expect(world.state.resources['R2']?.physicalId).toBe('r2-new');
    expect(world.state.destroyUnsettled?.inFlight).toEqual(['R2']);
    provider.update.mockImplementation(async (_id: string, physicalId: string) => ({
      physicalId,
      wasReplaced: false,
      attributes: {},
    }));
    provider.create.mockClear();
    expect(await run()).toBeUndefined();
    expect(provider.create).not.toHaveBeenCalled();
    expect(world.pops).toBe(2);
    expect(world.state).not.toHaveProperty('destroyUnsettled');
  });

  it('a re-run reads nothing for a restored copy the marker does not name', async () => {
    install({ resources: { R: rec('r-new'), Q: rec('q-1') }, inFlight: ['Q'] });
    expect(await run()).toBeUndefined();
    expect(provider.readCurrentState).not.toHaveBeenCalled();
    expect(world.state.destroyUnsettled?.inFlight).toEqual(['Q']);
  });

  it('adds one save only when the marker names what it re-created', async () => {
    install({ resources: { R: rec('r-old'), Q: rec('q-1') }, inFlight: ['Q', 'R'] });
    expect(await run()).toBeUndefined();
    const settling = world.saved.length;
    install({ resources: { R: rec('r-old'), Q: rec('q-1') }, inFlight: ['Q'] });
    expect(await run()).toBeUndefined();
    expect(world.state.destroyUnsettled?.inFlight).toEqual(['Q']);
    expect(world.saved.length).toBe(settling - 1);
  });

  it('keeps the op whose re-create took its old id back journaled, stamped, until the settle (#9514)', async () => {
    install();
    provider.create.mockResolvedValue({ physicalId: 'r-old', attributes: {} });
    refuseSave = (state) => state.destroyUnsettled === undefined;
    expect(await run()).toBeInstanceOf(Error);
    expect(world.pops).toBe(0);
    expect(journaledFailedIds()).toEqual(['R']);
    refuseSave = () => false;
    provider.readCurrentState.mockResolvedValue({ Protocol: 'sqs' });
    expect(await run()).toBeUndefined();
    expect(provider.create).toHaveBeenCalledTimes(1);
    expect(world.state).not.toHaveProperty('destroyUnsettled');
    expect(world.pops).toBe(1);
  });

  it("settles a provider's own delete-first update re-created on its gone read, across a re-run", async () => {
    install({
      failedOperations: [
        {
          logicalId: 'R',
          changeType: 'UPDATE',
          resourceType: TYPE,
          provisionedBy: 'sdk',
          physicalId: 'r-old',
          previousState: rec('r-old'),
          attemptedProperties: { Protocol: 'sqs', FilterPolicy: {} },
          replacementAttempt: 'old-delete-sent',
        },
      ],
    });
    provider.update.mockRejectedValue(
      awsFailure('NotFoundException', 'Subscription does not exist', 404, 'R', 'r-old')
    );
    provider.readCurrentState.mockImplementation(async (physicalId: string) =>
      physicalId === 'r-old' ? RESOURCE_NOT_FOUND : { Protocol: 'sqs' }
    );
    refuseSave = (state) => state.destroyUnsettled === undefined;
    expect(await run(true)).toBeInstanceOf(Error);
    expect(provider.create).toHaveBeenCalledTimes(1);
    expect(world.state.resources['R']?.physicalId).toBe('r-new');
    expect(journaledFailedIds()).toEqual(['R']);
    refuseSave = () => false;
    provider.update.mockClear();
    expect(await run(true)).toBeUndefined();
    expect(provider.create).toHaveBeenCalledTimes(1);
    expect(provider.update).not.toHaveBeenCalled();
    expect(world.state).not.toHaveProperty('destroyUnsettled');
    expect(world.pops).toBe(1);
  });

  it("settles a completed reversal's re-create a killed run's marker already named", async () => {
    install({
      resources: { X: rec('x-new') },
      inFlight: ['X'],
      operations: [
        {
          logicalId: 'X',
          changeType: 'UPDATE',
          resourceType: TYPE,
          provisionedBy: 'sdk',
          physicalId: 'x-new',
          previousState: rec('x-old'),
        },
      ],
      failedOperations: [],
    });
    provider.create.mockResolvedValue({ physicalId: 'x-old', attributes: {} });
    expect(await run()).toBeUndefined();
    expect(world.state.resources['X']?.physicalId).toBe('x-old');
    expect(world.state).not.toHaveProperty('destroyUnsettled');
  });
});

describe('replayDeleteMarks notes a re-create only while the marker names it (#9464)', () => {
  it('answers whether the marker names the id, and drops only what it noted', () => {
    const host: Pick<StackState, 'destroyUnsettled'> = {
      destroyUnsettled: { since: 1, inFlight: ['A', 'B'], by: 'deploy' },
    };
    const marks = replayDeleteMarks(host, async () => undefined, STACK);
    expect(marks.noteRecreated?.('C')).toBe(false);
    expect(marks.noteRecreated?.('A')).toBe(true);
    expect(marks.dropRecreated?.()).toBe(true);
    expect(host.destroyUnsettled?.inFlight).toEqual(['B']);
    expect(marks.dropRecreated?.()).toBe(false);
  });
});

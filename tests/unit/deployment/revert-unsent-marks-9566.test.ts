/**
 * go-to-k/cdkd#9566: a rollback names an in-place revert's keys unsettled before it sends it. A
 * step that ended without sending anything must leave no name behind, or the next deploy sends the
 * keys again; one that sent something, or a stopped replay, must keep it. Generated over every way
 * a step can end, every replay, and whether an earlier deploy had marked the key itself.
 *
 *   RefusedUnmarked (CdkdDestroyInterrupt.tla) -> the `unsent` endings below.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import type { CompletedOperation, FailedOperation } from '../../../src/deployment/rollback-executor.js';
import { readAtKeyRegion } from '../_state-read-double.js';

const fake = vi.hoisted(() => ({
  provider: { create: vi.fn(), update: vi.fn(), delete: vi.fn(), readCurrentState: vi.fn() },
  unroutable: false,
  onRoute: undefined as (() => void) | undefined,
}));
const registry = vi.hoisted(() => ({
  getProviderFor: () => {
    fake.onRoute?.();
    if (fake.unroutable) throw new Error('no provider for this type');
    return { provider: fake.provider, provisionedBy: 'sdk' };
  },
  getProvider: () => fake.provider,
  getCloudControlProvider: () => fake.provider,
  getRegisteredTypes: () => [],
  validateResourceTypes: () => undefined,
  validateResourceProperties: () => undefined,
  setCustomResourceResponseBucket: () => undefined,
}));
vi.mock('../../../src/utils/logger.js', () => {
  const l: Record<string, unknown> = {};
  for (const k of ['debug', 'info', 'warn', 'error', 'setLevel']) l[k] = vi.fn();
  l['child'] = () => l;
  return { getLogger: () => l };
});
vi.mock('../../../src/deployment/retry.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/retry.js')>()),
  withRetry: vi.fn((fn: () => Promise<unknown>) => fn()),
}));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/provider-registry.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/provider-registry.js')>()),
  ProviderRegistry: vi.fn(() => registry),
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
const setupMock = vi.hoisted(() => vi.fn());
vi.mock('../../../src/cli/commands/state.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/cli/commands/state.js')>()),
  setupStateBackend: (...args: unknown[]) => setupMock(...args),
}));

import { rollbackCommand } from '../../../src/cli/commands/rollback.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { performRollback } from '../../../src/deployment/deploy-engine/rollback/perform.js';
import { rollbackStepSaves } from '../../../src/deployment/deploy-engine/execute/rollback-step-save.js';
import { revertGate } from '../../../src/deployment/rollback-executor/replay-delete-marks.js';
import { RevertWriteMarks } from '../../../src/deployment/rollback-executor/revert-write-marks.js';
import { revertNestedChildFromJournal } from '../../../src/deployment/nested-child-journal.js';

const REGION = 'us-east-1';
const TYPE = 'AWS::SNS::Topic';
const KEY = 'AWS::IAM::AccessKey';

const rec = (
  physicalId: string,
  properties: Record<string, unknown>,
  extra: Partial<ResourceState> = {}
): ResourceState => ({
  physicalId,
  resourceType: TYPE,
  properties,
  attributes: {},
  dependencies: [],
  provisionedBy: 'sdk',
  ...extra,
});

/** `U` is the resource whose revert ends one way or another; `Z` reverts before or after it. */
interface World {
  resources: Record<string, ResourceState>;
  ops: CompletedOperation[];
  failedOps?: FailedOperation[];
  orphan?: string[];
}
const op = (logicalId: string, previousState: ResourceState, physicalId?: string) =>
  ({
    logicalId,
    changeType: 'UPDATE',
    resourceType: previousState.resourceType,
    provisionedBy: 'sdk',
    physicalId: physicalId ?? previousState.physicalId,
    properties: { Tag: 'v2' },
    previousState,
  }) as CompletedOperation;
const world = (
  before: Partial<ResourceState> = {},
  now: Partial<ResourceState> = {},
  more: Partial<World> = {}
): World => ({
  resources: {
    U: rec('u-1', { Tag: 'v2' }, now),
    Z: rec('z-1', { Tag: 'v2' }),
    ...more.resources,
  },
  ops: [op('U', rec('u-1', { Tag: 'v1' }, before)), ...(more.ops ?? [])],
  ...(more.failedOps && { failedOps: more.failedOps }),
  ...(more.orphan && { orphan: more.orphan }),
});

type Expected = 'reverted' | 'unsent' | 'kept';
interface Ending {
  expected: Expected;
  build: () => World;
  /** What the provider answers U's update with. */
  update?: () => Promise<unknown>;
  arrange?: () => void;
  /** Interrupts the replay at the save before U's send, or inside U's own checks before it. */
  interrupt?: 'save' | 'check';
  /** Only `cdkd rollback` takes the option it needs. */
  cliOnly?: true;
}
const keyProducer = (): Partial<World> => ({
  resources: {
    Key: rec('AKIANEW', { Serial: 2 }, {
      resourceType: KEY,
      attributes: { SecretAccessKey: '***' },
      noEchoAttributeNames: ['SecretAccessKey'],
    }),
  },
  ops: [
    op('Key', rec('AKIAOLD', { Serial: 1 }, { resourceType: KEY }), 'AKIANEW'),
  ],
});
const masked = (properties: Record<string, unknown>): Partial<ResourceState> => ({
  properties,
  dependencies: ['Key'],
  noEchoLeaves: [['SecretString']],
});

const ENDINGS: Record<string, Ending> = {
  reverted: { expected: 'reverted', build: () => world() },
  'refused for a credential the rollback would discard': {
    expected: 'unsent',
    build: () =>
      world(
        masked({ Tag: 'v1', SecretString: '***' }),
        masked({ Tag: 'v2', SecretString: '***' }),
        keyProducer()
      ),
  },
  'refused by the mask guard': {
    expected: 'unsent',
    build: () =>
      world({ properties: { Tag: 'v1', Pw: '***' } }, { properties: { Tag: 'v2', Pw: '***' } }),
  },
  'held behind a replacement that was not restored': {
    expected: 'unsent',
    build: () =>
      world({ dependencies: ['T'] }, { dependencies: ['T'] }, {
        resources: { T: rec('t-new', { Side: 'new' }) },
        ops: [
          {
            ...op('T', rec('t-old', { Side: 'old' }), 't-new'),
            oldResourceRetained: false,
            oldDeletedBeforeCreate: true,
          } as CompletedOperation,
        ],
      }),
    arrange: () => {
      fake.provider.create.mockRejectedValue(
        Object.assign(new Error('InvalidParameter: refused'), { name: 'InvalidParameter' })
      );
    },
  },
  'refused because no provider takes the type': {
    expected: 'unsent',
    build: () => world(),
    arrange: () => {
      fake.unroutable = true;
    },
  },
  'skipped with no recorded baseline': {
    expected: 'unsent',
    build: () => {
      const w = world();
      delete (w.ops[0]!.previousState as { properties?: unknown }).properties;
      return w;
    },
  },
  'left by --orphan': { expected: 'unsent', cliOnly: true, build: () => world({}, {}, { orphan: ['U'] }) },
  'refused by AWS after the send': {
    expected: 'kept',
    build: () => world(),
    update: async () => {
      throw Object.assign(new Error('ValidationException: refused'), {
        name: 'ValidationException',
        $metadata: { httpStatusCode: 400 },
      });
    },
  },
  'timed out after the send': {
    expected: 'kept',
    build: () => world(),
    update: async () => {
      throw Object.assign(new Error('socket hang up'), { name: 'TimeoutError' });
    },
  },
  'interrupted between the save and the send': {
    expected: 'kept',
    interrupt: 'save',
    build: () => world(),
    update: async () => {
      throw Object.assign(new Error('interrupted'), { name: 'InterruptedError' });
    },
  },
  'interrupted while a check before the send refused it': {
    expected: 'kept',
    interrupt: 'check',
    build: () => world(),
  },
};

let saved: StackState[];
let uSent: number;
let onSave: ((state: StackState) => void) | undefined;
let interrupted: boolean;

const interruptReplay = (): void => {
  interrupted = true;
  process.emit('SIGINT');
};

const stateOf = (stackName: string, w: World): StackState => ({
  version: 19,
  stackName,
  region: REGION,
  resources: structuredClone(w.resources),
  outputs: {},
  lastModified: 1,
});
const segmentOf = (w: World, nestedChild: boolean) => ({
  runId: 'run-1',
  timestamp: 0,
  ...(nestedChild && { reason: 'nested-pending-parent' }),
  initialDeploy: false,
  operations: structuredClone(w.ops),
  ...(w.failedOps && { failedOperations: structuredClone(w.failedOps) }),
});
const backendOf = (stackName: string, w: World) => ({
  prefix: 'cdkd',
  getRegistryMarker: async () => null,
  claimRegistryMarker: async () => 'claimed',
  lockUnderPrefix: async () => false,
  listTopLevelPrefixes: async () => [],
  recordUnderPrefix: async () => 'absent',
  listStacks: async () => [{ stackName, region: REGION }],
  listRawKeys: async () => [],
  getState: async () => readAtKeyRegion(stateOf(stackName, w), REGION),
  loadRollbackJournal: async () => ({
    journalVersion: 1,
    stackName,
    region: REGION,
    segments: [segmentOf(w, stackName.includes('~'))],
  }),
  saveState: async (_s: string, _r: string, state: StackState) => {
    saved.push(structuredClone(state));
    onSave?.(state);
    return `e${saved.length}`;
  },
  readOwnStateWrite: async () => ({ kind: 'foreign' }),
  stackRef: (s: string, r: string) => `${s} (${r})`,
  loadCreateTokenLedger: async () => null,
  saveCreateTokenLedger: async () => undefined,
  popRollbackJournalSegment: async () => 0,
  setRollbackJournalFailedOperations: async () => undefined,
  deleteState: async () => undefined,
  deleteRollbackJournal: async () => undefined,
});
const locks = {
  acquireLockWithRetry: async () => true,
  releaseLock: async () => undefined,
};

async function automatic(w: World): Promise<void> {
  const backend = backendOf('S', w);
  const engine = new DeployEngine(
    backend as never,
    locks as never,
    {} as never,
    {} as never,
    registry as never,
    {},
    REGION
  );
  const newResources = structuredClone(w.resources);
  const before = stateOf('S', { ...w, resources: {} });
  const steps = rollbackStepSaves(engine as never, 'S', before, newResources, w.ops, [], {
    current: 'e0',
  });
  const deps = engine.rollbackDeps();
  await performRollback(
    { ...deps, userInterrupted: () => interrupted },
    w.ops,
    newResources,
    'S',
    before,
    [],
    [],
    undefined,
    true,
    steps
  );
  // `rollbackFailedDeploy`'s last save.
  saved.push(structuredClone({ ...before, resources: steps.reverts.overlay(newResources) }));
}

async function command(w: World, revertFailed: boolean): Promise<void> {
  setupMock.mockResolvedValue({
    stateBackend: backendOf('S', w),
    lockManager: locks,
    awsClients: {},
    region: REGION,
    bucket: 'b',
    prefix: 'cdkd',
    exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
    dispose: vi.fn(),
  });
  await rollbackCommand('S', {
    yes: true,
    stateBucket: 'b',
    region: REGION,
    ...(revertFailed && { revertFailed: true }),
    ...(w.orphan && { orphan: w.orphan }),
  } as never).catch(() => undefined);
}

async function nested(w: World): Promise<void> {
  await revertNestedChildFromJournal({
    ctx: {
      stateBackend: backendOf('P~C', w),
      lockManager: locks,
      providerRegistry: registry,
      parentStackName: 'P',
      parentRegion: REGION,
      accountId: '1',
      awsClients: {},
      stateBucket: 'b',
      exportIndexStore: { updateForStack: async () => undefined },
    } as never,
    logicalId: 'C',
    childStackName: 'P~C',
    region: REGION,
    run: { runId: 'run-1', settled: new Map(), journaled: true, warnings: 0 },
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
  }).catch(() => undefined);
}

const REPLAYS: Record<string, (w: World) => Promise<void>> = {
  'the automatic rollback': automatic,
  'cdkd rollback': (w) => command(w, false),
  'cdkd rollback --revert-failed': (w) => command(w, true),
  'a nested stack': nested,
};

describe('the unsettled keys a rollback leaves behind (go-to-k/cdkd#9566)', () => {
  beforeEach(() => {
    saved = [];
    uSent = 0;
    onSave = undefined;
    interrupted = false;
    fake.unroutable = false;
    fake.onRoute = undefined;
    for (const f of Object.values(fake.provider)) f.mockReset();
    fake.provider.readCurrentState.mockResolvedValue({ Tag: 'v2' });
    fake.provider.create.mockResolvedValue({ physicalId: 'made', attributes: {} });
    fake.provider.delete.mockResolvedValue(undefined);
  });

  for (const [replay, run] of Object.entries(REPLAYS)) {
    for (const [name, ending] of Object.entries(ENDINGS)) {
      if (ending.cliOnly && !replay.startsWith('cdkd rollback')) continue;
      for (const [zFirst, earlierMark] of [
        [true, false],
        [true, true],
        [false, false],
        [false, true],
      ]) {
        // Only a replay that takes an interrupt, once Z has saved, reaches that check.
        if (ending.interrupt === 'check' && (!zFirst || replay === 'a nested stack')) continue;
        const title = `${replay}: ${name}, ${zFirst ? 'after' : 'before'} another revert`;
        it(`${title}${earlierMark ? ', over an earlier mark' : ''}`, async () => {
          ending.arrange?.();
          fake.provider.update.mockImplementation(async (id: string, physicalId: string) => {
            if (id === 'U') {
              uSent++;
              if (ending.update) return ending.update();
            }
            return { physicalId, wasReplaced: false, attributes: {} };
          });
          if (ending.interrupt === 'save') {
            onSave = (state) => {
              if (!interrupted && state.resources['U']?.unsettledProperties) interruptReplay();
            };
          }
          if (ending.interrupt === 'check') {
            fake.onRoute = () => {
              if (interrupted || saved.at(-1)?.resources['Z']?.properties['Tag'] !== 'v1') return;
              interruptReplay();
              throw new Error('no provider for this type');
            };
          }
          const w = ending.build();
          // A replay runs the newest operation first.
          const z = op('Z', rec('z-1', { Tag: 'v1' }));
          w.ops = zFirst ? [...w.ops, z] : [z, ...w.ops];
          if (earlierMark) w.resources['U']!.unsettledProperties = ['Tag'];
          await run(w);

          // `cdkd rollback` refuses an unroutable type before it writes anything.
          if (!fake.unroutable) expect(saved.length).toBeGreaterThan(0);
          const record = (saved.at(-1) ?? stateOf('S', w)).resources['U']!;
          const marks = record.unsettledProperties ?? [];
          if (ending.expected === 'reverted') {
            expect(uSent).toBe(1);
            expect(record.properties['Tag']).toBe('v1');
          } else {
            expect(record.properties['Tag'], 'the record keeps what AWS holds').toBe('v2');
          }
          if (ending.expected === 'unsent') {
            expect(uSent, 'the ending sends nothing').toBe(0);
            // Some save named the keys first, or the case proves nothing.
            if (zFirst && !fake.unroutable) {
              expect(
                saved.some((s) => s.resources['U']?.unsettledProperties?.includes('Tag'))
              ).toBe(true);
            }
            expect(marks).toEqual(earlierMark ? ['Tag'] : []);
          }
          if (ending.expected === 'kept') {
            // An interrupt may stop the replay before it reaches U.
            if (!ending.interrupt) expect(uSent).toBeGreaterThan(0);
            expect(marks).toEqual(['Tag']);
          }
        });
      }
    }
  }

  for (const name of [
    'refused by the mask guard',
    'refused by AWS after the send',
    'timed out after the send',
  ]) {
    it(`cdkd rollback --revert-failed keeps the failed deploy's own mark: ${name}`, async () => {
      const ending = ENDINGS[name]!;
      ending.arrange?.();
      if (ending.update) fake.provider.update.mockImplementation(ending.update);
      const w = ending.build();
      const { previousState, properties: _sent, ...sent } = w.ops[0]!;
      w.resources['U'] = { ...previousState!, unsettledProperties: ['Tag'] };
      const failed = { ...sent, previousState, attemptedProperties: { Tag: 'v2' } };
      w.failedOps = [failed as FailedOperation];
      w.ops = [op('Z', rec('z-1', { Tag: 'v1' }))];
      await command(w, true);
      expect(saved.length).toBeGreaterThan(0);
      expect(saved.at(-1)!.resources['U']?.unsettledProperties).toEqual(['Tag']);
    });
  }

  it('names the keys again before a later send of a step that had sent nothing', async () => {
    const w = world();
    const ops = [...w.ops, op('Z', rec('z-1', { Tag: 'v1' }))];
    const marks = new RevertWriteMarks(ops, w.resources);
    const bodies: Array<string[] | undefined> = [];
    const gate = revertGate(
      () => marks,
      async () => {
        bodies.push(marks.overlay(w.resources)['U']?.unsettledProperties);
        return true;
      },
      'S'
    );
    await gate.beforeRevert('Z');
    await gate.revertUnsent('U');
    await gate.beforeRevert('U');
    await gate.revertUnsent('U');
    expect(bodies).toEqual([['Tag'], undefined, ['Tag']]);
    expect(marks.overlay(w.resources)['U']?.unsettledProperties).toEqual(['Tag']);
  });
});

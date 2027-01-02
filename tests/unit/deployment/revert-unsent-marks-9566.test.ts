/**
 * go-to-k/cdkd#9566: a rollback names an in-place revert's keys unsettled before it sends it. A
 * step that sent nothing, run or not, must leave no name behind, or the next deploy sends the keys
 * again; one that sent something and did not finish must keep it, over later segments too. Generated
 * over every way a step can end, every replay, and whether an earlier deploy had marked the key.
 *
 *   UnsentUnmarked (CdkdDestroyInterrupt.tla) -> the `unsent` endings below.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import type { CompletedOperation, FailedOperation } from '../../../src/deployment/rollback-executor.js';
import { readAtKeyRegion } from '../_state-read-double.js';
import { rollbackJournalFake } from '../_rollback-journal-fake.js';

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
const said = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/utils/logger.js', () => {
  const l: Record<string, unknown> = { setLevel: vi.fn(), debug: vi.fn() };
  for (const k of ['info', 'warn', 'error']) l[k] = (text: string) => said.push(String(text));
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

import { getLogger } from '../../../src/utils/logger.js';
import { rollbackCommand } from '../../../src/cli/commands/rollback.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { performRollback } from '../../../src/deployment/deploy-engine/rollback/perform.js';
import { rollbackStepSaves } from '../../../src/deployment/deploy-engine/execute/rollback-step-save.js';
import type { RollbackJournal } from '../../../src/types/rollback-journal.js';
import {
  revertNestedChildFromJournal,
  type SettledNestedRows,
} from '../../../src/deployment/nested-child-journal.js';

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
  /** The operations of an older segment, replayed after `ops`. */
  older?: CompletedOperation[];
  /** Ids an even newer deploy wrote, whose segment is gone. */
  superseded?: string[];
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

/** `never`: the keys belong to another resource than the record's, so no save names them. */
type Expected = 'reverted' | 'unsent' | 'kept' | 'by-send' | 'never';
interface Ending {
  expected: Expected;
  build: () => World;
  /** What the rollback says of U: proof that the step was reached and ended as named. */
  says?: RegExp;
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

const SAME_ID = { oldDeletedBeforeCreate: true, wasReplaced: true };

const failSend = (call: 'create' | 'delete'): void => {
  fake.provider[call].mockImplementation(async (id: string) => {
    if (id === 'U') uSent++;
    throw Object.assign(new Error('socket hang up'), { name: 'TimeoutError' });
  });
};
const failSaveBeforeDelete = (): void => {
  failSave = (state) =>
    state.resources['U']?.properties['Tag'] === 'v1' ||
    JSON.stringify(state.destroyUnsettled ?? null).includes('"U"');
};

const ENDINGS: Record<string, Ending> = {
  reverted: { expected: 'reverted', says: /U restored successfully/, build: () => world() },
  'refused for a credential the rollback would discard': {
    says: /Rollback failed for U \(UPDATE\): Cannot/,
    expected: 'unsent',
    build: () =>
      world(
        masked({ Tag: 'v1', SecretString: '***' }),
        masked({ Tag: 'v2', SecretString: '***' }),
        keyProducer()
      ),
  },
  'refused by the mask guard': {
    says: /Cannot roll U back: .* holds the redaction mask/,
    expected: 'unsent',
    build: () =>
      world({ properties: { Tag: 'v1', Pw: '***' } }, { properties: { Tag: 'v2', Pw: '***' } }),
  },
  'held behind a replacement that was not restored': {
    says: /Not reverting U: .* the reversal of T failed/,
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
    says: /Rollback failed for U \(UPDATE\): no provider/,
    expected: 'unsent',
    build: () => world(),
    arrange: () => {
      fake.unroutable = true;
    },
  },
  'skipped with no recorded baseline': {
    says: /Cannot restore U .* has no `properties` bag/,
    expected: 'unsent',
    build: () => {
      const w = world();
      delete (w.ops[0]!.previousState as { properties?: unknown }).properties;
      return w;
    },
  },
  'left by --orphan': { expected: 'unsent', says: /Leaving U at its new state \(--orphan\)/, cliOnly: true, build: () => world({}, {}, { orphan: ['U'] }) },
  'refused by AWS after the send': {
    says: /Rollback failed for U \(UPDATE\): ValidationException/,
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
    says: /Rollback failed for U \(UPDATE\): socket hang up/,
    expected: 'kept',
    build: () => world(),
    update: async () => {
      throw Object.assign(new Error('socket hang up'), { name: 'TimeoutError' });
    },
  },
  'interrupted between the save and the send': {
    expected: 'by-send',
    interrupt: 'save',
    build: () => world(),
    update: async () => {
      throw Object.assign(new Error('interrupted'), { name: 'InterruptedError' });
    },
  },
  'a same-id replacement refused before its delete': {
    says: /Cannot reverse the replacement of U .*\(Sub\)/,
    expected: 'unsent',
    build: () => {
      const w = world({}, {}, {
        resources: {
          Sub: rec('sub-1', {}, { resourceType: 'AWS::SNS::Subscription', dependencies: ['U'] }),
        },
      });
      Object.assign(w.ops[0]!, SAME_ID);
      return w;
    },
  },
  'a same-id replacement whose delete failed': {
    says: /Rollback failed for U \(UPDATE\): .*socket hang up/,
    expected: 'kept',
    build: () => {
      const w = world();
      Object.assign(w.ops[0]!, SAME_ID);
      return w;
    },
    arrange: () => failSend('delete'),
  },
  'a same-id re-adopt whose delete timed out': {
    expected: 'kept',
    says: /Rollback failed for U \(UPDATE\): .*socket hang up/,
    build: () => {
      const w = world();
      Object.assign(w.ops[0]!, SAME_ID, { oldResourceRetained: true });
      return w;
    },
    arrange: () => failSend('delete'),
  },
  'a same-id replacement that keeps the new copy, whose re-create timed out': {
    expected: 'kept',
    says: /Rollback failed for U \(UPDATE\): .*socket hang up/,
    build: () => {
      const w = world({}, { updateReplacePolicy: 'Retain' });
      Object.assign(w.ops[0]!, SAME_ID);
      return w;
    },
    arrange: () => failSend('create'),
  },
  'a type change under one name whose old copy was not re-created': {
    expected: 'never',
    says: /Rollback failed for U \(UPDATE\): .*socket hang up/,
    build: () => {
      const w = world(
        { resourceType: 'AWS::CloudWatch::Alarm' },
        { resourceType: 'AWS::Lambda::Function' }
      );
      w.ops[0]!.resourceType = 'AWS::Lambda::Function';
      return w;
    },
    arrange: () => failSend('create'),
  },
  'one id under two parents whose old copy was not re-created': {
    expected: 'never',
    says: /Rollback failed for U \(UPDATE\): .*socket hang up/,
    build: () => {
      const resourceType = 'AWS::Scheduler::Schedule';
      const now = { Tag: 'v2', GroupName: 'b' };
      const w = world(
        { resourceType, properties: { Tag: 'v1', GroupName: 'a' } },
        { resourceType, properties: now }
      );
      w.ops[0]!.properties = now;
      return w;
    },
    arrange: () => failSend('create'),
  },
  'a re-adopt of another type whose save before the delete failed': {
    expected: 'never',
    says: /Rollback failed for U \(UPDATE\): .*was not sent/,
    build: () => {
      const w = world(
        { resourceType: 'AWS::CloudWatch::Alarm' },
        { resourceType: 'AWS::Lambda::Function' }
      );
      Object.assign(w.ops[0]!, {
        resourceType: 'AWS::Lambda::Function',
        oldResourceRetained: true,
      });
      return w;
    },
    arrange: failSaveBeforeDelete,
  },
  'a re-adopt under the same id whose save before the delete failed': {
    expected: 'unsent',
    says: /Rollback failed for U \(UPDATE\): .*was not sent/,
    build: () => {
      const w = world();
      Object.assign(w.ops[0]!, SAME_ID, { oldResourceRetained: true });
      return w;
    },
    arrange: failSaveBeforeDelete,
  },
  'interrupted while a check before the send refused it': {
    says: /Rollback failed for U \(UPDATE\): no provider/,
    expected: 'unsent',
    interrupt: 'check',
    build: () => world(),
  },
};

let saved: StackState[];
let uSent: number;
let onSave: ((state: StackState) => void) | undefined;
let interrupted: boolean;
let failSave: ((state: StackState) => boolean) | undefined;
let popped: number;
let refused: unknown;
let settled: SettledNestedRows;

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
const segmentOf = (w: World, nestedChild: boolean, timestamp = 0) => ({
  runId: 'run-1',
  timestamp,
  ...(nestedChild && { reason: 'nested-pending-parent' }),
  initialDeploy: false,
  operations: structuredClone(w.ops),
  ...(w.failedOps && { failedOperations: structuredClone(w.failedOps) }),
});
const backendOf = (stackName: string, w: World) => ({
  prefix: 'cdkd',
  ...rollbackJournalFake({
    loadRollbackJournal: async () =>
      ({
        journalVersion: 1,
        stackName,
        region: REGION,
        segments: [
          ...(w.older
            ? [
                {
                  ...segmentOf({ ...w, ops: w.older }, stackName.includes('~')),
                  ...(w.superseded && { supersededLogicalIds: w.superseded }),
                },
              ]
            : []),
          segmentOf(w, stackName.includes('~'), 1),
        ],
      }) as RollbackJournal,
    popRollbackJournalSegment: async () => {
      popped++;
      return 0;
    },
    setRollbackJournalFailedOperations: async () => undefined,
    addRollbackJournalEvidence: async () => undefined,
    deleteRollbackJournal: async () => {
      popped++;
      return true;
    },
  }),
  getRegistryMarker: async () => null,
  claimRegistryMarker: async () => 'claimed',
  lockUnderPrefix: async () => false,
  listTopLevelPrefixes: async () => [],
  recordUnderPrefix: async () => 'absent',
  listStacks: async () => [{ stackName, region: REGION }],
  listRawKeys: async () => [],
  getState: async () => readAtKeyRegion(stateOf(stackName, w), REGION),
  saveState: async (_s: string, _r: string, state: StackState) => {
    if (failSave?.(state)) throw new Error('the state bucket is down');
    saved.push(structuredClone(state));
    onSave?.(state);
    return `e${saved.length}`;
  },
  readOwnStateWrite: async () => ({ kind: 'own', etag: 'e' }),
  stackRef: (s: string, r: string) => `${s} (${r})`,
  loadCreateTokenLedger: async () => null,
  saveCreateTokenLedger: async () => undefined,
  deleteState: async () => undefined,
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
  } as never).catch((error: unknown) => {
    refused = error;
  });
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
    run: { runId: 'run-1', settled, journaled: true, warnings: 0 },
    logger: getLogger() as never,
  }).catch((error: unknown) => {
    refused = error;
  });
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
    said.length = 0;
    uSent = 0;
    onSave = undefined;
    failSave = undefined;
    popped = 0;
    refused = undefined;
    settled = new Map();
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
          // Reverts that do not depend on each other run together: the second waits for the first.
          if (zFirst && ending.interrupt) {
            for (const r of [w.resources['U']!, w.ops.find((o) => o.logicalId === 'U')!.previousState!]) {
              r.dependencies = [...(r.dependencies ?? []), 'Z'];
            }
          }
          // A replay runs the newest operation first.
          const z = op('Z', rec('z-1', { Tag: 'v1' }));
          if (!zFirst && ending.interrupt) z.previousState!.dependencies = ['U'];
          w.ops = zFirst ? [...w.ops, z] : [z, ...w.ops];
          if (earlierMark) w.resources['U']!.unsettledProperties = ['Tag'];
          await run(w);

          // `cdkd rollback` refuses an unroutable type before it writes anything.
          if (!fake.unroutable) expect(saved.length).toBeGreaterThan(0);
          const record = (saved.at(-1) ?? stateOf('S', w)).resources['U']!;
          const marks = record.unsettledProperties ?? [];
          if (ending.says) expect(said.join('\n')).toMatch(ending.says);
          const expected =
            ending.expected === 'by-send' ? (uSent > 0 ? 'kept' : 'unsent') : ending.expected;
          if (ending.expected === 'by-send') {
            // The first save is the first revert's: only U's own, or a replay that takes no
            // interrupt, still sends it.
            expect(uSent).toBe(!zFirst || replay === 'a nested stack' ? 1 : 0);
          }
          if (expected === 'reverted') {
            expect(uSent).toBe(1);
            expect(record.properties['Tag']).toBe('v1');
          } else {
            expect(record.properties['Tag'], 'the record keeps what AWS holds').toBe('v2');
          }
          if (expected === 'never') {
            expect(uSent).toBe(name.startsWith('a re-adopt') ? 0 : 1);
            const own = earlierMark ? ['Tag'] : [];
            for (const state of saved) {
              expect(state.resources['U']!.unsettledProperties ?? []).toEqual(own);
            }
          }
          if (expected === 'unsent') {
            expect(uSent, 'the ending sends nothing').toBe(0);
            // Some save named the keys first, or the case proves nothing.
            if (zFirst && !fake.unroutable) {
              expect(
                saved.some((s) => s.resources['U']?.unsettledProperties?.includes('Tag'))
              ).toBe(true);
            }
            expect(marks).toEqual(earlierMark ? ['Tag'] : []);
          }
          if (expected === 'kept') {
            expect(uSent).toBeGreaterThan(0);
            expect(marks).toEqual(['Tag']);
          }
        });
      }
    }
  }

  const FAILED_OP_SAYS: Record<string, RegExp> = {
    'refused by the mask guard': /failed-op U \(UPDATE\): Cannot roll U back/,
    'refused by AWS after the send': /failed-op U \(UPDATE\): ValidationException/,
    'timed out after the send': /failed-op U \(UPDATE\): socket hang up/,
  };
  for (const name of [
    'refused by the mask guard',
    'refused by AWS after the send',
    'timed out after the send',
  ]) {
    it(`cdkd rollback --revert-failed keeps the failed deploy's own mark: ${name}`, async () => {
      const ending = ENDINGS[name]!;
      ending.arrange?.();
      fake.provider.update.mockImplementation(async (id: string, physicalId: string) => {
        if (id === 'U') {
          uSent++;
          if (ending.update) return ending.update();
        }
        return { physicalId, wasReplaced: false, attributes: {} };
      });
      const w = ending.build();
      const { previousState, properties: _sent, ...sent } = w.ops[0]!;
      w.resources['U'] = { ...previousState!, unsettledProperties: ['Tag'] };
      const failed = { ...sent, previousState, attemptedProperties: { Tag: 'v2' } };
      w.failedOps = [failed as FailedOperation];
      w.ops = [op('Z', rec('z-1', { Tag: 'v1' }))];
      await command(w, true);
      expect(said.join('\n')).toMatch(FAILED_OP_SAYS[name]!);
      expect(saved.length).toBeGreaterThan(0);
      expect(uSent).toBe(ending.expected === 'kept' ? 1 : 0);
      expect(saved.at(-1)!.resources['U']?.unsettledProperties).toEqual(['Tag']);
    });
  }

  // Newest segment first. What it sent of U and did not finish stays named through the older one.
  const lostCopy = (): World => {
    const p = { P: rec('p-live', {}) };
    const w = world(
      { properties: { Tag: 'v1', Ref: 'p-lost' }, dependencies: ['P'] },
      { properties: { Tag: 'v2', Ref: 'p-live' }, dependencies: ['P'] },
      { resources: p }
    );
    w.ops[0]!.properties = { Tag: 'v2', Ref: 'p-live' };
    return w;
  };
  const gone = async () => {
    throw Object.assign(new Error('the policy is gone'), { name: 'NoSuchEntityException' });
  };
  const NEWEST = {
    'skipped with no recorded baseline': {
      build: ENDINGS['skipped with no recorded baseline']!.build,
      says: ENDINGS['skipped with no recorded baseline']!.says!,
      left: [],
    },
    'sent, and skipped as refused for good': {
      build: lostCopy,
      update: gone,
      says: /not reverting U: its previous configuration names a copy of P lost before/,
      left: ['Ref', 'Tag'],
    },
  } as const;
  const OLDER = ['another revert', 'a refusal for a newer reader', 'a revert of U itself'] as const;
  for (const [replay, run] of Object.entries(REPLAYS)) {
    if (replay === 'the automatic rollback') continue;
    for (const [newest, first] of Object.entries(NEWEST)) {
      for (const older of OLDER) {
        for (const saves of ['land', 'fail once U is settled'] as const) {
          it(`${replay}, two segments: U ${newest}, then ${older}; its saves ${saves}`, async () => {
            const w = first.build();
            let uCalls = 0;
            fake.provider.update.mockImplementation(async (id: string, physicalId: string) => {
              if (id === 'U') {
                uSent++;
                if (uCalls++ === 0 && 'update' in first) return first.update();
              }
              return { physicalId, wasReplaced: false, attributes: {} };
            });
            const reads = older === 'a refusal for a newer reader';
            w.resources['X'] = rec('x-1', { Tag: 'v2' });
            w.resources['Z'] = rec('z-1', { Tag: 'v2' });
            w.ops.push(op('Z', rec('z-1', { Tag: 'v1' })));
            if (reads) {
              w.resources['R'] = rec('r-1', { Tag: 'v2' }, { dependencies: ['X'] });
              w.superseded = ['R'];
            }
            w.older =
              older === 'a revert of U itself'
                ? [{ ...op('U', rec('u-1', { Tag: 'v0' })), properties: { Tag: 'v1' } }]
                : [op('X', rec('x-1', { Tag: 'v1' }))];
            if (reads && replay !== 'a nested stack') {
              // A held key makes the command save once more after the refusal.
              const k = keyProducer();
              Object.assign(w.resources, k.resources);
              w.older.unshift(...k.ops!);
            }
            if (saves !== 'land') {
              failSave = (state) =>
                state.resources['Z']?.properties['Tag'] === 'v1' && !state.resources['U']?.unsettledProperties?.includes('Tag');
            }
            await run(w);
            expect(said.join('\n')).toMatch(first.says);
            const last = saved.at(-1)!.resources;
            const marksOfU = saved.map((state) => state.resources['U']!.unsettledProperties ?? []);
            const left: readonly string[] = first.left;
            if (saves !== 'land' && left.length === 0) {
              // The name of a key nothing was sent for could not be saved away: not a success.
              expect(refused).toBeDefined();
              expect([popped, settled.size]).toEqual([0, 0]);
              return;
            }
            expect(last['X']).not.toHaveProperty('unsettledProperties');
            expect(last['X']!.properties['Tag']).toBe(older === 'another revert' ? 'v1' : 'v2');
            if (reads) {
              expect(refused).toBeDefined();
              expect(settled.size).toBe(0);
            }
            if (replay !== 'a nested stack') expect(popped).toBe(reads ? 1 : 2);
            if (older === 'a revert of U itself') {
              expect(last['U']!.properties['Tag']).toBe('v0');
              expect(uSent).toBe(1 + (left.length > 0 ? 1 : 0));
              return;
            }
            expect(last['U']!.properties['Tag']).toBe('v2');
            expect(uSent).toBe(left.length > 0 ? 1 : 0);
            expect(marksOfU.at(-1)).toEqual(left);
            // Once sent, no save in between drops the names.
            if (left.length > 0) {
              const from = marksOfU.findIndex((marks) => marks.length > 0);
              for (const marks of marksOfU.slice(from)) expect(marks).toEqual(left);
            }
          });
        }
      }
    }
  }
});

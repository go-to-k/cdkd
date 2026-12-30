/**
 * go-to-k/cdkd#9667 through the real `cdkd rollback` driver: a failed in-place UPDATE AWS took,
 * left as it is (no --revert-failed, a failed revert, its segment popped, a re-run after a kill),
 * keeps every resource its attempt reads; a landed --revert-failed revert deletes as before.
 *
 * NoAttemptReadDeleted (CdkdMovedIdCleanup.tla, AttemptHolds) -> the `keeps` cases.
 */
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { StackState } from '../../../src/types/state.js';
import type { RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import { readAtKeyRegion } from '../_state-read-double.js';

const printed = vi.hoisted(() => ({ warn: [] as string[] }));
const logger = vi.hoisted(() => {
  const l: Record<string, unknown> = {};
  Object.assign(l, {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn((m: unknown) => printed.warn.push(String(m))),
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
const provider = vi.hoisted(() => ({ create: vi.fn(), update: vi.fn(), delete: vi.fn() }));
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
  getAwsClients: vi.fn(() => ({ secretsManager: { send: async () => ({ SecretString: 'v' }) } })),
}));
vi.mock('../../../src/provisioning/nested-stack-context.js', () => ({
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
import { carryEvidence } from '../../../src/state/s3-state-backend/rollback-journal.js';
import { carrySupersededIds } from '../../../src/state/s3-state-backend/shared.js';
import { mergedLeftLiveReads } from '../../../src/types/rollback-journal.js';

const REGION = 'us-east-1';
const STACK = 'S';
const SSM = 'AWS::SSM::Parameter';
const BUCKET = 'AWS::S3::Bucket';
const TOPIC = 'AWS::SNS::Topic';

const rec = (
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  dependencies: string[] = []
) => ({ physicalId, resourceType, properties, attributes: {}, dependencies, provisionedBy: 'sdk' as const });

const replaced = (
  logicalId: string,
  resourceType: string,
  from: string,
  to: string,
  reads: string[] = []
) => ({
  logicalId,
  changeType: 'UPDATE',
  resourceType,
  provisionedBy: 'sdk',
  physicalId: to,
  properties: { Name: to },
  previousState: rec(from, resourceType, { Name: from }, reads),
  previousResourceType: resourceType,
  oldResourceRetained: false,
  oldDeletedBeforeCreate: false,
  wasReplaced: true,
  reads,
});

const segment = (timestamp: number, extra: Partial<RollbackJournalSegment>): RollbackJournalSegment =>
  ({ timestamp, reason: 'no-rollback-failure', initialDeploy: false, operations: [], ...extra }) as RollbackJournalSegment;

let calls: string[];
let journal: { segments: RollbackJournalSegment[] };
let state: StackState;
let interruptOn: string | undefined;
let failUpdate: Set<string>;
// A process kill: once `killOn` fires, nothing else reaches the journal, the state or AWS.
let killOn: ((event: string) => boolean) | undefined;
let dead: boolean;
const alive = (): void => {
  if (dead) throw new Error('killed');
};
const after = (event: string): void => {
  if (killOn?.(event) === true) dead = true;
};

function install(resources: StackState['resources'], segments: RollbackJournalSegment[]): void {
  journal = { segments: structuredClone(segments) };
  state = { version: 19, stackName: STACK, region: REGION, resources, outputs: {}, lastModified: 1 };
  const backend = {
    getRegistryMarker: vi.fn().mockResolvedValue(null),
    claimRegistryMarker: vi.fn().mockResolvedValue('claimed'),
    lockUnderPrefix: vi.fn().mockResolvedValue(false),
    listTopLevelPrefixes: vi.fn().mockResolvedValue([]),
    recordUnderPrefix: vi.fn().mockResolvedValue('absent'),
    listStacks: vi.fn().mockResolvedValue([{ stackName: STACK, region: REGION }]),
    listRawKeys: vi.fn().mockResolvedValue([]),
    getState: vi.fn(async () => readAtKeyRegion(structuredClone(state), REGION)),
    loadRollbackJournal: vi.fn(async () =>
      journal.segments.length === 0
        ? null
        : { journalVersion: 1, stackName: STACK, region: REGION, segments: structuredClone(journal.segments) }
    ),
    saveState: vi.fn(async (_s: string, _r: string, saved: StackState) => {
      alive();
      state = structuredClone(saved);
      after('save');
      return 'etag-2';
    }),
    addRollbackJournalEvidence: vi.fn(
      async (_s: string, _r: string, evidence: { leftLiveReads?: never }, at?: { timestamp: number }) => {
        alive();
        const target = journal.segments.find((s) => s.timestamp === at?.timestamp);
        if (target === undefined) throw new Error('no such segment');
        if (evidence.leftLiveReads !== undefined) {
          target.leftLiveReads = mergedLeftLiveReads(target.leftLiveReads, evidence.leftLiveReads);
        }
      }
    ),
    rewriteRollbackJournalOperations: vi.fn(
      async (_s: string, _r: string, edit: (op: never, segment: RollbackJournalSegment) => never) => {
        alive();
        for (const seg of journal.segments) seg.operations = seg.operations.map((op) => edit(op as never, seg));
      }
    ),
    popRollbackJournalSegment: vi.fn(
      async (_s: string, _r: string, _m: unknown, _g: unknown, _h: unknown, restored?: Record<string, string>) => {
      alive();
      const popped = journal.segments.pop()!;
      carrySupersededIds(popped, journal.segments.at(-1), restored);
      carryEvidence(popped, journal.segments.at(-1));
      after('pop');
      return journal.segments.length;
      }
    ),
    setRollbackJournalFailedOperations: vi.fn(async (_s: string, _r: string, ops: never[]) => {
      alive();
      journal.segments.at(-1)!.failedOperations = ops;
      after('strip');
    }),
    deleteState: vi.fn().mockResolvedValue(undefined),
    deleteRollbackJournal: vi.fn(async () => {
      alive();
      journal.segments = [];
    }),
  };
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

async function rollback(extra: Record<string, unknown> = {}): Promise<void> {
  await rollbackCommand(STACK, {
    ...extra,
    yes: true,
    stateBucket: 'b',
    region: REGION,
  } as unknown as Parameters<typeof rollbackCommand>[1]).catch(() => undefined);
}


const created = (logicalId: string, physicalId: string) => ({
  logicalId,
  changeType: 'CREATE',
  resourceType: SSM,
  provisionedBy: 'sdk',
  physicalId,
  properties: { Name: physicalId },
});
/** X's in-place update onto T's id failed after AWS took it; its record keeps the old value. */
const failedX = (extra: Record<string, unknown> = {}) => ({
  logicalId: 'X',
  changeType: 'UPDATE',
  resourceType: SSM,
  provisionedBy: 'sdk',
  physicalId: 'x-1',
  previousState: rec('x-1', SSM, { Name: 'x-1', Value: 'old' }),
  attemptedProperties: { Name: 'x-1', Value: 't-1' },
  acceptedWrite: true,
  reads: ['T'],
  ...extra,
});
const HELD = 'X, whose failed update this rollback has not reverted';
const WAY_OUT =
  'The failed update of X, which this rollback has not reverted, also holds the new resource: re-run `cdkd rollback --revert-failed` while the rollback journal still records that update, or run `cdkd deploy S` to re-converge it.';

describe('cdkd rollback holds what an unreverted failed update reads (#9667)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    calls = [];
    printed.warn.length = 0;
    interruptOn = undefined;
    failUpdate = new Set();
    killOn = undefined;
    dead = false;
    provider.update.mockImplementation(async (logicalId: string, physicalId: string) => {
      alive();
      calls.push(`update ${logicalId} ${physicalId}`);
      if (failUpdate.has(`update ${physicalId}`)) throw new ProvisioningError('ValidationException: deliberate', 'AWS::SSM::Parameter', 'X');
      return { physicalId, wasReplaced: false };
    });
    provider.delete.mockImplementation(async (logicalId: string, physicalId: string) => {
      alive();
      calls.push(`delete ${logicalId} ${physicalId}`);
    });
    provider.create.mockImplementation(async (logicalId: string) => {
      alive();
      calls.push(`create ${logicalId}`);
      return { physicalId: `${logicalId.toLowerCase()}-re`, attributes: {} };
    });
  });

  const oneSegment = () =>
    install(
      { X: rec('x-1', SSM, { Name: 'x-1', Value: 'old' }), T: rec('t-1', SSM, { Name: 't-1' }) },
      [segment(1, { operations: [created('T', 't-1')] as never, failedOperations: [failedX()] as never })]
    );
  const heldNamed = (): boolean => printed.warn.some((l) => l.includes(HELD));

  it('keeps the created resource the update reads when it is not reverted, and names the update', async () => {
    oneSegment();
    await rollback();
    expect(calls).not.toContain('delete T t-1');
    expect(state.resources['T']?.physicalId).toBe('t-1');
    expect(heldNamed()).toBe(true);
  });

  it('deletes it with --revert-failed, after the update is reverted', async () => {
    oneSegment();
    await rollback({ revertFailed: true });
    expect(calls).toEqual(['update X x-1', 'delete T t-1']);
    expect(state.resources['T']).toBeUndefined();
    expect(heldNamed()).toBe(false);
  });

  it('keeps it with --revert-failed when the revert fails', async () => {
    oneSegment();
    failUpdate.add('update x-1');
    await rollback({ revertFailed: true });
    expect(calls).toContain('update X x-1');
    expect(calls).not.toContain('delete T t-1');
  });

  // T created by an older deploy, X's update by a newer one: X's segment pops with its attempt
  // left as AWS took it, and the run is killed right after.
  const twoSegments = () =>
    install(
      { X: rec('x-1', SSM, { Name: 'x-1', Value: 'old' }), T: rec('t-1', SSM, { Name: 't-1' }) },
      [
        segment(1, { operations: [created('T', 't-1')] as never }),
        segment(2, { operations: [], failedOperations: [failedX()] as never }),
      ]
    );

  it("keeps it in an older segment once the update's segment has popped", async () => {
    twoSegments();
    await rollback();
    expect(calls).not.toContain('delete T t-1');
  });

  it('keeps it on a re-run after a kill right after the pop of the update\'s segment', async () => {
    twoSegments();
    killOn = (event) => event === 'pop';
    await rollback();
    expect(journal.segments.map((seg) => seg.timestamp)).toEqual([1]);
    expect(journal.segments[0]?.leftLiveReads).toContainEqual(
      expect.objectContaining({ logicalId: 'T', physicalId: 't-1' })
    );
    dead = false;
    killOn = undefined;
    calls = [];
    await rollback();
    expect(calls).not.toContain('delete T t-1');
  });

  it('keeps it on a re-run after a kill when only the sent value spells it (no journaled reads)', async () => {
    install(
      { X: rec('x-1', SSM, { Name: 'x-1', Value: 'old' }), T: rec('t-1', SSM, { Name: 't-1' }) },
      [
        segment(1, { operations: [created('T', 't-1')] as never }),
        segment(2, { operations: [], failedOperations: [failedX({ reads: [] })] as never }),
      ]
    );
    killOn = (event) => event === 'pop';
    await rollback();
    dead = false;
    killOn = undefined;
    calls = [];
    await rollback();
    expect(calls).not.toContain('delete T t-1');
  });

  it('keeps T on a re-run after a kill when the sent value spells a copy of T only the journal names', async () => {
    // X's attempt spells T's old copy, which only the journal names: the pop saves T as X's read.
    const t = replaced('T', SSM, 't-old', 't-new');
    install(
      { X: rec('x-1', SSM, { Name: 'x-1', Value: 'old' }), T: rec('t-new', SSM, { Name: 't-new' }) },
      [
        segment(1, { operations: [t] as never }),
        segment(2, {
          operations: [],
          failedOperations: [failedX({ reads: [], attemptedProperties: { Name: 'x-1', Value: 't-old' } })] as never,
        }),
      ]
    );
    killOn = (event) => event === 'pop';
    await rollback();
    dead = false;
    killOn = undefined;
    calls = [];
    await rollback();
    expect(calls.filter((c) => c.startsWith('delete T'))).toEqual([]);
    expect(printed.warn.some((l) => l.includes('the new resource (t-new) was not deleted: X,'))).toBe(true);
  });

  it("deletes it on a --revert-failed re-run whose revert lands, though an earlier pass saved the update's reads", async () => {
    const y = {
      ...failedX({ reads: [] }),
      logicalId: 'Y',
      physicalId: 'y-1',
      previousState: rec('y-1', SSM, { Name: 'y-1', Value: 'old' }),
      attemptedProperties: { Name: 'y-1', Value: 'new' },
    };
    install(
      {
        X: rec('x-1', SSM, { Name: 'x-1', Value: 'old' }),
        Y: rec('y-1', SSM, { Name: 'y-1', Value: 'old' }),
        T: rec('t-1', SSM, { Name: 't-1' }),
      },
      [segment(1, { operations: [created('T', 't-1')] as never, failedOperations: [failedX(), y] as never })]
    );
    // Y's revert lands and leaves the journal, saving what X, still unreverted, reads.
    failUpdate.add('update x-1');
    await rollback({ revertFailed: true });
    expect(calls).not.toContain('delete T t-1');
    expect(journal.segments[0]?.leftLiveReads).toContainEqual(
      expect.objectContaining({ logicalId: 'T', physicalId: 't-1' })
    );
    failUpdate.clear();
    calls = [];
    await rollback({ revertFailed: true });
    expect(calls).toEqual(['update X x-1', 'delete T t-1']);
  });

  it('deletes it across segments with --revert-failed: the landed revert saves no read', async () => {
    twoSegments();
    await rollback({ revertFailed: true });
    expect(calls).toEqual(['update X x-1', 'delete T t-1']);
    expect(journal.segments).toEqual([]);
  });

  const SECRET = 'AWS::SecretsManager::Secret';
  const SECRET_ARN = 'arn:aws:secretsmanager:us-east-1:000000000000:secret:s-1';
  const stopped = async (extra: Record<string, unknown>): Promise<unknown> =>
    rollbackCommand(STACK, { ...extra, yes: true, stateBucket: 'b', region: REGION } as never).then(
      () => undefined,
      (error: unknown) => error
    );

  // T's delete-first reversal deletes its new copy before re-creating the old one. X's attempt may
  // read that copy; with `deferred`, X also reads a secret whose revert regenerates it, so X's
  // revert runs after the completed replay, which waits on T: T is kept, X named, exit 2.
  for (const [revertFailed, deferred] of [[false, false], [false, true], [true, true]] as const) {
    it(`keeps a delete-first T's new copy for X's attempt, stopping each pass${revertFailed ? ' (--revert-failed)' : ''}${deferred ? ', X deferred' : ''}`, async () => {
      const t = { ...replaced('T', SSM, 't-old', 't-new'), oldDeletedBeforeCreate: true };
      const secret = {
        logicalId: 'S',
        changeType: 'UPDATE',
        resourceType: SECRET,
        provisionedBy: 'sdk',
        physicalId: SECRET_ARN,
        properties: { GenerateSecretString: { PasswordLength: 32 } },
        previousState: rec(SECRET_ARN, SECRET, { GenerateSecretString: { PasswordLength: 16 } }),
      };
      const ref = `{{resolve:secretsmanager:${SECRET_ARN}:SecretString}}`;
      const before = rec('x-1', SSM, { Name: 'x-1', Value: deferred ? ref : 'old' }, ['T', ...(deferred ? ['S'] : [])]);
      install(
        {
          X: before,
          T: rec('t-new', SSM, { Name: 't-new' }),
          ...(deferred && { S: rec(SECRET_ARN, SECRET, secret.properties) }),
        },
        [
          segment(1, {
            operations: [t, ...(deferred ? [secret] : [])] as never,
            failedOperations: [
              failedX({ previousState: before, attemptedProperties: { Name: 'x-1', Value: 't-new' } }),
            ] as never,
          }),
        ]
      );
      const error = await stopped(revertFailed ? { revertFailed: true } : {});
      expect(calls.filter((c) => / [TX] /.test(c))).toEqual([]);
      expect(state.resources['T']?.physicalId).toBe('t-new');
      expect(heldNamed()).toBe(true);
      expect((error as { exitCode?: number } | undefined)?.exitCode).toBe(2);
      // X is left as the deploy made it, reading T's kept copy: the re-run has nothing to send.
      expect(journal.segments).toEqual([]);
      calls = [];
      await stopped(revertFailed ? { revertFailed: true } : {});
      expect(calls).toEqual([]);
      expect(state.resources['T']?.physicalId).toBe('t-new');
    });
  }

  // R's revert (to a value reading nothing) fails while R names T's new copy, and X's attempt orders
  // after T by DependsOn alone: a plain re-run retries R but leaves X, so the way out names both.
  it("names --revert-failed for a delete-first T a failed reader and X's attempt both hold", async () => {
    const t = { ...replaced('T', SSM, 't-old', 't-new'), oldDeletedBeforeCreate: true };
    const r = {
      logicalId: 'R',
      changeType: 'UPDATE',
      resourceType: SSM,
      provisionedBy: 'sdk',
      physicalId: 'r-1',
      properties: { Name: 'r-1', Value: 't-new' },
      previousState: rec('r-1', SSM, { Name: 'r-1', Value: 'none' }),
      wasReplaced: false,
      reads: ['T'],
    };
    install(
      {
        X: rec('x-1', SSM, { Name: 'x-1', Value: 'old' }, ['T']),
        R: rec('r-1', SSM, { Name: 'r-1', Value: 't-new' }, ['T']),
        T: rec('t-new', SSM, { Name: 't-new' }),
      },
      [
        segment(1, {
          operations: [t, r] as never,
          failedOperations: [
            failedX({
              previousState: rec('x-1', SSM, { Name: 'x-1', Value: 'old' }, ['T']),
              attemptedProperties: { Name: 'x-1', Value: 'gate' },
            }),
          ] as never,
        }),
      ]
    );
    failUpdate.add('update r-1');
    const error = await stopped({});
    expect((error as { exitCode?: number } | undefined)?.exitCode).toBe(2);
    expect(calls.filter((c) => c.startsWith('delete') || c.startsWith('create'))).toEqual([]);
    expect(state.resources['T']?.physicalId).toBe('t-new');
    const text = [...printed.warn, String((error as Error | undefined)?.message)].join('\n');
    expect(text).toContain(`keep the new resource. Re-running \`cdkd rollback\` retries R. ${WAY_OUT}`);
    expect(text).not.toContain('then reverses it');

    failUpdate.clear();
    calls = [];
    printed.warn.length = 0;
    expect(await stopped({ revertFailed: true })).toBeUndefined();
    expect(calls).toEqual(['update X x-1', 'update R r-1', 'delete T t-new', 'create T']);
    expect(state.resources['T']?.physicalId).toBe('t-re');
    expect(journal.segments).toEqual([]);
  });

  it("promises no reversal when X's failed op sits in a newer segment the plain run pops", async () => {
    const t = { ...replaced('T', SSM, 't-old', 't-new'), oldDeletedBeforeCreate: true };
    const r = {
      logicalId: 'R',
      changeType: 'UPDATE',
      resourceType: SSM,
      provisionedBy: 'sdk',
      physicalId: 'r-1',
      properties: { Name: 'r-1', Value: 't-new' },
      previousState: rec('r-1', SSM, { Name: 'r-1', Value: 'none' }),
      wasReplaced: false,
      reads: ['T'],
    };
    const xRecord = rec('x-1', SSM, { Name: 'x-1', Value: 'old' }, ['T']);
    install(
      { X: xRecord, R: rec('r-1', SSM, { Name: 'r-1', Value: 't-new' }, ['T']), T: rec('t-new', SSM, { Name: 't-new' }) },
      [
        segment(1, { operations: [t, r] as never }),
        segment(2, {
          operations: [],
          failedOperations: [failedX({ previousState: xRecord, attemptedProperties: { Name: 'x-1', Value: 'gate' } })] as never,
        }),
      ]
    );
    failUpdate.add('update r-1');
    const error = await stopped({});
    expect((error as { exitCode?: number } | undefined)?.exitCode).toBe(2);
    const text = [...printed.warn, String((error as Error | undefined)?.message)].join('\n');
    expect(text).toContain(WAY_OUT);
    expect(text).not.toContain('then reverses it');

    failUpdate.clear();
    calls = [];
    await stopped({ revertFailed: true });
    expect(calls.filter((c) => / T /.test(c))).toEqual([]);
    expect(state.resources['T']?.physicalId).toBe('t-new');
  });

  it('gives the way out when the failed reader is itself the unreverted failed update', async () => {
    // X's completed update names T's new copy and its revert fails; a newer segment's update of X
    // failed after AWS took it. A plain re-run reverting X would not release T.
    const t = { ...replaced('T', SSM, 't-old', 't-new'), oldDeletedBeforeCreate: true };
    const x = {
      logicalId: 'X',
      changeType: 'UPDATE',
      resourceType: SSM,
      provisionedBy: 'sdk',
      physicalId: 'x-1',
      properties: { Name: 'x-1', Value: 't-new' },
      previousState: rec('x-1', SSM, { Name: 'x-1', Value: 'none' }),
      wasReplaced: false,
      reads: ['T'],
    };
    const xRecord = rec('x-1', SSM, { Name: 'x-1', Value: 't-new' }, ['T']);
    install({ X: xRecord, T: rec('t-new', SSM, { Name: 't-new' }) }, [
      segment(1, { operations: [t, x] as never }),
      segment(2, {
        operations: [],
        failedOperations: [failedX({ previousState: xRecord, attemptedProperties: { Name: 'x-1', Value: 'gate' } })] as never,
      }),
    ]);
    failUpdate.add('update x-1');
    const error = await stopped({});
    expect((error as { exitCode?: number } | undefined)?.exitCode).toBe(2);
    expect(state.resources['T']?.physicalId).toBe('t-new');
    const text = [...printed.warn, String((error as Error | undefined)?.message)].join('\n');
    expect(text).toContain(`keep the new resource. ${WAY_OUT}`);
    expect(text).not.toContain('then reverses it');
  });

  it('points at --revert-failed when only the failed update keeps a kept old copy from re-adoption', async () => {
    // An inline policy cannot be listed, so re-adopting the old one would delete the new one.
    const POLICY = 'AWS::IAM::RolePolicy';
    const t = { ...replaced('T', POLICY, 't-old', 't-new'), oldResourceRetained: true };
    install(
      { X: rec('x-1', SSM, { Name: 'x-1', Value: 'old' }), T: rec('t-new', POLICY, { Name: 't-new' }) },
      [
        segment(1, {
          operations: [t] as never,
          failedOperations: [failedX({ attemptedProperties: { Name: 'x-1', Value: 't-new' } })] as never,
        }),
      ]
    );
    await rollback();
    expect(calls.filter((c) => c.startsWith('delete T'))).toEqual([]);
    const refusal = printed.warn.find((l) => l.includes('Not re-adopting'));
    expect(refusal).toContain('X did not revert and still uses its new resource');
    expect(refusal).toContain(WAY_OUT);
  });

  it('points at --revert-failed when a failed reader and the failed update both keep the old copy from re-adoption', async () => {
    const POLICY = 'AWS::IAM::RolePolicy';
    const t = { ...replaced('T', POLICY, 't-old', 't-new'), oldResourceRetained: true };
    const r = {
      logicalId: 'R',
      changeType: 'UPDATE',
      resourceType: SSM,
      provisionedBy: 'sdk',
      physicalId: 'r-1',
      properties: { Name: 'r-1', Value: 't-new' },
      previousState: rec('r-1', SSM, { Name: 'r-1', Value: 'none' }),
      wasReplaced: false,
      reads: ['T'],
    };
    install(
      {
        X: rec('x-1', SSM, { Name: 'x-1', Value: 'old' }),
        R: rec('r-1', SSM, { Name: 'r-1', Value: 't-new' }, ['T']),
        T: rec('t-new', POLICY, { Name: 't-new' }),
      },
      [
        segment(1, {
          operations: [t, r] as never,
          failedOperations: [failedX({ attemptedProperties: { Name: 'x-1', Value: 't-new' } })] as never,
        }),
      ]
    );
    failUpdate.add('update r-1');
    await rollback();
    expect(calls.filter((c) => c.startsWith('delete T'))).toEqual([]);
    const refusal = printed.warn.find((l) => l.includes('Not re-adopting'));
    expect(refusal).toContain('R, X did not revert');
    expect(refusal).toContain(`Re-running \`cdkd rollback\` retries R. ${WAY_OUT}`);
    expect(refusal).not.toContain('then deletes it');
  });
});

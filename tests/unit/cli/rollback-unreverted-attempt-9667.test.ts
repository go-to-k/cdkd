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
  getAwsClients: vi.fn(() => ({})),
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
});

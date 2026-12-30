/**
 * go-to-k/cdkd#9656 through the real `cdkd rollback` driver and the journal's real pop carry: a
 * rollback interrupted in a newer segment after it left a copy live (a custom resource's moved-off
 * id whose Delete was never sent, or a bucket's new copy whose delete failed), run again, must still
 * keep the replacement's new copy that copy reads in an older segment.
 *
 * NoDeleteUnderReader (CdkdMovedIdCleanup.tla, SaveCopyReads) -> the `keeps` case; SaveSeededReads
 * (CrashQueued, PopKCrash) -> the two-kill case.
 */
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
let failDelete: Set<string>;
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

const CR = 'Custom::Thing';
const TOKEN = 'arn:aws:lambda:us-east-1:123456789012:function:h';
const keeper = (id: string, target: string, extra: Record<string, unknown> = {}) =>
  rec(id, CR, { ServiceToken: TOKEN, Name: id, Target: target, ...extra }, ['X']);

describe('a re-run of a stopped rollback keeps what a copy the stopped pass left live reads (#9656)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    calls = [];
    printed.warn.length = 0;
    interruptOn = undefined;
    failDelete = new Set();
    killOn = undefined;
    dead = false;
    provider.create.mockImplementation(async (logicalId: string) => {
      alive();
      calls.push(`create ${logicalId}`);
      return { physicalId: logicalId === 'X' ? '/x-1' : `${logicalId}-1`, attributes: {} };
    });
    provider.update.mockImplementation(async (logicalId: string, physicalId: string) => {
      alive();
      calls.push(`update ${logicalId} ${physicalId}`);
      if (physicalId === interruptOn) process.emit('SIGINT', 'SIGINT');
      // K's handler derives its id from Name: the revert answers k-1 again.
      return logicalId === 'K' && physicalId === 'k-2'
        ? { physicalId: 'k-1', wasReplaced: true, oldPhysicalIdLeftForCleanup: true, attributes: {} }
        : { physicalId, wasReplaced: false };
    });
    provider.delete.mockImplementation(async (logicalId: string, physicalId: string) => {
      alive();
      calls.push(`delete ${logicalId} ${physicalId}`);
      if (`delete ${physicalId}` === interruptOn) process.emit('SIGINT', 'SIGINT');
      if (failDelete.has(physicalId)) throw new Error('deliberate');
    });
  });

  // X (an SSM parameter) replaced by an older failed deploy, K (reading it) updated there; a newer
  // one moved K's id to k-2 with a NoEcho value, so no entry can list k-2.
  const install9656 = (policy: Record<string, unknown> = {}) =>
    install(
      {
        X: rec('/x-2', SSM, { Name: '/x-2' }),
        K: { ...keeper('k-2', '/x-2', { Secret: '***' }), noEchoLeaves: [['Secret']], ...policy } as never,
      },
      [
        segment(1, {
          operations: [
            replaced('X', SSM, '/x-1', '/x-2'),
            {
              logicalId: 'K',
              changeType: 'UPDATE',
              resourceType: CR,
              provisionedBy: 'sdk',
              physicalId: 'k-1',
              properties: keeper('k-1', '/x-2').properties,
              previousState: keeper('k-1', '/x-1'),
              previousResourceType: CR,
              wasReplaced: false,
              reads: ['X'],
            },
          ] as never,
        }),
        segment(2, {
          operations: [
            {
              logicalId: 'K',
              changeType: 'UPDATE',
              resourceType: CR,
              provisionedBy: 'sdk',
              physicalId: 'k-2',
              properties: { ...keeper('k-2', '/x-2').properties, Secret: '***' },
              previousState: { ...keeper('k-1', '/x-2'), ...policy },
              previousResourceType: CR,
              oldResourceRetained: false,
              oldDeletedBeforeCreate: false,
              wasReplaced: true,
              oldPhysicalIdLeftForCleanup: true,
              reads: ['X'],
            },
          ] as never,
        }),
      ]
    );
  const keptFor = (who: string): boolean =>
    printed.warn.some(
      (l) =>
        l.includes('the new resource (/x-2) was not deleted') &&
        l.includes(`${who}, whose copy this rollback leaves in AWS without tracking it, still uses it`)
    );
  const rerun = async (): Promise<void> => {
    interruptOn = undefined;
    killOn = undefined;
    dead = false;
    calls = [];
    printed.warn.length = 0;
    await rollback();
  };

  it("keeps, on a re-run, the new copy the id K moved off reads, left live by an interrupt in K's segment", async () => {
    install9656();
    interruptOn = 'k-2';
    await rollback();
    // Stopped after K's segment, before X's: K's op left the journal, its reads did not.
    expect(calls).toEqual(['update K k-2']);
    expect(journal.segments.map((seg) => seg.timestamp)).toEqual([1]);
    expect(journal.segments[0]?.leftLiveReads).toContainEqual({
      logicalId: 'X',
      physicalId: '/x-2',
      readers: [],
      leftBy: [{ logicalId: 'K', physicalId: 'k-2', resourceType: CR, scope: { ServiceToken: TOKEN } }],
    });
    await rerun();
    expect(calls).toContain('create X');
    expect(calls).not.toContain('delete X /x-2');
    expect(keptFor('K')).toBe(true);
    expect(state.supersededResources?.map((row) => row.state.physicalId)).toEqual(['/x-2']);
  });

  it('keeps it when a pass killed after reverting K, re-run, is killed again right after popping K\'s segment', async () => {
    install9656();
    killOn = (event) => event === 'save' && state.resources['K']?.physicalId === 'k-1';
    await rollback();
    expect(calls).toEqual(['update K k-2']);
    expect(journal.segments.map((seg) => seg.timestamp)).toEqual([1, 2]);
    // The second pass, killed as soon as K's segment leaves the journal.
    dead = false;
    calls = [];
    killOn = (event) => event === 'pop';
    await rollback();
    expect(journal.segments.map((seg) => seg.timestamp)).toEqual([1]);
    expect(calls).not.toContain('delete K k-2');
    await rerun();
    expect(calls).toContain('create X');
    expect(calls).not.toContain('delete X /x-2');
    expect(keptFor('K')).toBe(true);
  });

  it('deletes it on a re-run once the stopped pass deleted the id K moved off', async () => {
    install9656();
    interruptOn = 'delete k-2';
    await rollback();
    expect(calls).toEqual(['update K k-2', 'delete K k-2']);
    expect(journal.segments.map((seg) => seg.timestamp)).toEqual([1]);
    await rerun();
    expect(calls).toContain('delete X /x-2');
  });

  it("deletes it on a re-run under the id K's Retain policy kept, as CloudFormation does", async () => {
    install9656({ updateReplacePolicy: 'Retain' });
    // K goes back to k-1 with no handler call, so the pass is stopped where its segment ends.
    killOn = (event) => event === 'pop';
    await rollback();
    expect(calls).toEqual([]);
    expect(journal.segments.map((seg) => seg.timestamp)).toEqual([1]);
    await rerun();
    expect(calls).toContain('delete X /x-2');
  });

  // The issue's path: a newer deploy replaced B (a bucket) with a copy that reads X's new copy (its
  // old copy read nothing); its new copy's delete fails, so the first pass leaves it live with no
  // record, then stops before X's segment.
  const installBucket = () =>
    install(
      { X: rec('/x-2', SSM, { Name: '/x-2' }), B: rec('b-2', BUCKET, { Name: 'b-2' }, ['X']) },
      [
        segment(1, { operations: [replaced('X', SSM, '/x-1', '/x-2')] as never }),
        segment(2, { operations: [{ ...replaced('B', BUCKET, 'b-1', 'b-2'), reads: ['X'] }] as never }),
      ]
    );

  it("keeps, on a re-run, X's new copy that the bucket copy a failed delete left live reads", async () => {
    installBucket();
    failDelete.add('b-2');
    interruptOn = 'delete b-2';
    await rollback();
    expect(calls).toEqual(['create B', 'delete B b-2']);
    expect(journal.segments.map((seg) => seg.timestamp)).toEqual([1]);
    await rerun();
    expect(calls).toContain('create X');
    expect(calls).not.toContain('delete X /x-2');
    expect(keptFor('B')).toBe(true);
  });

  it('keeps it when a pass is killed right after stripping a failed CREATE whose copy it left live', async () => {
    install(
      { X: rec('/x-2', SSM, { Name: '/x-2' }) },
      [
        segment(1, { operations: [replaced('X', SSM, '/x-1', '/x-2')] as never }),
        segment(2, {
          operations: [],
          supersededLogicalIds: ['K'],
          failedOperations: [
            {
              logicalId: 'K',
              changeType: 'CREATE',
              resourceType: TOPIC,
              provisionedBy: 'sdk',
              physicalId: 'k-1',
              physicalIdRecoveredFromError: true,
              properties: { Name: 'k-1', Target: '/x-2' },
              reads: ['X'],
            },
          ] as never,
        }),
      ]
    );
    killOn = (event) => event === 'strip';
    await rollback({ revertFailed: true });
    const stripped = journal.segments.find((seg) => seg.timestamp === 2)?.failedOperations ?? [];
    expect(stripped).toEqual([]);
    expect(calls).not.toContain('delete K k-1');
    await rerun();
    expect(calls).toContain('create X');
    expect(calls).not.toContain('delete X /x-2');
    expect(keptFor('K')).toBe(true);
  });

  it("deletes X's new copy on a re-run once the stopped pass deleted the bucket's new copy", async () => {
    installBucket();
    interruptOn = 'delete b-2';
    await rollback();
    expect(calls).toEqual(['create B', 'delete B b-2']);
    expect(journal.segments.map((seg) => seg.timestamp)).toEqual([1]);
    await rerun();
    expect(calls).toContain('delete X /x-2');
  });
});

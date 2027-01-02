/**
 * go-to-k/cdkd#9515 through the real `cdkd rollback` driver: the failed ops each segment hands the
 * moved-id cleanup (`--orphan`, no `--revert-failed`, `--revert-failed`), and a rollback stopped
 * between segments and run again, which only the journal's `leftLiveReads` tell what the stopped
 * run left in AWS.
 *
 * NoReaderOnDeletedId (CdkdMovedIdCleanup.tla) -> the `keeps` cases.
 * NoNeedlessKeep (CdkdMovedIdCleanup.tla) -> the `deletes` case.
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
import { mergedLeftLiveReads } from '../../../src/types/rollback-journal.js';

const REGION = 'us-east-1';
const STACK = 'S';
const CR = 'Custom::Thing';
const SSM = 'AWS::SSM::Parameter';
const TOPIC = 'AWS::SNS::Topic';

const rec = (
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  dependencies: string[] = []
) => ({ physicalId, resourceType, properties, attributes: {}, dependencies, provisionedBy: 'sdk' as const });

const RES_OP = {
  logicalId: 'Res',
  changeType: 'UPDATE',
  resourceType: CR,
  provisionedBy: 'sdk',
  physicalId: 'name-2',
  properties: { Name: 'name-2' },
  previousState: rec('name-1', CR, { Name: 'name-1' }),
  previousResourceType: CR,
  oldResourceRetained: false,
  oldDeletedBeforeCreate: false,
  wasReplaced: true,
  oldPhysicalIdLeftForCleanup: true,
};
const TOPIC_OP = {
  logicalId: 'Topic',
  changeType: 'UPDATE',
  resourceType: TOPIC,
  provisionedBy: 'sdk',
  physicalId: 'topic',
  previousState: rec('topic', TOPIC, { DisplayName: 'v1' }),
  wasReplaced: false,
};
const M_FAILED = {
  logicalId: 'M',
  changeType: 'UPDATE',
  resourceType: SSM,
  provisionedBy: 'sdk',
  physicalId: '/app/m',
  previousState: rec('/app/m', SSM, { Value: 'name-1' }, ['Res']),
  attemptedProperties: { Value: 'name-2' },
  acceptedWrite: true,
};
const N_CREATE = {
  logicalId: 'N',
  changeType: 'CREATE',
  resourceType: SSM,
  provisionedBy: 'sdk',
  physicalId: '/app/n',
  properties: { Value: 'name-2' },
  reads: ['Res'],
};

const segment = (timestamp: number, extra: Partial<RollbackJournalSegment>): RollbackJournalSegment =>
  ({ timestamp, reason: 'no-rollback-failure', initialDeploy: false, operations: [], ...extra }) as RollbackJournalSegment;

let calls: string[];
let journal: { segments: RollbackJournalSegment[] };
let state: StackState;
let interruptOn: string | undefined;
let readsFail: boolean;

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
      state = structuredClone(saved);
      return 'etag-2';
    }),
    addRollbackJournalEvidence: vi.fn(
      async (_s: string, _r: string, evidence: { leftLiveReads?: never }, at?: { timestamp: number }) => {
        const target = journal.segments.find((s) => s.timestamp === at?.timestamp);
        if (target === undefined) throw new Error('no such segment');
        if (readsFail && evidence.leftLiveReads !== undefined) throw new Error('AccessDenied: PutObject');
        if (evidence.leftLiveReads !== undefined) {
          target.leftLiveReads = mergedLeftLiveReads(target.leftLiveReads, evidence.leftLiveReads);
        }
      }
    ),
    rewriteRollbackJournalOperations: vi.fn(
      async (_s: string, _r: string, edit: (op: never, segment: RollbackJournalSegment) => never) => {
        for (const seg of journal.segments) seg.operations = seg.operations.map((op) => edit(op as never, seg));
      }
    ),
    popRollbackJournalSegment: vi.fn(async () => {
      const popped = journal.segments.pop()!;
      carryEvidence(popped, journal.segments.at(-1));
      return journal.segments.length;
    }),
    setRollbackJournalFailedOperations: vi.fn(async (_s: string, _r: string, ops: never[]) => {
      journal.segments.at(-1)!.failedOperations = ops;
    }),
    deleteState: vi.fn().mockResolvedValue(undefined),
    deleteRollbackJournal: vi.fn(async () => {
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

async function rollback(flags: { orphan?: readonly string[]; revertFailed?: boolean } = {}): Promise<void> {
  await rollbackCommand(STACK, {
    yes: true,
    stateBucket: 'b',
    region: REGION,
    ...flags,
  } as unknown as Parameters<typeof rollbackCommand>[1]).catch(() => undefined);
}

const deleted = (): boolean => calls.includes('delete Res name-2');
const keptFor = (who: string): boolean =>
  printed.warn.some(
    (l) => l.includes('moved off (name-2) is not sent a Delete') &&
        (l.includes(`${who} still read`) ||
          l.includes(`of ${who} may have written it`) ||
          l.includes(`left ${who} in AWS, which may still read it`))
  );

describe('cdkd rollback feeds every reader route to the moved-id cleanup (#9515)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    calls = [];
    printed.warn.length = 0;
    interruptOn = undefined;
    readsFail = false;
    provider.update.mockImplementation(async (logicalId: string, physicalId: string) => {
      calls.push(`update ${logicalId} ${physicalId}`);
      if (logicalId === interruptOn) process.emit('SIGINT', 'SIGINT');
      return logicalId === 'Res'
        ? { physicalId: 'name-1', wasReplaced: true, oldPhysicalIdLeftForCleanup: true, attributes: {} }
        : { physicalId, wasReplaced: false };
    });
    provider.delete.mockImplementation(async (logicalId: string, physicalId: string) => {
      calls.push(`delete ${logicalId} ${physicalId}`);
      if (logicalId === interruptOn) process.emit('SIGINT', 'SIGINT');
    });
  });

  const resources = () => ({
    Res: rec('name-2', CR, { Name: 'name-2' }),
    M: rec('/app/m', SSM, { Value: 'name-1' }, ['Res']),
  });

  for (const [name, flags, keeps] of [
    ['keeps the id an --orphan failed update AWS took names', { orphan: ['M'] }, true],
    ['keeps the id a failed update left without --revert-failed names', {}, true],
    ['keeps, for the run, the id even once --revert-failed reverts that update', { revertFailed: true }, true],
  ] as const) {
    it(name, async () => {
      install(resources(), [
        segment(1, { operations: [structuredClone(RES_OP)] as never, failedOperations: [structuredClone(M_FAILED)] as never }),
      ]);
      await rollback(flags);
      expect(state.resources['Res']?.physicalId).toBe('name-1');
      expect(deleted()).toBe(!keeps);
      if (keeps) expect(keptFor('M')).toBe(true);
    });
  }

  it('keeps, on a re-run after a stop inside a segment, the id an --orphan create the stopped run left reads', async () => {
    install(
      {
        ...resources(),
        // P reads Q, or the two deletes would run together.
        P: rec('/app/p', SSM, { Value: 'p' }, ['Q']),
        Q: rec('/app/q', SSM, { Value: 'q' }),
        N: rec('/app/n', SSM, { Value: 'name-2' }, ['Res']),
      },
      [
        segment(1, { operations: [structuredClone(RES_OP)] as never }),
        // In journal order: N's step, then P's delete, which stops the run before Q's.
        segment(2, {
          operations: [
            structuredClone(N_CREATE),
            { ...structuredClone(N_CREATE), logicalId: 'P', physicalId: '/app/p', properties: { Value: 'p' }, reads: [] },
            { ...structuredClone(N_CREATE), logicalId: 'Q', physicalId: '/app/q', properties: { Value: 'q' }, reads: [] },
          ] as never,
        }),
      ]
    );
    interruptOn = 'P';
    await rollback({ orphan: ['N'] });
    expect(state.resources['N']).toBeUndefined();
    expect(calls).toEqual(['delete P /app/p']);
    expect(journal.segments.map((s) => s.timestamp)).toEqual([1, 2]);
    interruptOn = undefined;
    await rollback({ orphan: ['N'] });
    expect(state.resources['Res']?.physicalId).toBe('name-1');
    expect(deleted()).toBe(false);
    // N's op is still journaled, with the reads its create journaled: N is named as a reader,
    // and the line promises no "nothing to do".
    expect(keptFor('N')).toBe(true);
    expect(printed.warn.some((l) => l.includes('no action is needed'))).toBe(false);
  });

  it('keeps, on a re-run after a stop between segments, the id an --orphan create the stopped run left reads', async () => {
    install(
      { ...resources(), Topic: rec('topic', TOPIC, { DisplayName: 'v2' }), N: rec('/app/n', SSM, { Value: 'name-2' }, ['Res']) },
      [
        segment(1, { operations: [structuredClone(RES_OP), structuredClone(TOPIC_OP)] as never }),
        segment(2, { operations: [structuredClone(N_CREATE)] as never }),
      ]
    );
    interruptOn = 'Topic';
    await rollback({ orphan: ['N'] });
    expect(state.resources['N']).toBeUndefined();
    expect(state.resources['Res']?.physicalId).toBe('name-2');
    expect(journal.segments.map((s) => s.timestamp)).toEqual([1]);
    expect(journal.segments[0]?.leftLiveReads).toEqual([
      { logicalId: 'Res', physicalId: 'name-2', readers: ['N'] },
    ]);
    interruptOn = undefined;
    await rollback({ orphan: ['N'] });
    expect(state.resources['Res']?.physicalId).toBe('name-1');
    expect(deleted()).toBe(false);
    expect(keptFor('N')).toBe(true);
    // Only the journal knew N this time: the line says so, and promises no "nothing to do".
    expect(printed.warn.some((l) => l.includes('an earlier, stopped pass of this rollback left N in AWS, which may still read it'))).toBe(true);
    expect(printed.warn.some((l) => l.includes('no action is needed'))).toBe(false);
  });

  it('on a re-run, holds nothing for a created copy the stopped pass deleted, and names the --orphan reader it left (#9651)', async () => {
    install(
      {
        ...resources(),
        T: rec('/app/t', SSM, { Value: 't' }),
        N: rec('/app/n', SSM, { Value: 'name-2' }, ['Res']),
        P: rec('/app/p', SSM, { Value: 'p' }, ['T']),
      },
      [
        segment(1, { operations: [structuredClone(RES_OP)] as never }),
        segment(2, {
          operations: [
            { ...structuredClone(N_CREATE), logicalId: 'T', physicalId: '/app/t', properties: { Value: 't' }, reads: [] },
            structuredClone(N_CREATE),
            { ...structuredClone(N_CREATE), logicalId: 'P', physicalId: '/app/p', properties: { Value: 'p' }, reads: ['T'] },
          ] as never,
        }),
      ]
    );
    interruptOn = 'P';
    await rollback({ orphan: ['N'] });
    expect(calls).toEqual(['delete P /app/p']);
    expect(state.resources['P']).toBeUndefined();
    expect(journal.segments.map((s) => s.timestamp)).toEqual([1, 2]);
    interruptOn = undefined;
    printed.warn.length = 0;
    await rollback({ orphan: ['N'] });
    expect(calls).toContain('delete T /app/t');
    expect(state.resources['T']).toBeUndefined();
    expect(printed.warn.some((l) => l.includes('keeping created T'))).toBe(false);
    expect(state.resources['Res']?.physicalId).toBe('name-1');
    expect(deleted()).toBe(false);
    expect(
      printed.warn.some((l) =>
        l.includes('an earlier, stopped pass of this rollback left N in AWS, which may still read it')
      )
    ).toBe(true);
    expect(printed.warn.some((l) => l.includes('N still reads it'))).toBe(false);
  });

  it('saves no state that drops a left-live reader whose read the journal did not take, and a re-run keeps the id', async () => {
    install(
      { ...resources(), N: rec('/app/n', SSM, { Value: 'name-2' }, ['Res']) },
      [
        segment(1, { operations: [structuredClone(RES_OP)] as never }),
        segment(2, { operations: [structuredClone(N_CREATE)] as never }),
      ]
    );
    readsFail = true;
    await rollback({ orphan: ['N'] });
    expect(state.resources['N']).toBeDefined();
    expect(state.resources['Res']?.physicalId).toBe('name-2');
    expect(journal.segments.map((s) => s.timestamp)).toEqual([1, 2]);
    expect(deleted()).toBe(false);
    readsFail = false;
    await rollback({ orphan: ['N'] });
    expect(state.resources['Res']?.physicalId).toBe('name-1');
    expect(deleted()).toBe(false);
    expect(keptFor('N')).toBe(true);
    // N really reads it: the next deploy deletes it unchecked, so this is no "nothing to do".
    expect(printed.warn.some((l) => l.includes('no action is needed'))).toBe(false);
  });
});

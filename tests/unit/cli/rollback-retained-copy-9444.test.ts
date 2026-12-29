/**
 * `cdkd rollback` through the real command and executor: a replacement that kept its old copy
 * under `UpdateReplacePolicy: Retain`, which the replay leaves unrecorded (skipped, absent or
 * `--orphan`ed), lists that copy in the stack's `retained.json` before its segment is popped. A
 * copy a record still names, or the run took back, adds nothing.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { StackState } from '../../../src/types/state.js';
import type { RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import type { RetainedResource } from '../../../src/state/s3-state-backend.js';
import { readAtKeyRegion } from '../_state-read-double.js';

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
vi.mock('../../../src/utils/aws-clients.js', () => {
  const clients = (region: string): Record<string, unknown> => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    credentialConfig: {},
    withRegion: (target: string) => clients(target),
    destroy: vi.fn(),
  });
  return {
    AwsClients: vi.fn(() => clients('us-east-1')),
    setAwsClients: vi.fn(),
    runWithStackAwsClients: (_c: unknown, fn: () => unknown) => fn(),
    getAwsClients: vi.fn(() => clients('us-east-1')),
  };
});
vi.mock('../../../src/provisioning/nested-stack-context.js', () => ({
  withNestedStackContext: (_ctx: unknown, fn: () => unknown) => fn(),
}));

const setupMock = vi.fn();
vi.mock('../../../src/cli/commands/state.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/cli/commands/state.js')>(
    '../../../src/cli/commands/state.js'
  );
  return { ...actual, setupStateBackend: (...args: unknown[]) => setupMock(...args) };
});

import { rollbackCommand } from '../../../src/cli/commands/rollback.js';

const REGION = 'us-east-1';
const STACK = 'S';
const TYPE = 'AWS::SNS::Topic';
const rec = (physicalId: string) => ({
  physicalId,
  resourceType: TYPE,
  properties: { DisplayName: physicalId },
  attributes: {},
  dependencies: [],
  provisionedBy: 'sdk' as const,
});

const retainedReplacement = (extra: Record<string, unknown> = {}) => ({
  logicalId: 'R',
  changeType: 'UPDATE' as const,
  resourceType: TYPE,
  provisionedBy: 'sdk' as const,
  physicalId: 'r-new',
  previousState: { ...rec('r-old'), updateReplacePolicy: 'Retain' as const },
  oldResourceRetained: true,
  ...extra,
});
const segment = (timestamp: number, operations: unknown[]): RollbackJournalSegment =>
  ({
    timestamp,
    reason: 'no-rollback-failure',
    initialDeploy: false,
    operations,
  }) as RollbackJournalSegment;

let live: Set<string>;
let retained: RetainedResource[] | null;
let order: string[];

function install(
  segments: RollbackJournalSegment[],
  resources: Record<string, ReturnType<typeof rec>>,
  extra: Partial<StackState> = {},
  saveRetained: () => Promise<void> = async () => undefined,
  stack = STACK
) {
  const record = {
    version: 15,
    stackName: stack,
    region: REGION,
    resources,
    outputs: {},
    lastModified: 1,
    ...extra,
  } as unknown as StackState;
  const backend = {
    getRegistryMarker: vi.fn().mockResolvedValue(null),
    claimRegistryMarker: vi.fn().mockResolvedValue('claimed'),
    lockUnderPrefix: vi.fn().mockResolvedValue(false),
    listTopLevelPrefixes: vi.fn().mockResolvedValue([]),
    recordUnderPrefix: vi.fn().mockResolvedValue('absent'),
    listStacks: vi.fn().mockResolvedValue([{ stackName: stack, region: REGION }]),
    listRawKeys: vi.fn().mockResolvedValue([]),
    getState: vi.fn().mockResolvedValue(readAtKeyRegion(record, REGION)),
    loadRollbackJournal: vi.fn(async (name: string) =>
      name === stack ? { journalVersion: 1, stackName: stack, region: REGION, segments } : null
    ),
    dropRollbackJournalSegments: vi.fn(async () => {
      order.push('drop');
      return 1;
    }),
    saveState: vi.fn(async (..._args: unknown[]) => 'etag-2'),
    addRollbackJournalEvidence: vi.fn(async () => undefined),
    popRollbackJournalSegment: vi.fn(async () => {
      order.push('pop');
      return 0;
    }),
    setRollbackJournalFailedOperations: vi.fn().mockResolvedValue(undefined),
    deleteState: vi.fn().mockResolvedValue(undefined),
    deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
    loadRetainedRecord: vi.fn(async () => retained),
    saveRetainedResources: vi.fn(async (_s: string, _r: string, entries: RetainedResource[]) => {
      await saveRetained();
      order.push('retained');
      retained = entries;
    }),
  };
  setupMock.mockResolvedValue({
    stateBackend: { ...backend, prefix: 'cdkd' },
    lockManager: {
      acquireLockWithRetry: vi.fn().mockResolvedValue(undefined),
      releaseLock: vi.fn().mockResolvedValue(undefined),
      getLockInfo: vi.fn().mockResolvedValue(null),
    },
    awsClients: {},
    region: REGION,
    bucket: 'b',
    prefix: 'cdkd',
    exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
    dispose: vi.fn(),
  });
  return backend;
}

const run = async (
  extra: Record<string, unknown> = {},
  stack = STACK
): Promise<string | undefined> => {
  try {
    await rollbackCommand(stack, {
      yes: true,
      stateBucket: 'b',
      region: REGION,
      ...extra,
    } as unknown as Parameters<typeof rollbackCommand>[1]);
    return undefined;
  } catch (error) {
    return (error as Error).name;
  }
};

const lines = (level: 'warn' | 'error'): string[] =>
  (logger[level] as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
const KEPT_LINE = /R's old copy r-old \(AWS::SNS::Topic\), kept in AWS by UpdateReplacePolicy: Retain/;
const keptLine = (): string | undefined => lines('warn').find((l) => KEPT_LINE.test(l));
const R_OLD = { logicalId: 'R', resourceType: TYPE, physicalId: 'r-old' };
const deleted = (): string[] => provider.delete.mock.calls.map((c) => String(c[1]));

describe('cdkd rollback: a retained old copy the replay leaves unrecorded (#9444)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    live = new Set(['r-old', 'r-new', 'r-other']);
    retained = null;
    order = [];
    provider.create.mockImplementation(async (logicalId: string) => ({
      physicalId: `${logicalId.toLowerCase()}-made`,
      attributes: {},
    }));
    provider.delete.mockImplementation(async (_l: string, physicalId: string) => {
      live.delete(physicalId);
    });
    provider.readCurrentState.mockImplementation(async (physicalId: string) =>
      live.has(physicalId) ? { DisplayName: physicalId } : undefined
    );
  });

  it.each([
    ['its record holds another copy (skip-mismatch)', { R: rec('r-other') }, {}],
    ['its record is gone (skip-absent)', {} as Record<string, ReturnType<typeof rec>>, {}],
    ['--orphan names it', { R: rec('r-new') }, { orphan: ['R'] }],
  ])('%s: lists the copy in retained.json before the pop, and says so', async (_l, resources, flags) => {
    const backend = install([segment(1, [retainedReplacement()])], resources);
    await run(flags);
    // Kept when the failed deploy ran: a later holder of the name is not this copy.
    expect(retained).toEqual([{ ...R_OLD, keptAt: 1 }]);
    expect(order).toEqual(['retained', 'pop']);
    const line = keptLine();
    expect(line).toContain('retained.json');
    expect(line).toContain('cdkd import');
    expect(line).toContain('cdkd state orphan');
    expect(backend.popRollbackJournalSegment).toHaveBeenCalledTimes(1);
    expect(deleted()).not.toContain('r-old');
  });

  it('keeps every entry already listed, and adds a copy already listed only once', async () => {
    retained = [
      { logicalId: 'K', resourceType: 'AWS::S3::Bucket', physicalId: 'k', keptAt: 1 },
      { ...R_OLD, keptAt: 1 },
    ];
    const backend = install([segment(1, [retainedReplacement()])], { R: rec('r-other') });
    await run();
    expect(backend.saveRetainedResources).not.toHaveBeenCalled();
    expect(backend.popRollbackJournalSegment).toHaveBeenCalledTimes(1);
    retained = [{ logicalId: 'K', resourceType: 'AWS::S3::Bucket', physicalId: 'k', keptAt: 1 }];
    vi.clearAllMocks();
    install([segment(1, [retainedReplacement()])], { R: rec('r-other') });
    await run();
    expect(retained).toEqual([
      { logicalId: 'K', resourceType: 'AWS::S3::Bucket', physicalId: 'k', keptAt: 1 },
      expect.objectContaining(R_OLD),
    ]);
  });

  it('a failed write keeps the segment and fails the run', async () => {
    const backend = install([segment(1, [retainedReplacement()])], { R: rec('r-other') }, {}, () =>
      Promise.reject(new Error('AccessDenied'))
    );
    expect(await run()).toBe('PartialFailureError');
    expect(backend.popRollbackJournalSegment).not.toHaveBeenCalled();
    expect(lines('error')).toContainEqual(expect.stringContaining('only record, is kept'));
    expect(keptLine()).toBeUndefined();
  });

  it('a re-adopt whose state save never landed still lists the copy', async () => {
    // The new copy is kept too, so no delete waits on a landed save.
    const backend = install([segment(1, [retainedReplacement()])], {
      R: { ...rec('r-new'), updateReplacePolicy: 'Retain' } as ReturnType<typeof rec>,
    });
    // Only the saves naming the re-adopted copy fail: the copy is in memory, never on S3.
    backend.saveState.mockImplementation(async (...args: unknown[]) => {
      const saved = args[2] as StackState;
      if (saved.resources['R']?.physicalId === 'r-old') throw new Error('AccessDenied: no write');
      return 'etag-2';
    });
    await run();
    expect(lines('warn')).toContainEqual(expect.stringContaining('Failed to persist state'));
    expect(backend.popRollbackJournalSegment).toHaveBeenCalledTimes(1);
    expect(retained).toEqual([expect.objectContaining(R_OLD)]);
    expect(order).toEqual(['retained', 'pop']);
  });

  it.each([
    ['the replay re-adopts it', { R: rec('r-new') }, {}],
    [
      'the record of another logical id names it',
      { R: rec('r-other'), Q: rec('r-old') },
      {},
    ],
    [
      'a listed copy names it',
      { R: rec('r-other') },
      { supersededResources: [{ logicalId: 'R', supersededAt: 1, state: rec('r-old') }] },
    ],
    [
      'a rollback orphan names it',
      { R: rec('r-other') },
      { orphans: [{ logicalId: 'R', orphanedAt: 1, state: rec('r-old') }] },
    ],
  ])('accounted for when %s: no entry, no line', async (_l, resources, extra) => {
    const backend = install(
      [segment(1, [retainedReplacement()])],
      resources,
      extra as Partial<StackState>
    );
    await run();
    expect(backend.saveRetainedResources).not.toHaveBeenCalled();
    expect(keptLine()).toBeUndefined();
    expect(backend.popRollbackJournalSegment).toHaveBeenCalledTimes(1);
  });

  it("accounted for when an older segment's CREATE of it is reversed by this run: no entry", async () => {
    const create = {
      logicalId: 'R',
      changeType: 'CREATE',
      resourceType: TYPE,
      provisionedBy: 'sdk',
      physicalId: 'r-old',
    };
    const backend = install(
      [segment(1, [create]), segment(2, [retainedReplacement()])],
      { R: rec('r-new') }
    );
    await run();
    expect(deleted()).toContain('r-old');
    expect(backend.saveRetainedResources).not.toHaveBeenCalled();
    expect(keptLine()).toBeUndefined();
    expect(backend.popRollbackJournalSegment).toHaveBeenCalledTimes(2);
  });

  describe("a nested child's records no parent run replays", () => {
    const pending = (): RollbackJournalSegment =>
      ({
        ...segment(2, [retainedReplacement()]),
        reason: 'nested-pending-parent',
        runId: 'gone-run',
      }) as RollbackJournalSegment;

    it('lists the retained copy one of them alone records before discarding them', async () => {
      install([pending()], { R: rec('r-other') }, {}, async () => undefined, 'P~C');
      await run({}, 'P~C');
      expect(retained).toEqual([{ ...R_OLD, keptAt: 2 }]);
      expect(order.slice(0, 2)).toEqual(['retained', 'drop']);
    });

    it('a failed listing discards nothing and stops the rollback', async () => {
      const backend = install(
        [pending()],
        { R: rec('r-other') },
        {},
        () => Promise.reject(new Error('AccessDenied')),
        'P~C'
      );
      expect(await run({}, 'P~C')).toBeDefined();
      expect(backend.dropRollbackJournalSegments).not.toHaveBeenCalled();
      expect(backend.popRollbackJournalSegment).not.toHaveBeenCalled();
    });
  });

  it('an explicit oldResourceRetained false is a deleted copy, whatever the policy said', async () => {
    const backend = install([segment(1, [retainedReplacement({ oldResourceRetained: false })])], {
      R: rec('r-other'),
    });
    await run();
    expect(backend.saveRetainedResources).not.toHaveBeenCalled();
    expect(keptLine()).toBeUndefined();
  });
});

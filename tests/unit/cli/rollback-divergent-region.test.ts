/**
 * Issue go-to-k/cdkd#3370 — `cdkd rollback` over a state record whose BODY
 * `region` disagrees with the KEY it was read from.
 *
 * `getState` reports that as `divergentBodyRegion` and normalizes the record to
 * the key's region, and the replay then acts there: a rolled-back CREATE's
 * delete that comes back not-found is read as "already gone", the row is
 * dropped and saved, and the resource stays live in the other region. The
 * destroy path refuses such a record (go-to-k/cdkd#3328); this is the rollback
 * half.
 *
 * Two call sites read the record, and each gets its own cases:
 *
 *  1. the start-of-run read — refused before the plan, the prompt and every
 *     replay arm. One case PER ARM that calls AWS, each with a control proving
 *     the same journal reaches that arm's provider call when the record agrees,
 *     so a refusal placed below any one arm reds here.
 *  2. the retry save's re-read after a lost conditional write — a rewrite that
 *     now diverges is NOT written over.
 *
 * The getState double is `readAtKeyRegion`, which reports divergence the way
 * production does; a double returning the stored record verbatim reports none
 * and every refusal case here would pass against a command that never refuses.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { StackState } from '../../../src/types/state.js';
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
  return l as {
    debug: ReturnType<typeof vi.fn>;
    info: ReturnType<typeof vi.fn>;
    warn: ReturnType<typeof vi.fn>;
    error: ReturnType<typeof vi.fn>;
  };
});
vi.mock('../../../src/utils/logger.js', () => ({ getLogger: () => logger }));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));

const replayProvider = {
  delete: vi.fn(async (_logicalId: string, ..._rest: unknown[]): Promise<void> => undefined),
  update: vi.fn(
    async (_logicalId: string, ..._rest: unknown[]): Promise<{ physicalId: string; wasReplaced?: boolean }> => ({
      physicalId: 'p',
    })
  ),
  create: vi.fn(async () => ({ physicalId: 'old' })),
  // go-to-k/cdkd#4658: the live identity matches the journaled token.
  resourceIdentity: async () => 'created-token',
};
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProviderFor: ({ resourceType }: { resourceType: string }) => ({
      // Real-shaped: only these types' providers read a creation identity.
      provider: [
        'AWS::Kinesis::Stream',
        'AWS::RDS::DBCluster',
        'AWS::RDS::DBInstance',
        'AWS::DocDB::DBCluster',
        'AWS::DocDB::DBInstance',
        'AWS::Neptune::DBCluster',
        'AWS::Neptune::DBInstance',
      ].includes(resourceType)
        ? replayProvider
        : { ...(replayProvider), resourceIdentity: undefined },
      provisionedBy: 'sdk',
    }),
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
  // go-to-k/cdkd#5064 phase 2: a replay binds the record's name generation.
  withNameGeneration: (_binding: unknown, fn: () => unknown) => fn(),
  isNameGeneration: (value: unknown) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0,
  stackInstanceNameSuffix: () => '000000000000',
  withStackScope: (_name: string, fn: () => unknown) => fn(),
  withSkipPrefix: (_skip: boolean, fn: () => unknown) => fn(),
  getCurrentSkipPrefix: () => true,
  // The rollback masker reads the type's name property (issue #4037).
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
import { STATE_REGION_DIVERGED } from '../../../src/state/malformed-resources-bag.js';
import { CdkdError } from '../../../src/utils/error-handler.js';

const KEY_REGION = 'us-east-1';
/** The body's value. Region-shaped on purpose: it is the one a message must NOT print. */
const BODY_REGION = 'eu-west-1';
const STACK = 'S';
const TYPE = 'AWS::SSM::Parameter';

type Arm = {
  label: string;
  /** The provider call this arm makes when the record agrees with its key. */
  reaches: 'delete' | 'update' | 'create';
  revertFailed?: boolean;
  resources: StackState['resources'];
  segment: Record<string, unknown>;
};

/**
 * One journal per replay arm that calls AWS. Built FRESH per call: the command
 * drains `journal.segments` in memory, so a shared object leaves a later case
 * reading "nothing to roll back".
 */
const ARMS: Arm[] = [
  {
    label: 'a rolled-back CREATE (delete)',
    reaches: 'delete',
    resources: { A: { physicalId: 'p', resourceType: TYPE, properties: {} } },
    segment: {
      operations: [{ logicalId: 'A', changeType: 'CREATE', resourceType: TYPE, physicalId: 'p' }],
    },
  },
  {
    label: 'an in-place UPDATE (revert)',
    reaches: 'update',
    resources: { A: { physicalId: 'p', resourceType: TYPE, properties: { Value: 'new' } } },
    segment: {
      operations: [
        {
          logicalId: 'A',
          changeType: 'UPDATE',
          resourceType: TYPE,
          physicalId: 'p',
          properties: { Value: 'new' },
          previousState: { physicalId: 'p', resourceType: TYPE, properties: { Value: 'old' } },
        },
      ],
    },
  },
  {
    label: 'a replacement UPDATE (reverse-replacement re-CREATE)',
    reaches: 'create',
    resources: { A: { physicalId: 'new', resourceType: TYPE, properties: { Value: 'new' } } },
    segment: {
      operations: [
        {
          logicalId: 'A',
          changeType: 'UPDATE',
          resourceType: TYPE,
          physicalId: 'new',
          properties: { Value: 'new' },
          previousResourceType: TYPE,
          oldResourceRetained: false,
          previousState: { physicalId: 'old', resourceType: TYPE, properties: { Value: 'old' } },
        },
      ],
    },
  },
  {
    label: 'a failed CREATE under --revert-failed (delete)',
    reaches: 'delete',
    revertFailed: true,
    resources: { A: { physicalId: 'p', resourceType: TYPE, properties: {} } },
    segment: {
      operations: [],
      failedOperations: [
        { logicalId: 'A', changeType: 'CREATE', resourceType: TYPE, physicalId: 'p' },
      ],
    },
  },
  {
    label: 'a failed UPDATE under --revert-failed (forced update)',
    reaches: 'update',
    revertFailed: true,
    resources: { A: { physicalId: 'p', resourceType: TYPE, properties: { Value: 'old' } } },
    segment: {
      operations: [],
      failedOperations: [
        {
          logicalId: 'A',
          changeType: 'UPDATE',
          resourceType: TYPE,
          physicalId: 'p',
          attemptedProperties: { Value: 'new' },
          previousState: { physicalId: 'p', resourceType: TYPE, properties: { Value: 'old' } },
        },
      ],
    },
  },
  {
    // go-to-k/cdkd#1710: the one AWS-calling arm with NO state row, so a
    // record listing no resources still reaches it.
    label: 'a proven failed-CREATE orphan under --revert-failed (delete, no state row)',
    reaches: 'delete',
    revertFailed: true,
    resources: {},
    segment: {
      operations: [],
      failedOperations: [
        {
          logicalId: 'A',
          changeType: 'CREATE',
          // A type whose provider journals a creation identity
          // (go-to-k/cdkd#4658), so the control reaches the delete.
          resourceType: 'AWS::Kinesis::Stream',
          physicalId: 'p',
          physicalIdRecoveredFromError: true,
          createdResourceIdentity: 'created-token',
        },
      ],
    },
  },
];

function install(opts: {
  resources: StackState['resources'];
  segment: Record<string, unknown>;
  /** Body region of the record at the start-of-run read. */
  bodyRegion: string;
  /** Body region of the record at the retry save's re-read; omitted = no retry. */
  rereadBodyRegion?: string;
  /** A second, OLDER segment replayed after `segment`. */
  olderSegment?: Record<string, unknown>;
}) {
  const popRollbackJournalSegment = vi.fn().mockResolvedValue(0);
  const deleteState = vi.fn().mockResolvedValue(undefined);
  const setRollbackJournalFailedOperations = vi.fn().mockResolvedValue(undefined);
  const record = (bodyRegion: string): StackState => ({
    version: 9,
    stackName: STACK,
    region: bodyRegion,
    resources: structuredClone(opts.resources),
    outputs: {},
    lastModified: 1,
  });
  const getState = vi
    .fn()
    .mockResolvedValueOnce(readAtKeyRegion(record(opts.bodyRegion), KEY_REGION));
  // The first step save loses (a rewrite under the run), which is the ONLY route to the re-read;
  // the marker save before the first delete (go-to-k/cdkd#9242) lands.
  let lost = opts.rereadBodyRegion === undefined;
  const saveState = vi.fn(async (_stack: string, _region: string, state: StackState) => {
    if (!lost && state.destroyUnsettled === undefined) {
      lost = true;
      throw new Error('PreconditionFailed');
    }
    return 'etag-2';
  });
  if (opts.rereadBodyRegion !== undefined) {
    getState.mockResolvedValueOnce(readAtKeyRegion(record(opts.rereadBodyRegion), KEY_REGION));
  }
  // go-to-k/cdkd#7523: the retry overwrites only this run's own write. An
  // agreeing re-read models that (the lost first save landed); a divergent
  // rewrite is never a body this run wrote.
  const readOwnStateWrite = vi
    .fn()
    .mockResolvedValue(
      opts.rereadBodyRegion === KEY_REGION ? { kind: 'own', etag: 'etag-own' } : { kind: 'foreign' }
    );
  setupMock.mockResolvedValue({
    stateBackend: {
      listTopLevelPrefixes: vi.fn().mockResolvedValue([]),
      getRegistryMarker: vi.fn().mockResolvedValue(null),
      claimRegistryMarker: vi.fn().mockResolvedValue('claimed'),
      listStacks: vi.fn().mockResolvedValue([{ stackName: STACK, region: KEY_REGION }]),
      listRawKeys: vi.fn().mockResolvedValue([]),
      getState,
      loadRollbackJournal: vi.fn().mockResolvedValue({
        journalVersion: 1,
        stackName: STACK,
        region: KEY_REGION,
        segments: [
          ...(opts.olderSegment ? [structuredClone(opts.olderSegment)] : []),
          structuredClone(opts.segment),
        ],
      }),
      saveState,
      readOwnStateWrite,
      stackRef: vi.fn((stack: string, region: string) => `${stack} (${region})`),
      addRollbackJournalEvidence: vi.fn(async () => undefined),
      popRollbackJournalSegment,
      setRollbackJournalFailedOperations,
      deleteState,
      // go-to-k/cdkd#7704: no ledger, so nothing holds the emptied record.
      loadCreateTokenLedger: vi.fn(async () => null),
      deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
    },
    lockManager: {
      acquireLockWithRetry: vi.fn().mockResolvedValue(undefined),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    },
    awsClients: {},
    region: KEY_REGION,
    bucket: 'b',
    prefix: 'cdkd',
    exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
    dispose: vi.fn(),
  });
  return {
    getState,
    saveState,
    readOwnStateWrite,
    popRollbackJournalSegment,
    deleteState,
    setRollbackJournalFailedOperations,
  };
}

const opts = (revertFailed?: boolean) =>
  ({
    yes: true,
    stateBucket: 'b',
    region: KEY_REGION,
    ...(revertFailed && { revertFailed: true }),
  }) as unknown as Parameters<typeof rollbackCommand>[1];

function awsCalls(): number {
  return (
    replayProvider.delete.mock.calls.length +
    replayProvider.update.mock.calls.length +
    replayProvider.create.mock.calls.length
  );
}

describe('cdkd rollback refuses a record whose body region diverged from its key (go-to-k/cdkd#3370)', () => {
  beforeEach(() => vi.clearAllMocks());

  for (const arm of ARMS) {
    it(`refuses before ${arm.label}, calling nothing and saving nothing`, async () => {
      const h = install({ ...arm, bodyRegion: BODY_REGION });
      const thrown = await rollbackCommand(STACK, opts(arm.revertFailed)).catch((e: unknown) => e);
      expect(thrown).toBeInstanceOf(CdkdError);
      expect((thrown as CdkdError).code).toBe(STATE_REGION_DIVERGED);
      expect(awsCalls(), 'a replay arm reached AWS before the refusal').toBe(0);
      expect(h.saveState).not.toHaveBeenCalled();
    });

    it(`CONTROL: the same journal reaches ${arm.label} when the record agrees`, async () => {
      // DRIVEN to the arm's own provider call — a control that fails early for
      // an unrelated reason would make the refusal case above vacuous.
      install({ ...arm, bodyRegion: KEY_REGION });
      const thrown = await rollbackCommand(STACK, opts(arm.revertFailed)).catch((e: unknown) => e);
      expect((thrown as { code?: string } | undefined)?.code).not.toBe(STATE_REGION_DIVERGED);
      expect(
        replayProvider[arm.reaches],
        `the control never reached ${arm.reaches}(), so it proves nothing about the refusal`
      ).toHaveBeenCalled();
    });
  }

  it('prints the KIND of the body value, never the value, and names what the replay would do', async () => {
    install({ ...ARMS[0]!, bodyRegion: BODY_REGION });
    const thrown = await rollbackCommand(STACK, opts()).catch((e: unknown) => e);
    const message = (thrown as CdkdError).message;
    expect(message).toContain("cdkd will not roll back S (us-east-1)");
    expect(message).toContain('(a string)');
    expect(message).toContain('it still lists 1 resource ');
    expect(message).toContain('ALREADY DELETED');
    // The misdirection channel: a printed region is one to aim a re-run at.
    expect(message).not.toContain(BODY_REGION);
    // A rollback, not a destroy — the destroy builder's wording must not leak in.
    expect(message).not.toMatch(/will not destroy/);
  });

  it('names the proven orphans when the record lists no resources', async () => {
    install({ ...ARMS[ARMS.length - 1]!, bodyRegion: BODY_REGION });
    const thrown = await rollbackCommand(STACK, opts(true)).catch((e: unknown) => e);
    expect((thrown as CdkdError).message).toContain(
      'its journal holds 1 failed create whose resource the rollback would delete'
    );
  });

  it('refuses the same resource-less record without --revert-failed (go-to-k/cdkd#4584)', async () => {
    // A plain rollback deletes a proven orphan too, so it reaches AWS as well.
    install({ ...ARMS[ARMS.length - 1]!, bodyRegion: BODY_REGION });
    const thrown = await rollbackCommand(STACK, opts()).catch((e: unknown) => e);
    expect((thrown as { code?: string } | undefined)?.code).toBe(STATE_REGION_DIVERGED);
    expect((thrown as CdkdError).message).toContain(
      'its journal holds 1 failed create whose resource the rollback would delete'
    );
    expect(awsCalls()).toBe(0);
  });

  it('lets a resource-LESS divergent record through, where no arm can reach AWS', async () => {
    // The conjunction: every AWS-calling arm needs a current row, so a record
    // listing none replays only skips — and refusing it would strand the
    // record the way the destroy sibling's note describes.
    const h = install({
      resources: {},
      segment: ARMS[0]!.segment,
      bodyRegion: BODY_REGION,
    });
    const thrown = await rollbackCommand(STACK, opts()).catch((e: unknown) => e);
    expect((thrown as { code?: string } | undefined)?.code).not.toBe(STATE_REGION_DIVERGED);
    expect(awsCalls()).toBe(0);
    // Ran to completion — the segment was replayed and popped — rather than
    // failing early for some other reason.
    expect(thrown).toBeUndefined();
    expect(h.popRollbackJournalSegment).toHaveBeenCalledTimes(1);
  });
});

describe('cdkd rollback does not write over a record rewritten mid-run with a divergent region (go-to-k/cdkd#3370)', () => {
  beforeEach(() => vi.clearAllMocks());

  /**
   * An initial-deploy segment with TWO rolled-back CREATEs, so the record is
   * emptied and the run would reach the terminal `deleteState` — which, with
   * the pop, is what declining the save must stop.
   */
  const TWO_CREATES = {
    resources: {
      // B waits for A's delete.
      A: { physicalId: 'pa', resourceType: TYPE, properties: {}, dependencies: ['B'] },
      B: { physicalId: 'pb', resourceType: TYPE, properties: {} },
    },
    segment: {
      initialDeploy: true,
      operations: [
        { logicalId: 'A', changeType: 'CREATE', resourceType: TYPE, physicalId: 'pa' },
        { logicalId: 'B', changeType: 'CREATE', resourceType: TYPE, physicalId: 'pb' },
      ],
    },
  };

  it('declines the retry save, keeps the journal and the record, exits partial', async () => {
    const h = install({ ...TWO_CREATES, bodyRegion: KEY_REGION, rereadBodyRegion: BODY_REGION });
    const thrown = await rollbackCommand(STACK, opts()).catch((e: unknown) => e);
    // The re-read happened (so the case reached the site under test)...
    expect(h.getState).toHaveBeenCalledTimes(2);
    // ...and only the marker save and the LOST step save were saves: nothing wrote over the rewrite.
    expect(h.saveState, 'the retry wrote the key region over a divergent rewrite').toHaveBeenCalledTimes(2);
    // The flag is not an interrupt, which the executor would also hand to in-arm retries (and
    // could strand a reverse-replacement between its delete and its re-create); the next delete
    // is not sent because its marker cannot be saved (go-to-k/cdkd#9242).
    expect(replayProvider.delete).toHaveBeenCalledTimes(1);
    // The segment stays, so the re-run has something to replay and meets the refusal...
    expect(h.popRollbackJournalSegment).not.toHaveBeenCalled();
    // ...and the record the save declined to overwrite is not deleted either.
    expect(h.deleteState).not.toHaveBeenCalled();
    expect((thrown as Error).constructor.name).toBe('PartialFailureError');
    expect((thrown as Error).message).toContain('Rollback stopped');
    expect((thrown as Error).message).not.toContain('interrupted');
    const warned = logger.warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain("carries a 'region' of its own (a string)");
    expect(warned).not.toContain(BODY_REGION);
    expect((thrown as Error).message).not.toContain(BODY_REGION);
  });

  it('starts no further delete after the decline while independent ones are in flight', async () => {
    const ids = Array.from({ length: 30 }, (_, i) => `N${i}`);
    const h = install({
      resources: Object.fromEntries(
        ids.map((id) => [id, { physicalId: `p${id}`, resourceType: TYPE, properties: {} }])
      ),
      segment: {
        initialDeploy: true,
        operations: ids.map((logicalId) => ({
          logicalId,
          changeType: 'CREATE',
          resourceType: TYPE,
          physicalId: `p${logicalId}`,
        })),
      },
      bodyRegion: KEY_REGION,
      rereadBodyRegion: BODY_REGION,
    });
    const thrown = await rollbackCommand(STACK, opts()).catch((e: unknown) => e);
    // Those of the first 20 whose marker was saved before the decline, and none of the last 10.
    expect(replayProvider.delete.mock.calls.length).toBeGreaterThan(0);
    expect(replayProvider.delete.mock.calls.length).toBeLessThanOrEqual(20);
    expect(h.popRollbackJournalSegment).not.toHaveBeenCalled();
    expect(h.deleteState).not.toHaveBeenCalled();
    expect((thrown as Error).constructor.name).toBe('PartialFailureError');
    expect((thrown as Error).message).toContain('Rollback stopped');
  });

  it('does not replay an OLDER segment after the decline', async () => {
    // Two segments; the newest is replayed first and its save is declined.
    // The older one must not run: its ops would act after the record was seen
    // rewritten, and the journal must keep both for the re-run.
    const h = install({
      resources: {
        A: { physicalId: 'pa', resourceType: TYPE, properties: {} },
        B: { physicalId: 'pb', resourceType: TYPE, properties: {} },
      },
      segment: {
        operations: [{ logicalId: 'B', changeType: 'CREATE', resourceType: TYPE, physicalId: 'pb' }],
      },
      olderSegment: {
        operations: [{ logicalId: 'A', changeType: 'CREATE', resourceType: TYPE, physicalId: 'pa' }],
      },
      bodyRegion: KEY_REGION,
      rereadBodyRegion: BODY_REGION,
    });
    const thrown = await rollbackCommand(STACK, opts()).catch((e: unknown) => e);
    expect(h.getState).toHaveBeenCalledTimes(2);
    expect(replayProvider.delete, 'the older segment was replayed after the decline').toHaveBeenCalledTimes(1);
    expect(replayProvider.delete.mock.calls[0]![0]).toBe('B');
    expect(h.popRollbackJournalSegment).not.toHaveBeenCalled();
    expect((thrown as Error).message).toContain('Rollback stopped');
  });

  /** Two failed CREATEs and one completed CREATE in ONE segment. */
  const FAILED_AND_COMPLETED = {
    resources: {
      A: { physicalId: 'pa', resourceType: TYPE, properties: {} },
      B: { physicalId: 'pb', resourceType: TYPE, properties: {} },
      C: { physicalId: 'pc', resourceType: TYPE, properties: {} },
    },
    segment: {
      // TWO failed ops, so a flag routed through the failed-op replay's
      // `isInterrupted` would stop before B and red here.
      failedOperations: [
        { logicalId: 'A', changeType: 'CREATE', resourceType: TYPE, physicalId: 'pa' },
        { logicalId: 'B', changeType: 'CREATE', resourceType: TYPE, physicalId: 'pb' },
      ],
      operations: [{ logicalId: 'C', changeType: 'CREATE', resourceType: TYPE, physicalId: 'pc' }],
    },
  };

  it('declines during --revert-failed: the same segment\'s ops still run, unsaved, unpopped, unstripped', async () => {
    // The decline reached through `replayFailedOperations`' `afterOp`. The
    // remaining ops send nothing (their markers cannot be saved, go-to-k/cdkd#9242), no save
    // lands, the segment stays, and the handled failed ops stay in the journal: their
    // rows were never saved, so stripping them would strand the record.
    const h = install({ ...FAILED_AND_COMPLETED, bodyRegion: KEY_REGION, rereadBodyRegion: BODY_REGION });
    const thrown = await rollbackCommand(STACK, opts(true)).catch((e: unknown) => e);
    expect(h.getState).toHaveBeenCalledTimes(2);
    // Failed ops replay newest-first: B is deleted, then the decline stops A and the completed C.
    expect(replayProvider.delete.mock.calls.map((c) => c[0])).toEqual(['B']);
    expect(h.saveState, 'a save landed after the decline').toHaveBeenCalledTimes(2);
    expect(h.popRollbackJournalSegment).not.toHaveBeenCalled();
    expect(
      h.setRollbackJournalFailedOperations,
      'the handled failed ops were stripped though their rows were never saved'
    ).not.toHaveBeenCalled();
    expect((thrown as Error).message).toContain('Rollback stopped');
    // The decline's own warn, not the generic "re-run to reconcile" one.
    const warned = logger.warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain("Repair the record's region field");
    expect(warned).not.toContain('Failed to persist state');
  });

  it('CONTROL: without a decline the handled failed ops ARE stripped', async () => {
    const h = install({ ...FAILED_AND_COMPLETED, bodyRegion: KEY_REGION, rereadBodyRegion: KEY_REGION });
    const thrown = await rollbackCommand(STACK, opts(true)).catch((e: unknown) => e);
    expect(thrown).toBeUndefined();
    expect(h.setRollbackJournalFailedOperations).toHaveBeenCalledTimes(1);
    expect(h.setRollbackJournalFailedOperations.mock.calls[0]![2]).toEqual([]);
  });

  it('names the per-op failure count beside the decline', async () => {
    // A failing delete on the completed op after the decline: both facts must reach the exit.
    const h = install({ ...FAILED_AND_COMPLETED, bodyRegion: KEY_REGION, rereadBodyRegion: BODY_REGION });
    replayProvider.delete.mockImplementation(async (id: string) => {
      if (id === 'C') throw new Error('AccessDenied');
    });
    try {
      const thrown = await rollbackCommand(STACK, opts(true)).catch((e: unknown) => e);
      expect(h.popRollbackJournalSegment).not.toHaveBeenCalled();
      expect((thrown as Error).message).toContain('Rollback stopped');
      // A and C, whose markers the decline left unsaved.
      expect((thrown as Error).message).toContain('2 operation(s) also failed');
    } finally {
      replayProvider.delete.mockReset();
    }
  });

  it('declines on the LAST op of a segment too: no pop, no deleteState', async () => {
    // Nothing is left to replay after the declined save, so the pop and the
    // terminal delete are guarded by the post-segment break alone.
    const h = install({ ...ARMS[0]!, segment: { ...ARMS[0]!.segment, initialDeploy: true }, bodyRegion: KEY_REGION, rereadBodyRegion: BODY_REGION });
    const thrown = await rollbackCommand(STACK, opts()).catch((e: unknown) => e);
    expect(h.getState).toHaveBeenCalledTimes(2);
    expect(replayProvider.delete).toHaveBeenCalledTimes(1);
    expect(h.popRollbackJournalSegment).not.toHaveBeenCalled();
    expect(h.deleteState).not.toHaveBeenCalled();
    expect((thrown as Error).message).toContain('Rollback stopped');
  });

  it('CONTROL: an agreeing re-read is saved over, the replay finishes, and the record is removed', async () => {
    const h = install({ ...TWO_CREATES, bodyRegion: KEY_REGION, rereadBodyRegion: KEY_REGION });
    const thrown = await rollbackCommand(STACK, opts()).catch((e: unknown) => e);
    expect(thrown).toBeUndefined();
    // The retry proved the record its own (go-to-k/cdkd#7523), so it re-read
    // nothing else.
    expect(h.readOwnStateWrite).toHaveBeenCalledTimes(1);
    expect(h.getState).toHaveBeenCalledTimes(1);
    // Each op: its marker save, then its step save; the first step save is lost and retried.
    expect(h.saveState).toHaveBeenCalledTimes(5);
    expect(replayProvider.delete).toHaveBeenCalledTimes(2);
    expect(h.popRollbackJournalSegment).toHaveBeenCalledTimes(1);
    expect(h.deleteState).toHaveBeenCalledTimes(1);
  });
});

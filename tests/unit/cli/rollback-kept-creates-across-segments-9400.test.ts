/**
 * `cdkd rollback` over two journal segments, through the real command and executor: a created
 * resource the newer segment keeps in state counts as a reader of the copy an older segment's
 * delete-first reversal would delete, in one run and in a re-run after the newer segment popped.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { StackState } from '../../../src/types/state.js';
import type { RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import { restoredFingerprint } from '../../../src/state/newer-ids.js';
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
const rec = (physicalId: string, dependencies: string[] = []) => ({
  physicalId,
  resourceType: TYPE,
  properties: { DisplayName: physicalId },
  attributes: {},
  dependencies,
  provisionedBy: 'sdk' as const,
});

const older = (extra: Partial<RollbackJournalSegment> = {}): RollbackJournalSegment => ({
  timestamp: 1,
  reason: 'no-rollback-failure',
  initialDeploy: false,
  operations: [
    {
      logicalId: 'A',
      changeType: 'UPDATE',
      resourceType: TYPE,
      provisionedBy: 'sdk',
      physicalId: 'a-new',
      previousState: rec('a-old'),
      oldResourceRetained: false,
      oldDeletedBeforeCreate: true,
    },
  ],
  ...extra,
});
const newer: RollbackJournalSegment = {
  timestamp: 2,
  reason: 'no-rollback-failure',
  initialDeploy: false,
  operations: [
    {
      logicalId: 'T',
      changeType: 'CREATE',
      resourceType: TYPE,
      provisionedBy: 'sdk',
      physicalId: 't-new',
    },
  ],
};

let live: Set<string>;

function install(
  segments: RollbackJournalSegment[],
  stack = STACK,
  extraResources: Record<string, ReturnType<typeof rec>> = {}
) {
  const record = {
    version: 15,
    stackName: stack,
    region: REGION,
    resources: { A: rec('a-new'), T: rec('t-new', ['A']), L: rec('l-old'), ...extraResources },
    // An earlier run kept L's new copy listed; it reads T.
    supersededResources: [{ logicalId: 'L', supersededAt: 1, state: rec('l-new', ['T']) }],
    outputs: {},
    lastModified: 1,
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
    addRollbackJournalEvidence: vi.fn(async () => undefined),
    loadRollbackJournal: vi.fn(async (name: string) =>
      name === stack ? { journalVersion: 1, stackName: stack, region: REGION, segments } : null
    ),
    dropRollbackJournalSegments: vi.fn().mockResolvedValue(1),
    saveState: vi.fn(async (..._args: unknown[]) => 'etag-2'),
    popRollbackJournalSegment: vi.fn().mockResolvedValue(0),
    setRollbackJournalFailedOperations: vi.fn().mockResolvedValue(undefined),
    deleteState: vi.fn().mockResolvedValue(undefined),
    deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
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

/** The settled refusal makes the rollback partial (exit 2); a clean one throws nothing. */
const run = async (stack = STACK): Promise<string | undefined> => {
  try {
    await rollbackCommand(stack, { yes: true, stateBucket: 'b', region: REGION } as unknown as Parameters<
      typeof rollbackCommand
    >[1]);
    return undefined;
  } catch (error) {
    return (error as Error).name;
  }
};

const runError = async (
  stack = STACK,
  extra: Record<string, unknown> = {}
): Promise<Error | undefined> =>
  rollbackCommand(stack, {
    yes: true,
    stateBucket: 'b',
    region: REGION,
    ...extra,
  } as unknown as Parameters<typeof rollbackCommand>[1]).then(
    () => undefined,
    (error: unknown) => error as Error
  );
const infoLines = (): string[] =>
  (logger['info'] as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));

const deleted = (): string[] => provider.delete.mock.calls.map((c) => String(c[1]));
const warned = (): string[] =>
  (logger['warn'] as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
const errored = (): string[] =>
  (logger['error'] as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
const REFUSED =
  'Not rolling back this journal segment: T, which a newer deploy wrote and its rollback left in state, depends on A,';
/** The run's or the plan's line holding A, because T reads it. */
const heldA = (lines: readonly string[]): boolean =>
  lines.some((line) =>
    /HELD (?:at run time: )?(?:[^:]*, )?A(?:, [^:]*)?: left as the newer deploy left them, because T, which a newer deploy wrote and its rollback left in state, reads A\b/.test(line)
  );
/** Nothing of A was sent: no delete, create or update of it. */
const touchedA = (): boolean =>
  [...provider.create.mock.calls, ...provider.delete.mock.calls, ...provider.update.mock.calls].some(
    (c) => c[0] === 'A'
  );

describe('cdkd rollback: a kept created resource across segments (#9400)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    live = new Set(['a-new', 't-new', 'l-old', 'l-new']);
    provider.create.mockImplementation(async (logicalId: string) => {
      const id = `${logicalId.toLowerCase()}-old-2`;
      live.add(id);
      return { physicalId: id, attributes: {} };
    });
    provider.delete.mockImplementation(async (_l: string, physicalId: string) => {
      live.delete(physicalId);
    });
    provider.readCurrentState.mockImplementation(async (physicalId: string) =>
      live.has(physicalId) ? { DisplayName: physicalId } : undefined
    );
  });

  it('holds what T reads in the older segment, after popping the newer one', async () => {
    const backend = install([older(), newer]);
    expect(await run()).toBe('PartialFailureError');
    expect(deleted()).not.toContain('a-new');
    expect(deleted()).not.toContain('t-new');
    expect(heldA(warned())).toBe(true);
    expect(touchedA()).toBe(false);
    // The newer segment popped; the older one, holding A, stays journaled.
    expect(backend.popRollbackJournalSegment).toHaveBeenCalledTimes(1);
    expect(backend.deleteRollbackJournal).not.toHaveBeenCalled();
  });

  it('reverts the unheld op beside the held one in the older segment (#9469)', async () => {
    const base = older();
    const createB = { logicalId: 'B', changeType: 'CREATE', resourceType: TYPE, provisionedBy: 'sdk', physicalId: 'b-new' } as const;
    live.add('b-new');
    const backend = install([{ ...base, operations: [...base.operations, createB] }, newer], STACK, {
      B: rec('b-new'),
    });
    expect(await run()).toBe('PartialFailureError');
    expect(heldA(warned())).toBe(true);
    expect(warned().some((line) => /HELD [^:]*\bB\b/.test(line))).toBe(false);
    expect(touchedA()).toBe(false);
    expect(deleted()).toContain('b-new');
    expect(live.has('b-new')).toBe(false);
    expect(deleted()).not.toContain('a-new');
    expect(backend.popRollbackJournalSegment).toHaveBeenCalledTimes(1);
    expect(backend.deleteRollbackJournal).not.toHaveBeenCalled();
  });

  it('a re-run reads the op ids the popped newer segment carried onto the older one', async () => {
    const backend = install([older({ supersededLogicalIds: ['T'] })]);
    expect(await run()).toBe('PartialFailureError');
    // The plan names the hold before anything runs.
    expect(heldA(infoLines())).toBe(true);
    expect(backend.popRollbackJournalSegment).not.toHaveBeenCalled();
    expect(backend.deleteRollbackJournal).not.toHaveBeenCalled();
    expect(deleted()).not.toContain('a-new');
    expect(heldA(warned())).toBe(true);
    expect(touchedA()).toBe(false);
  });

  it('a re-run with the reader still there sends AWS nothing, past a reversal already done (#9469)', async () => {
    const doneB = {
      logicalId: 'B',
      changeType: 'UPDATE' as const,
      resourceType: TYPE,
      provisionedBy: 'sdk' as const,
      physicalId: 'b-new',
      previousState: rec('b-old'),
      oldResourceRetained: false,
      oldDeletedBeforeCreate: true,
    };
    const base = older({ supersededLogicalIds: ['T', 'R'] });
    // B's reversal ran on the first run; R, which a newer deploy wrote, reads it.
    const backend = install([{ ...base, operations: [...base.operations, doneB] }], STACK, {
      B: rec('b-old'),
      R: rec('r-1', ['B']),
    });
    expect(await run()).toBe('PartialFailureError');
    expect(heldA(warned())).toBe(true);
    expect(warned().some((line) => /HELD [^:]*\bB\b/.test(line))).toBe(false);
    expect([...provider.create.mock.calls, ...provider.delete.mock.calls, ...provider.update.mock.calls]).toEqual([]);
    expect(backend.popRollbackJournalSegment).not.toHaveBeenCalled();
    expect(backend.deleteRollbackJournal).not.toHaveBeenCalled();
  });

  it('reverses the older segment when the journal carries nothing', async () => {
    install([older()]);
    expect(await run()).toBeUndefined();
    expect(deleted()).toContain('a-new');
  });

  it("a nested child's direct rollback carries what a dropped parent-less record held (#9400)", async () => {
    const pending: RollbackJournalSegment = {
      timestamp: 2,
      reason: 'nested-pending-parent',
      runId: 'gone-run',
      initialDeploy: false,
      operations: [],
      supersededLogicalIds: ['T'],
    };
    install([older(), pending], 'P~C');
    expect(await run('P~C')).toBe('PartialFailureError');
    expect(deleted()).not.toContain('a-new');
    expect(errored()).toContainEqual(expect.stringContaining(REFUSED));
    expect(touchedA()).toBe(false);
  });

  it("a nested child's direct rollback after its parent's last pop reads the ids the drop carried (#9400)", async () => {
    const backend = install([older({ supersededLogicalIds: ['T'] })], 'P~C');
    expect(await run('P~C')).toBe('PartialFailureError');
    expect(deleted()).not.toContain('a-new');
    expect(touchedA()).toBe(false);
    expect(backend.popRollbackJournalSegment).not.toHaveBeenCalled();
  });

  it('carries what a popped middle segment held onto the oldest one, within one run (#9400)', async () => {
    // A first run popped T's segment and was interrupted: the middle segment holds its id.
    const middle: RollbackJournalSegment = {
      timestamp: 2,
      reason: 'no-rollback-failure',
      initialDeploy: false,
      operations: [],
      supersededLogicalIds: ['T'],
    };
    const backend = install([older(), middle]);
    expect(await run()).toBe('PartialFailureError');
    expect(backend.popRollbackJournalSegment).toHaveBeenCalledTimes(1);
    expect(deleted()).not.toContain('a-new');
    expect(heldA(warned())).toBe(true);
    expect(touchedA()).toBe(false);
  });

  describe('a reader whose record the newer segment put back (#9601)', () => {
    const before = { ...rec('t-new', ['A']), properties: { DisplayName: 't-before' } };
    const updateT: RollbackJournalSegment = {
      ...newer,
      operations: [
        {
          logicalId: 'T',
          changeType: 'UPDATE',
          resourceType: TYPE,
          provisionedBy: 'sdk',
          physicalId: 't-new',
          previousState: before,
        },
      ],
    };

    it('runs the older segment too, in the run and in the plan', async () => {
      provider.update.mockResolvedValue({ physicalId: 't-new', wasReplaced: false });
      const backend = install([older(), updateT]);
      expect(await run()).toBeUndefined();
      expect(deleted()).toContain('a-new');
      // L's listed copy reads T, so T's revert is the run's to decide; no refusal line, only worst cases.
      expect(infoLines().some((line) => /^ +(REFUSED: |May be REFUSED at run time: )/.test(line))).toBe(false);
      const [first] = backend.popRollbackJournalSegment.mock.calls as unknown[][];
      expect(first!.at(-1)).toEqual({ T: expect.any(String) });
    });

    it('refuses the oldest once a segment in between points the reader at a re-created copy', async () => {
      // A shorter id is not safe to match in a reader's record.
      const bNew = `arn:aws:sns:${REGION}:123456789012:b-new`;
      const readsB = (dn: string, copy: string) => ({
        ...rec('t-new', ['A', 'B']),
        properties: { DisplayName: dn, Reads: copy },
      });
      const ops = (on: RollbackJournalSegment, op: object, timestamp: number) =>
        ({ ...on, timestamp, operations: [{ ...on.operations[0], ...op }] }) as RollbackJournalSegment;
      provider.update.mockResolvedValue({ physicalId: 't-new', wasReplaced: false });
      const backend = install(
        [
          older(),
          ops(older(), { logicalId: 'B', physicalId: bNew, previousState: rec('b-old') }, 2),
          ops(updateT, { previousState: readsB('t-before', bNew) }, 3),
        ],
        STACK,
        { B: rec(bNew), T: readsB('t-after', bNew) }
      );
      expect(await run()).toBe('PartialFailureError');
      expect(deleted()).toContain(bNew);
      expect(deleted()).not.toContain('a-new');
      expect(infoLines().some((line) => line.includes('May be HELD'))).toBe(true);
      expect(backend.popRollbackJournalSegment).toHaveBeenCalledTimes(2);
    });

    it('a doubt about one segment does not bind an older one that takes the reader out itself', async () => {
      provider.update.mockResolvedValue({ physicalId: 't-new', wasReplaced: false });
      const create = (logicalId: string, physicalId: string) => ({ ...newer.operations[0]!, logicalId, physicalId });
      const seg = (timestamp: number, ...operations: RollbackJournalSegment['operations']) => ({
        ...newer,
        timestamp,
        operations,
      });
      const after = rec('t-new', ['A', 'B']);
      const updated = { ...updateT.operations[0]!, previousState: { ...before, dependencies: ['A', 'B'] } };
      install(
        [
          seg(1, create('A', 'a-new'), create('T', 't-new')),
          seg(2, { ...updated, logicalId: 'X', physicalId: 'x-1', previousState: rec('x-1') }),
          seg(3, { ...older().operations[0]!, logicalId: 'B', physicalId: 'b-new', previousState: rec('b-old') }, updated),
        ],
        STACK,
        { B: rec('b-new'), T: after, X: rec('x-1') }
      );
      await run();
      // It ran: only the listed copy of L, which reads T, keeps T.
      expect(errored()).toEqual([]);
      expect(warned().some((line) => line.includes('keeping created T (t-new): L'))).toBe(true);
      const plan = infoLines();
      expect(plan.some((line) => /^ *REFUSED/.test(line))).toBe(false);
      expect(plan.some((line) => /delete +T\b/.test(line))).toBe(true);
    });

    it('a re-run reads the proof from the journal', async () => {
      install([older({ supersededLogicalIds: ['T'], restoredRecords: { T: restoredFingerprint(rec('t-new', ['A']))! } })]);
      expect(await run()).toBeUndefined();
      expect(deleted()).toContain('a-new');
    });

    it('--revert-failed clears a failed update of the reader, and the plan does not say REFUSED', async () => {
      const now = rec('t-new', ['A']);
      const failed = {
        logicalId: 'T',
        changeType: 'UPDATE' as const,
        resourceType: TYPE,
        provisionedBy: 'sdk' as const,
        physicalId: 't-new',
        previousState: now,
        attemptedProperties: { ...now.properties, Other: 'x' },
      };
      provider.update.mockResolvedValue({ physicalId: 't-new', wasReplaced: false });
      install([
        older({ supersededLogicalIds: ['T'], restoredRecords: { T: restoredFingerprint(now)! } }),
        { ...newer, operations: [], failedOperations: [failed] } as RollbackJournalSegment,
      ]);
      expect(await runError(STACK, { revertFailed: true })).toBeUndefined();
      expect(deleted()).toContain('a-new');
      expect(infoLines().some((line) => /^ *REFUSED/.test(line))).toBe(false);
      expect(infoLines().some((line) => line.includes('May be HELD'))).toBe(true);
    });

    it('--orphan leaves the reader as it is, so the older segment stays refused', async () => {
      install([older(), updateT]);
      const error = await runError(STACK, { orphan: ['T'] });
      expect(deleted()).not.toContain('a-new');
      expect(error === undefined || error.name === 'PartialFailureError').toBe(true);
    });
  });

  it('closes naming the hold and the deploy that clears it', async () => {
    install([older({ supersededLogicalIds: ['T'] })]);
    const error = await runError();
    expect(error?.name).toBe('PartialFailureError');
    expect(error?.message).toContain('Rollback held 1 operation(s) that a newer deploy');
    expect(error?.message).toContain('Run `cdkd deploy S` to converge the stack');
    expect(error?.message).not.toMatch(/re-run the rollback/i);
  });

  it("a nested child's direct rollback names re-deploying the top-level stack", async () => {
    install([older({ supersededLogicalIds: ['T'] })], 'P~C');
    await runError('P~C');
    const refusal = errored().find((line) => line.includes('Not rolling back this journal segment'));
    expect(refusal).toContain('Re-deploy the top-level stack');
    expect(refusal).not.toContain('cdkd deploy');
    const planned = infoLines().find((line) => line.includes(`REFUSED: ${REFUSED}`));
    expect(planned).toContain('Re-deploy the top-level stack');
    expect(planned).not.toContain('cdkd deploy');
  });

  it("an older in-place update on a record a later attempt moved surfaces #9440's refusal, not the pre-flight's", async () => {
    const staleSub: RollbackJournalSegment = {
      timestamp: 1,
      reason: 'no-rollback-failure',
      initialDeploy: false,
      operations: [
        {
          logicalId: 'StaleSub',
          changeType: 'UPDATE',
          resourceType: TYPE,
          provisionedBy: 'sdk',
          physicalId: 'sub-a',
          previousState: { ...rec('sub-a'), properties: { DisplayName: 'sub-before' } },
        },
      ],
      supersededLogicalIds: ['StaleReader'],
    };
    install([staleSub], STACK, { StaleSub: rec('sub-b'), StaleReader: rec('reader-1', ['StaleSub']) });
    const error = await runError();
    expect(error?.name).toBe('PartialFailureError');
    const lines = [...errored(), ...warned(), ...infoLines()].join('\n');
    expect(lines).toContain('Cannot revert the in-place update of StaleSub');
    expect(lines).not.toContain('Not rolling back this journal segment');
  });

  it('--orphan of a reader of a failed CREATE refuses under --revert-failed: the failed-op pass holds nothing', async () => {
    const failedA = {
      logicalId: 'A',
      changeType: 'CREATE',
      resourceType: TYPE,
      physicalId: 'a-new',
    };
    // S2 then updated T to read A; T's op is in this run, so `orphanReaders` maps T.
    const updateT: RollbackJournalSegment = {
      ...newer,
      operations: [
        {
          logicalId: 'T',
          changeType: 'UPDATE',
          resourceType: TYPE,
          provisionedBy: 'sdk',
          physicalId: 't-new',
          previousState: { ...rec('t-new'), properties: { DisplayName: 't-before' } },
        },
      ],
    };
    install(
      [
        {
          timestamp: 1,
          reason: 'no-rollback-failure',
          initialDeploy: false,
          operations: [],
          failedOperations: [failedA] as RollbackJournalSegment['failedOperations'],
        },
        updateT,
      ],
      STACK
    );
    await runError(STACK, { revertFailed: true, orphan: ['T'] });
    expect(heldA(warned())).toBe(true);
    expect(deleted()).not.toContain('a-new');
    expect(touchedA()).toBe(false);
  });

  it('--orphan of a reader whose op the run holds: neither the plan nor the run refuses', async () => {
    const tUpdate = {
      logicalId: 'T',
      changeType: 'UPDATE' as const,
      resourceType: TYPE,
      provisionedBy: 'sdk' as const,
      physicalId: 't-new',
      previousState: { ...rec('t-new', ['A']), properties: { DisplayName: 't-before' } },
    };
    const base = older();
    install([{ ...base, operations: [...base.operations, tUpdate], supersededLogicalIds: ['T'] }]);
    await runError(STACK, { orphan: ['T'] });
    expect(infoLines().some((line) => line.includes('REFUSED: Not rolling back'))).toBe(false);
    expect(errored().some((line) => line.includes('Not rolling back this journal segment'))).toBe(false);
  });

  it("--orphan of a reader whose failed update stayed behind after its segment popped still refuses", async () => {
    const failedT = {
      logicalId: 'T',
      changeType: 'UPDATE',
      resourceType: TYPE,
      physicalId: 't-new',
      previousState: { ...rec('t-new', ['A']), properties: { DisplayName: 't-before' } },
      attemptedProperties: { DisplayName: 't-after' },
    };
    install([
      older({
        supersededLogicalIds: ['T'],
        failedOperations: [failedT] as RollbackJournalSegment['failedOperations'],
      }),
    ]);
    await runError(STACK, { orphan: ['T'] });
    expect(heldA(warned())).toBe(true);
    expect(deleted()).not.toContain('a-new');
    expect(touchedA()).toBe(false);
  });

  it("a re-run under --orphan of a reader whose segment popped still refuses: nothing holds what it reads", async () => {
    const backend = install([older({ supersededLogicalIds: ['T'] })]);
    const error = await runError(STACK, { orphan: ['T'] });
    expect(error?.name).toBe('PartialFailureError');
    expect(heldA(warned())).toBe(true);
    expect(deleted()).not.toContain('a-new');
    expect(touchedA()).toBe(false);
    expect(backend.popRollbackJournalSegment).not.toHaveBeenCalled();
  });

  it('the plan counts ids a newer segment of the same run carries, and lists nothing older', async () => {
    // The newer segment's op on T is a skip the plan keeps in its view, so T stays there.
    const skipT: RollbackJournalSegment = {
      ...newer,
      operations: [
        { logicalId: 'T', changeType: 'UPDATE', resourceType: TYPE, provisionedBy: 'sdk', physicalId: 't-new' },
      ],
    };
    install([older(), skipT]);
    await runError();
    const lines = infoLines();
    // L's listed copy reads T, which the newer segment reverts: the run decides that segment, so the
    // older one's refusal is possible, not sure, and its rows show their worst case.
    const refused = lines.findIndex((line) => line.startsWith('    May be HELD ') && heldA([line]));
    expect(refused).toBeGreaterThan(-1);
    expect(lines.slice(refused + 1).join('\n')).toMatch(/\(decided at run time\) A \(/);
  });

  for (const failed of ['create', 'update'] as const) {
    it(`--revert-failed: a newer record reading X holds X's replayed failed op (${failed})`, async () => {
      const x =
        failed === 'create'
          ? { logicalId: 'X', changeType: 'CREATE', resourceType: TYPE, physicalId: 'x-1', physicalIdRecoveredFromError: true }
          : {
              logicalId: 'X',
              changeType: 'UPDATE',
              resourceType: TYPE,
              physicalId: 'x-1',
              previousState: { ...rec('x-1'), properties: { DisplayName: 'x-before' } },
              attemptedProperties: { DisplayName: 'x-after' },
            };
      install([
        {
          timestamp: 1,
          reason: 'no-rollback-failure',
          initialDeploy: false,
          operations: [],
          failedOperations: [x] as RollbackJournalSegment['failedOperations'],
          supersededLogicalIds: ['N'],
        },
      ], STACK, {
        // A failed CREATE has no record of its own; a failed UPDATE keeps the one before it.
        ...(failed === 'update' && { X: rec('x-1') }),
        N: rec('n-1', ['X']),
      });
      await runError(STACK, { revertFailed: true });
      const because = 'HELD X: left as the newer deploy left them, because N, which a newer deploy wrote';
      expect(warned()).toContainEqual(expect.stringContaining(because));
      expect(infoLines()).toContainEqual(expect.stringContaining(because));
      // X stays as the failed deploy left it: nothing is sent to it.
      expect(
        [...provider.create.mock.calls, ...provider.delete.mock.calls, ...provider.update.mock.calls].some(
          (c) => c[0] === 'X'
        )
      ).toBe(false);
    });
  }
});

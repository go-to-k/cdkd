/**
 * go-to-k/cdkd#9571, #9579: a reversal's stamp says what it did with the new copy, read off what
 * the provider was sent and what AWS kept, over every reversal arm the listed-reader (#9390) and
 * split re-create (#9531) populations reach: `retained` when no delete was sent, and
 * `newCopyDeleted` only once the copy is gone. A resumed run warns of a reader left on a copy an
 * earlier run deleted from that stamp alone, and never from a stamp that lacks it.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { ReversalFact } from '../../../src/deployment/rollback-executor/reversal-stamp.js';
import {
  addRecreatedCopies,
  saveRecreatedCopies,
  type RevisionMoves,
} from '../../../src/deployment/rollback-executor/revision-readers.js';
import { parseRollbackJournal } from '../../../src/types/rollback-journal.js';
import { verifyCarriedCopies } from '../../../src/deployment/rollback-executor/recreated-copy-vouch.js';
import { readCopyIdentity } from '../../../src/deployment/rollback-executor/recreated-copy-read.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState, SupersededResourceRecord } from '../../../src/types/state.js';
import { supersededResourcesOf } from '../../../src/deployment/superseded-resources.js';
import {
  runScenario,
  SHAPES,
  type ListedSource,
  type Scenario,
} from './_listed-copy-readers-driver.js';

// The re-run tells the copy the first run re-created by its identity (#9741).
vi.mock('../../../src/deployment/recorded-identity-attributes.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/deployment/recorded-identity-attributes.js')>();
  return {
    ...actual,
    RECREATED_COPY_IDENTITY_TYPES: {
      ...actual.RECREATED_COPY_IDENTITY_TYPES,
      'AWS::SNS::Topic': 'test',
      'Custom::Unlistable': 'test',
    },
  };
});
vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

vi.mock('../../../src/deployment/replacement-name-holder.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/deployment/replacement-name-holder.js')>();
  return {
    ...actual,
    reverseReplacementNewHoldsName: vi.fn(() => ({
      holds: true,
      known: true,
      diagnosis: 'the new resource holds the name',
    })),
  };
});

vi.mock('../../../src/deployment/old-copy-mismatch.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/deployment/old-copy-mismatch.js')>();
  return {
    ...actual,
    oldCopyGoneCause: vi.fn((error: unknown, resourceType: string) =>
      (error as { goneForTest?: boolean } | undefined)?.goneForTest === true
        ? 'the copy is gone'
        : actual.oldCopyGoneCause(error, resourceType)
    ),
  };
});

/**
 * What a journal driver saves of a run's moves and a re-run loads back, with the live identity read
 * the driver makes at the segment's start.
 */
async function journaledMoves(
  moves: ReadonlyMap<string, ReadonlyMap<string, string>>,
  ops: CompletedOperation[],
  state: Record<string, ResourceState>,
  ctx: { providerRegistry: { getProvider: (type: string) => ResourceProvider } }
): Promise<RevisionMoves> {
  let saved: Parameters<Parameters<typeof saveRecreatedCopies>[1]>[0] | undefined;
  await saveRecreatedCopies(
    moves,
    async (evidence) => {
      saved = evidence;
    },
    () => undefined
  );
  const loaded: RevisionMoves = new Map();
  addRecreatedCopies(loaded, saved?.recreatedCopies, saved?.recreatedLinks);
  await verifyCarriedCopies(loaded, ops, state, (record, logicalId) =>
    readCopyIdentity(ctx as never, record, logicalId)
  );
  return loaded;
}

const SOURCES: readonly ListedSource[] = ['loaded', 'recorded', 'residue', 'deferred'];
const A_ARMS = ['delete-first', 'collide', 'renamed', 'one-step', 'readopt'] as const;

const LISTED_ARMS = ['renamed', 'inline', 'readopt'] as const;

const scenarios: Array<[string, Scenario]> = [
  ...LISTED_ARMS.flatMap((arm) =>
    SOURCES.flatMap((source) =>
      SHAPES[source].flatMap((shape) =>
        [false, true].map((automatic): [string, Scenario] => [
          `listed: ${arm} T, ${source} ${shape}, ${automatic ? 'automatic' : 'cdkd rollback'}`,
          { arm, source, shape, automatic, stampReversals: true },
        ])
      )
    )
  ),
  // UpdateReplacePolicy: Retain keeps the new copy, and the split delete step that finds a record of
  // another type holding its id deletes nothing.
  ...LISTED_ARMS.map((arm): [string, Scenario] => [
    `retain: ${arm} T, its new copy under Retain`,
    { arm, source: 'loaded', shape: 'settled', automatic: false, retainTarget: true, stampReversals: true },
  ]),
  [
    'holder: renamed T, a record of another type holds its new copy',
    { arm: 'renamed', source: 'loaded', shape: 'settled', automatic: false, foreignTwinOfTarget: true, stampReversals: true },
  ],
  ...A_ARMS.flatMap((arm) =>
    [false, true].flatMap((unlistable) =>
      [false, true].flatMap((fails) =>
        (['none', 'gone', 'interrupt', 'nested'] as const).map((twist): [string, Scenario] => [
          `split: ${arm} A, ${unlistable ? 'unlistable' : 'listable'}, T ${fails ? 'fails' : 'reverts'}${twist === 'none' ? '' : `, ${twist}`}`,
          {
            arm: 'create',
            source: 'loaded',
            shape: 'settled',
            automatic: false,
            targetSkip: 'restored',
            targetReadsReplaced: arm === 'collide' || arm === 'one-step' ? 'renamed' : arm,
            ...(arm === 'collide' && { recreateCollides: true }),
            ...(arm === 'one-step' && { renamedOneStep: true }),
            unlistableRead: unlistable,
            targetRevertFails: fails,
            ...(twist === 'gone' && { newCopyGoneOnDelete: true }),
            ...(twist === 'interrupt' && { interruptAfterRecreate: true }),
            ...(twist === 'nested' && { nested: true }),
            stampReversals: true,
          },
        ])
      )
    )
  ),
];

/** The reversals that stamp nothing: each refuses or fails before its record moves back. */
function stampsNothing(sc: Scenario): boolean {
  const arm = sc.recreateCollides === true ? 'collide' : sc.targetReadsReplaced;
  // A delete-first reversal or a re-adopt that finds its new copy gone at the delete fails.
  if (sc.newCopyGoneOnDelete === true && (arm === 'delete-first' || arm === 'collide' || arm === 'readopt')) {
    return true;
  }
  // A re-adopt refuses while T, whose revert failed, still uses the new copy.
  return arm === 'readopt' && sc.targetRevertFails === true;
}

const READER_WARNING = /^ {2}Rollback: (\S+) may still name (?:a copy|copies) of (\S+?)(?:,| that)/;
const LISTED_ADVISORY = /a copy of (\S+) stays recorded as superseded, and it uses the new (\S+), which state no longer tracks/;

/** Every reader warning and listed advisory names a new copy the rollback let go, never a kept one. */
function expectWarnedOnlyOfLetGo(
  warnings: readonly string[],
  ops: readonly CompletedOperation[],
  liveAndNamed: (physicalId: string) => boolean
): number {
  let checked = 0;
  for (const line of warnings) {
    const target = READER_WARNING.exec(line)?.[2] ?? LISTED_ADVISORY.exec(line)?.[2];
    if (target === undefined) continue;
    const op = ops.find((o) => o.logicalId === target && o.changeType === 'UPDATE');
    if (op?.physicalId === undefined) continue;
    expect(liveAndNamed(op.physicalId), line).toBe(false);
    checked++;
  }
  return checked;
}

describe("a reversal's stamp records what it did with the new copy (#9571, #9579)", () => {
  const seen = { retained: 0, deleted: 0, kinds: new Set<string>(), warned: 0, resumedWarned: 0, namedAgain: 0, empty: 0 };
  for (const [name, sc] of scenarios) {
    it(name, async () => {
      const run = await runScenario(sc);
      expect(run.stamps.length === 0).toBe(stampsNothing(sc));
      if (run.stamps.length === 0) seen.empty++;
      const last = new Map<string, ReversalFact>(run.stamps);
      for (const [logicalId, fact] of last) {
        const op = run.ops.find((o) => o.logicalId === logicalId)!;
        const newId = op.physicalId!;
        const sent = run.deleteSent.includes(newId);
        expect(fact.newCopy).toBe(sent ? 'deleted' : 'retained');
        expect(fact.newCopyDeleted !== undefined).toBe(sent && !run.live.has(newId));
        // The fate only settles: once kept or deleted, no later stamp takes it back.
        const all = run.stamps.filter(([id]) => id === logicalId).map(([, f]) => f);
        const settledAt = all.findIndex((f) => f.newCopy === 'retained' || f.newCopyDeleted !== undefined);
        if (settledAt >= 0) expect(all.slice(settledAt)).toEqual([all[settledAt]]);
        if (fact.newCopy === 'retained') seen.retained++;
        else seen.deleted++;
        if (fact.newCopyDeleted !== undefined) seen.kinds.add(fact.newCopyDeleted);
      }
      const listed = supersededResourcesOf(run.saved);
      const named = (state: Record<string, ResourceState>, rows: readonly SupersededResourceRecord[]) =>
        new Set([...Object.values(state), ...rows.map((row) => row.state)].map((r) => r.physicalId));
      const firstNamed = named(run.state, listed);
      seen.warned += expectWarnedOnlyOfLetGo(
        run.warnings,
        run.ops,
        (id) => run.live.has(id) && firstNamed.has(id)
      );

      // A re-run reads only the journal and state, with T's revert failing again when it did.
      const failing = sc.targetRevertFails === true ? 'T' : '';
      const again = resumeContext(failing);
      if (sc.nested === true) again.ctx.nestedChildRevert = true;
      const state = structuredClone(run.state);
      const journaled = structuredClone(run.ops);
      await replayRollback(journaled, state, 'S', again.ctx, {
        listedCopies: () => listed,
        revisionMoves: await journaledMoves(run.moves, journaled, state, again.ctx),
      });
      const resumedDeletes = new Set(again.provider.delete.mock.calls.map((c) => String((c as unknown[])[1])));
      const againNamed = named(state, listed);
      const resumedWarnings = (again.ctx.logger as unknown as { warn: ReturnType<typeof vi.fn> }).warn.mock.calls.map(
        (c) => String(c[0])
      );
      seen.resumedWarned += expectWarnedOnlyOfLetGo(
        resumedWarnings,
        journaled,
        (id) => run.live.has(id) && !resumedDeletes.has(id) && againNamed.has(id)
      );
      // A copy the first run deleted under a reader whose revert fails again is named again.
      const a = last.get('A');
      if (failing === 'T' && a?.newCopyDeleted !== undefined && run.state['T']?.dependencies?.includes('A')) {
        expect(resumedWarnings.some((w) => READER_WARNING.exec(w)?.[1] === 'T' && w.includes(' A '))).toBe(true);
        seen.namedAgain++;
      }
    });
  }

  it('reached a kept and a deleted new copy, every way a delete lands, and warnings on both runs', () => {
    expect(seen.retained).toBeGreaterThan(0);
    expect(seen.deleted).toBeGreaterThan(0);
    expect([...seen.kinds].sort()).toEqual(['after', 'first', 'gone', 'readopt']);
    expect(seen.warned).toBeGreaterThan(0);
    expect(seen.resumedWarned).toBeGreaterThan(0);
    expect(seen.namedAgain).toBeGreaterThan(0);
    expect(seen.empty).toBe(scenarios.filter(([, sc]) => stampsNothing(sc)).length);
  });
});

function resumeContext(failing: string) {
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => logger,
  };
  const provider = {
    create: vi.fn(async (logicalId: string) => ({ physicalId: `${logicalId}-made`, attributes: {} })),
    delete: vi.fn(async () => undefined),
    update: vi.fn(async (logicalId: string, physicalId: string) => {
      if (logicalId === failing) throw new Error('ValidationError: the update failed');
      return { physicalId, wasReplaced: false };
    }),
    readCurrentState: vi.fn(async (): Promise<unknown> => ({})),
    recreatedCopyIdentity: vi.fn(async (physicalId: string) => `incarnation-${physicalId}`),
  };
  const ctx: RollbackExecutorContext = {
    region: 'us-east-1',
    logger: logger as unknown as RollbackExecutorContext['logger'],
    providerRegistry: {
      getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
      getProvider: () => provider,
      getCloudControlProvider: () => provider,
    } as unknown as RollbackExecutorContext['providerRegistry'],
  };
  const warned = (): string[] =>
    logger.warn.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes('may still name a copy of A'));
  return { ctx, warned, provider };
}

describe('a resumed rollback warns of a reader left on a copy an earlier run deleted (#9579)', () => {
  const WARNING =
    "  Rollback: T may still name a copy of A that this rollback no longer keeps: it let the new one go when it re-created the old one. Re-running `cdkd rollback` retries its revert, or `cdkd deploy S` re-converges it.";

  /** The issue's path: the split re-create, interrupted after it deleted A's new copy, T unrun. */
  const firstRun = (nested = false) =>
    runScenario({
      nested,
      arm: 'create',
      source: 'loaded',
      shape: 'settled',
      automatic: false,
      targetSkip: 'restored',
      targetReadsReplaced: 'renamed',
      unlistableRead: true,
      targetRevertFails: false,
      interruptAfterRecreate: true,
      stampReversals: true,
    });

  it.each([false, true])('warns on the re-run from the stamp the first run journaled (nested child revert: %s)', async (nested) => {
    const first = await firstRun(nested);
    expect(first.result.interrupted).toBe(true);
    expect(first.deleted).toContain('a-new');
    expect(first.touched.filter((id) => id === 'T')).toEqual([]);
    expect(first.ops.find((o) => o.logicalId === 'A')?.reversal?.newCopyDeleted).toBe('after');
    // A re-run is a new process: it reads the journal and state, never the first run's memory.
    const journaled = structuredClone(first.ops);
    const { ctx, warned } = resumeContext('T');
    if (nested) ctx.nestedChildRevert = true;
    const resumed = structuredClone(first.state);
    const result = await replayRollback(journaled, resumed, 'S', ctx, {
      revisionMoves: await journaledMoves(first.moves, journaled, resumed, ctx),
    });
    expect(result.failures).toBe(1);
    expect(warned()).toEqual([
      nested
        ? WARNING.replace('`cdkd deploy S`', 'a deploy of the top-level stack')
        : WARNING,
    ]);
  });

  it('stays silent for an older journal, whose stamp has no landed delete', async () => {
    const first = await firstRun();
    const journaled = structuredClone(first.ops);
    const a = journaled.find((o) => o.logicalId === 'A')!;
    a.reversal = { ...a.reversal!, newCopyDeleted: undefined };
    const { ctx, warned } = resumeContext('T');
    const resumed = structuredClone(first.state);
    const result = await replayRollback(journaled, resumed, 'S', ctx, {
      revisionMoves: await journaledMoves(first.moves, journaled, resumed, ctx),
    });
    expect(result.failures).toBe(1);
    expect(warned()).toEqual([]);
  });

  const rec = (physicalId: string, dependencies: string[] = []): ResourceState => ({
    physicalId,
    resourceType: 'AWS::SNS::Topic',
    properties: { DisplayName: physicalId },
    attributes: {},
    dependencies,
    provisionedBy: 'sdk',
  });
  const resumed = async (reversal: ReversalFact | undefined, aRecord: ResourceState = rec('a-old')) => {
    const ops: CompletedOperation[] = [
      {
        logicalId: 'A',
        changeType: 'UPDATE',
        resourceType: 'AWS::SNS::Topic',
        provisionedBy: 'sdk',
        physicalId: 'a-new',
        previousState: rec('a-old'),
        oldResourceRetained: false,
        ...(reversal !== undefined && { reversal }),
      },
      {
        logicalId: 'T',
        changeType: 'UPDATE',
        resourceType: 'AWS::SNS::Topic',
        provisionedBy: 'sdk',
        physicalId: 't-1',
        previousState: { ...rec('t-1', ['A']), properties: { DisplayName: 't-before' } },
      },
    ];
    const state: Record<string, ResourceState> = { A: aRecord, T: rec('t-1', ['A']) };
    const { ctx, warned } = resumeContext('T');
    await replayRollback(ops, state, 'S', ctx);
    return warned();
  };
  const fact = (extra: Partial<ReversalFact>): ReversalFact => ({
    newCopy: 'deleted',
    newCopyId: 'a-new',
    oldCopy: 'recreated',
    ...extra,
  });

  it.each([
    ['first', 'that no longer exists: this rollback deleted the new one to re-create the old one'],
    ['after', 'it let the new one go when it re-created the old one'],
    ['readopt', 'it let the new one go when it re-adopted the old one'],
    ['gone', 'it found the new one already gone when it re-created the old one'],
  ] as const)('names a %s delete as the first run did', async (when, words) => {
    const warned = await resumed(fact({ newCopyDeleted: when }));
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain(words);
  });

  it('seeds only a reversal state shows done: a stamp beside a record still on the new copy is not', async () => {
    // A's record still names its new copy, which this run keeps under Retain.
    const kept = { ...rec('a-new'), updateReplacePolicy: 'Retain' as const };
    expect(await resumed(fact({ newCopyDeleted: 'after' }), kept)).toEqual([]);
  });

  it('never warns from a stamp that records no landed delete', async () => {
    expect(await resumed(fact({}))).toEqual([]);
    expect(await resumed(fact({ newCopy: 'retained' }))).toEqual([]);
    expect(await resumed(undefined)).toEqual([]);
  });
});

describe('the journal reads the landed delete (#9579)', () => {
  const parse = (reversal: unknown) =>
    parseRollbackJournal(
      JSON.stringify({
        journalVersion: 1,
        stackName: 'S',
        region: 'us-east-1',
        segments: [
          {
            timestamp: 1,
            operations: [
              { logicalId: 'A', resourceType: 'AWS::SNS::Topic', changeType: 'UPDATE', reversal },
            ],
          },
        ],
      }),
      'S'
    );
  it.each(['first', 'after', 'readopt', 'gone'])('accepts %s beside a deleted new copy', (when) => {
    expect(() =>
      parse({ newCopy: 'deleted', oldCopy: 'recreated', newCopyDeleted: when })
    ).not.toThrow();
  });
  it('refuses one beside a retained new copy, or an unknown one', () => {
    expect(() =>
      parse({ newCopy: 'retained', oldCopy: 'recreated', newCopyDeleted: 'after' })
    ).toThrow(/newCopyDeleted/);
    expect(() =>
      parse({ newCopy: 'deleted', oldCopy: 'recreated', newCopyDeleted: 'later' })
    ).toThrow(/newCopyDeleted/);
  });
});

describe("the journal reads a segment's carried deleted copies (#9579)", () => {
  const parse = (deletedNewCopies: unknown) =>
    parseRollbackJournal(
      JSON.stringify({
        journalVersion: 1,
        stackName: 'S',
        region: 'us-east-1',
        segments: [{ timestamp: 1, operations: [], deletedNewCopies }],
      }),
      'S'
    );
  it('accepts each way a delete lands', () => {
    expect(() => parse({ A: 'first', B: 'after', C: 'readopt', D: 'gone' })).not.toThrow();
  });
  it('refuses another value or shape', () => {
    expect(() => parse({ A: 'later' })).toThrow(/deletedNewCopies/);
    expect(() => parse(['A'])).toThrow(/deletedNewCopies/);
  });
  it('refuses a key that is no logical id', () => {
    const raw = (map: string) =>
      parseRollbackJournal(
        `{"journalVersion":1,"stackName":"S","region":"us-east-1","segments":[{"timestamp":1,"operations":[],"deletedNewCopies":${map}}]}`,
        'S'
      );
    expect(() => raw('{"__proto__":"after"}')).toThrow(/deletedNewCopies/);
    expect(() => raw('{"":"after"}')).toThrow(/deletedNewCopies/);
    expect(() => raw('{"A":"after"}')).not.toThrow();
  });
});

describe('a same-id custom resource Type change the old handler adopts (#9571)', () => {
  const OLD = 'Custom::Old';
  const NEW = 'Custom::New';
  const listed: SupersededResourceRecord[] = [
    {
      logicalId: 'L',
      supersededAt: 1,
      state: {
        physicalId: 'l-new',
        resourceType: 'AWS::SNS::Topic',
        properties: {},
        attributes: {},
        dependencies: ['T'],
        provisionedBy: 'sdk',
      },
    },
  ];
  const cr = (resourceType: string): ResourceState => ({
    physicalId: 'cr-1',
    resourceType,
    properties: { ServiceToken: 'handler-token' },
    attributes: {},
    dependencies: [],
  });
  const ops = (reversal?: ReversalFact): CompletedOperation[] => [
    {
      logicalId: 'T',
      changeType: 'UPDATE',
      resourceType: NEW,
      physicalId: 'cr-1',
      properties: cr(NEW).properties,
      previousState: cr(OLD),
      ...(reversal !== undefined && { reversal }),
    },
    {
      logicalId: 'L',
      changeType: 'UPDATE',
      resourceType: 'AWS::SNS::Topic',
      provisionedBy: 'sdk',
      physicalId: 'l-new',
      previousState: { ...listed[0]!.state, physicalId: 'l-old', dependencies: [] },
      reversal: { newCopy: 'deleted', newCopyId: 'l-new', oldCopy: 'recreated' },
    },
  ];
  const lStateOld: ResourceState = { ...listed[0]!.state, physicalId: 'l-old', dependencies: [] };
  const advisories = (warn: ReturnType<typeof vi.fn>): string[] =>
    warn.mock.calls.map(([line]) => String(line)).filter((l) => l.includes('which state no longer tracks'));

  it('keeps the live copy, stamps it retained, and warns of no listed reader, first run or resumed', async () => {
    const { ctx, provider } = resumeContext('');
    provider.create.mockImplementation(async () => ({ physicalId: 'cr-1', attributes: {} }));
    const state: Record<string, ResourceState> = { T: cr(NEW), L: lStateOld };
    const stamps: ReversalFact[] = [];
    const first = ops();
    await replayRollback(first, state, 'S', ctx, {
      listedCopies: () => listed,
      onSuperseded: () => undefined,
      onSupersededSettled: () => true,
      afterOp: async () => undefined,
      recordReversal: async (op, f) => {
        if (op.logicalId === 'T') stamps.push(f);
        op.reversal = f;
        return true;
      },
    });
    expect(state['T']).toMatchObject({ physicalId: 'cr-1', resourceType: OLD });
    expect(provider.delete).not.toHaveBeenCalled();
    expect(stamps.at(-1)).toMatchObject({ newCopy: 'retained', newCopyId: 'cr-1' });
    expect(stamps.at(-1)?.newCopyDeleted).toBeUndefined();
    const warn = (ctx.logger as unknown as { warn: ReturnType<typeof vi.fn> }).warn;
    expect(advisories(warn)).toEqual([]);

    const again = resumeContext('');
    await replayRollback(ops(stamps.at(-1)), state, 'S', again.ctx, { listedCopies: () => listed });
    const warnAgain = (again.ctx.logger as unknown as { warn: ReturnType<typeof vi.fn> }).warn;
    expect(advisories(warnAgain)).toEqual([]);
  });
  // How a real deploy reaches it: `--replace` deleted the old copy first, and the reversal cannot
  // delete the new one first because its old properties name a role copy the deploy replaced.
  it('reaches the adopt through a delete-first reversal its old properties block', async () => {
    const { ctx, provider } = resumeContext('');
    provider.create.mockImplementation(async (logicalId: string) =>
      logicalId === 'T' ? { physicalId: 'cr-1', attributes: {} } : { physicalId: 'up-1', attributes: {} }
    );
    const role = (physicalId: string): ResourceState => ({
      physicalId,
      resourceType: 'AWS::IAM::Role',
      properties: { RoleName: physicalId },
      attributes: {},
      dependencies: [],
      provisionedBy: 'sdk',
    });
    const withUp = (record: ResourceState, up: string): ResourceState => ({
      ...record,
      properties: { ...record.properties, Upstream: up },
      dependencies: ['Up'],
    });
    const [t, l] = ops();
    const operations: CompletedOperation[] = [
      {
        logicalId: 'Up',
        changeType: 'UPDATE',
        resourceType: 'AWS::IAM::Role',
        provisionedBy: 'sdk',
        physicalId: 'up-2',
        properties: role('up-2').properties,
        previousState: role('up-1'),
        oldResourceRetained: false,
      },
      {
        ...t!,
        properties: withUp(cr(NEW), 'up-2').properties,
        previousState: withUp(cr(OLD), 'up-1'),
        oldDeletedBeforeCreate: true,
      },
      l!,
    ];
    const state: Record<string, ResourceState> = {
      Up: role('up-2'),
      T: withUp(cr(NEW), 'up-2'),
      L: lStateOld,
    };
    const stamps: ReversalFact[] = [];
    await replayRollback(operations, state, 'S', ctx, {
      listedCopies: () => listed,
      onSuperseded: () => undefined,
      onSupersededSettled: () => true,
      afterOp: async () => undefined,
      recordReversal: async (op, f) => {
        if (op.logicalId === 'T') stamps.push(f);
        return true;
      },
    });
    expect(provider.delete.mock.calls.map((c) => (c as unknown[])[1])).not.toContain('cr-1');
    expect(state['T']).toMatchObject({ physicalId: 'cr-1', resourceType: OLD });
    expect(state['Up']?.physicalId).toBe('up-1');
    expect(stamps.at(-1)).toMatchObject({ newCopy: 'retained', newCopyId: 'cr-1' });
    expect(advisories((ctx.logger as unknown as { warn: ReturnType<typeof vi.fn> }).warn)).toEqual([]);
  });
});

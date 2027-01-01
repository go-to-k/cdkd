/**
 * Model-based test of specs/tla/traits/CdkdTraits.tla: every trace of
 * `tests/fixtures/tla-mbt/traits.json` (the `-prefix` witnesses of #7532,
 * #7619, #7632, #7653, #7723, #7725, #7747, #8534, #8803, #9025, #9106, #9121 and #9946, and a coverage sample of
 * traits/R-7632's state graph, written by `specs/tla/run.sh mbt traits`)
 * replayed on the REAL code through the traits harness (`_traits-harness.ts`),
 * with the harness's invariants (P1, P2, P3rb, P3destroy,
 * RefusedReplacementKeepsOld, ReaderOnLiveCopy, the #7747 settle).
 *
 * Mapping (README "Model-based testing"): this model's nondeterminism is its
 * Init -- the AWS traits, the arm, whether F fails -- and the path after the
 * forward deploy; its `Step`s then follow from them, as the code's retries
 * follow from the fake AWS's traits. So a trace maps to ONE harness scenario:
 * P, C and F are R0, R1 (reads R0) and R2 (or the failing sibling when F
 * fails); each trait becomes a short window (within every budget, as the
 * model's Bound is) on the resource it names; the path picks the commands
 * (the forward deploy, then its automatic rollback, a destroy, or the
 * replacement arm, every arm mapped). Then each `Step` is compared with the
 * fake AWS's per-resource log of provider calls and outcomes, in order
 * (`modelCalls`, `opLog`): the code took the trace's path, or the trace
 * fails. A witness is compared up to its bug; a sample cut short as a prefix.
 * Labels no provider call stands for (BY_DEFINITION) never count toward the
 * floor; those the harness cannot realize are named (UNREALIZABLE).
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import type fc from 'fast-check';
import { LONG, runWorld, type Cmd, type Kind, type Scenario, type Traits, type World } from './_traits-harness.js';
import { logger } from './_traits-hooks.js';
import { knownLabel, loadTraces, traceTitle, type Trace } from './_mbt.js';

vi.mock('../../../src/utils/logger.js', async () => {
  const { logger } = await import('./_traits-hooks.js');
  return { getLogger: () => logger };
});

vi.mock('../../../src/utils/aws-region-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/utils/aws-region-resolver.js')>()),
  resolveBucketRegion: vi.fn(async () => 'us-east-1'),
}));

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) => {
  const inert = await (
    await import('./_inert-cloudformation-client.js')
  ).withInertCloudFormationClient(importOriginal);
  const { fakeRef } = await import('./_traits-hooks.js');
  return {
    ...inert,
    // The evaluator provider reads its SDK client here; every other client is inert.
    getAwsClients: (...args: Parameters<typeof inert.getAwsClients>) =>
      new Proxy(inert.getAwsClients(...args), {
        get: (target, key) =>
          key === 'bedrockAgentCoreControl'
            ? {
                send: (command: unknown) => fakeRef.aws!.evaluatorClient.send(command),
                config: { region: () => Promise.resolve('us-east-1') },
              }
            : (Reflect.get(target, key) as unknown),
      }),
    AwsClients: vi.fn(() => ({ destroy: vi.fn() })),
    setAwsClients: vi.fn(),
    runWithStackAwsClients: (_c: unknown, fn: () => unknown) => fn(),
  };
});

/**
 * Every `withRetry` wait is recorded on the fake AWS clock, not slept: the
 * classification and the budgets are the subject (as rollback-delete-retry-7532).
 */
vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  const { fakeRef } = await import('./_traits-hooks.js');
  return {
    ...actual,
    withRetry: (operation: () => Promise<unknown>, logicalId: string, opts: Record<string, unknown> = {}) =>
      actual.withRetry(operation, logicalId, {
        ...opts,
        sleep: async (ms: number) => {
          fakeRef.aws?.sleep(ms);
          await Promise.resolve();
        },
      }),
  };
});

/** `Ref` to a recorded resource's physical id; everything else as written. */
vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => {
  const resolveRefs = (value: unknown, resources: Record<string, { physicalId: string }>): unknown => {
    if (Array.isArray(value)) return value.map((v) => resolveRefs(v, resources));
    if (value !== null && typeof value === 'object') {
      const ref = (value as { Ref?: unknown }).Ref;
      if (typeof ref === 'string' && Object.keys(value).length === 1) {
        const record = resources[ref];
        if (record === undefined) throw new Error(`test resolver: ${ref} is not recorded`);
        return record.physicalId;
      }
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveRefs(v, resources)]));
    }
    return value;
  };
  return {
    IntrinsicFunctionResolver: vi.fn(() => ({
      getPhysicalIdFallbackCount: vi.fn(() => 0),
      resetPhysicalIdFallbackCount: vi.fn(),
      resolve: vi.fn((value: unknown, context: { resources?: Record<string, { physicalId: string }> }) =>
        Promise.resolve(resolveRefs(value, context?.resources ?? {}))
      ),
      resolveParameters: vi.fn(() => ({})),
      evaluateConditions: vi.fn(() => Promise.resolve({})),
    })),
  };
});

vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: { isSupportedResourceType: vi.fn(() => true) },
}));
vi.mock('../../../src/cli/commands/deployment-events-run.js', () => ({
  startRunRecorder: () => ({ record: vi.fn(), finalize: vi.fn(() => Promise.resolve()) }),
}));

// What `cdkd rollback` builds for itself: `cli` in `_traits-hooks.ts`.
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/provider-registry.js', async () => {
  const { cli } = await import('./_traits-hooks.js');
  return { ProviderRegistry: vi.fn(() => cli.registry) };
});
vi.mock('../../../src/cli/commands/state.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/cli/commands/state.js')>(
    '../../../src/cli/commands/state.js'
  );
  const { cli } = await import('./_traits-hooks.js');
  return { ...actual, setupStateBackend: () => Promise.resolve(cli.setup) };
});


const immediate = {
  schedule: <T>(p: Promise<T>) => p,
  waitFor: <T>(p: Promise<T>) => p,
} as unknown as fc.Scheduler;
const none: Traits = { prop: 0, pend: 0, asyncDel: 0, inuse: false, conf: 0 };
/** A trait's window: within every budget, as the model's Bound is within its budgets. */
const SHORT = 2_000;
const plain = (replace: boolean[]): Extract<Cmd, { kind: 'deploy' }> => ({
  kind: 'deploy',
  replace,
  fail: false,
  failDeps: [],
  refuse: null,
  envTicks: [],
});

type Mapped = {
  scenario: Scenario;
  path: string;
  /** The model's P, C and F, by logical id. */
  names: Record<string, string>;
  /** The commands whose provider calls the model's steps are compared with (the rest is history). */
  history?: { fromCmd: number; afterStep: string };
  /** Provider calls of the harness shape the model's arm has no step for, with the reason. */
  ignore?: { call: (e: { res: string; op: string }, cmd: number) => boolean; why: string };
  checks: (world: World) => void;
};

const B = (v: unknown): boolean => v === true;

/** The (G) shape of the property test: R4's old record names R3's copy an outage lost (#7747). */
function lostCopyScenario(): Scenario {
  return {
    n: 5,
    deps: [[], [], [], [2], [3]],
    kinds: ['generic', 'generic', 'deleteFirst', 'deleteFirst', 'generic'],
    traits: [none, none, none, none, none],
    concurrency: 1,
    cmds: [
      plain([false, false, false, false, false]),
      { ...plain([false, false, true, true, false]), fail: true, noRollback: true },
      { kind: 'rollback', outage: true },
      { kind: 'rollback', heal: true },
      { ...plain([false, false, false, false, false]), fail: true, noRollback: true, overKeptSegments: true },
      { kind: 'rollback' },
    ],
  };
}

const warned = (): string => (logger['warn'] as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0])).join('\n');

export function mapTraits(trace: Trace): Mapped {
  const init = trace.steps[0]!.state;
  const w = (on: unknown): number => (B(on) ? SHORT : 0);
  /** P's traits (principal propagation, pending, async delete, in use) and C's async delete. */
  const pTraits: Traits = { prop: w(init['prop']), pend: w(init['pend']), asyncDel: w(init['asyncP']), inuse: B(init['inuse']), conf: 0 };
  const cTraits: Traits = { ...none, asyncDel: w(init['asyncC']) };
  const phases = new Set(trace.steps.map((s) => String(s.state['phase'])));
  const arm = String(init['arm']);
  const replace = phases.has('replace');
  if (replace && arm === 'rbLost' && B(init['lostOld'])) {
    return {
      scenario: lostCopyScenario(),
      path: 'rbLost',
      // P is R3 (lost by an outage run, created again), C is R4 (its reader), F an unrelated R0.
      names: { P: 'R3', C: 'R4', F: 'R0' },
      // fwdLost is the history of commands 1-3 (a replacement, an outage rollback, its heal).
      history: { fromCmd: 4, afterStep: 'fwdLost' },
      ignore: {
        call: (e, cmd) => cmd === 5 && e.res === 'R3' && e.op !== 'delete' && e.op !== 'create',
        why: "in the (G) shape R3 (the model's P) reads R2, whose replacement the rollback reverts: R3's reference moves back (an update the model's P, which reads nothing, has no step for)",
      },
      checks: (world) => {
        expect(warned()).toMatch(/not reverting R4: its previous configuration names a copy of R3 lost before this deploy/);
        expect(world.json(world.journalKey)).toBeUndefined();
        const r3 = world.recorded().get('R3');
        expect(world.aws.existing().map((l) => l.physicalId)).toContain(r3);
        expect(world.aws.live.get(world.recorded().get('R4')!)?.refs).toEqual([r3]);
      },
    };
  }
  if (replace && arm === 'rbLost') {
    // Refused only for now (#7736): R0 replaced create-first by a deploy that
    // fails (R1 moved onto the new copy); the rollback's revert of R1 onto the
    // old copy is refused while that copy re-propagates (`staleOld`), so the
    // failure and the journal stay and the new copy is kept for R1.
    return {
      scenario: {
        n: 3,
        deps: [[], [0], []],
        kinds: ['generic', 'generic', 'generic'],
        traits: [pTraits, cTraits, none],
        concurrency: 1,
        cmds: [
          plain([false, false, false]),
          { ...plain([true, false, false]), fail: true, failDeps: [1], noRollback: true },
          { kind: 'rollback', staleOld: true },
        ],
      },
      path: 'rbLost:refusedForNow',
      names: { P: 'R0', C: 'R1', F: 'R2' },
      history: { fromCmd: 1, afterStep: 'fwdLost' },
      checks: (world) => {
        expect(world.trace.at(-1)).toMatch(/^r2:error/);
        expect(world.json(world.journalKey)).toBeDefined();
        const r0 = world.recorded().get('R0')!;
        expect(world.aws.existing().map((l) => l.physicalId)).toContain(r0);
        expect(world.aws.live.get(world.recorded().get('R1')!)?.refs).toEqual([r0]);
      },
    };
  }
  if (replace && arm === 'rbLate') {
    // #7725's other half, the (A) shape: R0 and R1 delete-first, R1 reads R0;
    // one `--no-rollback` deploy replaces both, and R1's new create is refused
    // while its old name is held (a LONG async delete), so R1 is absent with
    // its record on the deleted copy. Once the name is free, `cdkd rollback`
    // reverses R0 and re-creates R1 after it, never sweeping R1 first.
    return {
      scenario: {
        n: 3,
        deps: [[], [0], []],
        kinds: ['deleteFirst', 'deleteFirst', 'generic'],
        traits: [pTraits, { ...cTraits, asyncDel: LONG }, none],
        concurrency: 1,
        cmds: [plain([false, false, false]), { ...plain([true, true, false]), noRollback: true }, { kind: 'rollback', heal: true }],
      },
      path: 'replace:rbLate',
      names: { P: 'R0', C: 'R1', F: 'R2' },
      checks: (world) => {
        expect(world.trace.at(-1)).toMatch(/^r2:ok/);
        expect(world.aws.live.get(world.recorded().get('R1')!)?.refs).toEqual([world.recorded().get('R0')]);
      },
    };
  }
  if (/^traits\/R-(9025|9946)/.test(trace.config)) {
    // IndirectRef: C (R2) reaches the role P (R0) only through R1.
    return {
      scenario: {
        n: 4,
        deps: [[], [0], [1], []],
        kinds: ['role', 'generic', 'generic', 'generic'],
        traits: [pTraits, none, cTraits, none],
        concurrency: 1,
        cmds: [plain([false, false, false, false])],
        via: 1,
        viaNotStabilized: trace.config.startsWith('traits/R-9946'),
      },
      path: 'fwd:indirect',
      names: { P: 'R0', C: 'R2', F: 'R3' },
      checks: (world) => {
        // The refusal was met, and the deploy got past it without a second copy.
        expect(world.aws.everRefused).toContain('prop');
        expect(world.trace.at(-1)).toMatch(/:ok/);
        expect(world.aws.existing().filter((l) => l.logicalId === 'R2')).toHaveLength(1);
      },
    };
  }
  const fFails = B(init['fFails']);
  const conf = B(init['conf']);
  const deletes = phases.has('rb') || phases.has('destroy');
  // F is R2, or the failing sibling; under the conflict trait R2 and a sibling R3 are evaluators.
  // (The fake AWS's sibling conflict is the evaluator's, #7653: two evaluator
  // siblings carry it; the model's P and C keep their own kinds.)
  const n = conf && deletes ? 4 : fFails ? 2 : 3;
  const deps: number[][] = [[], [0], [], []].slice(0, n);
  const kinds: Kind[] = (['generic', 'generic', 'generic', 'evaluator'] as Kind[]).slice(0, n);
  if (replace) kinds[0] = 'deleteFirst';
  if (n === 4) kinds[2] = 'evaluator';
  // PendingDelete: C is a connection AWS still tests when the rollback deletes it.
  const tested = trace.config.startsWith('traits/R-9121');
  if (tested) kinds[1] = 'connection';
  const traits: Traits[] = [
    pTraits,
    tested ? { ...cTraits, pend: w(init['pend']) } : cTraits,
    { ...none, conf: n === 4 ? SHORT : 0 },
    { ...none, conf: SHORT },
  ].slice(0, n);
  const first = { ...plain(Array(n).fill(false) as boolean[]), fail: fFails };
  const cmds: Cmd[] = [first];
  let path = fFails ? 'fwd+rb' : 'fwd';
  if (phases.has('destroy')) {
    cmds.push({ kind: 'destroy', envTicks: [] });
    path = 'destroy';
  } else if (replace) {
    const mode = B(init['refuse']) ? 'sync' : B(init['refuseRead']) ? 'read' : undefined;
    const repl = plain([true, ...(Array(n - 1).fill(false) as boolean[])]);
    if (arm === 'deploy') {
      cmds.push({ ...repl, refuse: mode ? { target: 0, copy: 'new', mode } : null });
      path = 'replace:deploy';
    } else if (arm === 'rbRev') {
      // The forward's own replacement fails (a failing sibling, after C's
      // update when the model moved C), and its automatic rollback reverses
      // it; a refusal hits that re-create.
      const fwdRep = trace.steps.find((s) => s.label.startsWith('Step:replace:fwdRep'));
      const moved = fwdRep !== undefined && fwdRep.state['cref'] === fwdRep.state['gen'];
      cmds.push({ ...repl, fail: true, failDeps: moved ? [1] : [], refuse: mode ? { target: 0, copy: 'old', mode } : null });
      path = 'replace:rbRev';
    } else {
      // rbFail: the new copy's create fails for an AWS reason after the
      // forward deleted the old one; the rollback re-creates the old copy.
      cmds.push({ ...repl, refuse: { target: 0, copy: 'new', mode: 'create' } });
      path = 'replace:rbFail';
    }
  }
  return {
    scenario: { n, deps, kinds, traits, concurrency: 1, cmds },
    path,
    // Under the conflict trait F is the evaluator whose delete runs second (R3).
    names: { P: 'R0', C: 'R1', F: fFails ? 'Failing' : n === 4 ? 'R3' : 'R2' },
    checks: () => undefined,
  };
}

/** A provider call's outcome as the comparison reads it: ok, a retried refusal, a failure, a refusal. */
const OUTCOME_CLASS: Record<string, string> = {
  ok: 'ok',
  prop: 'retry',
  propPolicy: 'retry',
  pend: 'retry',
  inuse: 'retry',
  nameHold: 'retry',
  conf: 'retry',
  testing: 'retry',
  inuseLive: 'fail',
  fail: 'fail',
  missingProducer: 'fail',
  createFail: 'fail',
  staleOld: 'fail',
  refuse: 'refused',
  refuseRead: 'refused',
};
const MODEL_OUTCOME: Record<string, string> = {
  ok: 'ok',
  retry: 'retry',
  'conflict-retry': 'retry',
  'fail-perm': 'fail',
  'fail-refused': 'refused',
};
const MODEL_OP: Record<string, string> = { cr: 'create', crLate: 'create', del: 'delete', delOld: 'delete', upd: 'update', rp: 'update', pre: 'pre', preR: 'preR' };

/** A pre-fix witness's steps the fixed code cannot take, from this step on (with the reason). */
const WITNESS_CUT: Record<string, { from: string; why: string }> = {
  'traits/R-7619-prefix': { from: 'Step:replace:', why: 'PreFlight = FALSE: the delete the fixed pre-flight refuses first' },
  'traits/R-7725b-prefix': { from: 'Step:replace:rp:', why: 'HeldFromSweep = FALSE: the sweep update the fixed hold never sends' },
  'traits/R-7632-prefix': { from: 'Step:replace:', why: 'PreFlightReads = FALSE: the delete the fixed read-side pre-flight refuses first' },
};

/**
 * Each model step as the provider calls it makes, per logical id
 * (`create:ok`, `delete:retry`); `[]` for a step with no call of its own
 * (a pre-flight that passes, a free AWS tick).
 */
function modelCalls(trace: Trace, k: number, mapped: Mapped): Array<[string, string]> {
  const step = trace.steps[k]!;
  if (!step.label.startsWith('Step:')) return [];
  const [, , op, r, outcome] = step.label.split(':') as [string, string, string, string, string];
  const res = mapped.names[r]!;
  const before = trace.steps[k - 1]!.state;
  if (op === 'fwdRep') {
    // The failed forward's replacement: the old copy deleted, a new one made, C moved (or not reached).
    return [[res, 'delete:ok'], [res, 'create:ok'], ...(step.state['cref'] !== before['cref'] ? [[mapped.names['C']!, 'update:ok'] as [string, string]] : [])];
  }
  if (op === 'fwdFail') return [[res, 'delete:ok'], [res, 'create:fail']];
  if (op === 'fwdLost') return [];
  if (op === 'fwdLate') {
    // The failed forward: P replaced; C's old copy deleted, its new create refused (name held).
    // (Under P's async delete, P's re-create waits out its own old name first.)
    const c = mapped.names['C']!;
    const held: Array<[string, string]> = B(trace.steps[0]!.state['asyncP']) ? [[res, 'create:retry']] : [];
    return [[res, 'delete:ok'], ...held, [res, 'create:ok'], [c, 'delete:ok'], [c, 'create:retry']];
  }
  if (op === 'rvLost') {
    // C's revert is refused either way: for good (the model's `ok` is the
    // settle that follows) or for now (`fail-perm`): one refused call.
    return [[res, 'update:fail']];
  }
  // The fake AWS's sibling conflict is the evaluator's alone (#7653).
  if (outcome === 'conflict-retry' && r !== 'F') return [];
  const cls = MODEL_OUTCOME[outcome];
  if (cls === undefined) throw new Error(`mbt traits: no outcome mapping for ${step.label}`);
  // A reversal that fails while the forward's copy is live re-points C onto it (#7723).
  const repoint: Array<[string, string]> =
    cls !== 'ok' && cls !== 'retry' && step.state['cref'] !== before['cref'] ? [[mapped.names['C']!, 'update:ok']] : [];
  if ((op === 'pre' || op === 'preR') && cls === 'ok') return [];
  return [[res, `${MODEL_OP[op]}:${cls}`], ...repoint];
}

/** Repeats of one outcome are one: the count of retries is the clock's, not the path's. */
function collapse(calls: readonly string[]): string[] {
  return calls.filter((c, k) => calls[k - 1] !== c);
}

const exercised = { labels: new Set<string>(), pairs: new Set<string>() };
/** Labels no provider call stands for: never counted toward the floors. */
const BY_DEFINITION = (label: string): boolean =>
  !label.startsWith('Step:') || /^Step:replace:(pre|preR):[PCF]:ok$/.test(label) || label.startsWith('Step:replace:fwdLost');
/** Labels the harness cannot realize, with the reason: never counted, named in the floor. */
const UNREALIZABLE: Record<string, string> = {
  'Step:rb:del:C:conflict-retry': "the fake AWS's sibling-delete conflict is the evaluator's (#7653): P and C are not evaluators",
  'Step:replace:delOld:P:conflict-retry': "the fake AWS's sibling-delete conflict is the evaluator's (#7653): P is delete-first",
};

const file = loadTraces('traits');

describe('MBT: specs/tla/traits/CdkdTraits.tla traces on the real code', () => {
  it('every label of the traces has a mapping', () => {
    const labels = new Set(file.traces.flatMap((t) => t.steps.map((s) => s.label)));
    expect([...labels].filter((l) => !knownLabel('traits', l))).toEqual([]);
  });

  it.each(file.traces.map((t, k) => [traceTitle(t, k), t] as const))('%s', async (_title, trace) => {
    const mapped = mapTraits(trace);
    for (const level of ['debug', 'info', 'warn'] as const) (logger[level] as ReturnType<typeof vi.fn>).mockClear();
    const world = await runWorld(mapped.scenario, immediate);
    expect(world.violations, `${mapped.path}\n${world.trace.join('\n')}`).toEqual([]);
    expect(world.staleReaders, world.trace.join('\n')).toEqual([]);
    mapped.checks(world);
    // The path: each model step's provider calls, per logical id, in order.
    let steps = trace.steps.map((_, k) => k).slice(1);
    if (trace.kind === 'witness') {
      // The violating step is the pre-fix bug's; a cut config's path leaves earlier.
      const cut = WITNESS_CUT[trace.config];
      const at = cut === undefined ? steps.length - 1 : steps.findIndex((k) => trace.steps[k]!.label.startsWith(cut.from));
      steps = steps.slice(0, at);
    }
    const history = mapped.history;
    const startAt = history === undefined ? 0 : world.cmdLogStarts[history.fromCmd]!;
    const want = new Map<string, string[]>();
    for (const k of steps) {
      for (const [res, call] of modelCalls(trace, k, mapped)) want.set(res, [...(want.get(res) ?? []), call]);
    }
    const log = world.aws.opLog;
    const got = new Map<string, string[]>();
    log.forEach((e, n) => {
      // History commands' calls stand for the model's fwdLost; the forward deploy's stay.
      if (history !== undefined && n >= world.cmdLogStarts[1]! && n < startAt) return;
      if (!Object.values(mapped.names).includes(e.res)) return;
      if (mapped.ignore?.call(e, world.cmdLogStarts.filter((x) => x <= n).length - 1)) return;
      const cls = OUTCOME_CLASS[e.out];
      if (cls === undefined) throw new Error(`mbt traits: no class for the fake AWS's ${e.out}`);
      got.set(e.res, [...(got.get(e.res) ?? []), `${e.op}:${cls}`]);
    });
    const ended = trace.steps.at(-1)!.state['phase'] === 'done';
    for (const res of new Set([...want.keys(), ...got.keys()])) {
      const w = collapse(want.get(res) ?? []);
      const g = collapse(got.get(res) ?? []);
      const msg = `${mapped.path}: ${res}'s provider calls\n${world.trace.join('\n')}\ncalls: ${log.map((e) => `${e.op} ${e.res} ${e.out}`).join(', ')}`;
      // A behavior that ends before the model's run does (a witness at its
      // bug, a sample cut short) is a prefix of the code's; one that ends is all of it.
      if (trace.kind === 'witness' || !ended) expect(g.slice(0, w.length), msg).toEqual(w);
      else expect(g, msg).toEqual(w);
    }
    let prev: string | undefined;
    for (const k of [0, ...steps]) {
      const label = trace.steps[k]!.label;
      const counts = (l: string): boolean => !BY_DEFINITION(l) && !(l in UNREALIZABLE);
      if (counts(label)) exercised.labels.add(label);
      if (prev !== undefined && counts(label) && counts(prev)) exercised.pairs.add(`${prev} > ${label}`);
      prev = label;
    }
  });

  it('the code takes the model\'s path for the labels and pairs the model offers', () => {
    const offered = file.targets.labels.filter((l) => !BY_DEFINITION(l) && !(l in UNREALIZABLE));
    const pairs = file.targets.pairs.filter((p) => !p.split(' > ').some((l) => BY_DEFINITION(l) || l in UNREALIZABLE));
    expect(file.targets.labels.filter((l) => l in UNREALIZABLE).sort()).toEqual(Object.keys(UNREALIZABLE).sort());
    expect({
      labels: offered.filter((l) => !exercised.labels.has(l)),
      pairs: pairs.filter((p) => !exercised.pairs.has(p)),
    }).toEqual({ labels: [], pairs: [] });
  });
});

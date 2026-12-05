/**
 * Model-based test of specs/tla/traits/CdkdTraits.tla: every trace of
 * `tests/fixtures/tla-mbt/traits.json` (the `-prefix` witnesses of #7532,
 * #7619, #7632, #7653, #7723, #7725 and #7747, and a coverage sample of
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
 * replacement arm). The code-side coverage of a trace's labels is read from
 * what the fake AWS did and refused while the scenario ran.
 *
 * Not mapped, each named in UNMAPPED with its reason: an arm whose shape the
 * harness cannot build from these three resources.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import type fc from 'fast-check';
import { runWorld, type Cmd, type Kind, type Scenario, type Traits, type World } from './_traits-harness.js';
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

/** The arms the harness cannot build from P, C and F, with the reason. */
const UNMAPPED: Record<string, string> = {
  rbFail:
    "P's new copy's create failing for an AWS reason AFTER the forward deleted the old one, with C reading P: the fake AWS fails a create only by a refusal (before the delete) or a name hold, which the rollback's re-create of the old copy meets too",
  'rbLost:refusedForNow':
    "C's revert refused only until a re-run (#7736): the fake AWS has no refusal that clears between two `cdkd rollback` runs of this shape",
};

type Mapped =
  | { scenario: Scenario; path: string; names: Record<string, string>; checks: (world: World) => void }
  | { unmapped: string };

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

export function mapTraits(trace: Trace): Mapped {
  const init = trace.steps[0]!.state;
  const phases = new Set(trace.steps.map((s) => String(s.state['phase'])));
  const arm = String(init['arm']);
  const replace = phases.has('replace');
  if (replace && arm === 'rbFail') return { unmapped: 'rbFail' };
  if (replace && arm === 'rbLost') {
    if (!B(init['lostOld'])) return { unmapped: 'rbLost:refusedForNow' };
    return {
      scenario: lostCopyScenario(),
      path: 'rbLost',
      // P is R3 (the copy lost, then created again), C is R4 (its reader).
      names: { P: 'R3', C: 'R4', F: 'R0' },
      checks: (world) => {
        const warned = (logger['warn'] as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0])).join('\n');
        expect(warned).toMatch(/not reverting R4: its previous configuration names a copy of R3 lost before this deploy/);
        expect(world.json(world.journalKey)).toBeUndefined();
        const r3 = world.recorded().get('R3');
        expect(world.aws.existing().map((l) => l.physicalId)).toContain(r3);
        expect(world.aws.live.get(world.recorded().get('R4')!)?.refs).toEqual([r3]);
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
  const w = (on: unknown): number => (B(on) ? SHORT : 0);
  const traits: Traits[] = [
    { prop: w(init['prop']), pend: w(init['pend']), asyncDel: w(init['asyncP']), inuse: B(init['inuse']), conf: 0 },
    { ...none, asyncDel: w(init['asyncC']) },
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
    } else {
      // rbRev: the forward's own replacement fails (a failing sibling), and
      // its automatic rollback reverses it; a refusal hits that re-create.
      cmds.push({ ...repl, fail: true, refuse: mode ? { target: 0, copy: 'old', mode } : null });
      path = 'replace:rbRev';
    }
  }
  return {
    scenario: { n, deps, kinds, traits, concurrency: 1, cmds },
    path,
    names: { P: 'R0', C: 'R1', F: fFails ? 'Failing' : 'R2' },
    checks: () => undefined,
  };
}

/** A model label the code realized in this run, from what the fake AWS did and refused. */
function realized(label: string, world: World, effects: string[], names: Record<string, string>): boolean {
  const refused = world.aws.everRefused;
  if (!label.startsWith('Step:')) return true; // Init, EnvTick (time passes), Finish
  const [, , k, r, outcome] = label.split(':') as [string, string, string, string, string];
  const res = names[r]!;
  switch (outcome) {
    case 'ok':
      if (k === 'cr') return effects.includes(`create ${res}`);
      if (k === 'del' || k === 'delOld') return effects.includes(`delete ${res}`);
      if (k === 'upd' || k === 'rp') return effects.includes(`update ${res}`);
      return true; // pre / preR passed, fwd* history, rvLost settled (checked by the path's checks)
    case 'retry':
      return k === 'cr' && r === 'P'
        ? refused.includes('nameHold')
        : k.startsWith('del')
          ? refused.includes('inuse') || effects.includes(`delete ${res}`)
          : refused.includes('prop') || refused.includes('pend');
    case 'conflict-retry':
      return refused.includes('conf');
    case 'fail-perm':
      return refused.includes('fail') || refused.includes('inuseLive') || refused.includes('missingProducer');
    case 'fail-refused':
      return refused.includes('refuse') || refused.includes('refuseRead');
    default:
      // fail-transient / fail-conflict / fail-lost: a pre-fix witness's
      // failure the fixed code does not make (its invariant is checked).
      return true;
  }
}

const exercised = { labels: new Set<string>(), pairs: new Set<string>() };
let unmappedCount = 0;
const stoppedAt: string[] = [];

const file = loadTraces('traits');

describe('MBT: specs/tla/traits/CdkdTraits.tla traces on the real code', () => {
  it('every label of the traces has a mapping', () => {
    const labels = new Set(file.traces.flatMap((t) => t.steps.map((s) => s.label)));
    expect([...labels].filter((l) => !knownLabel('traits', l))).toEqual([]);
  });

  it.each(file.traces.map((t, k) => [traceTitle(t, k), t] as const))('%s', async (_title, trace) => {
    const mapped = mapTraits(trace);
    if ('unmapped' in mapped) {
      // Named, never silent: the arm and its reason are in UNMAPPED.
      expect(UNMAPPED[mapped.unmapped]).toBeDefined();
      unmappedCount++;
      return;
    }
    for (const level of ['debug', 'info', 'warn'] as const) (logger[level] as ReturnType<typeof vi.fn>).mockClear();
    const effects: string[] = [];
    const world = await runWorld(mapped.scenario, immediate, (w) => {
      w.aws.onEffect = (what) => effects.push(what);
    });
    expect(world.violations, `${mapped.path}\n${world.trace.join('\n')}`).toEqual([]);
    expect(world.staleReaders, world.trace.join('\n')).toEqual([]);
    mapped.checks(world);
    // Code-side coverage, of the sampled behaviors: a pre-fix witness's
    // steps are the bug's, which the fixed code does not take.
    if (trace.kind !== 'coverage') return;
    let prev: string | undefined;
    for (const step of trace.steps) {
      if (!realized(step.label, world, effects, mapped.names)) {
        stoppedAt.push(`${step.label} [${mapped.path}; ${effects.join(',')}; ${world.aws.everRefused.join(',')}]`);
        break;
      }
      exercised.labels.add(step.label);
      if (prev !== undefined) exercised.pairs.add(`${prev} > ${step.label}`);
      prev = step.label;
    }
  });

  it('the replays exercise the model on the code side (coverage floor)', () => {
    const labels = file.targets.labels.filter((l) => exercised.labels.has(l));
    const pairs = file.targets.pairs.filter((p) => exercised.pairs.has(p));
    // At the fixture's generation: 30 of 37 labels, 79 of 110 pairs; 16
    // traces of the UNMAPPED arms. The labels not reached are those arms'
    // (Init:rbFail, fwdFail, rp, rvLost refused for now) and a conflict on
    // P's own delete, which the fake AWS gives only an evaluator sibling.
    expect(
      { labels: labels.length, pairs: pairs.length, unmapped: unmappedCount },
      `stopped: ${stoppedAt.join('\n')}\nmissing labels: ${file.targets.labels.filter((l) => !exercised.labels.has(l)).join('; ')}`
    ).toEqual({ labels: 30, pairs: 79, unmapped: 16 });
  });
});

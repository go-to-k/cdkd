/**
 * Model-based test of specs/tla/segments/CdkdSegments.tla: every trace of
 * `tests/fixtures/tla-mbt/segments.json` (the `-prefix` witnesses of #7746
 * and its interrupt fix, and a coverage sample of segments/S-7746's state
 * graph, written by `specs/tla/run.sh mbt segments`) replayed on the REAL
 * code through the traits harness (`_traits-harness.ts`).
 *
 * Mapping (README "Model-based testing"): Init is the model's history, built
 * as the (F) cases build it: R0 (delete-first, the model's P) replaced by a
 * deploy whose automatic rollback cannot re-create the old copy (segment S1
 * kept), then by a `--no-rollback` deploy that fails (S2); R1 (the model's
 * C) reads R0. Each run of the trace is one `cdkd rollback`; its steps map to
 * the code's effects: a StepP that reverses P to R0's re-create, a StepC that
 * moves C to R1's update, and a StepC that pops a segment to the journal pop.
 * An Interrupt fires SIGINT right after the code's effect of the last step
 * before it (a run interrupted before any effect writes nothing: not run). A
 * step with no effect in the model (already done) has none to wait for.
 *
 * Checked, beside the harness's own invariants: ReplayConverges and
 * ReaderOnLive -- after the trace's runs (and at most one more run when the
 * trace stops mid-way), the journal is empty, R1 names R0's recorded, live
 * copy, and no revert was settled in place of the reversal.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import type fc from 'fast-check';
import { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import { runCommands, runWorld, type Cmd, type Scenario, type Traits, type World } from './_traits-harness.js';
import { logger } from './_traits-hooks.js';
import { loadTraces, traceTitle, VOCABULARY, type Trace } from './_mbt.js';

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
const plain = (replace: boolean[]): Extract<Cmd, { kind: 'deploy' }> => ({
  kind: 'deploy',
  replace,
  fail: false,
  failDeps: [],
  refuse: null,
  envTicks: [],
});
/** The model's Init: two kept segments replacing R0, R1 reading it (the (F) history). */
const HISTORY: Scenario = {
  n: 2,
  deps: [[], [0]],
  kinds: ['deleteFirst', 'generic'],
  traits: [none, none],
  concurrency: 1,
  cmds: [
    plain([false, false]),
    { ...plain([true, false]), fail: true, refuse: { target: 0, copy: 'old', mode: 'sync' } },
    { ...plain([true, false]), fail: true, noRollback: true, overKeptSegments: true },
  ],
};

interface Run {
  /** Each model step of the run, with the code effect it waits for (if any). */
  steps: Array<{ label: string; effects: string[] }>;
  interrupted: boolean;
}

/** The trace as `cdkd rollback` runs. */
export function planSegments(trace: Trace): Run[] {
  const runs: Run[] = [{ steps: [], interrupted: false }];
  trace.steps.forEach((step, k) => {
    if (!(step.label in VOCABULARY.segments)) throw new Error(`mbt segments: no mapping for ${step.label}`);
    if (k === 0) return;
    const before = trace.steps[k - 1]!.state;
    const after = step.state;
    const run = runs.at(-1)!;
    switch (step.label) {
      case 'StepP':
        // Reversed (a new id for P): the reversal's re-create; else already done.
        run.steps.push({ label: step.label, effects: after['recP'] !== before['recP'] ? ['create R0'] : [] });
        break;
      case 'StepC': {
        const popped = (after['segs'] as unknown[]).length < (before['segs'] as unknown[]).length;
        const moved = after['cref'] !== before['cref'];
        run.steps.push({ label: step.label, effects: [...(moved ? ['update R1'] : []), ...(popped ? ['pop'] : [])] });
        break;
      }
      case 'Interrupt':
        run.steps.push({ label: step.label, effects: [] });
        run.interrupted = true;
        break;
      case 'Rerun':
        runs.push({ steps: [{ label: step.label, effects: [] }], interrupted: false });
        break;
      default:
        throw new Error(`mbt segments: no mapping for ${step.label}`);
    }
  });
  return runs;
}

const exercised = { labels: new Set<string>(), pairs: new Set<string>() };

async function replay(trace: Trace): Promise<World> {
  const world = await runWorld(HISTORY, immediate);
  const warn = logger['warn'] as ReturnType<typeof vi.fn>;
  warn.mockClear();
  let prev = trace.steps[0]!.label;
  if (trace.kind === 'coverage') exercised.labels.add(prev);
  // Code-side coverage, of the sampled behaviors (a pre-fix witness's steps are the bug's).
  const counts = trace.kind === 'coverage';
  const realize = (label: string): void => {
    if (counts) {
      exercised.labels.add(label);
      exercised.pairs.add(`${prev} > ${label}`);
    }
    prev = label;
  };
  // The journal pop as an effect the interrupt can follow.
  const effects: string[] = [];
  let onEffect: ((what: string) => void) | undefined;
  const note = (what: string): void => {
    effects.push(what);
    onEffect?.(what);
  };
  const pop = S3StateBackend.prototype.popRollbackJournalSegment;
  const popSpy = vi
    .spyOn(S3StateBackend.prototype, 'popRollbackJournalSegment')
    .mockImplementation(async function (this: S3StateBackend, ...args: Parameters<typeof pop>) {
      const left = await pop.apply(this, args);
      note('pop');
      return left;
    });
  world.aws.onEffect = note;
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    for (const run of planSegments(trace)) {
      const waits = run.steps.flatMap((s) => s.effects);
      if (run.interrupted && waits.length === 0) {
        world.trace.push('rollback interrupted before its first effect: not run');
        for (const s of run.steps) realize(s.label);
        continue;
      }
      effects.length = 0;
      const pending = [...waits];
      onEffect = run.interrupted
        ? (what) => {
            if (pending[0] === what) pending.shift();
            if (pending.length === 0) {
              onEffect = undefined;
              (process.listeners('SIGINT').at(-1) as () => void)();
            }
          }
        : undefined;
      await runCommands(world, { ...HISTORY, cmds: [{ kind: 'rollback' }] }, immediate);
      if (run.interrupted && pending.length > 0) {
        throw new Error(`mbt segments: the code never reached the model's interrupt point (${waits.join(', ')}); its effects: ${effects.join(' | ')}`);
      }
      // Realized: the steps whose effects the code made, in order.
      let at = 0;
      for (const s of run.steps) {
        const found = s.effects.every((e) => {
          const k = effects.indexOf(e, at);
          if (k < 0) return false;
          at = k + 1;
          return true;
        });
        if (!found) break;
        realize(s.label);
      }
    }
    // ReplayConverges: a trace that stopped mid-way gets one more run.
    if (world.json(world.journalKey) !== undefined) {
      await runCommands(world, { ...HISTORY, cmds: [{ kind: 'rollback' }] }, immediate);
    }
  } finally {
    stderr.mockRestore();
    popSpy.mockRestore();
    world.aws.onEffect = undefined;
  }
  return world;
}

const file = loadTraces('segments');

describe('MBT: specs/tla/segments/CdkdSegments.tla traces on the real code', () => {
  it('every label of the traces has a mapping', () => {
    const labels = new Set(file.traces.flatMap((t) => t.steps.map((s) => s.label)));
    expect([...labels].filter((l) => !(l in VOCABULARY.segments))).toEqual([]);
  });

  it.each(file.traces.map((t, k) => [traceTitle(t, k), t] as const))('%s', async (_title, trace) => {
    const world = await replay(trace);
    const warn = logger['warn'] as ReturnType<typeof vi.fn>;
    expect(world.violations, world.trace.join('\n')).toEqual([]);
    expect(world.json(world.journalKey), world.trace.join('\n')).toBeUndefined();
    const r0 = world.recorded().get('R0')!;
    expect(world.aws.existing().map((l) => l.physicalId)).toContain(r0);
    expect(world.aws.live.get(world.recorded().get('R1')!)?.refs).toEqual([r0]);
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).not.toMatch(/not reverting|lost before/);
  });

  it('the replays exercise the model on the code side (coverage floor)', () => {
    expect(file.targets.labels.filter((l) => !exercised.labels.has(l))).toEqual([]);
    const pairs = file.targets.pairs.filter((p) => exercised.pairs.has(p));
    expect(pairs.length, `missing: ${file.targets.pairs.filter((p) => !exercised.pairs.has(p)).join('; ')}`).toBe(
      file.targets.pairs.length
    );
  });
});

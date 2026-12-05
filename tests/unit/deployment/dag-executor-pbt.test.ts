/**
 * Property tests of the real `DagExecutor`, checking the invariants the TLA+
 * model `specs/tla/dag/CdkdDag.tla` checks on its abstraction. The model
 * explores every interleaving of 2-3 nodes; these run random graphs of up to
 * 9 nodes through the implementation, with fast-check's scheduler releasing
 * the node completions (and the interrupt) in a random order.
 *
 * Model invariant -> what is checked here:
 * - DepsBeforeStart (CdkdDag.tla:437): when a node's fn starts, every
 *   registered dependency is 'completed'.
 * - ConcurrencyBound (CdkdDag.tla:442): at most `concurrency` nodes are
 *   'running' when a node's fn starts.
 * - NoDispatchAfterFailure (CdkdDag.tla:445): no fn starts once a node is
 *   'failed', unless `continueAfterFailure`; none starts once cancelled().
 * - Termination (CdkdDag.tla:466): `execute` settles within the property's
 *   timeout (a hang is reported as a shrunk counterexample).
 * The model's NoLostResource / SaveMonotone are about the deploy engine's save
 * chain and force-quit flush, not the executor, and are not checked here.
 *
 * Beyond the model (its assumption A5 leaves them out), the same run also
 * covers the hold (#7312: a node neither a gate nor behind one starts only once
 * every gate is released or completed, and is skipped when a gate fails
 * unreleased) and a node added while the executor runs, with pending readers
 * made to wait for it (`addPromotedNodes`, lost-children.ts).
 *
 * Failures print fast-check's `{ seed, path, endOnFailure: true }`. To replay
 * one, paste that object into the failing `fc.assert`'s parameters (there is no
 * env knob for `path`); the counterexample is already shrunk. CI runs the
 * fixed SEED below; set CDKD_PBT_SEED to explore another seed and
 * CDKD_PBT_RUNS to raise the run count.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import fc from 'fast-check';

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  }),
}));

import { DagExecutor, type DagNode } from '../../../src/deployment/dag-executor.js';

function intEnv(name: string, fallback: number, min = Number.MIN_SAFE_INTEGER): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`${name} must be an integer of at least ${min}, got ${JSON.stringify(raw)}`);
  }
  return value;
}
const SEED = intEnv('CDKD_PBT_SEED', 7700);
const NUM_RUNS = intEnv('CDKD_PBT_RUNS', 1000, 1);
/** Per run; a hang in `execute` fails the property instead of the test timeout. */
const RUN_TIMEOUT_MS = 200;
/** Room for fast-check to shrink a timed-out counterexample (each attempt waits RUN_TIMEOUT_MS). */
const SHRINK_BUDGET_MS = 60_000;
/** A dependency no node registers: the executor treats it as completed. */
const EXTERNAL = 'External';
/** The node added while the executor runs. */
const LATE = 'Late';

interface Graph {
  n: number;
  /** deps[i]: indices j < i that node i depends on (acyclic by construction). */
  deps: number[][];
  external: boolean[];
  /** Insertion order: the executor's ready set keeps it among equal priorities. */
  order: number[];
  concurrency: number;
}

const graphArb: fc.Arbitrary<Graph> = fc.integer({ min: 1, max: 8 }).chain((n) =>
  fc.record({
    n: fc.constant(n),
    deps: fc.tuple(
      ...Array.from({ length: n }, (_, i) => fc.subarray(Array.from({ length: i }, (_, j) => j)))
    ),
    external: fc.array(fc.boolean(), { minLength: n, maxLength: n }),
    order: fc.shuffledSubarray(
      Array.from({ length: n }, (_, i) => i),
      { minLength: n, maxLength: n }
    ),
    concurrency: fc.integer({ min: 1, max: 4 }),
  })
);

/**
 * A node one running node's fn adds mid-run: it sits at position `at` of the
 * topological order, depends on some nodes before it, and pending nodes after
 * it are made to wait for it (acyclic, as `addPromotedNodes`' real DAG is).
 */
interface Late {
  at: number;
  deps: number[];
  readers: number[];
  adder: number;
  fails: boolean;
}

interface Scenario {
  g: Graph;
  fails: boolean[];
  /** 'start': cancelled before the first dispatch; 'scheduled': at a random point. */
  interrupt: 'none' | 'start' | 'scheduled';
  continueAfterFailure: boolean;
  /** Gate nodes of a hold, or null for no hold. */
  gates: boolean[] | null;
  /** Gates that release from inside their fn before settling. */
  releases: boolean[];
  late: Late | null;
}

const scenarioArb: fc.Arbitrary<Scenario> = graphArb.chain((g) => {
  const bools = (arb: fc.Arbitrary<boolean>) => fc.array(arb, { minLength: g.n, maxLength: g.n });
  const lateArb: fc.Arbitrary<Late> = fc.integer({ min: 0, max: g.n }).chain((at) =>
    fc.record({
      at: fc.constant(at),
      deps: fc.subarray(Array.from({ length: at }, (_, j) => j)),
      readers: fc.subarray(Array.from({ length: g.n - at }, (_, j) => at + j)),
      adder: fc.nat(g.n - 1),
      fails: fc.nat(4).map((x) => x === 0),
    })
  );
  return fc.record({
    g: fc.constant(g),
    // About one node in five fails.
    fails: bools(fc.nat(4).map((x) => x === 0)),
    interrupt: fc.constantFrom<Scenario['interrupt']>('none', 'none', 'start', 'scheduled', 'scheduled'),
    continueAfterFailure: fc.boolean(),
    gates: fc.option(bools(fc.nat(3).map((x) => x === 0)), { freq: 2 }),
    releases: bools(fc.boolean()),
    late: fc.option(lateArb, { freq: 2 }),
  });
});

const id = (i: number): string => `N${i}`;

function build(g: Graph): DagExecutor<null> {
  const dag = new DagExecutor<null>();
  for (const i of g.order) {
    const deps = g.deps[i]!.map(id);
    if (g.external[i]) deps.push(EXTERNAL);
    dag.add({ id: id(i), dependencies: new Set(deps), state: 'pending', data: null });
  }
  return dag;
}

/** Every registered node that transitively depends on one in `from` (excluding `from`). */
function downstream(dag: DagExecutor<null>, from: Set<string>): Set<string> {
  const out = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const node of dag.values()) {
      if (out.has(node.id) || from.has(node.id)) continue;
      if ([...node.dependencies].some((d) => from.has(d) || out.has(d))) {
        out.add(node.id);
        changed = true;
      }
    }
  }
  return out;
}

/** The gates and everything they transitively depend on (the hold's passes). */
function holdPasses(dag: DagExecutor<null>, isGate: (id: string) => boolean): Set<string> {
  const passes = new Set<string>();
  const walk = (nodeId: string): void => {
    if (passes.has(nodeId) || !dag.has(nodeId)) return;
    passes.add(nodeId);
    for (const d of [...dag.values()].find((n) => n.id === nodeId)!.dependencies) walk(d);
  };
  for (const node of dag.values()) if (isGate(node.id)) walk(node.id);
  return passes;
}

type Outcome = { ok: true } | { ok: false; error: unknown };

interface RunResult {
  outcome: Outcome;
  started: string[];
  failOrder: string[];
  released: Set<string>;
  violations: string[];
  cancelled: boolean;
}

/**
 * Runs `dag` with fn calls that the scheduler completes in a random order,
 * checking the in-run invariants at each fn start.
 */
async function run(
  dag: DagExecutor<null>,
  s: fc.Scheduler,
  opts: {
    concurrency: number;
    fails: Set<string>;
    interrupt: Scenario['interrupt'];
    continueAfterFailure: boolean;
    gates?: Set<string>;
    releases?: Set<string>;
    /** Called once from inside `adder`'s fn. */
    addLate?: { adder: string; add: () => void };
  }
): Promise<RunResult> {
  const started: string[] = [];
  const failOrder: string[] = [];
  const released = new Set<string>();
  const violations: string[] = [];
  let cancelled = opts.interrupt === 'start';
  if (opts.interrupt === 'scheduled') {
    // The SIGINT lands between any two node completions.
    void s.schedule(Promise.resolve(), 'interrupt').then(() => {
      cancelled = true;
    });
  }
  const gates = opts.gates;
  if (gates !== undefined) dag.holdUntilReleased((node) => gates.has(node.id));
  const nodes = (): DagNode<null>[] => [...dag.values()];
  const fn = async (node: DagNode<null>): Promise<void> => {
    started.push(node.id);
    for (const depId of node.dependencies) {
      const dep = nodes().find((n) => n.id === depId);
      if (dep !== undefined && dep.state !== 'completed') {
        violations.push(`DepsBeforeStart: ${node.id} started while ${depId} was ${dep.state}`);
      }
    }
    const running = nodes().filter((n) => n.state === 'running').length;
    if (running > opts.concurrency) {
      violations.push(`ConcurrencyBound: ${running} running at ${node.id}'s start, bound ${opts.concurrency}`);
    }
    if (!opts.continueAfterFailure) {
      const failed = nodes().find((n) => n.state === 'failed');
      if (failed !== undefined) {
        violations.push(`NoDispatchAfterFailure: ${node.id} started after ${failed.id} failed`);
      }
    }
    if (cancelled) violations.push(`NoDispatchAfterCancel: ${node.id} started after cancellation`);
    if (gates !== undefined && !holdPasses(dag, (x) => gates.has(x)).has(node.id)) {
      const holding = nodes().find(
        (n) => gates.has(n.id) && !released.has(n.id) && n.state !== 'completed'
      );
      if (holding !== undefined) {
        violations.push(`Hold: ${node.id} started while gate ${holding.id} was ${holding.state}, unreleased`);
      }
    }

    await s.schedule(Promise.resolve(), `step ${node.id}`);
    if (opts.addLate?.adder === node.id) opts.addLate.add();
    if (gates?.has(node.id) && opts.releases?.has(node.id)) {
      released.add(node.id);
      dag.releaseGate(node.id);
      await s.schedule(Promise.resolve(), `settle ${node.id}`);
    }
    if (opts.fails.has(node.id)) {
      failOrder.push(node.id);
      throw new Error(`fail ${node.id}`);
    }
  };
  const outcome = await s.waitFor(
    dag
      .execute(opts.concurrency, fn, () => cancelled, {
        continueAfterFailure: opts.continueAfterFailure,
      })
      .then(
        (): Outcome => ({ ok: true }),
        (error: unknown): Outcome => ({ ok: false, error })
      )
  );
  return { outcome, started, failOrder, released, violations, cancelled };
}

describe('DagExecutor properties (specs/tla/dag/CdkdDag.tla)', () => {
  it('acyclic graphs: the model invariants hold under random completion order, failures, an interrupt, a hold and a late node', async () => {
    await fc.assert(
      fc.asyncProperty(scenarioArb, fc.scheduler(), async (sc, s) => {
        const { g, late } = sc;
        const failSet = new Set(sc.fails.flatMap((f, i) => (f ? [id(i)] : [])));
        if (late?.fails) failSet.add(LATE);
        const gates = sc.gates === null ? undefined : new Set(sc.gates.flatMap((x, i) => (x ? [id(i)] : [])));
        const dag = build(g);
        const addLate =
          late === null
            ? undefined
            : {
                adder: id(late.adder),
                add: () => {
                  dag.add({
                    id: LATE,
                    dependencies: new Set(late.deps.map(id)),
                    state: 'pending',
                    data: null,
                  });
                  for (const node of dag.values()) {
                    if (node.state === 'pending' && late.readers.map(id).includes(node.id)) {
                      node.dependencies.add(LATE);
                    }
                  }
                },
              };
        const { outcome, started, failOrder, released, violations, cancelled } = await run(dag, s, {
          concurrency: g.concurrency,
          fails: failSet,
          interrupt: sc.interrupt,
          continueAfterFailure: sc.continueAfterFailure,
          gates,
          releases: new Set(sc.releases.flatMap((x, i) => (x ? [id(i)] : []))),
          addLate,
        });

        expect(violations).toEqual([]);
        expect(new Set(started).size).toBe(started.length);
        if (sc.interrupt === 'start') expect(started).toEqual([]);

        const state = new Map([...dag.values()].map((n) => [n.id, n.state]));
        const failed = new Set([...state].filter(([, st]) => st === 'failed').map(([k]) => k));
        expect(failed).toEqual(new Set(failOrder));
        for (const [nodeId, st] of state) {
          expect(st).not.toBe('running');
          if (started.includes(nodeId)) {
            expect(st).toBe(failSet.has(nodeId) ? 'failed' : 'completed');
          } else {
            expect(['pending', 'skipped']).toContain(st);
          }
        }

        // A gate that failed or was skipped before releasing skips what it held.
        const isGate = (x: string): boolean => gates?.has(x) ?? false;
        const holdFailed = [...dag.values()].some(
          (n) => isGate(n.id) && !released.has(n.id) && (n.state === 'failed' || n.state === 'skipped')
        );
        const passes = holdPasses(dag, isGate);
        const heldOff = new Set(holdFailed ? [...state.keys()].filter((x) => !passes.has(x)) : []);
        for (const x of heldOff) {
          expect(started).not.toContain(x);
          expect(state.get(x)).toBe('skipped');
        }

        // Every node behind a failure is skipped, whatever the mode; a skip has
        // a failed or skipped dependency unless the hold skipped it.
        const behindFailure = downstream(dag, failed);
        for (const x of behindFailure) expect(state.get(x), `${x} is behind a failure`).toBe('skipped');
        for (const node of dag.values()) {
          if (node.state !== 'skipped' || heldOff.has(node.id)) continue;
          const cause = [...node.dependencies].some((d) => ['failed', 'skipped'].includes(state.get(d) ?? ''));
          expect(cause, `${node.id} skipped with no failed or skipped dependency`).toBe(true);
        }

        if (failOrder.length > 0) {
          expect(outcome.ok).toBe(false);
          // Rejects with the FIRST failure (dag-executor.ts "On drain, rejects with the FIRST failure").
          if (!outcome.ok) expect((outcome.error as Error).message).toBe(`fail ${failOrder[0]}`);
        } else {
          expect(outcome).toEqual({ ok: true });
        }
        if (failOrder.length === 0 && !cancelled && !holdFailed) {
          expect([...state.values()].every((st) => st === 'completed')).toBe(true);
        }
        if (sc.continueAfterFailure && !cancelled) {
          // Only the failures' downstream (and what a failed gate held) is left out.
          for (const [x, st] of state) {
            if (failed.has(x) || behindFailure.has(x) || heldOff.has(x)) continue;
            expect(st, `${x} is independent of every failure`).toBe('completed');
          }
        }
      }),
      { seed: SEED, numRuns: NUM_RUNS, timeout: RUN_TIMEOUT_MS }
    );
  }, SHRINK_BUDGET_MS);

  it('a dependency cycle rejects as a deadlock, starting nothing on or behind it', async () => {
    await fc.assert(
      fc.asyncProperty(
        graphArb.chain((g) =>
          fc.record({
            g: fc.constant(g),
            // The cycle's members in order: each depends on the previous, the
            // first on the last (one member is a self-loop).
            cycle: fc.shuffledSubarray(
              Array.from({ length: g.n }, (_, i) => i),
              { minLength: 1, maxLength: g.n }
            ),
          })
        ),
        fc.scheduler(),
        async ({ g, cycle }, s) => {
          const extra = new Map<number, number>();
          cycle.forEach((c, k) => extra.set(c, cycle[(k + cycle.length - 1) % cycle.length]!));
          const cyclic: Graph = {
            ...g,
            deps: g.deps.map((ds, i) => (extra.has(i) ? [...new Set([...ds, extra.get(i)!])] : ds)),
          };
          const dag = build(cyclic);
          const { outcome, started, violations } = await run(dag, s, {
            concurrency: g.concurrency,
            fails: new Set(),
            interrupt: 'none',
            continueAfterFailure: false,
          });

          expect(violations).toEqual([]);
          expect(outcome.ok).toBe(false);
          if (!outcome.ok) expect((outcome.error as Error).message).toMatch(/^Deadlock detected: /);
          const onCycle = new Set(cycle.map(id));
          const blocked = new Set([...onCycle, ...downstream(dag, onCycle)]);
          for (const node of dag.values()) {
            if (blocked.has(node.id)) {
              expect(started).not.toContain(node.id);
              expect(node.state).toBe('pending');
            } else {
              expect(node.state).toBe('completed');
            }
          }
        }
      ),
      { seed: SEED, numRuns: NUM_RUNS, timeout: RUN_TIMEOUT_MS }
    );
  }, SHRINK_BUDGET_MS);
});

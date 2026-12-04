/**
 * Property tests of the real `DagExecutor`, checking the invariants the TLA+
 * model `specs/tla/dag/CdkdDag.tla` checks on its abstraction. The model
 * explores every interleaving of 2-3 nodes; these run random graphs of up to
 * 8 nodes through the implementation, with fast-check's scheduler releasing
 * the node completions (and the interrupt) in a random order.
 *
 * Model invariant -> what is checked here:
 * - DepsBeforeStart (CdkdDag.tla:379): when a node's fn starts, every
 *   registered dependency is 'completed'.
 * - ConcurrencyBound (CdkdDag.tla:384): at most `concurrency` nodes are
 *   'running' when a node's fn starts.
 * - NoDispatchAfterFailure (CdkdDag.tla:387): no fn starts once a node is
 *   'failed', unless `continueAfterFailure`; none starts once cancelled().
 * - Termination (CdkdDag.tla:408): `execute` settles (a hang fails the test on
 *   its timeout).
 * The model's NoLostResource / SaveMonotone are about the deploy engine's save
 * chain and force-quit flush, not the executor, and are not checked here.
 *
 * Failures print fast-check's `{ seed, path }`. To replay one, pass both to
 * `fc.assert` (`{ seed, path, endOnFailure: true }`); the counterexample is
 * already shrunk. CI runs the fixed SEED below; set CDKD_PBT_SEED to explore
 * another (CDKD_PBT_RUNS raises the run count).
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

const SEED = Number(process.env['CDKD_PBT_SEED'] ?? 7700);
const NUM_RUNS = Number(process.env['CDKD_PBT_RUNS'] ?? 300);
/** A dependency no node registers: the executor treats it as completed. */
const EXTERNAL = 'External';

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
      ...Array.from({ length: n }, (_, i) =>
        fc.subarray(Array.from({ length: i }, (_, j) => j))
      )
    ),
    external: fc.array(fc.boolean(), { minLength: n, maxLength: n }),
    order: fc.shuffledSubarray(
      Array.from({ length: n }, (_, i) => i),
      { minLength: n, maxLength: n }
    ),
    concurrency: fc.integer({ min: 1, max: 4 }),
  })
);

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

/** Every node that transitively depends on one in `from` (excluding `from`). */
function downstream(g: Graph, from: Set<number>): Set<number> {
  const out = new Set<number>();
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < g.n; i++) {
      if (out.has(i) || from.has(i)) continue;
      if (g.deps[i]!.some((d) => from.has(d) || out.has(d))) {
        out.add(i);
        changed = true;
      }
    }
  }
  return out;
}

type Outcome = { ok: true } | { ok: false; error: unknown };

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
    interrupt: boolean;
    continueAfterFailure: boolean;
  }
): Promise<{ outcome: Outcome; started: string[]; violations: string[]; cancelled: boolean }> {
  const started: string[] = [];
  const violations: string[] = [];
  let cancelled = false;
  if (opts.interrupt) {
    // The SIGINT lands between any two node completions.
    void s.schedule(Promise.resolve(), 'interrupt').then(() => {
      cancelled = true;
    });
  }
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
    await s.schedule(Promise.resolve(), `finish ${node.id}`);
    if (opts.fails.has(node.id)) throw new Error(`fail ${node.id}`);
  };
  const outcome = await s.waitFor(
    dag.execute(opts.concurrency, fn, () => cancelled, {
      continueAfterFailure: opts.continueAfterFailure,
    }).then(
      (): Outcome => ({ ok: true }),
      (error: unknown): Outcome => ({ ok: false, error })
    )
  );
  return { outcome, started, violations, cancelled };
}

describe('DagExecutor properties (specs/tla/dag/CdkdDag.tla)', () => {
  it('acyclic graphs: the model invariants hold under random completion order, failures and an interrupt', async () => {
    await fc.assert(
      fc.asyncProperty(
        graphArb.chain((g) =>
          fc.record({
            g: fc.constant(g),
            // About one node in five fails.
            fails: fc.array(fc.nat(4).map((x) => x === 0), { minLength: g.n, maxLength: g.n }),
            interrupt: fc.boolean(),
            continueAfterFailure: fc.boolean(),
          })
        ),
        fc.scheduler(),
        async ({ g, fails, interrupt, continueAfterFailure }, s) => {
          const failSet = new Set(fails.flatMap((f, i) => (f ? [id(i)] : [])));
          const dag = build(g);
          const { outcome, started, violations, cancelled } = await run(dag, s, {
            concurrency: g.concurrency,
            fails: failSet,
            interrupt,
            continueAfterFailure,
          });

          expect(violations).toEqual([]);
          expect(new Set(started).size).toBe(started.length);

          const state = new Map([...dag.values()].map((n) => [n.id, n.state]));
          const failed = [...state].filter(([, st]) => st === 'failed').map(([k]) => k);
          for (const [nodeId, st] of state) {
            expect(st).not.toBe('running');
            if (started.includes(nodeId)) {
              expect(st).toBe(failSet.has(nodeId) ? 'failed' : 'completed');
            } else {
              expect(['pending', 'skipped']).toContain(st);
            }
          }
          // A skip is caused by a failed or skipped registered dependency.
          for (const node of dag.values()) {
            if (node.state !== 'skipped') continue;
            const cause = [...node.dependencies].some((d) => ['failed', 'skipped'].includes(state.get(d) ?? ''));
            expect(cause, `${node.id} skipped with no failed or skipped dependency`).toBe(true);
          }

          if (failed.length > 0) {
            expect(outcome.ok).toBe(false);
            if (!outcome.ok) {
              expect(failed.map((f) => `fail ${f}`)).toContain((outcome.error as Error).message);
            }
          } else {
            expect(outcome).toEqual({ ok: true });
          }
          if (failed.length === 0 && !cancelled) {
            expect([...state.values()].every((st) => st === 'completed')).toBe(true);
          }
          if (continueAfterFailure && !cancelled) {
            // Only the failures' downstream is left out.
            const failedIdx = new Set(failed.map((f) => Number(f.slice(1))));
            const reached = downstream(g, failedIdx);
            for (let i = 0; i < g.n; i++) {
              if (failedIdx.has(i)) continue;
              expect(state.get(id(i))).toBe(reached.has(i) ? 'skipped' : 'completed');
            }
          }
        }
      ),
      { seed: SEED, numRuns: NUM_RUNS }
    );
  });

  it('a dependency cycle rejects as a deadlock, starting nothing on or behind it', async () => {
    await fc.assert(
      fc.asyncProperty(
        graphArb
          .filter((g) => g.n >= 2)
          .chain((g) =>
            fc.record({
              g: fc.constant(g),
              pair: fc
                .tuple(fc.nat(g.n - 1), fc.nat(g.n - 1))
                .filter(([a, b]) => a !== b),
            })
          ),
        fc.scheduler(),
        async ({ g, pair: [a, b] }, s) => {
          // a and b depend on each other, on top of the acyclic edges.
          const cyclic: Graph = {
            ...g,
            deps: g.deps.map((ds, i) =>
              i === a ? [...new Set([...ds, b])] : i === b ? [...new Set([...ds, a])] : ds
            ),
          };
          const dag = build(cyclic);
          const { outcome, started, violations } = await run(dag, s, {
            concurrency: g.concurrency,
            fails: new Set(),
            interrupt: false,
            continueAfterFailure: false,
          });

          expect(violations).toEqual([]);
          expect(outcome.ok).toBe(false);
          if (!outcome.ok) expect((outcome.error as Error).message).toMatch(/^Deadlock detected: /);
          const blocked = new Set([a, b, ...downstream(cyclic, new Set([a, b]))]);
          for (let i = 0; i < g.n; i++) {
            const st = [...dag.values()].find((n) => n.id === id(i))!.state;
            if (blocked.has(i)) {
              expect(started).not.toContain(id(i));
              expect(st).toBe('pending');
            } else {
              expect(st).toBe('completed');
            }
          }
        }
      ),
      { seed: SEED, numRuns: NUM_RUNS }
    );
  });
});

/**
 * Model-based test of specs/tla/dag/CdkdDag.tla's save-chain tail (#7700):
 * every trace of `tests/fixtures/tla-mbt/dag.json` (the `dag/S10-prefix`
 * witness and a coverage sample of `dag/S10`'s state graph, written by
 * `specs/tla/run.sh mbt dag`) replayed on the REAL `DeployEngine.deploy`
 * through the save-chain harness (`_save-chain-harness.ts`).
 *
 * Mapping (README "Model-based testing"): nodes a, b, c are R0, R1 (reads
 * R0) and R2, at concurrency 2; each create's outcome and each save's comes
 * from the trace. The harness's scheduler is replaced by the trace: each
 * step that is a scheduled point of the code (a create call returning, a
 * `state.json` save landing, the force-quit flush's journal write or amend)
 * releases exactly that point, in the model's order; a SIGINT is the
 * engine's own handler, a force-quit the flush the CLI starts. After every
 * step, the records in the last saved `state.json` and the ids the journal
 * names must equal the model's `persisted` and `journal`. A point the code
 * never reaches, or a state that differs, fails the trace. At the model's
 * exit, nothing a create returned is lost (NoLostLearnedResource). The
 * witness is checked up to its violating step, then for that invariant.
 */
import { describe, it, expect, vi, beforeAll } from 'vite-plus/test';
import { scalarTypeTreeFor } from '../../../src/provisioning/schema-scalar-coerce.js';
import type fc from 'fast-check';
import { registeredForceQuitFlushCount, startForceQuitFlushes } from '../../../src/deployment/force-quit-journal.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import { buildEngine, lid, snapshot, TYPE, STACK, type CreateOutcome, type Observed, type Scenario } from './_save-chain-harness.js';
import { ctl } from './_save-chain-hooks.js';
import { loadTraces, traceTitle, VOCABULARY, type Trace, type TlaState } from './_mbt.js';

import type { ResourceChange, StackState } from '../../../src/types/state.js';

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

vi.mock('../../../src/utils/logger.js', () => {
  const l = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => l,
  };
  return { getLogger: () => l };
});

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn().mockReturnValue(0),
    resetPhysicalIdFallbackCount: vi.fn(),
    resolve: vi.fn().mockImplementation((props: unknown) => Promise.resolve(props)),
    resolveParameters: vi.fn().mockReturnValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
  })),
}));

vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: { isSupportedResourceType: vi.fn(() => true) },
}));

/** The run's scheduler, and the nodes whose post-create await it holds open (`_save-chain-hooks.ts`). */
vi.mock('../../../src/deployment/deploy-engine/noecho.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/deployment/deploy-engine/noecho.js')>();
  const { ctl } = await import('./_save-chain-hooks.js');
  return {
    ...actual,
    establishNoEchoEchoFidelity: (...args: Parameters<typeof actual.establishNoEchoEchoFidelity>) => {
      const logicalId = args[2] as string;
      if (ctl.s === undefined || !ctl.windows.has(logicalId)) {
        return actual.establishNoEchoEchoFidelity(...args);
      }
      return ctl.s.schedule(Promise.resolve(), `window ${logicalId}`).then(() => undefined);
    },
  };
});
const NODE: Record<string, number> = { a: 0, b: 1, c: 2 };
const asMap = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const asList = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
/** The node a step acted on: the one whose `field` changed. */
function nodeOf(before: TlaState, after: TlaState, field: string): number {
  const b = asMap(before[field]);
  const a = asMap(after[field]);
  const n = Object.keys(a).find((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
  if (n === undefined || NODE[n] === undefined) throw new Error(`mbt dag: no node changed ${field}`);
  return NODE[n]!;
}
const ids = (v: unknown): string[] => asList(v).map((n) => `phys-R${NODE[String(n)]}`).sort();

/** The scenario a trace fixes: create outcomes and failing saves (in call order). */
export function scenarioOf(trace: Trace): Scenario {
  const create: CreateOutcome[] = ['ok', 'ok', 'ok'];
  const failingSaves: number[] = [];
  let saves = 0;
  trace.steps.forEach((step, k) => {
    if (k === 0) return;
    const before = trace.steps[k - 1]!.state;
    if (step.label.startsWith('Fail:')) {
      const n = nodeOf(before, step.state, 'st');
      // After its record (Window = TRUE), the create returned: the window fails.
      const recorded = Object.values(NODE).includes(n) && asMap(before['ph'])[Object.keys(NODE)[n]!] === 'recorded';
      create[n] = recorded ? 'ok' : step.label === 'Fail:none' ? 'failNoId' : 'failWithId';
    }
    if (step.label.startsWith('SaveEnd:') || step.label.startsWith('FinalSave:')) {
      if (step.label.endsWith(':fail')) failingSaves.push(saves);
      saves++;
    }
  });
  return { n: 3, deps: [[], [0], []], create, window: [false, false, false], failingSaves, lostAck: null, forceQuit: false, concurrency: 2 };
}

/** The scheduler the trace drives: each scheduled point waits for its release. */
function traceScheduler() {
  /** Each label's waiting points, oldest first (two may share one: the engine's and the flush's journal writes). */
  const queues = new Map<string, Array<{ go: () => void; fail: () => void }>>();
  return {
    pending: {
      has: (label: string): boolean => (queues.get(label)?.length ?? 0) > 0,
      keys: (): string[] => [...queues].flatMap(([label, q]) => q.map(() => label)),
    },
    schedule: <T>(p: Promise<T>, label?: string): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        const key = String(label);
        queues.set(key, [
          ...(queues.get(key) ?? []),
          { go: () => void p.then(resolve, reject), fail: () => reject(new Error(`injected failure at ${key}`)) },
        ]);
      }),
    waitFor: <T>(p: Promise<T>): Promise<T> => p,
    release(label: string): boolean {
      const point = queues.get(label)?.shift();
      if (point === undefined) return false;
      point.go();
      return true;
    },
    reject(label: string): boolean {
      const point = queues.get(label)?.shift();
      if (point === undefined) return false;
      point.fail();
      return true;
    },
  };
}

const settle = async (turns = 6): Promise<void> => {
  for (let i = 0; i < turns; i++) await new Promise<void>((r) => setImmediate(r));
};

/** Labels the code realized along a trace that took its path (none granted by definition). */
const realized = { labels: new Set<string>(), pairs: new Set<string>() };
/** Labels no scheduled point of the code stands for: never counted toward the floors. */
const BY_DEFINITION = new Set(['Init', 'Dispatch', 'Skip', 'Complete', 'Fail:called', 'SaveStart', 'Drain', 'EngineFinish', 'TailCheck:final', 'ResaveDone:final', 'ResaveDone:journal', 'FlushWaitDone', 'FlushRecheck:done', 'FQExit', 'Done']);

async function replay(trace: Trace): Promise<void> {
  const sc = scenarioOf(trace);
  const s = traceScheduler();
  void startForceQuitFlushes().done;
  // No run of an earlier trace is left registered (each settles before the next).
  expect(registeredForceQuitFlushCount()).toBe(0);
  ctl.s = s;
  // S10w (Window = TRUE): every create awaits between its record and its
  // completion (create.ts#provisionCreate), the harness's held window.
  const window = trace.config.endsWith('S10w');
  ctl.windows = new Set(window ? [lid(0), lid(1), lid(2)] : []);
  const o: Observed = { returned: new Set(), deleted: new Set(), saves: [], segments: [], hardSaveFailures: 0, saveCalls: 0 };
  const template: CloudFormationTemplate = {
    Resources: Object.fromEntries(Array.from({ length: sc.n }, (_, i) => [lid(i), { Type: TYPE, Properties: {} }])),
  };
  const listeners = process.listeners('SIGINT');
  let flushDone: Promise<void> | undefined;
  let atExit: ReturnType<typeof snapshot> | undefined;
  const deploying = buildEngine(sc, s as unknown as fc.Scheduler, o)
    .deploy(STACK, template)
    .then(() => true, () => false);
  const bugAt = trace.kind === 'witness' ? trace.steps.length - 1 : trace.steps.length;
  let saves = 0;
  let writeInFlight = false;
  const labels: string[] = [trace.steps[0]!.label];
  try {
    for (let k = 1; k < bugAt; k++) {
      const step = trace.steps[k]!;
      const before = trace.steps[k - 1]!.state;
      if (!(step.label in VOCABULARY.dag)) throw new Error(`mbt dag: no mapping for ${step.label}`);
      where.at = `step ${k} ${step.label} (trace ${trace.steps.slice(1, k + 1).map((x) => x.label).join(' ')})`;
      await settle();
      const need = ((): string | undefined => {
        if (window && step.label === 'Complete') return `window ${lid(nodeOf(before, step.state, 'st'))}`;
        if (window && step.label === 'Fail:called' && asMap(before['ph'])[Object.keys(NODE).find((n) => asMap(step.state['st'])[n] !== asMap(before['st'])[n])!] === 'recorded') {
          // A failure after the record: the window's await rejects.
          return `fail window ${lid(nodeOf(before, step.state, 'st'))}`;
        }
        if (step.label === 'CallOK' || step.label === 'Fail:made' || step.label === 'Fail:none') {
          const field = step.label === 'CallOK' ? 'ph' : 'st';
          return `create ${lid(nodeOf(before, step.state, field))}`;
        }
        if (step.label.startsWith('SaveEnd:') || step.label.startsWith('FinalSave:')) return `save ${saves++}`;
        // The flush's write is in flight from its snapshot (FlushWrite) to the
        // re-check that reads what settled meanwhile: when the model runs
        // other steps between them, the write lands at that re-check.
        if (step.label === 'FlushWrite') {
          if (trace.steps[k + 1]?.label.startsWith('FlushRecheck') || k + 1 >= bugAt) return 'journal';
          writeInFlight = true;
          return undefined;
        }
        if (step.label === 'FlushRecheck:add' || (step.label === 'FlushRecheck:done' && writeInFlight)) {
          writeInFlight = false;
          return 'journal';
        }
        return undefined;
      })();
      if (need === 'journal') {
        // The flush's pass: its segment write (made even when it names no
        // id yet) and the amend that adds what settled, until the code's
        // journal names what the model's does.
        const want = ids(step.state['journal']).join(',');
        let released = 0;
        // (The flush waits up to FORCE_QUIT_STATE_WAIT_MS, 1 s of real time,
        // for a save in flight: the model's FlushWaitDone that does not wait.)
        for (let turn = 0; turn < 40; turn++) {
          await settle(2);
          if (released === 0 && !s.pending.has('journal write') && !s.pending.has('journal amend')) {
            await new Promise<void>((r) => setTimeout(r, 50));
          }
          if ([...snapshot(o).journal].sort().join(',') === want && released > 0) break;
          if (s.release('journal write') || s.release('journal amend')) released++;
        }
        if (released === 0) throw new Error(`mbt dag: step ${k} ${step.label}: the code never wrote the journal (pending: ${s.pending.keys().join(', ')})`);
      } else if (need?.startsWith('fail ') && !s.reject(need.slice(5))) {
        throw new Error(`mbt dag: step ${k} ${step.label}: the code never reached '${need.slice(5)}' (pending: ${s.pending.keys().join(', ')})`);
      } else if (need !== undefined && !need.startsWith('fail ') && !s.release(need)) {
        throw new Error(`mbt dag: step ${k} ${step.label}: the code never reached '${need}' (pending: ${s.pending.keys().join(', ')})`);
      }
      if (step.label === 'EngineFinish' || step.label === 'ResaveDone:journal') {
        // The engine's own exit: its pre-rollback save (A4) and journal
        // write, then its rollback, which the model does not go into; the
        // trace ends here, checked for NoLostLearnedResource below.
        labels.push(step.label);
        break;
      }
      if (step.label === 'Sigint1') {
        // The engine's own handler (deploy-flow.ts), registered for the deploy.
        const handler = process.listeners('SIGINT').find((l) => !listeners.includes(l));
        if (handler === undefined) throw new Error('mbt dag: Sigint1 before the engine registered its handler');
        (handler as () => void)();
      }
      if (step.label === 'Sigint2') {
        // The CLI's second Ctrl+C: the force-quit flush; the process exits when it is done.
        flushDone = startForceQuitFlushes().done.then(() => {
          atExit = snapshot(o);
        });
      }
      await settle();
      const code = snapshot(o);
      // (While the flush's write is in flight, its journal is the one it had.)
      const want = { persisted: ids(step.state['persisted']), journal: writeInFlight ? undefined : ids(step.state['journal']) };
      const got = { persisted: [...code.persisted].sort(), journal: writeInFlight ? undefined : [...code.journal].sort() };
      expect(got, `segs ${JSON.stringify(o.segments).slice(0, 300)} pending ${s.pending.keys().join(',')} need ${need}; after step ${k} (${step.label}); trace ${trace.steps.slice(1, k + 1).map((x) => x.label).join(' ')}`).toEqual(want);
      labels.push(step.label);
    }
    // At the model's exit (or past a witness's bug), nothing a create returned is lost.
    const last = trace.steps[bugAt - 1]!.state;
    const engineExit = ['EngineFinish', 'ResaveDone:journal'].includes(trace.steps[bugAt - 1]!.label);
    if (trace.kind === 'witness' || last['exited'] === true || engineExit) {
      // Past the bug the fixed code runs on: every point it reaches is
      // released. A final save the model fails ends its run: the code's
      // saves after it meet the same refusal (S3 still refuses).
      const lastSave = trace.steps.slice(0, bugAt + (trace.kind === 'witness' ? 1 : 0)).filter((x) => /^(SaveEnd|FinalSave):/.test(x.label)).at(-1);
      if (lastSave?.label === 'FinalSave:fail') for (let k = saves; k < saves + 20; k++) sc.failingSaves.push(k);
      for (let turn = 0; turn < 50 && !(await Promise.race([deploying.then(() => true), settle(2).then(() => false)])); turn++) {
        for (const label of s.pending.keys()) s.release(label);
      }
      where.at = `the exit (pending ${s.pending.keys().join(', ')}; deploy settled ${await Promise.race([deploying.then(() => 'yes'), settle(2).then(() => 'no')])}; flush ${flushDone ? 'started' : 'none'}; trace ${trace.steps.map((x) => x.label).join(' ')})`;
      // The CLI exits when every flush is done.
      if (flushDone !== undefined) {
        let finished = false;
        void flushDone.then(() => (finished = true));
        const seen: string[] = [];
        for (let t = 0; t < 60 && !finished; t++) {
          await new Promise<void>((r) => setTimeout(r, 50));
          for (const label of s.pending.keys()) seen.push(label);
        }
        // A safety net, never a pass: a flush that does not finish fails the trace.
        if (!finished) throw new Error(`mbt dag: the force-quit flush never finished (points pending after the trace: ${seen.join(', ') || 'none'})`);
      }
      atExit ??= snapshot(o);
      const lost = [...atExit.returned].filter((p) => !atExit!.deleted.has(p) && !atExit!.persisted.has(p) && !atExit!.journal.has(p));
      expect(lost, 'NoLostLearnedResource: created, never deleted, in neither state.json nor the journal').toEqual([]);
    }
  } finally {
    // The run ends here, whatever the trace's end: every point it still waits
    // on is released until it settles. A run left waiting keeps its journal
    // write tracked (force-quit-journal.ts `journalWrites`, module state), and
    // the next trace's force-quit would wait on it forever.
    for (let turn = 0; turn < 100; turn++) {
      const keys = s.pending.keys();
      if (keys.length === 0 && (await Promise.race([deploying.then(() => true), settle(2).then(() => false)]))) break;
      for (const label of keys) s.release(label);
      await settle(2);
    }
    const settled = await Promise.race([deploying.then(() => true), settle(2).then(() => false)]);
    if (s.pending.keys().length > 0 || !settled) {
      throw new Error(`mbt dag: the run never settled (deploy ${settled ? 'settled' : 'pending'}; points ${s.pending.keys().join(', ') || 'none'})`);
    }
    for (const l of process.listeners('SIGINT')) if (!listeners.includes(l)) process.removeListener('SIGINT', l);
    ctl.s = undefined;
  }
  labels.forEach((l, k) => {
    if (BY_DEFINITION.has(l)) return;
    realized.labels.add(l);
    if (k > 0 && !BY_DEFINITION.has(labels[k - 1]!)) realized.pairs.add(`${labels[k - 1]} > ${l}`);
  });
}

const file = loadTraces('dag');
/** Where the running replay is (for a hang's report). */
const where = { at: '' };

// go-to-k/cdkd#7896: the create path converts its bag through the scalar
// table, imported on first use; a deploy's pre-flight loads it before any
// create, but this harness drives `executeDeployment` directly and steps the
// code turn by turn, so the import's real time would land between two steps.
beforeAll(async () => {
  await scalarTypeTreeFor(TYPE);
});

describe('MBT: specs/tla/dag/CdkdDag.tla (save-chain tail) traces on the real code', () => {
  it('every label of the traces has a mapping', () => {
    const labels = new Set(file.traces.flatMap((t) => t.steps.map((s) => s.label)));
    expect([...labels].filter((l) => !(l in VOCABULARY.dag))).toEqual([]);
  });

  // (A flush that waits out its 1 s cap on a save in flight takes real time.)
  it.each(file.traces.map((t, k) => [traceTitle(t, k), t] as const))(
    '%s',
    async (_title, trace) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const hung = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`mbt dag: hung at ${where.at}`)), 15_000);
      });
      try {
        await Promise.race([replay(trace), hung]);
      } finally {
        clearTimeout(timer);
      }
    },
    20_000
  );

  it("the code takes the model's path for every label and pair the model offers but the named ones", () => {
    const counted = (l: string): boolean => !BY_DEFINITION.has(l);
    const labels = file.targets.labels.filter(counted).filter((l) => !realized.labels.has(l));
    const pairs = file.targets.pairs
      .filter((p) => p.split(' > ').every(counted))
      .filter((p) => !realized.pairs.has(p) && !(p in file.targets.unrealizable));
    expect({ labels, pairs }).toEqual({ labels: [], pairs: [] });
  });
});

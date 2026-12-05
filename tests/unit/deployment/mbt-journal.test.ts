/**
 * Model-based test of specs/tla/journal/CdkdJournal.tla: every trace of
 * `tests/fixtures/tla-mbt/journal.json` (the `-prefix` witnesses' counter-
 * examples and a coverage sample of journal/P5's state graph, written by
 * `specs/tla/run.sh mbt journal`) replayed on the REAL code through the
 * journal crash-consistency harness (`../state/_journal-harness.ts`), with
 * the invariants the property test checks (NoUntrackedOrphan, NoStaleReplay,
 * PopOnce, NoStaleJournal) after every step.
 *
 * Mapping (README "Model-based testing"): a trace splits into commands at
 * DeployStart / RbStart / DsStart. A deploy's changed set is the model's
 * `todo`; its ops run one at a time in the model's order (`order`), the op a
 * `Fail` picks fails (`early` before its ledger write when the model wrote
 * none, else after it); a `SettleDelFail` makes the journal DELETE fail. A
 * `Crash` kills the process right after the harness step of the model's last
 * effect before it (each effect label's anchor, matched in order and allowing
 * the code's extra writes between them); a crash before any effect runs
 * nothing (a process that wrote nothing leaves nothing). A command the trace
 * cuts off runs to its end. A crash point the code never reaches fails the
 * trace: the model and the code disagree on what the command does.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { runCommand, World, type Cmd } from '../state/_journal-harness.js';
import { loadTraces, traceTitle, VOCABULARY, type Trace, type TraceStep, type TlaState } from './_mbt.js';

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

vi.mock('../../../src/utils/aws-region-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/utils/aws-region-resolver.js')>()),
  resolveBucketRegion: vi.fn(async () => 'us-east-1'),
}));

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) => {
  const inert = await (
    await import('./_inert-cloudformation-client.js')
  ).withInertCloudFormationClient(importOriginal);
  return {
    ...inert,
    // `cdkd rollback` builds a stack-region client set and installs it.
    AwsClients: vi.fn(() => ({ destroy: vi.fn() })),
    setAwsClients: vi.fn(),
    runWithStackAwsClients: (_c: unknown, fn: () => unknown) => fn(),
  };
});

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn(() => 0),
    resetPhysicalIdFallbackCount: vi.fn(),
    resolve: vi.fn((props: unknown) => Promise.resolve(props)),
    resolveParameters: vi.fn(() => ({})),
    evaluateConditions: vi.fn(() => Promise.resolve({})),
  })),
}));

vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: { isSupportedResourceType: vi.fn(() => true) },
}));

// The running command's fake AWS provider (`cdkd rollback` builds its own
// registry) and its state setup: `_journal-hooks.ts`, set by the harness.
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/provider-registry.js', async () => {
  const { journalHooks } = await import('../state/_journal-hooks.js');
  return {
  ProviderRegistry: vi.fn(() => ({
    getProviderFor: () => ({ provider: journalHooks.provider, provisionedBy: 'sdk' }),
    setCustomResourceResponseBucket: vi.fn(),
  })),
  };
});
vi.mock('../../../src/cli/commands/deployment-events-run.js', () => ({
  startRunRecorder: () => ({ record: vi.fn(), finalize: vi.fn(() => Promise.resolve()) }),
}));

vi.mock('../../../src/cli/commands/state.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/cli/commands/state.js')>(
    '../../../src/cli/commands/state.js'
  );
  const { journalHooks } = await import('../state/_journal-hooks.js');
  return { ...actual, setupStateBackend: () => Promise.resolve(journalHooks.setupNext) };
});


const RES = ['A', 'B'];
const resName = (r: unknown): string => {
  const name = { a: 'A', b: 'B' }[String(r)];
  if (name === undefined) throw new Error(`mbt journal: unknown resource ${String(r)}`);
  return name;
};
const asList = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const asMap = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** One step of the harness a model effect is placed at. */
type Anchor = { label: string; match: (step: string) => boolean };
const s3 = (label: string, file: string): Anchor => ({ label, match: (s) => s === `s3 ${file}` });
const aws = (label: string, verb: string, r: string): Anchor => ({ label, match: (s) => s.startsWith(`${verb} ${r}=`) });

/** The resource a step acted on, from the state change. */
function anchorOf(step: TraceStep, before: TlaState): Anchor | undefined {
  const after = step.state;
  switch (step.label) {
    case 'LedgerPut':
      return s3(step.label, 'create-tokens.json');
    case 'Create:new':
    case 'Create:handedBack': {
      const r = RES.find((x) => asMap(before['mem'])[x.toLowerCase()] === 0 && asMap(after['mem'])[x.toLowerCase()] !== 0);
      return aws(step.label, 'create', r!);
    }
    case 'Update': {
      const added = asList(after['done']).find((d) => !asList(before['done']).some((e) => JSON.stringify(e) === JSON.stringify(d)));
      return aws(step.label, 'update', resName(asMap(added)['r']));
    }
    case 'SaveState':
    case 'FailSave':
    case 'FinalSave':
    case 'RbSave':
    case 'DsDeleteState':
      return s3(step.label, 'state.json');
    case 'Settle':
      // The success settle deletes the journal only when there is one.
      return asList(before['jr']).length > 0 ? s3(step.label, 'rollback-journal.json') : undefined;
    case 'FailJournal':
    case 'RbPop':
      return s3(step.label, 'rollback-journal.json');
    case 'RbLetGo':
      return s3(step.label, 'create-tokens.json');
    case 'RbAct:acted': {
      const op = asMap(after['rbPend']);
      return aws(step.label, op['kind'] === 'C' ? 'delete' : 'update', resName(op['r']));
    }
    case 'DsDel':
    case 'DsToken': {
      const gone = asList(before['aws']).filter((p) => !asList(after['aws']).includes(p));
      const r = resName(asList(after['pidRes'])[Number(gone[0]) - 1]);
      return aws(step.label, 'delete', r);
    }
    default:
      if (!(step.label in VOCABULARY.journal)) throw new Error(`mbt journal: no mapping for ${step.label}`);
      return undefined;
  }
}

interface Planned {
  cmd: Cmd;
  /** The labels of the command's steps, in order (with their anchors). */
  steps: Array<{ label: string; anchor?: Anchor }>;
  crashed: boolean;
}

/** The trace as harness commands. */
export function planJournal(trace: Trace): Planned[] {
  const out: Planned[] = [];
  let cur: Planned | undefined;
  let deploy: Extract<Cmd, { kind: 'deploy' }> | undefined;
  let reservedOnly: string[] = [];
  const close = (): void => {
    if (deploy) for (const r of reservedOnly) if (!deploy.order!.includes(r)) deploy.order!.push(r);
    reservedOnly = [];
    if (cur) out.push(cur);
    cur = undefined;
    deploy = undefined;
  };
  trace.steps.forEach((step, k) => {
    if (!(step.label in VOCABULARY.journal)) throw new Error(`mbt journal: no mapping for ${step.label}`);
    if (k === 0) return;
    const before = trace.steps[k - 1]!.state;
    const after = step.state;
    if (step.label === 'DeployStart') {
      close();
      const todo = asList(after['todo']).map(resName);
      deploy = { kind: 'deploy', change: RES.map((r) => todo.includes(r)), failOn: -1, crashAt: 0, deleteFails: false, order: [] };
      cur = { cmd: deploy, steps: [], crashed: false };
    } else if (step.label === 'RbStart') {
      close();
      cur = { cmd: { kind: 'rollback', crashAt: 0 }, steps: [], crashed: false };
    } else if (step.label === 'DsStart') {
      close();
      cur = { cmd: { kind: 'destroy', crashAt: 0 }, steps: [], crashed: false };
    }
    if (!cur) throw new Error(`mbt journal: ${step.label} outside any command (step ${k})`);
    const anchor = anchorOf(step, before);
    cur.steps.push({ label: step.label, ...(anchor ? { anchor } : {}) });
    if (deploy) {
      // The model's op order is its creates' and updates' order; a ledger
      // write runs right before its create in the code, so a resource the
      // model only reserved comes after them (the order is completed below).
      if (step.label.startsWith('Create') || step.label === 'Update') {
        const r = RES.find((x) => anchor!.match(`create ${x}=`) || anchor!.match(`update ${x}=`))!;
        if (!deploy.order!.includes(r)) deploy.order!.push(r);
      }
      if (step.label === 'LedgerPut') {
        const r = RES.find(
          (x) => !asList(before['ledger']).map(String).includes(x.toLowerCase()) && asList(after['ledger']).map(String).includes(x.toLowerCase())
        )!;
        reservedOnly.push(r);
      }
      if (step.label === 'Fail') {
        for (const r of reservedOnly) if (!deploy.order!.includes(r)) deploy.order!.push(r);
        const todo = asList(before['todo']).map(resName).sort();
        const r = todo[0]!;
        if (!deploy.order!.includes(r)) deploy.order!.push(r);
        deploy.failOn = RES.indexOf(r);
        const creating = asMap(before['mem'])[r.toLowerCase()] === 0;
        const reserved = asList(before['ledger']).map(String).includes(r.toLowerCase());
        deploy.failMode = creating && !reserved ? 'early' : 'plain';
      }
      if (step.label === 'SettleDelFail') deploy.deleteFails = true;
    }
    if (step.label === 'Crash') {
      cur.crashed = true;
      close();
    } else if (
      ['FailJournal', 'Settle', 'SettleDelFail', 'DsDeleteState', 'DsKeep'].includes(step.label) ||
      (step.label === 'RbPop' && after['pc'] === 'idle')
    ) {
      close();
    }
  });
  close();
  return out;
}

/** Labels and label pairs the code replayed: an effect counts once its anchor landed. */
const exercised = { labels: new Set<string>(), pairs: new Set<string>() };

/**
 * Kill once the code landed every effect the model did before the crash: in
 * the model's order (`strict`), or, when the code never takes that order (the
 * model lets a per-resource save race the next op, the harness's scheduling
 * does not), in any order.
 */
function killAfter(anchors: Anchor[], strict: boolean): (step: string) => boolean {
  const pending = [...anchors];
  return (step) => {
    const k = strict ? (pending[0]?.match(step) ? 0 : -1) : pending.findIndex((a) => a.match(step));
    if (k >= 0) pending.splice(k, 1);
    return pending.length === 0;
  };
}

/** The trace on a fresh world; `relaxed`: the commands whose crash point is matched in any order. */
async function replay(trace: Trace, relaxed = new Set<number>()): Promise<{ world: World; relaxed: Set<number> }> {
  const world = new World(9000 + replays++, false, RES);
  const labels = new Set<string>([trace.steps[0]!.label]);
  const pairs = new Set<string>();
  let prev = trace.steps[0]!.label;
  const realize = (label: string, ordered: boolean): void => {
    labels.add(label);
    if (ordered) pairs.add(`${prev} > ${label}`);
    prev = label;
  };
  for (const [i, planned] of planJournal(trace).entries()) {
    const anchors = planned.steps.flatMap((s) => (s.anchor ? [s.anchor] : []));
    if (planned.crashed && anchors.length === 0) {
      world.trace.push(`${planned.cmd.kind} killed before its first write: not run`);
      for (const s of planned.steps) realize(s.label, true);
      continue;
    }
    const strict = !relaxed.has(i);
    const landed: string[] = [];
    const kill = planned.crashed ? killAfter(anchors, strict) : () => false;
    const outcome = await runCommand(world, { ...planned.cmd, killWhen: (s) => (landed.push(s), kill(s)) }, i);
    if (planned.crashed && outcome !== 'killed') {
      if (strict) return replay(trace, new Set([...relaxed, i]));
      throw new Error(
        `mbt journal: the code never reached the model's crash point of ${planned.cmd.kind} #${i} ` +
          `(${anchors.map((a) => a.label).join(', ')}); its steps: ${landed.join(' | ')}`
      );
    }
    // What the code realized: abstract steps, and effects whose step landed
    // (in the model's order for the pairs).
    let at = 0;
    const unused = [...landed];
    for (const s of planned.steps) {
      let ordered = strict;
      if (s.anchor) {
        const k = unused.findIndex((l) => s.anchor!.match(l));
        if (k < 0) break;
        ordered = ordered && landed.indexOf(unused[k]!, at) >= at;
        at = Math.max(at, landed.indexOf(unused[k]!, at) + 1);
        unused.splice(k, 1);
      }
      // A destroy the model ends keeping the record: only when the code did.
      if (s.label === 'DsKeep' && world.state() === undefined) break;
      realize(s.label, ordered);
    }
  }
  // Code-side coverage, of the sampled behaviors (a pre-fix witness's steps are the bug's).
  if (trace.kind === 'coverage') {
    for (const l of labels) exercised.labels.add(l);
    for (const p of pairs) exercised.pairs.add(p);
  }
  return { world, relaxed };
}
let replays = 0;

const file = loadTraces('journal');

describe('MBT: specs/tla/journal/CdkdJournal.tla traces on the real code', () => {
  it('every label of the traces has a mapping', () => {
    const labels = new Set(file.traces.flatMap((t) => t.steps.map((s) => s.label)));
    expect([...labels].filter((l) => !(l in VOCABULARY.journal))).toEqual([]);
  });

  it.each(file.traces.map((t, k) => [traceTitle(t, k), t] as const))('%s', async (_title, trace) => {
    const { world } = await replay(trace);
    expect(world.s3.unexpected).toEqual([]);
    expect(world.violations, world.trace.join('\n')).toEqual([]);
  });

  it('the replays exercise the model on the code side (coverage floor)', () => {
    const missing = file.targets.labels.filter((l) => !exercised.labels.has(l));
    // The labels the harness cannot realize, each with the reason.
    expect(missing).toEqual([
      // The fake AWS never refuses a destroy's delete, so the code's destroy
      // always settles and deletes the record where the model may keep it.
      'DsKeep',
    ]);
    const pairs = file.targets.pairs.filter((p) => exercised.pairs.has(p));
    expect(
      pairs.length,
      `pairs exercised: ${pairs.length}/${file.targets.pairs.length}; missing: ${file.targets.pairs.filter((p) => !exercised.pairs.has(p)).join('; ')}`
      // 86 of 101 at the fixture's generation: the rest are the DsKeep pairs
      // (above), and interleavings the code orders otherwise (its deletes,
      // its save after each op, a ledger write right before its create).
    ).toBeGreaterThanOrEqual(86);
  });

});

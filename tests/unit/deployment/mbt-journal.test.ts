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
type Anchor = {
  label: string;
  /** Whether a landed harness step is this effect (`world`: the state it left). */
  match: (step: string, world?: World) => boolean;
  /** Another step of the same model effect (DsDel's delete before its save). */
  also?: (step: string) => boolean;
};
const s3 = (label: string, file: string): Anchor => ({ label, match: (s) => s === `s3 ${file}` });
const aws = (label: string, verb: string, r: string): Anchor => ({ label, match: (s) => s.startsWith(`${verb} ${r}=`) });

/** The resource a step acted on, from the state change. */
function anchorOf(step: TraceStep, before: TlaState): Anchor | undefined {
  if (step.label === 'DsDel') {
    // The delete and its incremental state.json save, one step in the model.
    const gone = asList(before['aws']).filter((p) => !asList(step.state['aws']).includes(p));
    const r = resName(asList(step.state['pidRes'])[Number(gone[0]) - 1]);
    let deleted = false;
    return {
      label: step.label,
      match: (s) => (s.startsWith(`delete ${r}=`) ? ((deleted = true), false) : deleted && s === 's3 state.json'),
      also: (s) => s.startsWith(`delete ${r}=`),
    };
  }
  const after = step.state;
  switch (step.label) {
    case 'LedgerPut': {
      // The write that adds the resource's intent (the code also rewrites the ledger).
      const r = RES.find(
        (x) => !asList(before['ledger']).map(String).includes(x.toLowerCase()) && asList(after['ledger']).map(String).includes(x.toLowerCase())
      )!;
      return {
        label: step.label,
        match: (s, world) =>
          s === 's3 create-tokens.json' &&
          (world === undefined || Object.hasOwn(world.json<{ sent: Record<string, unknown> }>(world.keys.ledger)?.sent ?? {}, r)),
      };
    }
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
  /** The labels of the command's steps, in order (with their anchors and resources). */
  steps: Array<{ label: string; anchor?: Anchor; res?: string }>;
  crashed: boolean;
  /** The model's state when the command ends. */
  end: TlaState;
  /** Holds the trace's last step (a witness's violating step). */
  last: boolean;
}

const OPS = new Set(['Create:new', 'Create:handedBack', 'Update']);
const SAVES = new Set(['SaveState', 'FailSave', 'FinalSave']);

/**
 * The one divergence a sampled trace may show, named: a rollback or destroy
 * that makes exactly the model's AWS calls (as a multiset), in another order
 * (the model acts on its ops in any order, the code's plan fixes one). Such a
 * command is replayed with its effects matched in any order, and its state is
 * still compared. Any other divergence fails the trace. The model behaviors
 * the code or its harness cannot take are filtered out where the traces are
 * drawn (`scripts/tla-mbt.ts` FILTERS, `targets.rules`). A witness must take
 * its path in order.
 */
const ACT_ORDER = 'act-order';
/** The label pairs only an ACT_ORDER command takes (not counted: not in the model's order). */
const ACT_ORDER_TARGETS = ['DsDel > DsDel', 'DsToken > DsToken'];

/** The trace as harness commands. */
export function planJournal(trace: Trace): Planned[] {
  const out: Planned[] = [];
  let cur: Planned | undefined;
  let deploy: Extract<Cmd, { kind: 'deploy' }> | undefined;
  let reservedOnly: string[] = [];
  const close = (end: TlaState, last: boolean): void => {
    if (deploy) for (const r of reservedOnly) if (!deploy.order!.includes(r)) deploy.order!.push(r);
    reservedOnly = [];
    if (cur) out.push({ ...cur, end, last });
    cur = undefined;
    deploy = undefined;
  };
  trace.steps.forEach((step, k) => {
    if (!(step.label in VOCABULARY.journal)) throw new Error(`mbt journal: no mapping for ${step.label}`);
    if (k === 0) return;
    const before = trace.steps[k - 1]!.state;
    const after = step.state;
    if (['DeployStart', 'RbStart', 'DsStart'].includes(step.label)) close(before, false);
    if (step.label === 'DeployStart') {
      const todo = asList(after['todo']).map(resName);
      deploy = { kind: 'deploy', change: RES.map((r) => todo.includes(r)), failOn: -1, crashAt: 0, deleteFails: false, order: [] };
      cur = { cmd: deploy, steps: [], crashed: false, end: after, last: false };
    } else if (step.label === 'RbStart') {
      cur = { cmd: { kind: 'rollback', crashAt: 0 }, steps: [], crashed: false, end: after, last: false };
    } else if (step.label === 'DsStart') {
      cur = { cmd: { kind: 'destroy', crashAt: 0 }, steps: [], crashed: false, end: after, last: false };
    }
    if (!cur) throw new Error(`mbt journal: ${step.label} outside any command (step ${k})`);
    const anchor = anchorOf(step, before);
    let res: string | undefined;
    if (OPS.has(step.label)) res = RES.find((x) => anchor!.match(`create ${x}=`) || anchor!.match(`update ${x}=`))!;
    if (step.label === 'LedgerPut') {
      res = RES.find(
        (x) => !asList(before['ledger']).map(String).includes(x.toLowerCase()) && asList(after['ledger']).map(String).includes(x.toLowerCase())
      )!;
    }
    cur.steps.push({ label: step.label, ...(anchor ? { anchor } : {}), ...(res ? { res } : {}) });
    if (deploy) {
      // The model's op order is its creates' and updates' order; a ledger
      // write runs right before its create in the code, so a resource the
      // model only reserved comes after them (the order is completed below).
      if (OPS.has(step.label) && !deploy.order!.includes(res!)) deploy.order!.push(res!);
      if (step.label === 'LedgerPut') reservedOnly.push(res!);
      if (step.label === 'Fail') {
        // The op that fails: the one whose intent the model just wrote, else the first left.
        const pending = reservedOnly.filter((x) => !deploy!.order!.includes(x));
        const r = pending.at(-1) ?? asList(before['todo']).map(resName).sort()[0]!;
        if (!deploy.order!.includes(r)) deploy.order!.push(r);
        deploy.failOn = RES.indexOf(r);
        const creating = asMap(before['mem'])[r.toLowerCase()] === 0;
        const reserved = asList(before['ledger']).map(String).includes(r.toLowerCase());
        deploy.failMode = creating && !reserved ? 'early' : 'plain';
      }
      if (step.label === 'SettleDelFail') deploy.deleteFails = true;
    }
    if (step.label === 'DsKeep' && cur.cmd.kind === 'destroy') {
      // The destroy keeps the record: every delete the model did not make is refused.
      const live = asList(after['aws']).map((p) => resName(asList(after['pidRes'])[Number(p) - 1]));
      cur.cmd.failDeleteOf = [...new Set(live)];
    }
    const lastStep = k === trace.steps.length - 1;
    if (step.label === 'Crash') {
      cur.crashed = true;
      close(after, lastStep);
    } else if (
      ['FailJournal', 'Settle', 'SettleDelFail', 'DsDeleteState', 'DsKeep'].includes(step.label) ||
      (step.label === 'RbPop' && after['pc'] === 'idle')
    ) {
      close(after, lastStep);
    }
  });
  if (cur) {
    // The trace stops mid-command: the model's prefix ends there, so the
    // command is stopped right after the code's step of its last effect.
    cur.crashed = true;
    close(trace.steps.at(-1)!.state, true);
  } else if (out.length > 0) out.at(-1)!.last = true;
  return out;
}

/** The model state the code is compared on after each command: rec, st, Len(jr), ledger, live AWS. */
function modelView(st: TlaState): Record<string, unknown> {
  return {
    rec: st['rec'],
    st: Object.fromEntries(RES.map((r) => [r, Number(asMap(st['st'])[r.toLowerCase()] ?? 0)])),
    journal: asList(st['jr']).length,
    ledger: asList(st['ledger']).map((r) => resName(r)).sort(),
    aws: asList(st['aws']).map(Number).sort((a, b) => a - b),
  };
}
function codeView(world: World): Record<string, unknown> {
  const state = world.state();
  const pid = (id: unknown): number => Number(/^fs-(\d+)$/.exec(String(id))?.[1] ?? NaN);
  const sent = world.json<{ sent: Record<string, unknown> }>(world.keys.ledger)?.sent ?? {};
  return {
    rec: state !== undefined,
    st: Object.fromEntries(RES.map((r) => [r, state?.resources[r] ? pid(state.resources[r]!.physicalId) : 0])),
    journal: world.segments().length,
    ledger: Object.keys(sent).filter((r) => RES.includes(r)).sort(),
    aws: [...world.aws.keys()].map(pid).sort((a, b) => a - b),
  };
}

/** An AWS call of the harness (`create A=fs-1`, `delete B=fs-2`), as `create A`. */
const awsEffect = (step: string): string | undefined => /^(create|update|delete) ([A-Z])=/.exec(step)?.slice(1, 3).join(' ');

/** Labels and label pairs the code realized (every step of a command, or none of it). */
const realized = { labels: new Set<string>(), pairs: new Set<string>() };
const gaps = new Map<string, number>();

/** The AWS call an anchor stands for (`delete A`), if any. */
function awsOf(a: Anchor): string | undefined {
  for (const verb of ['create', 'update', 'delete']) {
    for (const r of RES) {
      const call = `${verb} ${r}=fs-0`;
      if (a.match(call) || a.also?.(call)) return `${verb} ${r}`;
    }
  }
  return undefined;
}

/** Matches landed steps to anchors: in the model's order, or (`unordered`) as a multiset. */
function matcher(anchors: Anchor[], world: World, unordered: boolean) {
  const pending = anchors.map((_, k) => k);
  return {
    land: (step: string): void => {
      const at = unordered ? pending.findIndex((k) => anchors[k]!.match(step, world)) : pending.length > 0 && anchors[pending[0]!]!.match(step, world) ? 0 : -1;
      if (at >= 0) pending.splice(at, 1);
    },
    pending: (): number[] => pending,
  };
}

/**
 * The trace on a fresh world. Throws when the code does not take the
 * trace's path: an effect the model made that the code never lands, an AWS
 * call the model did not make, or a state (rec, st, journal length, ledger,
 * live AWS) that differs from the model's after a command. A witness's
 * last command is the pre-fix bug's: checked up to its violating step.
 */
/**
 * The trace on a fresh world. Throws when the code does not take the
 * trace's path: an effect the model made that the code never lands, an AWS
 * call the model did not make, or a state (rec, st, journal length, ledger,
 * live AWS) that differs from the model's after a command. `unordered`: the
 * rollback and destroy commands of a sampled trace replayed again with their
 * effects matched as a multiset, after the code acted in another order
 * (ACT_ORDER: the same AWS calls, only the order differs). A witness is
 * always matched in order, and its last command up to its violating step.
 */
async function replay(trace: Trace, unordered = new Set<number>()): Promise<{ world: World; actOrder: number[] }> {
  const world = new World(9000 + replays++, false, RES);
  const plan = planJournal(trace);
  const labels: string[] = [trace.steps[0]!.label];
  /** Indexes into `labels` whose pair with the label before is not in the model's order. */
  const unorderedAt = new Set<number>();
  for (const [i, planned] of plan.entries()) {
    const bug = trace.kind === 'witness' && planned.last;
    const steps = bug ? planned.steps.slice(0, -1) : planned.steps;
    const anchors = steps.flatMap((s) => (s.anchor ? [s.anchor] : []));
    const loose = unordered.has(i);
    if (planned.crashed && anchors.length === 0) {
      world.trace.push(`${planned.cmd.kind} killed before its first write: not run`);
    } else {
      const landed: string[] = [];
      const seen = matcher(anchors, world, loose);
      const outcome = await runCommand(
        world,
        {
          ...planned.cmd,
          killWhen: (s) => {
            landed.push(s);
            seen.land(s);
            return planned.crashed && seen.pending().length === 0;
          },
        },
        i
      );
      const where = `${planned.cmd.kind} #${i} (${planned.steps.map((s) => s.label).join(' ')})`;
      const calls = landed.map(awsEffect).filter((e): e is string => e !== undefined).sort();
      const modelCalls = anchors.map(awsOf).filter((e): e is string => e !== undefined).sort();
      const diverged = ((): string | undefined => {
        if (planned.crashed && outcome !== 'killed') return `the code never reached the crash point`;
        if (seen.pending().length > 0) return `${anchors[seen.pending()[0]!]!.label} never landed${loose ? '' : " in the model's order"}`;
        if (bug) return undefined; // the fixed code leaves the bug's path here
        return JSON.stringify(calls) !== JSON.stringify(modelCalls)
          ? `AWS calls ${calls.join(', ')} where the model made ${modelCalls.join(', ')}`
          : undefined;
      })();
      if (diverged !== undefined) {
        // Only a sampled rollback or destroy may act in another order; it is
        // replayed with its effects matched as a multiset, and must then
        // make exactly the model's AWS calls.
        if (!loose && trace.kind === 'coverage' && planned.cmd.kind !== 'deploy') {
          return replay(trace, new Set([...unordered, i]));
        }
        throw new Error(`mbt journal: ${where}: ${diverged}; its steps: ${landed.join(' | ')}`);
      }
    }
    if (bug) {
      labels.push(...steps.map((s) => s.label));
      break;
    }
    {
      const code = codeView(world);
      const model = modelView(planned.end);
      if (planned.cmd.kind === 'destroy') {
        // The destroy lets go of the intent of a create it deleted, which
        // the model's DsDel does not model: the ledger may name less, never
        // a live resource it drops.
        const codeLedger = code['ledger'] as string[];
        const dropped = (model['ledger'] as string[]).filter((x) => !codeLedger.includes(x));
        expect(codeLedger.every((x) => (model['ledger'] as string[]).includes(x))).toBe(true);
        expect(dropped.filter((x) => Number((code['st'] as Record<string, number>)[x]) !== 0)).toEqual([]);
        code['ledger'] = model['ledger'];
      }
      expect(code, `after ${planned.cmd.kind} #${i}: code ${JSON.stringify(code)} model ${JSON.stringify(model)}\n${world.trace.join('\n')}`).toEqual(model);
    }
    const from = labels.length;
    labels.push(...planned.steps.map((s) => s.label));
    if (loose) for (let k = from + 1; k < labels.length; k++) unorderedAt.add(k);
  }
  countRealized(labels, unorderedAt);
  return { world, actOrder: [...unordered] };
}

function countRealized(labels: readonly string[], unorderedAt: ReadonlySet<number>): void {
  labels.forEach((l, k) => {
    realized.labels.add(l);
    if (k > 0 && !unorderedAt.has(k)) realized.pairs.add(`${labels[k - 1]} > ${l}`);
  });
}
let replays = 0;

const file = loadTraces('journal');

describe('MBT: specs/tla/journal/CdkdJournal.tla traces on the real code', () => {
  it('every label of the traces has a mapping', () => {
    const labels = new Set(file.traces.flatMap((t) => t.steps.map((s) => s.label)));
    expect([...labels].filter((l) => !(l in VOCABULARY.journal))).toEqual([]);
  });

  it.each(file.traces.map((t, k) => [traceTitle(t, k), t] as const))('%s', async (_title, trace) => {
    const { world, actOrder } = await replay(trace);
    // A witness is a regression: it takes its path in the model's order.
    if (trace.kind === 'witness') expect(actOrder).toEqual([]);
    if (actOrder.length > 0) gaps.set(ACT_ORDER, (gaps.get(ACT_ORDER) ?? 0) + actOrder.length);
    expect(world.s3.unexpected).toEqual([]);
    expect(world.violations, world.trace.join('\n')).toEqual([]);
  });

  it("the code takes the model's path for every label and pair the model offers but the named ones", () => {
    const missing = [...file.targets.labels, ...file.targets.pairs]
      .filter((t) => !realized.labels.has(t) && !realized.pairs.has(t))
      .sort();
    // Exactly the targets only a filtered-out behavior reaches (each with its
    // rule), and those whose sampled trace the code acts in another order.
    // (A target the filter names may still be realized by a witness.)
    expect(missing.filter((t) => !(t in file.targets.unrealizable) && !ACT_ORDER_TARGETS.includes(t))).toEqual([]);
    expect(ACT_ORDER_TARGETS.filter((t) => !missing.includes(t))).toEqual([]);
    for (const rule of new Set(Object.values(file.targets.unrealizable).flatMap((v) => v.split(/, | \+ /)))) {
      expect(file.targets.rules[rule], rule).toBeDefined();
    }
    // Sampled behaviors whose rollback or destroy the code acts in another order.
    expect(Object.fromEntries(gaps)).toEqual({ [ACT_ORDER]: 2 });
  });
});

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
 * `todo`; every op runs at once and the `scheduler` releases each write and
 * provider call at its model step (#7759), the op a `Fail` picks failing
 * (`early` before its ledger write when the model wrote none, else after
 * it); a `SettleDelFail` makes the journal DELETE fail. A `Crash` (or the
 * trace's end mid-command) kills the process there. A rollback or destroy
 * is killed right after the harness step of the model's last effect before
 * its crash. A crash before any effect runs nothing. A step the code never
 * reaches, a call the model did not make, or a state that differs from the
 * model's fails the trace.
 */
import { afterAll, describe, it, expect, vi } from 'vite-plus/test';
import { runCommand, World, type Cmd, type JournalEvent } from '../state/_journal-harness.js';
import { writeJournalTraces } from '../state/_journal-trace-data.js';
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
  // A class: the rollback's guard read asks `instanceof` of it.
  CloudControlProvider: class {
    static isSupportedResourceType = vi.fn(() => true);
  },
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
};
const s3 = (label: string, file: string): Anchor => ({ label, match: (s) => s === `s3 ${file}` });
const aws = (label: string, verb: string, r: string): Anchor => ({ label, match: (s) => s.startsWith(`${verb} ${r}=`) });

/** The resource a step acted on, from the state change. */
function anchorOf(step: TraceStep, before: TlaState): Anchor | undefined {
  const after = step.state;
  switch (step.label) {
    case 'DsDel': {
      const gone = asList(before['aws']).filter((p) => !asList(after['aws']).includes(p));
      const r = resName(asList(after['pidRes'])[Number(gone[0]) - 1]);
      return { label: step.label, match: (s) => s.startsWith(`delete ${r}=`) && !s.endsWith(' (gone)') };
    }
    case 'DsSave': {
      // The save that leaves the model's rows (an earlier one may drop fewer).
      const want = Object.fromEntries(RES.map((r) => [r, Number(asMap(after['st'])[r.toLowerCase()] ?? 0)]));
      return {
        label: step.label,
        match: (s, world) => s === 's3 state.json' && world !== undefined && JSON.stringify(codeView(world)['st']) === JSON.stringify(want),
      };
    }
    case 'DsMark':
      // The destroyUnsettled save before the first delete: the rows as loaded (#9194).
      return {
        label: step.label,
        // The rows as loaded: a later per-delete save carries the same marker with fewer rows.
        match: (s, world) =>
          s === 's3 state.json' &&
          world !== undefined &&
          world.state()?.destroyUnsettled !== undefined &&
          JSON.stringify(codeView(world)['st']) === JSON.stringify(Object.fromEntries(RES.map((r) => [r, Number(asMap(after['st'])[r.toLowerCase()] ?? 0)]))),
      };
    case 'DsDeleteLedger':
      return { label: step.label, match: (s, world) => s === 's3 create-tokens.json' && world !== undefined && world.s3.body(world.keys.ledger) === undefined };
    case 'DsDeleteJournal':
      return s3(step.label, 'rollback-journal.json');
    case 'DsDeleteRecord':
      return { label: step.label, match: (s, world) => s === 's3 state.json' && world !== undefined && world.state() === undefined };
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
  /** The labels of the command's steps, in order (with their anchors and resources; a destroy delete's physical id). */
  steps: Array<{ label: string; anchor?: Anchor; res?: string; pid?: string; state: TlaState }>;
  crashed: boolean;
  /** The model's state when the command ends. */
  end: TlaState;
  /** Holds the trace's last step (a witness's violating step). */
  last: boolean;
}

/** The model's `Fail` (either label). */
const isFail = (label: string | undefined): boolean => label === 'Fail' || label === 'Fail:twoInFlight';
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
const ACT_ORDER_TARGETS = ['DsToken > DsToken'];

/** The trace as harness commands. */
export function planJournal(trace: Trace): Planned[] {
  const out: Planned[] = [];
  let cur: Planned | undefined;
  let deploy: Extract<Cmd, { kind: 'deploy' }> | undefined;
  /** The ops the deploy's model run touched (an intent, a create, an update). */
  let started: string[] = [];
  let reservedOnly: string[] = [];
  const close = (end: TlaState, last: boolean): void => {
    if (deploy) {
      // Every op runs at once (the hold orders their writes and calls), but
      // one the model never started waits for the op that fails: it is
      // never dispatched, as in the model (an op in flight drains first).
      const failing = deploy.failOn >= 0 ? RES[deploy.failOn]! : undefined;
      deploy.deps = Object.fromEntries(
        RES.filter((r) => failing !== undefined && r !== failing && !started.includes(r)).map((r) => [r, [failing!]])
      );
    }
    started = [];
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
      deploy = { kind: 'deploy', change: RES.map((r) => todo.includes(r)), failOn: -1, crashAt: 0, deleteFails: false };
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
    let pid: string | undefined;
    if (step.label === 'DsDel' || step.label === 'DsToken') {
      const gone = Number(asList(before['aws']).find((p) => !asList(after['aws']).includes(p)));
      pid = `fs-${gone}`;
      res = resName(asList(after['pidRes'])[gone - 1]);
    }
    cur.steps.push({ label: step.label, state: after, ...(anchor ? { anchor } : {}), ...(res ? { res } : {}), ...(pid ? { pid } : {}) });
    if (deploy) {
      if ((OPS.has(step.label) || step.label === 'LedgerPut') && !started.includes(res!)) started.push(res!);
      if (step.label === 'LedgerPut') reservedOnly.push(res!);
      if (OPS.has(step.label)) reservedOnly = reservedOnly.filter((x) => x !== res);
      if (step.label.startsWith('Fail') && !step.label.startsWith('FailSave') && !step.label.startsWith('FailJournal')) {
        // The ops that fail: those whose intent the model wrote and did not
        // create (in flight: the executor drains them, each failing), else the first left.
        const r = reservedOnly.at(-1) ?? asList(before['todo']).map(resName).sort()[0]!;
        const others = reservedOnly.filter((x) => x !== r);
        if (others.length > 0) deploy.alsoFail = others;
        if (!started.includes(r)) started.push(r);
        deploy.failOn = RES.indexOf(r);
        const creating = asMap(before['mem'])[r.toLowerCase()] === 0;
        const reserved = asList(before['ledger']).map(String).includes(r.toLowerCase());
        deploy.failMode = creating && !reserved ? 'early' : 'plain';
      }
      if (step.label === 'SettleDelFail') deploy.deleteFails = true;
    }
    const lastStep = k === trace.steps.length - 1;
    // (A witness's violating step is not replayed: the fixed code need not refuse it.)
    if (step.label === 'DsKeep' && cur.cmd.kind === 'destroy' && !(trace.kind === 'witness' && lastStep)) {
      // The destroy keeps the record: every delete the model did not make is
      // refused, and with nothing live left, deleteState's next delete is.
      const live = asList(after['aws']).map((p) => resName(asList(after['pidRes'])[Number(p) - 1]));
      cur.cmd.failDeleteOf = [...new Set(live)];
      if (live.length === 0) {
        cur.cmd.failRecordDelete = asList(after['ledger']).length > 0 ? 'ledger' : asList(after['jr']).length > 0 ? 'journal' : 'record';
      }
    }
    if (step.label === 'Crash') {
      cur.crashed = true;
      close(after, lastStep);
    } else if (
      ['FailJournal', 'Settle', 'SettleDelFail', 'DsKeep'].includes(step.label) ||
      (['RbPop', 'DsDeleteJournal', 'DsDeleteRecord'].includes(step.label) && after['pc'] === 'idle')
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

type Held = { kind: 'put' | 'delete' | 'entry' | 'aws'; key?: string; body?: string; verb?: string; res?: string; pid?: string };

/**
 * The deploy's hold (#7759): every op runs at once, and each state.json,
 * journal and ledger write and each provider call waits until the model's
 * step it is, so the code takes the model's interleaving (a save landing
 * after the next op, an intent written ahead of another op's create).
 * Writes and calls the model has no step for are released at once: other
 * objects, a rewrite of the ledger that adds no intent, a provider call's
 * start (but the start of an op the model fails before its intent).
 */
function scheduler(world: World, planned: Planned, steps: Planned['steps'], bug = false) {
  const pending: Array<{ call: Held; release: () => void }> = [];
  let cursor = 0;
  let awaiting = false;
  let proc: { dead: boolean; onDeath: () => void } | undefined;
  let progress = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const out: { stuck?: string } = {};
  const cmd = planned.cmd as Extract<Cmd, { kind: 'deploy' }>;
  const failing = cmd.failOn >= 0 ? RES[cmd.failOn] : undefined;
  const failingAll = [...(failing ? [failing] : []), ...(cmd.alsoFail ?? [])];
  const fileOf = (key?: string): string => String(key).split('/').pop() ?? '';
  const sentOf = (body?: string): string[] => Object.keys((body ? JSON.parse(body) : {}).sent ?? {}).sort();
  const ledgerNow = (): string[] => Object.keys(world.json<{ sent: Record<string, unknown> }>(world.keys.ledger)?.sent ?? {}).sort();
  const stOf = (body?: string): Record<string, number> => {
    const res = (body ? JSON.parse(body) : {}).resources ?? {};
    return Object.fromEntries(RES.map((r) => [r, res[r] ? Number(/^fs-(\d+)$/.exec(String(res[r].physicalId))?.[1] ?? NaN) : 0]));
  };
  const matches = (k: number, c: Held): boolean => {
    const step = steps[k]!;
    const after = step.state;
    switch (step.label) {
      case 'LedgerPut':
        return c.kind === 'put' && fileOf(c.key) === 'create-tokens.json' && sentOf(c.body).includes(step.res!) && !ledgerNow().includes(step.res!);
      case 'Create:new':
      case 'Create:handedBack':
        return c.kind === 'aws' && c.verb === 'create' && c.res === step.res;
      case 'Update':
        return c.kind === 'aws' && c.verb === 'update' && c.res === step.res;
      case 'SaveState':
      case 'FailSave':
      case 'FinalSave': {
        if (c.kind !== 'put' || fileOf(c.key) !== 'state.json') return false;
        const want = Object.fromEntries(RES.map((r) => [r, Number(asMap(after['st'])[r.toLowerCase()] ?? 0)]));
        return JSON.stringify(stOf(c.body)) === JSON.stringify(want);
      }
      case 'FailJournal':
        return c.kind === 'put' && fileOf(c.key) === 'rollback-journal.json';
      case 'Settle':
      case 'SettleDelFail':
        return c.kind === 'delete' && fileOf(c.key) === 'rollback-journal.json';
      case 'DsDel':
      case 'DsToken':
        return c.kind === 'aws' && c.verb === 'delete' && c.pid === step.pid;
      case 'DsSave': {
        if (c.kind !== 'put' || fileOf(c.key) !== 'state.json') return false;
        const want = Object.fromEntries(RES.map((r) => [r, Number(asMap(after['st'])[r.toLowerCase()] ?? 0)]));
        return JSON.stringify(stOf(c.body)) === JSON.stringify(want);
      }
      case 'DsMark':
        return (
          c.kind === 'put' &&
          fileOf(c.key) === 'state.json' &&
          (JSON.parse(c.body ?? '{}') as { destroyUnsettled?: unknown }).destroyUnsettled !== undefined &&
          JSON.stringify(stOf(c.body)) === stNow()
        );
      case 'DsDeleteLedger':
        return c.kind === 'delete' && fileOf(c.key) === 'create-tokens.json';
      case 'DsDeleteJournal':
        return c.kind === 'delete' && fileOf(c.key) === 'rollback-journal.json';
      case 'DsDeleteRecord':
        return c.kind === 'delete' && c.key === world.keys.state;
      default:
        return false;
    }
  };
  const destroying = planned.cmd.kind === 'destroy';
  /** The resource the model's next step with one is about. */
  const nextRes = (): string | undefined => steps.slice(cursor).find((x) => x.res !== undefined || isFail(x.label))?.res ?? (steps.slice(cursor).some((x) => isFail(x.label)) ? failing : undefined);
  const stNow = (): string => JSON.stringify(stOf(world.s3.body(world.keys.state)));
  /** A write or call the model has no step for. */
  const neutral = (c: Held): boolean => {
    // A witness's bug destroy: the fixed code's own writes and calls (none of the path's) go through.
    if (bug && destroying && !steps.some((_, k) => k >= cursor && matches(k, c))) return true;
    // An op starts when the model's next step is its (the code sends one
    // ledger write at a time: an op started early would hold the others').
    if (c.kind === 'entry') return c.res === nextRes() && !(c.res === failing && cmd.failMode === 'early' && !isFail(steps[cursor]?.label));
    // A destroy's delete of a row AWS no longer holds: part of the model's DsSave.
    if (c.kind === 'aws') return destroying && c.verb === 'delete' && !world.aws.has(String(c.pid));
    const file = fileOf(c.key);
    if (destroying) {
      // A delete of an absent object writes nothing, nor of one the model has as empty (a ledger
      // naming nothing, a journal of no segments); a ledger rewrite (a let-go) is no model step.
      if (c.kind === 'delete' && world.s3.body(String(c.key)) === undefined) return true;
      if (c.kind === 'delete' && file === 'create-tokens.json' && ledgerNow().length === 0) return true;
      if (c.kind === 'delete' && file === 'rollback-journal.json' && world.segments().length === 0) return true;
      if (file === 'create-tokens.json' && c.kind === 'put') return true;
    }
    if (file === 'create-tokens.json' && c.kind === 'put') {
      const now = ledgerNow();
      const next = sentOf(c.body);
      // An intent the model already holds (the code's ledger let go of it in a destroy): a rewrite.
      const modelHas = asList(steps[Math.min(cursor, steps.length - 1)]?.state['ledger']).map((x) => resName(x));
      if (!next.every((r) => now.includes(r) || modelHas.includes(r))) return false; // an intent: its LedgerPut step
      // A rewrite; a forget only after the success save (the model's Settle forgets).
      return now.every((r) => next.includes(r)) || steps.slice(0, cursor).some((x) => x.label === 'FinalSave');
    }
    // A save that changes no record (a re-save) is no step of the model's, but for the
    // destroyUnsettled save the model has as DsMark (#9194).
    if (file === 'state.json' && c.kind === 'put') {
      const marks = (JSON.parse(c.body ?? '{}') as { destroyUnsettled?: unknown }).destroyUnsettled !== undefined;
      if (destroying && marks && steps.slice(cursor).some((x) => x.label === 'DsMark')) return false;
      return JSON.stringify(stOf(c.body)) === stNow();
    }
    return !['state.json', 'rollback-journal.json', 'create-tokens.json'].includes(file);
  };
  /** Whether the failing op's start or call was released (it then throws). */
  const failReleasedOf = new Set<string>();
  const failReleased = (): boolean => failingAll.length > 0 && failingAll.every((r) => failReleasedOf.has(r));
  const release = (k: number): void => {
    const [p] = pending.splice(k, 1);
    progress++;
    const c = p!.call;
    if (c.res === failing && (c.kind === 'entry' ? cmd.failMode === 'early' : c.kind === 'aws')) failReleasedOf.add(String(c.res));
    if (c.res !== failing && failingAll.includes(String(c.res)) && c.kind === 'aws') failReleasedOf.add(String(c.res));
    p!.release();
  };
  const tryRun = (): void => {
    if (proc?.dead) return;
    for (;;) {
      // A run the model stops (a crash, or the trace's end) stops here: nothing more lands.
      if (planned.crashed && !awaiting && (cursor >= steps.length || steps[cursor]!.label === 'Crash')) {
        world.trace.push(`${planned.cmd.kind}:KILL at the model's crash`);
        world.events?.push({ k: 'kill', cmd: planned.cmd.kind });
        proc!.dead = true;
        proc!.onDeath();
        return;
      }
      // The model's step first: a write that is it (a save may also look like a re-save).
      if (cursor < steps.length && !awaiting && steps[cursor]!.anchor && steps[cursor]!.label !== 'Crash') {
        const m = pending.findIndex((p) => matches(cursor, p.call));
        if (m >= 0) {
          awaiting = steps[cursor]!.label !== 'SettleDelFail'; // a refused delete lands nothing
          if (!awaiting) cursor++;
          release(m);
          continue;
        }
      }
      const n = pending.findIndex((p) => neutral(p.call) || cursor >= steps.length);
      if (n >= 0) {
        release(n);
        continue;
      }
      if (cursor >= steps.length || awaiting) break;
      const step = steps[cursor]!;
      if (step.label === 'Crash') break; // the kill lands with the step before it
      if (step.label.startsWith('Fail') && !step.label.startsWith('FailSave') && !step.label.startsWith('FailJournal')) {
        // The failing op's held start or call: released, it throws.
        // Each failing op's held start or call: released, it throws.
        const f = pending.findIndex((p) => failingAll.includes(String(p.call.res)) && !failReleasedOf.has(String(p.call.res)) && (p.call.kind === 'entry' || p.call.kind === 'aws'));
        if (f >= 0) {
          release(f);
          continue;
        }
        if (!failReleased()) break;
        cursor++;
        continue;
      }
      if (!step.anchor) {
        cursor++;
        continue;
      }
      const m = pending.findIndex((p) => matches(cursor, p.call));
      if (m >= 0) {
        awaiting = step.label !== 'SettleDelFail'; // a refused delete lands nothing
        if (!awaiting) cursor++;
        release(m);
        continue;
      }
      // At a save step, a save that is not the model's yet (an earlier
      // trailing save) lands first; the queued one carries the rest.
      const stale = ['SaveState', 'FailSave', 'FinalSave', 'DsSave'].includes(step.label)
        ? pending.findIndex((p) => p.call.kind === 'put' && fileOf(p.call.key) === 'state.json')
        : -1;
      if (stale >= 0) {
        // An earlier trailing save, checked: it keeps every record state.json
        // holds now, and names only records the model's run made (its mem);
        // a destroy's drops only rows the model's save drops.
        const body = stOf(pending[stale]!.call.body);
        const now = stOf(world.s3.body(world.keys.state));
        const mem = Object.fromEntries(RES.map((r) => [r, Number(asMap(step.state['mem'])[r.toLowerCase()] ?? 0)]));
        const want = Object.fromEntries(RES.map((r) => [r, Number(asMap(step.state['st'])[r.toLowerCase()] ?? 0)]));
        const bad = destroying
          ? RES.filter((r) => body[r] !== now[r] && !(body[r] === 0 && want[r] === 0))
          : RES.filter((r) => (now[r] !== 0 && body[r] !== now[r]) || (body[r] !== 0 && body[r] !== mem[r]));
        if (bad.length > 0) {
          out.stuck = `a trailing save at ${step.label} that drops or invents records of ${bad.join(', ')} (save ${JSON.stringify(body)}, state.json ${JSON.stringify(now)}, model mem ${JSON.stringify(mem)})`;
          proc!.dead = true;
          proc!.onDeath();
          return;
        }
        release(stale);
        continue;
      }
      break;
    }
    if (timer) clearTimeout(timer);
    const seen = progress;
    if (!proc?.dead && cursor < steps.length) {
      timer = setTimeout(() => {
        if (progress === seen && !proc?.dead && (pending.length > 0 || awaiting)) {
          out.stuck = `at ${steps[cursor]?.label ?? 'the end'} (res ${steps[cursor]?.res}; model ledger ${JSON.stringify(steps[cursor]?.state['ledger'])}; s3 ledger ${ledgerNow().join(',')}; held ledgers ${pending.filter((p) => fileOf(p.call.key) === 'create-tokens.json').map((p) => sentOf(p.call.body).join('+')).join(' ')}); held: ${pending.map((p) => JSON.stringify({ ...p.call, body: p.call.body?.slice(0, 300) })).join(', ')}`;
          proc!.dead = true;
          proc!.onDeath();
        }
      }, 200);
    }
  };
  return Object.assign(out, {
    hold: (call: Held): Promise<void> =>
      new Promise<void>((resolve) => {
        pending.push({ call, release: resolve });
        tryRun();
      }),
    onProc: (p: { dead: boolean; onDeath: () => void }): void => {
      proc = p;
    },
    /** A step landed; whether the model's next step is the crash (or its run ends there). */
    landed: (step: string): boolean => {
      if (awaiting && steps[cursor]?.anchor?.match(step, world)) {
        awaiting = false;
        cursor++;
      }
      progress++;
      queueMicrotask(tryRun);
      return !awaiting && (steps[cursor]?.label === 'Crash' || cursor >= steps.length);
    },
  });
}

/** The AWS call an anchor stands for (`delete A`), if any. */
function awsOf(a: Anchor): string | undefined {
  for (const verb of ['create', 'update', 'delete']) {
    for (const r of RES) {
      const call = `${verb} ${r}=fs-0`;
      if (a.match(call)) return `${verb} ${r}`;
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
  // Trace validation records the code's run too (specs/tla/journal/CdkdJournalTrace.tla).
  world.events = [];
  const plan = planJournal(trace);
  const labels: string[] = [trace.steps[0]!.label];
  /** Indexes into `labels` whose pair with the label before is not in the model's order. */
  const unorderedAt = new Set<number>();
  for (const [i, planned] of plan.entries()) {
    const bug = trace.kind === 'witness' && planned.last;
    const steps = bug ? planned.steps.slice(0, -1) : planned.steps;
    const anchors = steps.flatMap((s) => (s.anchor ? [s.anchor] : []));
    const loose = unordered.has(i);
    // (A deploy runs under its hold, which kills it at the Crash before anything lands.)
    if (planned.crashed && anchors.length === 0 && planned.cmd.kind !== 'deploy') {
      world.trace.push(`${planned.cmd.kind} killed before its first write: not run`);
    } else {
      const landed: string[] = [];
      const seen = matcher(anchors, world, loose);
      // A destroy replayed in any order (ACT_ORDER) runs without its hold.
      const held = planned.cmd.kind === 'deploy' || (planned.cmd.kind === 'destroy' && !loose);
      const sched = held ? scheduler(world, planned, steps, bug) : undefined;
      const outcome = await runCommand(
        world,
        {
          ...planned.cmd,
          ...(sched ? { hold: sched.hold, onProc: sched.onProc } : {}),
          killWhen: (s) => {
            landed.push(s);
            seen.land(s);
            // A deploy or destroy is killed where its hold reaches the model's Crash.
            if (sched) return sched.landed(s) && planned.crashed;
            return planned.crashed && seen.pending().length === 0;
          },
        },
        i
      );
      if (sched?.stuck !== undefined) {
        // A sampled destroy whose code acts in another order (its ledger-only creates in its own).
        if (planned.cmd.kind === 'destroy' && trace.kind === 'coverage') return replay(trace, new Set([...unordered, i]));
        throw new Error(
          `mbt journal: ${planned.cmd.kind} #${i} stuck: ${sched.stuck.slice(0, 160)}; plan ${JSON.stringify({ ...planned.cmd, steps: planned.steps.map((x) => x.label) })}; trace ${world.trace.join(' | ')}`
        );
      }
      const where = `${planned.cmd.kind} #${i} (${planned.steps.map((s) => s.label).join(' ')})`;
      // A destroy's delete of a row AWS no longer holds is part of the model's DsSave.
      const calls = landed
        .filter((s) => !(planned.cmd.kind === 'destroy' && s.endsWith(' (gone)')))
        .map(awsEffect)
        .filter((e): e is string => e !== undefined)
        .sort();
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
        // the model does not: the ledger may name less, never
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

/** Each replay's run, for trace validation (`CDKD_TLA_TRACE_DIR`). */
const recorded: JournalEvent[][] = [];

describe('MBT: specs/tla/journal/CdkdJournal.tla traces on the real code', () => {
  it('every label of the traces has a mapping', () => {
    const labels = new Set(file.traces.flatMap((t) => t.steps.map((s) => s.label)));
    expect([...labels].filter((l) => !(l in VOCABULARY.journal))).toEqual([]);
  });

  afterAll(() => writeJournalTraces('journal-mbt', recorded));

  it.each(file.traces.map((t, k) => [traceTitle(t, k), t] as const))('%s', async (_title, trace) => {
    const { world, actOrder } = await replay(trace);
    // A replayed trace is never vacuous for trace validation.
    expect(world.events!.length, 'events recorded').toBeGreaterThan(0);
    recorded.push(world.events!);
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
    for (const rule of new Set(Object.values(file.targets.unrealizable).flatMap((v) => v.split('; ').flatMap((part) => part.replace(/^[\w-]+\/[\w-]+: /, '').split(/, | \+ /))))) {
      expect(file.targets.rules[rule], rule).toBeDefined();
    }
    // Sampled behaviors whose rollback or destroy the code acts in another order.
    expect(Object.fromEntries(gaps)).toEqual({ [ACT_ORDER]: 1 });
  });
});

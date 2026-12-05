/**
 * Model-based testing: turn TLC's output into the fixed traces the MBT tests
 * replay on the real code (specs/tla/README.md, "Model-based testing").
 *
 *   node --experimental-strip-types scripts/tla-mbt.ts <model> <raw dir>
 *
 * `specs/tla/run.sh mbt <model>` fills `<raw dir>` and calls this; it writes
 * `tests/fixtures/tla-mbt/<model>.json` to stdout's caller. Two inputs:
 *
 * - `<config>.witness.out`: TLC's `-tool` output for a `-prefix` witness
 *   config, whose counterexample (BFS-shortest, one worker) becomes a
 *   regression trace the CURRENT code must pass.
 * - `<config>.graph.dot`: TLC's `-dump dot,actionlabels` state graph of a CI
 *   config. Every transition label, and every consecutive pair of labels, is
 *   a coverage target; for each, the shortest path from an initial state that
 *   ends in it is a candidate, and a greedy set cover keeps the fewest
 *   candidates that cover every target (ties broken by length, then by the
 *   trace's text), so the output depends on the state graph alone.
 *
 * TLC 1.7.4 (the pinned version) has no `-dumpTrace json`, so the TLA+ values
 * in both are parsed here into JSON: a record or a function over model values
 * becomes an object, a sequence (or a function over 1..n) an array, a set a
 * sorted array, a model value a string.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export type TlaValue = number | string | boolean | TlaValue[] | { [key: string]: TlaValue };
export type TlaState = Record<string, TlaValue>;
export interface TraceStep {
  /** The action that led to `state` (`Init` for the first). */
  action: string;
  /** A finer label the model's labeller derives from the step (equal to `action` when it has none). */
  label: string;
  state: TlaState;
}
export interface Trace {
  /** `witness`: a `-prefix` counterexample; `coverage`: a sampled CI behavior. */
  kind: 'witness' | 'coverage';
  config: string;
  /** For a witness: the invariant the pre-fix model violates at its last state. */
  violates?: string;
  /** For coverage: the targets this trace was chosen for. */
  covers?: string[];
  steps: TraceStep[];
}
export interface TraceFile {
  model: string;
  generatedBy: string;
  targets: {
    labels: string[];
    pairs: string[];
    /** Targets only behaviors the harness cannot take reach, with the rule(s). */
    unrealizable: Record<string, string>;
    rules: Record<string, string>;
  };
  traces: Trace[];
}

// ------------------------------------------------------------ TLA+ values
export function parseValue(text: string): TlaValue {
  let i = 0;
  const ws = (): void => {
    while (i < text.length && /\s/.test(text[i]!)) i++;
  };
  const eat = (s: string): boolean => {
    ws();
    if (text.startsWith(s, i)) {
      i += s.length;
      return true;
    }
    return false;
  };
  const expect = (s: string): void => {
    if (!eat(s)) throw new Error(`expected ${JSON.stringify(s)} at ${i}: ${text.slice(i, i + 40)}`);
  };
  const ident = (): string => {
    ws();
    const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(i));
    if (!m) throw new Error(`expected an identifier at ${i}: ${text.slice(i, i + 40)}`);
    i += m[0].length;
    return m[0];
  };
  const list = (close: string): TlaValue[] => {
    const out: TlaValue[] = [];
    if (eat(close)) return out;
    do out.push(value());
    while (eat(','));
    expect(close);
    return out;
  };
  const value = (): TlaValue => {
    ws();
    if (eat('<<')) return list('>>');
    if (eat('{')) return list('}').sort((a, b) => cmp(JSON.stringify(a), JSON.stringify(b)));
    if (eat('[')) {
      const out: Record<string, TlaValue> = {};
      if (eat(']')) return out;
      do {
        const key = ident();
        expect('|->');
        out[key] = value();
      } while (eat(','));
      expect(']');
      return out;
    }
    if (eat('(')) {
      // A function over model values: (a :> 1 @@ b :> 2).
      const out: Record<string, TlaValue> = {};
      do {
        const key = value();
        expect(':>');
        out[String(key)] = value();
      } while (eat('@@'));
      expect(')');
      return out;
    }
    if (eat('"')) {
      let s = '';
      while (text[i] !== '"') {
        if (text[i] === '\\') i++;
        s += text[i++];
      }
      i++;
      return s;
    }
    const num = /^-?\d+/.exec(text.slice(i));
    if (num) {
      i += num[0].length;
      return Number(num[0]);
    }
    const id = ident();
    if (id === 'TRUE') return true;
    if (id === 'FALSE') return false;
    return id;
  };
  const v = value();
  ws();
  if (i !== text.length) throw new Error(`trailing text at ${i}: ${text.slice(i, i + 40)}`);
  return v;
}

/** `/\ x = 1\n/\ y = <<...>>` (a TLC state) as an object. */
export function parseState(text: string): TlaState {
  const out: TlaState = {};
  const parts = text.split(/^\/\\ /m).filter((p) => p.trim() !== '');
  for (const part of parts) {
    const eq = part.indexOf(' = ');
    if (eq < 0) throw new Error(`not a state conjunct: ${part.slice(0, 60)}`);
    out[part.slice(0, eq).trim()] = parseValue(part.slice(eq + 3));
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => cmp(a, b)));
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// ------------------------------------------------------------- labellers
/**
 * A finer label for a step than TLC's action name, where the action name
 * alone hides what the step did: the traits model has one `Step` action for
 * every op and outcome, and the journal's actions take a resource or an op.
 */
type Labeller = (action: string, before: TlaState | undefined, after: TlaState) => string;

const LABELLERS: Record<string, Labeller> = {
  traits: (action, before, after) => {
    if (before === undefined) return `Init:${String(after['arm'])}`;
    if (action !== 'Step') return action;
    const op = (before['ops'] as Array<Record<string, string>>)[Number(before['idx']) - 1]!;
    const head = `Step:${String(before['phase'])}:${op['k']}:${op['r']}`;
    const failsBefore = (before['hardFails'] as unknown[]).length;
    const fails = after['hardFails'] as Array<Record<string, TlaValue>>;
    if (fails.length > failsBefore) {
      const added = fails.find((f) => !(before['hardFails'] as unknown[]).some((g) => JSON.stringify(g) === JSON.stringify(f)));
      return `${head}:fail-${String(added?.['cause'])}`;
    }
    if (Number(after['att']) > Number(before['att'])) return `${head}:retry`;
    if (Number(after['catt']) > Number(before['catt'])) return `${head}:conflict-retry`;
    return `${head}:ok`;
  },
  journal: (action, before, after) => {
    if (before === undefined) return 'Init';
    // RbAct sits under `\E i \in 1..Len(jr) : \E op \in jr[i].ops` in Next,
    // which TLC 1.7.4 reports as the enclosing `Next`: the only such step.
    if (action === 'Next' || action === 'RbAct') {
      // Acted (a delete or revert sent) or skipped (record moved on).
      // Acted: the op is pending its save (`rbPend`), even when AWS already
      // lost the resource; skipped: the op left `rbOps` with nothing sent.
      if (JSON.stringify(after['rbPend']) !== JSON.stringify(before['rbPend'])) return 'RbAct:acted';
      // Skipped: the record holds no copy (already done) or another one (a mismatch).
      const op = listOf(before['rbOps']).find((o) => !listOf(after['rbOps']).some((x) => JSON.stringify(x) === JSON.stringify(o)));
      const r = String(mapOf(op)['r']);
      return mapOf(before['st'])[r] === 0 ? 'RbAct:absent' : 'RbAct:mismatch';
    }
    if (action === 'Create') {
      return after['nextPid'] === before['nextPid'] ? 'Create:handedBack' : 'Create:new';
    }
    if (action === 'Fail') {
      // Two ops with an intent written and nothing created yet: both are in
      // flight in the code, and both fail (the harness's `alsoFail`).
      const open = Object.keys(mapOf(before['mem'])).filter(
        (r) => mapOf(before['mem'])[r] === 0 && listOf(before['todo']).includes(r) && listOf(before['ledger']).includes(r)
      );
      return open.length >= 2 ? 'Fail:twoInFlight' : 'Fail';
    }
    return action;
  },
  segments: (action, before) => (before === undefined ? 'Init' : action),
  // The DAG model's save-chain tail (configs S10 / S10-prefix): outcomes from the state change.
  dag: (action, before, after) => {
    if (before === undefined) return 'Init';
    const set = (v: TlaValue | undefined): string => JSON.stringify(v);
    switch (action) {
      case 'Fail': {
        const n = dagNode(before, after, 'st');
        if (mapOf(before['ph'])[n] === 'called' || mapOf(before['ph'])[n] === 'recorded') return 'Fail:called';
        return mapOf(after['aws'])[n] === true ? 'Fail:made' : 'Fail:none';
      }
      case 'SaveEnd':
        return after['saveFailed'] === true ? 'SaveEnd:fail' : 'SaveEnd:ok';
      case 'TailCheck':
        return after['run'] === 'resave' ? 'TailCheck:resave' : 'TailCheck:final';
      case 'ResaveDone':
        return after['run'] === 'done' ? 'ResaveDone:journal' : 'ResaveDone:final';
      case 'FinalSave': {
        const mem = Object.keys(mapOf(before['mem'])).filter((n) => mapOf(before['mem'])[n] === true).sort();
        return set([...listOf(after['persisted'])].map(String).sort()) === set(mem) ? 'FinalSave:ok' : 'FinalSave:fail';
      }
      case 'FlushRecheck':
        return after['exited'] === true ? 'FlushRecheck:done' : 'FlushRecheck:add';
      default:
        return action;
    }
  },
};

/**
 * Whether the code has a dispatch or a save start to make in this turn: a
 * node ready under the concurrency (MC.tla's `Deps_chain`: b reads a; C = 2),
 * or a queued save with none in flight.
 */
function sameTurnPending(st: TlaState): boolean {
  const node = mapOf(st['st']);
  const deps: Record<string, string[]> = { a: [], b: ['a'], c: [] };
  const running = Object.values(node).filter((v) => v === 'running').length;
  const anyFailed = Object.values(node).some((v) => v === 'failed');
  const ready =
    st['run'] === 'exec' &&
    st['exited'] !== true &&
    st['interrupted'] !== true &&
    !anyFailed &&
    running < 2 &&
    Object.keys(node).some((n) => node[n] === 'pending' && (deps[n] ?? []).every((d) => node[d] === 'completed'));
  const save = st['exited'] !== true && st['queued'] === true && st['saving'] !== true;
  return ready || save;
}

/** The node a dag step acted on: the one whose `field` changed. */
export function dagNode(before: TlaState, after: TlaState, field: string): string {
  const b = mapOf(before[field]);
  const a = mapOf(after[field]);
  return Object.keys(a).find((n) => JSON.stringify(a[n]) !== JSON.stringify(b[n])) ?? '';
}

// --------------------------------------------------------------- filters
/**
 * Model steps the replay cannot take, per model -- most a HARNESS limitation
 * the real code does not have, one the code's own fixed order (each reason
 * says which): a coverage trace is
 * drawn only from behaviors that avoid them, and a target only such behaviors
 * reach is listed as unrealizable with the rule's reason. A small automaton
 * (`auto`, a string) carries what a rule needs from earlier steps.
 */
interface StepFilter {
  reasons: Record<string, string>;
  step: (
    auto: string,
    label: string,
    before: TlaState,
    after: TlaState
  ) => { auto: string } | { reject: string };
}

const listOf = (v: TlaValue | undefined): TlaValue[] => (Array.isArray(v) ? v : []);
const mapOf = (v: TlaValue | undefined): Record<string, TlaValue> =>
  v !== undefined && typeof v === 'object' && !Array.isArray(v) ? v : {};

const FILTERS: Record<string, StepFilter> = {
  journal: {
    reasons: {
      'destroy-tokens-last':
        "CODE ORDER: a destroy that settles a ledger-only create while a resource its record or journal names is still live: the code's destroy deletes those first, then settles ledger-only creates (ledger-only-creates.ts)",
    },
    // `auto`: the ops of the running deploy that wrote an intent and have not created yet.
    step: (auto, label, before, after) => {
      const open = auto === '' ? [] : auto.split(',');
      if (label === 'LedgerPut') {
        const added = String(listOf(after['ledger']).find((r) => !listOf(before['ledger']).includes(r)));
        return { auto: [...open, added].sort().join(',') };
      }
      if (label.startsWith('Create')) {
        const made = Object.keys(mapOf(after['mem'])).find((r) => mapOf(before['mem'])[r] === 0 && mapOf(after['mem'])[r] !== 0);
        return { auto: open.filter((r) => r !== made).join(',') };
      }
      if (label === 'DsToken') {
        const named = new Set(listOf(before['dsNamed']).map(String));
        if (listOf(before['aws']).some((p) => named.has(String(p)))) return { reject: 'destroy-tokens-last' };
      }
      return { auto: label.startsWith('Fail') && !label.startsWith('FailSave') && !label.startsWith('FailJournal') || label === 'Crash' || label === 'DeployStart' ? '' : auto };
    },
  },
};

/** The dag filters, per coverage config: `Window` differs between them. */
const SAME_TURN =
  "CODE ORDER: a dispatch or a save start the code makes in the turn that enabled it (the executor's dispatch loop and the save chain's `then` run with no I/O between), taken after another step (a signal, a create's return): DagExecutor.dispatch and saveStateAfterResource (A1)";
function dagFilter(window: boolean): StepFilter {
  return {
    reasons: window
      ? {
          'same-turn': SAME_TURN,
          'record-at-once':
            "CODE ORDER: a create whose call returned (CallOK) is recorded in newResources (Record) in the same turn: no await between the provider's return and the record (create.ts:348-444)",
        }
      : {
          'same-turn': SAME_TURN,
          'call-completes-at-once':
            'MODEL CONFIG (S10, Window = FALSE): a create whose call returned completes in the same turn only when nothing between its record and completedOperations.push awaits I/O; the code does await there (create.ts:448 establishNoEchoEchoFidelity, :458 buildObservedCaptureSiblings), which the Window = TRUE sample (S10w) replays',
        },
    // `auto`: the node whose create call just returned, until its next step.
    step: (auto, label, before, after) => {
      if (sameTurnPending(before) && !['Dispatch', 'SaveStart', 'Skip'].includes(label)) return { reject: 'same-turn' };
      if (auto !== '') {
        const next = window ? (label === 'Record' ? dagNode(before, after, 'ph') : '') : label === 'Complete' || label.startsWith('Fail') ? dagNode(before, after, 'st') : '';
        if (next !== auto) return { reject: window ? 'record-at-once' : 'call-completes-at-once' };
        return { auto: '' };
      }
      if (label === 'CallOK') return { auto: dagNode(before, after, 'ph') };
      return { auto: '' };
    },
  };
}

/** The filter of a coverage config (`dag/S10w`), else of its model. */
function filterFor(model: string, config: string): StepFilter | undefined {
  if (model === 'dag') return dagFilter(config.endsWith('w'));
  return FILTERS[model];
}

/** The behaviors of `g` that `filter` admits (rules in `relax` admitted too), as a graph. */
function filtered(g: Graph, filter: StepFilter | undefined, label: Labeller, relax: ReadonlySet<string>): Graph {
  if (filter === undefined) return g;
  const states: TlaState[] = [];
  const out: Graph['out'] = [];
  const ids = new Map<string, number>();
  const node = (s: number, auto: string): number => {
    const key = `${s}|${auto}`;
    let n = ids.get(key);
    if (n === undefined) {
      n = states.length;
      ids.set(key, n);
      states.push(g.states[s]!);
      out.push([]);
      queue.push([s, auto, n]);
    }
    return n;
  };
  const queue: Array<[number, string, number]> = [];
  const inits = g.inits.map((s) => node(s, ''));
  for (let q = 0; q < queue.length; q++) {
    const [s, auto, n] = queue[q]!;
    for (const e of g.out[s]!) {
      if (e.to === s) continue;
      const res = filter.step(auto, label(e.action, g.states[s], g.states[e.to]!), g.states[s]!, g.states[e.to]!);
      if ('reject' in res && !relax.has(res.reject)) continue;
      out[n]!.push({ to: node(e.to, 'auto' in res ? res.auto : auto), action: e.action });
    }
  }
  return { states, inits, out };
}

// ------------------------------------------------------------ TLC -tool output
/** The counterexample of one `-tool` run: its violated invariant and its steps. */
export function parseToolTrace(out: string): { violates: string; steps: Array<{ action: string; state: TlaState }> } {
  const violated = /Invariant (\w+) is violated/.exec(out);
  if (!violated) throw new Error('no invariant violation in the TLC output');
  const steps: Array<{ action: string; state: TlaState }> = [];
  const re = /@!@!@STARTMSG 2217:\d+ @!@!@\n(\d+): <([^>]*)>\n([\s\S]*?)\n@!@!@ENDMSG 2217 @!@!@/g;
  for (let m = re.exec(out); m !== null; m = re.exec(out)) {
    const header = m[2]!;
    const action = header === 'Initial predicate' ? 'Init' : /^(\w+)/.exec(header)![1]!;
    steps.push({ action, state: parseState(m[3]!) });
  }
  if (steps.length === 0) throw new Error('a violation with no trace in the TLC output');
  return { violates: violated[1]!, steps };
}

// ------------------------------------------------------------- the state graph
interface Graph {
  states: TlaState[];
  /** Initial state indexes. */
  inits: number[];
  /** Per state, its outgoing edges, sorted by (action, target text). */
  out: Array<Array<{ to: number; action: string }>>;
}

export function parseDot(dot: string): Graph {
  const unescape = (s: string): string => s.replace(/\\n/g, '\n').replace(/\\(.)/g, '$1');
  const byId = new Map<string, number>();
  const texts: string[] = [];
  const initIds: string[] = [];
  const edges: Array<{ from: string; to: string; action: string }> = [];
  for (const line of dot.split('\n')) {
    const node = /^(-?\d+) \[label="((?:[^"\\]|\\.)*)"(,style = filled)?\]/.exec(line);
    if (node) {
      byId.set(node[1]!, texts.length);
      texts.push(unescape(node[2]!));
      if (node[3]) initIds.push(node[1]!);
      continue;
    }
    const edge = /^(-?\d+) -> (-?\d+) \[label="(\w+)"/.exec(line);
    if (edge) edges.push({ from: edge[1]!, to: edge[2]!, action: edge[3]! });
  }
  // Renumber by state text: fingerprints differ from run to run.
  const order = texts.map((t, k) => ({ t, k })).sort((a, b) => cmp(a.t, b.t));
  const renumber = new Map<number, number>(order.map(({ k }, n) => [k, n]));
  const states = order.map(({ t }) => parseState(t));
  const idx = (id: string): number => renumber.get(byId.get(id)!)!;
  const out: Graph['out'] = states.map(() => []);
  for (const e of edges) {
    if (!byId.has(e.from) || !byId.has(e.to)) continue;
    out[idx(e.from)]!.push({ to: idx(e.to), action: e.action });
  }
  for (const list of out) list.sort((a, b) => cmp(a.action, b.action) || a.to - b.to);
  return { states, inits: [...new Set(initIds.map(idx))].sort((a, b) => a - b), out };
}

/** Shortest-path tree from the initial states (deterministic: by state index). */
function bfs(g: Graph): { dist: number[]; parent: Array<{ from: number; action: string } | undefined> } {
  const dist = g.states.map(() => Infinity);
  const parent: Array<{ from: number; action: string } | undefined> = g.states.map(() => undefined);
  const queue: number[] = [];
  for (const s of g.inits) {
    dist[s] = 0;
    queue.push(s);
  }
  for (let q = 0; q < queue.length; q++) {
    const u = queue[q]!;
    for (const { to, action } of g.out[u]!) {
      if (dist[to] !== Infinity) continue;
      dist[to] = dist[u]! + 1;
      parent[to] = { from: u, action };
      queue.push(to);
    }
  }
  return { dist, parent };
}

function pathTo(parent: ReturnType<typeof bfs>['parent'], s: number): Array<{ state: number; action: string }> {
  const out: Array<{ state: number; action: string }> = [];
  let cur: number | undefined = s;
  while (cur !== undefined) {
    const p: { from: number; action: string } | undefined = parent[cur];
    out.unshift({ state: cur, action: p?.action ?? 'Init' });
    cur = p?.from;
  }
  return out;
}

function labelled(model: string, raw: Array<{ action: string; state: TlaState }>): TraceStep[] {
  const label = LABELLERS[model]!;
  return raw.map((s, k) => ({ ...s, label: label(s.action, raw[k - 1]?.state, s.state) }));
}

/** Coverage traces over `g`: every label and every consecutive label pair. */
/** The shortest behavior that ends in each target (label or label pair) of `g`. */
function candidatesOf(model: string, g: Graph): Map<string, Array<{ state: number; action: string }>> {
  const label = LABELLERS[model]!;
  const { dist, parent } = bfs(g);
  const edgeLabel = (u: number, e: { to: number; action: string }): string => label(e.action, g.states[u], g.states[e.to]!);
  // A candidate per target: the shortest path ending with it.
  const best = new Map<string, Array<{ state: number; action: string }>>();
  const offer = (target: string, path: Array<{ state: number; action: string }>): void => {
    const had = best.get(target);
    if (had === undefined || path.length < had.length) best.set(target, path);
  };
  const into: Array<Array<{ from: number; action: string; lab: string }>> = g.states.map(() => []);
  for (let u = 0; u < g.states.length; u++) {
    if (dist[u] === Infinity) continue;
    for (const e of g.out[u]!) {
      if (e.to === u) continue;
      into[e.to]!.push({ from: u, action: e.action, lab: edgeLabel(u, e) });
    }
  }
  for (const s of g.inits) offer(`L:${label('Init', undefined, g.states[s]!)}`, [{ state: s, action: 'Init' }]);
  for (let v = 0; v < g.states.length; v++) {
    for (const a of into[v]!) {
      const pre = pathTo(parent, a.from);
      offer(`L:${a.lab}`, [...pre, { state: v, action: a.action }]);
      // Pairs: the step into `a.from`, then this one.
      for (const b of into[a.from]!) {
        if (dist[b.from] === Infinity) continue;
        offer(`P:${b.lab} > ${a.lab}`, [...pathTo(parent, b.from), { state: a.from, action: b.action }, { state: v, action: a.action }]);
      }
    }
  }
  return best;
}

function coverage(
  model: string,
  config: string,
  full: Graph
): { traces: Trace[]; labels: string[]; pairs: string[]; unrealizable: Record<string, string> } {
  const label = LABELLERS[model]!;
  const filter = filterFor(model, config);
  const offered = candidatesOf(model, full);
  const g = filtered(full, filter, label, new Set());
  const best = candidatesOf(model, g);
  // A target only a filtered-out behavior reaches: named with the rule(s) that admit it.
  const unrealizable: Record<string, string> = {};
  const missing = [...offered.keys()].filter((t) => !best.has(t)).sort();
  if (missing.length > 0 && filter !== undefined) {
    const by = Object.keys(filter.reasons).map((rule) => ({ rule, reach: candidatesOf(model, filtered(full, filter, label, new Set([rule]))) }));
    for (const t of missing) {
      const rules = by.filter((b) => b.reach.has(t)).map((b) => b.rule);
      unrealizable[t.slice(2)] = rules.length > 0 ? rules.join(', ') : Object.keys(filter.reasons).join(' + ');
    }
  }
  const targetsOf = (path: Array<{ state: number; action: string }>): Set<string> => {
    const labs = path.map((p, k) => label(p.action, k === 0 ? undefined : g.states[path[k - 1]!.state], g.states[p.state]!));
    const out = new Set<string>(labs.map((l) => `L:${l}`));
    for (let k = 2; k < labs.length; k++) out.add(`P:${labs[k - 1]} > ${labs[k]}`);
    return out;
  };
  const candidates = [...best.values()].map((path) => ({ path, targets: targetsOf(path), key: JSON.stringify(path) }));
  candidates.sort((a, b) => a.path.length - b.path.length || cmp(a.key, b.key));
  const uncovered = new Set(best.keys());
  const chosen: Trace[] = [];
  while (uncovered.size > 0) {
    let pick = candidates[0]!;
    let gain = -1;
    for (const c of candidates) {
      let n = 0;
      for (const t of c.targets) if (uncovered.has(t)) n++;
      if (n > gain) {
        gain = n;
        pick = c;
      }
    }
    const covers = [...pick.targets].filter((t) => uncovered.has(t)).sort();
    for (const t of covers) uncovered.delete(t);
    chosen.push({
      kind: 'coverage',
      config,
      covers,
      steps: labelled(model, pick.path.map((p) => ({ action: p.action, state: g.states[p.state]! }))),
    });
  }
  const all = [...offered.keys()].sort();
  return {
    traces: chosen,
    labels: all.filter((t) => t.startsWith('L:')).map((t) => t.slice(2)),
    pairs: all.filter((t) => t.startsWith('P:')).map((t) => t.slice(2)),
    unrealizable,
  };
}

/** Stable, diff-friendly JSON: one line per trace step. */
function serialize(file: TraceFile): string {
  const traces = file.traces.map((t) => {
    const { steps, ...head } = t;
    const lines = steps.map((s) => `    ${JSON.stringify(s)}`).join(',\n');
    return `  {${JSON.stringify(head).slice(1, -1)},"steps":[\n${lines}\n  ]}`;
  });
  return (
    `{"model":${JSON.stringify(file.model)},"generatedBy":${JSON.stringify(file.generatedBy)},\n` +
    `"targets":${JSON.stringify(file.targets)},\n"traces":[\n${traces.join(',\n')}\n]}\n`
  );
}

// ------------------------------------------------------------------- main
function main(): void {
  const [model, raw] = process.argv.slice(2);
  if (!model || !raw || !(model in LABELLERS)) {
    throw new Error(`usage: tla-mbt.ts <${Object.keys(LABELLERS).join('|')}> <raw dir>`);
  }
  const files = readdirSync(raw).sort();
  const traces: Trace[] = [];
  for (const f of files.filter((f) => f.endsWith('.witness.out'))) {
    const { violates, steps } = parseToolTrace(readFileSync(join(raw, f), 'utf8'));
    traces.push({ kind: 'witness', config: `${model}/${f.replace(/\.witness\.out$/, '')}`, violates, steps: labelled(model, steps) });
  }
  const dots = files.filter((f) => f.endsWith('.graph.dot'));
  if (dots.length === 0) throw new Error(`no coverage graph in ${raw}`);
  // One sample per coverage config; the targets are their union, and a target
  // is unrealizable only when no config's admitted behaviors reach it.
  const labels = new Set<string>();
  const pairs = new Set<string>();
  const unrealizable: Record<string, string> = {};
  const realizable = new Set<string>();
  const rules: Record<string, string> = {};
  for (const dot of dots) {
    const config = `${model}/${dot.replace(/\.graph\.dot$/, '')}`;
    const cov = coverage(model, config, parseDot(readFileSync(join(raw, dot), 'utf8')));
    traces.push(...cov.traces);
    for (const l of cov.labels) labels.add(l);
    for (const p of cov.pairs) pairs.add(p);
    for (const t of [...cov.labels, ...cov.pairs]) if (!(t in cov.unrealizable)) realizable.add(t);
    for (const [t, why] of Object.entries(cov.unrealizable)) unrealizable[t] = unrealizable[t] ? `${unrealizable[t]}; ${config}: ${why}` : `${config}: ${why}`;
    Object.assign(rules, filterFor(model, config)?.reasons ?? {});
  }
  for (const t of realizable) delete unrealizable[t];
  const file: TraceFile = {
    model,
    generatedBy: `specs/tla/run.sh mbt ${model}`,
    targets: { labels: [...labels].sort(), pairs: [...pairs].sort(), unrealizable, rules },
    traces,
  };
  process.stdout.write(serialize(file));
}

if (process.argv[1]?.endsWith('tla-mbt.ts')) main();

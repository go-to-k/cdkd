/**
 * go-to-k/cdkd#9562 differential oracle: the real `cdkd rollback` command prints its plan and
 * then replays the journal (the nested-stack provider reverting each child from its own journal).
 * Over generated journals: (1) every Delete the run sends is named in the plan, (2) every
 * refusal the run makes (a newer reader, a stale or unroutable op, a kept new copy in use, ...) is
 * shown as REFUSED or May be REFUSED in the same stack's block of the same segment, and (3) printing the plan first leaves the run's deletes, refusals, updates
 * and creates as they are. Each op a top-level run holds for a newer reader is named HELD or May be
 * HELD; a held run does no more than the same run finding no reader, and no less on the ops it
 * leaves unheld; with no reader, the plan and the run are the ones before holds (`_pre-hold/`).
 * `_pre-hold/` copies only the command's replay and plan entry files and imports every shared module
 * from `src/`, the ones holds changed included, so no-reader-differs-from-main cannot see a
 * regression inside those modules.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { splitImportedOps } from '../../../src/types/rollback-journal.js';

const hooks = vi.hoisted(() => ({
  printPlan: true,
  plan: [] as string[],
  provider: undefined as unknown,
  nested: undefined as unknown,
  setup: undefined as unknown,
  /** Set while the plan prints: its own newer-reader checks are not the run's refusals. */
  inPlan: false,
  refusals: [] as Array<{ stack: string; runId: string | undefined; code: string; detail: string }>,
  runOf: undefined as undefined | (() => { runId: string | undefined } | undefined),
  stackOf: undefined as undefined | (() => { parentStackName: string } | undefined),
  /** Every S3 and AWS call the plan made, as `<method>(<first two arguments>)`. */
  planCalls: [] as string[],
  asMain: false,
  /** Print #9598's fail-closed plan (`_fail-closed-plan/`) instead: what the narrowing may not widen. */
  asFailClosed: false,
  /** Plan and run as before segment holds (`_pre-hold/`): a segment a newer record reads is refused. */
  asPreHold: false,
  /** The run finds no newer reader: what it does where the check did not stop it. */
  noHolds: false,
  /** Top-level segments whose run found a newer reader, held or not. */
  readerHits: 0,
  /** The completed ops of the segment the run held, as JSON. */
  heldAt: undefined as string | undefined,
  /** Under `noHolds`, the run stops after this segment as a held run does, holding nothing. */
  stopAt: undefined as string | undefined,
  /** Every id a top-level run's `heldOrder` left unstepped. */
  ranHeld: new Set<string>(),
  heldStart: undefined as Record<string, { properties?: unknown; dependencies?: string[] }> | undefined,
}));

const logger = vi.hoisted(() => {
  const l: Record<string, unknown> = {};
  Object.assign(l, {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    setLevel: () => undefined,
    child: () => l,
  });
  return l;
});
vi.mock('../../../src/utils/logger.js', () => ({ getLogger: () => logger }));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: async () => ({}),
  registerAllProviders: () => undefined,
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => {
    const pick = (resourceType: string) =>
      resourceType === 'AWS::CloudFormation::Stack' ? hooks.nested : hooks.provider;
    return {
      getProviderFor: (input: { resourceType: string }) => ({
        provider: pick(input.resourceType),
        provisionedBy: 'sdk',
      }),
      getProvider: (resourceType: string) => pick(resourceType),
      getCloudControlProvider: () => hooks.provider,
      setCustomResourceResponseBucket: () => undefined,
    };
  }),
}));
vi.mock('../../../src/cli/commands/deployment-events-run.js', () => ({
  startRunRecorder: () => ({ record: () => undefined, finalize: async () => undefined }),
}));
vi.mock('../../../src/utils/aws-clients.js', () => {
  const clients = (): Record<string, unknown> => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    credentialConfig: {},
    withRegion: () => clients(),
    destroy: () => undefined,
  });
  return {
    AwsClients: vi.fn(() => clients()),
    setAwsClients: () => undefined,
    runWithStackAwsClients: (_c: unknown, fn: () => unknown) => fn(),
    getAwsClients: () => clients(),
  };
});
vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: (fn: () => Promise<unknown>) => fn() };
});
vi.mock('../../../src/cli/commands/state.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/cli/commands/state.js')>(
    '../../../src/cli/commands/state.js'
  );
  return { ...actual, setupStateBackend: async () => hooks.setup };
});
// Each refusal the run makes, with the stack it refuses and the run of the segment it replays.
vi.mock('../../../src/deployment/rollback-executor/newer-readers-preflight.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/deployment/rollback-executor/newer-readers-preflight.js')>();
  return {
    ...actual,
    newerReaderRefusal: (...args: Parameters<typeof actual.newerReaderRefusal>) => {
      const [hit, stack] = args;
      if (!hooks.inPlan) {
        hooks.refusals.push({
          stack,
          runId: hooks.runOf?.()?.runId,
          code: 'ROLLBACK_SEGMENT_READ_BY_NEWER',
          detail: `${hit.reader}->${hit.target}`,
        });
      }
      return actual.newerReaderRefusal(...args);
    },
  };
});
// Each segment the run holds ops of, recorded as a refusal: `held=<ids>;by=<reader>-><target>,...`.
vi.mock('../../../src/cli/commands/rollback/segment-finish.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/cli/commands/rollback/segment-finish.js')>();
  return {
    ...actual,
    startSegment: (...args: Parameters<typeof actual.startSegment>) => {
      const start = actual.startSegment(...args);
      const at = JSON.stringify([hooks.runOf?.()?.runId, args[0].operations]);
      if (hooks.noHolds && start.kind === 'run' && args[2] === 'S' && at === hooks.stopAt) {
        // An id no op has: the run skips nothing, and stops after this segment without popping it.
        return { ...start, holds: { hits: [], held: new Set(['\u0000none']) } };
      }
      if (!hooks.inPlan && start.kind === 'run' && start.holds.hits.length > 0) {
        hooks.readerHits++;
        if (start.holds.held.size > 0) {
          hooks.heldAt ??= at;
          hooks.refusals.push({
            stack: args[2],
            runId: hooks.runOf?.()?.runId,
            code: 'HELD',
            detail: `held=${[...start.holds.held].sort().join(',')};by=${start.holds.hits.map((h) => `${h.reader}->${h.target}`).join(',')}`,
          });
        }
      }
      return start;
    },
  };
});
/** The top-level stack's run: its context names `S`, a nested child's names the child. */
const topLevel = (): boolean => (hooks.stackOf?.()?.parentStackName ?? 'S') === 'S';
vi.mock('../../../src/deployment/rollback-executor/segment-holds.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/rollback-executor/segment-holds.js')>();
  return {
    ...actual,
    // Only the top level's: a nested child's refusal stays on in the free run, as in the held one.
    segmentHolds: (...args: Parameters<typeof actual.segmentHolds>) =>
      hooks.noHolds && !hooks.inPlan && topLevel()
        ? { hits: [], held: new Set<string>() }
        : actual.segmentHolds(...args),
    heldOrder: (...args: Parameters<typeof actual.heldOrder>) => {
      const order = actual.heldOrder(...args);
      return {
        ...order,
        held: () => {
          const held = order.held();
          if (!hooks.inPlan && topLevel()) {
            // Before any step: the records as the held segment's completed ops start from.
            if ((held?.size ?? 0) > 0) hooks.heldStart ??= structuredClone(args[2]?.[1]);
            for (const id of held ?? []) if (id !== '\u0000none') hooks.ranHeld.add(id);
          }
          return held;
        },
      };
    },
  };
});
vi.mock('../../../src/cli/commands/rollback/replay.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/cli/commands/rollback/replay.js')>();
  const pre = await import('./_pre-hold/replay.js');
  return {
    ...actual,
    runRollbackReplay: (...args: Parameters<typeof actual.runRollbackReplay>) =>
      (hooks.asPreHold ? pre.runRollbackReplay : actual.runRollbackReplay)(...(args as [never])),
  };
});
// Every other refusal: the fake AWS never fails, so each op the replay counts as failed is cdkd
// refusing it (classify's refuse-* ops, a new copy still in use, a final snapshot it cannot take),
// and that failure keeps its segment. A nested provider's own wrapper of a child's failure is not
// counted: the child's refusal is, in the child's block.
vi.mock('../../../src/deployment/rollback-executor/failed-line.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/rollback-executor/failed-line.js')>();
  const note = (logicalId: string, error: unknown) => {
    const run = hooks.runOf?.();
    const message = error instanceof Error ? error.message : String(error);
    if (hooks.inPlan || run === undefined || message.startsWith('Cannot revert nested stack ')) return;
    const code = (error as { code?: unknown }).code;
    hooks.refusals.push({
      stack: hooks.stackOf?.()?.parentStackName ?? 'S',
      runId: run.runId,
      code: typeof code === 'string' ? code : 'UNCODED',
      detail: logicalId,
    });
  };
  return {
    ...actual,
    rollbackFailedLine: (...args: Parameters<typeof actual.rollbackFailedLine>) => {
      note(args[1].logicalId, args[2]);
      return actual.rollbackFailedLine(...args);
    },
    maskedFailureText: (...args: Parameters<typeof actual.maskedFailureText>) => {
      const failed = /Rollback failed for (\S+) /.exec(args[0]);
      if (failed) note(failed[1]!, args[1]);
      return actual.maskedFailureText(...args);
    },
  };
});
vi.mock('../../../src/cli/commands/rollback/preview.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/cli/commands/rollback/preview.js')>();
  const main = await import('./_main-plan/preview.js');
  const failClosed = await import('./_fail-closed-plan/preview.js');
  const preHold = await import('./_pre-hold/preview.js');
  return {
    ...actual,
    printRollbackPlanSegments: async (ctx: Parameters<typeof actual.printRollbackPlanSegments>[0]) => {
      if (!hooks.printPlan) return;
      const planLogger = Object.create(ctx.logger as object) as typeof ctx.logger;
      (planLogger as { info: (m: unknown) => void }).info = (m: unknown) =>
        hooks.plan.push(...String(m).split('\n'));
      hooks.inPlan = true;
      const mocks = [
        ...Object.entries((hooks.setup as { stateBackend: object }).stateBackend).map(([k, f]) => [`S3.${k}`, f] as const),
        ...Object.entries(hooks.provider as object).map(([k, f]) => [`AWS.${k}`, f] as const),
      ].filter(([, f]) => vi.isMockFunction(f)) as Array<readonly [string, { mock: { calls: unknown[][] } }]>;
      const before = mocks.map(([, f]) => f.mock.calls.length);
      try {
        await (hooks.asMain
          ? main.printRollbackPlanSegments
          : hooks.asPreHold
            ? preHold.printRollbackPlanSegments
            : hooks.asFailClosed
            ? failClosed.printRollbackPlanSegments
            : actual.printRollbackPlanSegments)({
          ...ctx,
          logger: planLogger,
        } as never);
      } finally {
        hooks.inPlan = false;
        hooks.planCalls = mocks.flatMap(([name, f], i) =>
          f.mock.calls
            .slice(before[i])
            .map((c) => `${name}(${c.slice(0, 2).map((a) => (typeof a === 'object' ? String((a as { physicalId?: unknown } | null)?.physicalId ?? '') : String(a))).join(',')})`)
        );
      }
    },
  };
});

import fc from 'fast-check';
import { replaySteps } from '../../../src/deployment/rollback-executor/plan.js';
import { SLOT_ROW_TYPES } from '../../../src/deployment/rollback-executor/shared-name-neighbours.js';
import { build, topSpec, type Built } from './_repoint-oracle-scenarios.js';
import { nestedChildFailedOps } from '../../../src/deployment/nested-child-failed-ops.js';
import { rollbackCommand } from '../../../src/cli/commands/rollback.js';
import { NestedStackProvider } from '../../../src/provisioning/providers/nested-stack-provider.js';
import { getNestedRevertRun } from '../../../src/deployment/nested-child-journal.js';
import { getCurrentNestedStackContext } from '../../../src/provisioning/nested-stack-context.js';
import {
  makeBucket,
  makeProvider,
  deleteKinds,
  planDeleteCount,
  planNamesDeleteOfKind,
  planNamesDelete,
  planLeavesStackToRun,
  planBlocks,
  planNamesRefusal,
  planNamesRefusalReader,
  planNamesHold,
  holdOf,
  type Outcome,
} from './_repoint-oracle-world.js';

type Scenario = Built;

async function runCommand(s: Scenario, printPlan: boolean): Promise<Outcome> {
  const deleted: string[] = [];
  const errors: string[] = [];
  hooks.printPlan = printPlan;
  hooks.plan = [];
  hooks.planCalls = [];
  hooks.provider = makeProvider(s.world, deleted, errors);
  hooks.refusals = [];
  hooks.readerHits = 0;
  hooks.heldAt = undefined;
  hooks.ranHeld = new Set();
  hooks.heldStart = undefined;
  hooks.runOf = getNestedRevertRun;
  hooks.stackOf = getCurrentNestedStackContext;
  const nested = new NestedStackProvider();
  const nestedUpdate = nested.update.bind(nested);
  const nestedCalls: string[] = [];
  nested.update = (...args: Parameters<typeof nested.update>) => {
    nestedCalls.push(`UPDATE ${args[0]} ${args[1]}`);
    return nestedUpdate(...args);
  };
  hooks.nested = nested;
  const { backend, journals, states } = makeBucket(s.states, s.journals);
  hooks.setup = {
    stateBackend: backend,
    lockManager: {
      acquireLockWithRetry: async () => true,
      releaseLock: async () => undefined,
      getLockInfo: async () => null,
    },
    awsClients: {},
    region: 'us-east-1',
    bucket: 'b',
    prefix: 'cdkd',
    exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
    dispose: () => undefined,
  };
  logger['error'] = (m: unknown) => errors.push(String(m));
  logger['warn'] = (m: unknown) => errors.push(`WARN ${String(m)}`);
  logger['info'] = (m: unknown) => errors.push(`INFO ${String(m)}`);
  try {
    await rollbackCommand('S', {
      yes: true,
      stateBucket: 'b',
      region: 'us-east-1',
      statePrefix: 'cdkd',
      ...(s.revertFailed && { revertFailed: true }),
    } as unknown as Parameters<typeof rollbackCommand>[1]);
  } catch (error) {
    errors.push(String((error as Error).message));
  }
  const p = hooks.provider as ReturnType<typeof makeProvider>;
  const calls = [
    ...p.update.mock.calls.map((c) => `UPDATE ${c[0]} ${c[1]}`),
    ...p.create.mock.calls.map((c) => `CREATE ${c[0]}`),
    ...nestedCalls,
  ];
  errors.push(...calls);
  const saved = states['S']?.supersededResources ?? [];
  const refused = [...new Set(hooks.refusals.map((r) => `${r.stack}|${r.runId}|${r.code}|${r.detail}`))];
  return {
    deleted,
    refused,
    calls,
    plan: [...hooks.plan],
    errors,
    planCalls: [...hooks.planCalls],
    journals: structuredClone(journals),
    readerHits: hooks.readerHits,
    heldAt: hooks.heldAt,
    ranHeld: [...hooks.ranHeld].sort(),
    ...(hooks.heldStart !== undefined && { heldStart: hooks.heldStart }),
    resourcesAfter: states['S']?.resources,
    listedAfter: saved.map((e) => `${e.logicalId}:${e.state.physicalId}`),
    listedReads: Object.fromEntries(saved.map((e) => [
      `${e.logicalId}:${e.state.physicalId}`, e.state.dependencies ?? [],
    ])),
  };
}

/** The calls main's own plan (`_main-plan/`, vendored from origin/main) makes in this world. */
async function mainPlan(s: Scenario): Promise<{ calls: string[]; lines: string[] }> {
  hooks.asMain = true;
  try {
    const out = await runCommand(s, true);
    return { calls: out.planCalls ?? [], lines: out.plan };
  } finally {
    hooks.asMain = false;
  }
}

/** #9598's plan, which showed every row after a move as decided at run time (#9639). */
async function failClosedPlan(s: Scenario): Promise<string[]> {
  hooks.asFailClosed = true;
  try {
    return (await runCommand(s, true)).plan;
  } finally {
    hooks.asFailClosed = false;
  }
}

/**
 * By stack, run and segment header, each row the plan shows as decided at run time, each row it
 * shows as known, and each sure refusal (a segment's or a row's).
 */
function precisionOf(lines: string[]): {
  undecided: Map<string, number>;
  exact: Set<string>;
  sure: Set<string>;
  /** The segment count at the first top-level sure newer-reader line: where #9598's plan stops. */
  stop: number;
} {
  const blocks = planBlocks(lines);
  const undecided = new Map<string, number>();
  const exact = new Set<string>();
  const sure = new Set<string>();
  let segment = 0;
  let stop = Infinity;
  for (const [i, l] of lines.entries()) {
    if (SEGMENT.test(l)) segment++;
    const at = `${blocks[i]!.stack}|${blocks[i]!.runId}|${segment}`;
    if (topSureNewer(l, blocks[i]!.stack)) {
      // A top-level stack's sure refusal of a segment is its sure hold now: one key for both.
      sure.add(`${at}|segment held`);
      stop = Math.min(stop, segment);
      continue;
    }
    // A worst case may carry its action too: `(decided at run time; if not kept) delete   X (`.
    const row = /^ *- \(decided at run time[^)]*\) (?:[a-z][a-z-]* +)?(\S+) \(/.exec(l);
    if (row) undecided.set(`${at}|${row[1]}`, (undecided.get(`${at}|${row[1]}`) ?? 0) + 1);
    else if (!/\(decided at run time/.test(l)) {
      const shown = ROW.exec(l);
      if (shown && !/\(decided at run time/.test(lines[i - 1] ?? '')) exact.add(`${at}|${shown[2]}`);
    }
    if (/^ *REFUSED: /.test(l)) sure.add(`${at}|${l.trim()}`);
    const refusedRow = /^ *- \(REFUSED\) (\S+) /.exec(l);
    if (refusedRow) sure.add(`${at}|row ${refusedRow[1]}`);
  }
  return { undecided, exact, sure, stop };
}

/** A top-level block's sure newer-reader line: the REFUSED segment of a plan before holds, or HELD. */
function topSureNewer(line: string, stack: string): boolean {
  return (
    !stack.includes('~') &&
    (/^ *REFUSED: Not rolling back this journal segment: /.test(line) || holdOf(line)?.sure === true)
  );
}

/** The plan up to its first top-level sure newer-reader line: a plan before holds stops there. */
function toTopStop(lines: readonly string[]): readonly string[] {
  const blocks = planBlocks([...lines]);
  const i = lines.findIndex((l, j) => topSureNewer(l, blocks[j]!.stack));
  return i < 0 ? lines : lines.slice(0, i);
}

const ROW = /^( *)- (?:\([^)]*\) +)?(?:[a-z][a-z-]* +)?(\S+) \(/;
// The generator names every nested stack plainly, so no preview reads `a nested stack whose name`.
const CHILD = /^( *)\(?nested stack (\S+?)(?::| replays)(?! its revert is decided at run time)/;
const SEGMENT = /^ *Segment (\d+)\//;

/** A plan's segments, rows and child previews, in order, each with its depth. */
function rowsOf(lines: readonly string[]): string[] {
  return lines.flatMap((l) => {
    const segment = SEGMENT.exec(l);
    if (segment) return [`segment ${segment[1]}`];
    const row = ROW.exec(l);
    if (row) return [`row ${row[1]!.length} ${row[2]}`];
    const child = CHILD.exec(l);
    return child ? [`child ${child[1]!.length} ${child[2]}`] : [];
  });
}

/**
 * The plan keeps main's walk: every row and child preview main's plan shows, in its order and
 * under its parent row, and no child preview main's plan does not show.
 */
function walkDiffers(plan: readonly string[], main: readonly string[]): string | undefined {
  const mine = blocksOf(rowsOf(plan));
  const theirs = blocksOf(rowsOf(main));
  const children = (b: Block[]) =>
    b.map((x) => x.head).filter((h) => h.startsWith('child ')).join(' | ');
  if (children(mine) !== children(theirs)) return `children ${children(theirs)} -> ${children(mine)}`;
  // Each of main's blocks meets the plan's under the same header, in order. Within one, rows may
  // come in another order: past a refusal main makes, the overlay's view orders them anew.
  let at = 0;
  for (const block of theirs) {
    while (at < mine.length && mine[at]!.head !== block.head) at++;
    if (at === mine.length) return `missing ${block.head}`;
    const left = [...mine[at]!.rows];
    for (const row of block.rows) {
      const i = left.indexOf(row);
      if (i < 0) return `missing ${row} under ${block.head}`;
      left.splice(i, 1);
    }
    at++;
  }
  return undefined;
}

interface Block {
  head: string;
  rows: string[];
}

/** Rows grouped under the segment or child preview header they follow. */
function blocksOf(tokens: readonly string[]): Block[] {
  const out: Block[] = [{ head: 'start', rows: [] }];
  for (const t of tokens) {
    if (t.startsWith('row ')) out.at(-1)!.rows.push(t);
    else out.push({ head: t, rows: [] });
  }
  return out;
}

/** Where the plan's calls and main's differ, by key and count: `+` the plan's own, `-` main's. */
function callDiff(plan: readonly string[], main: readonly string[]): string[] {
  const count = new Map<string, number>();
  for (const k of plan) count.set(k, (count.get(k) ?? 0) + 1);
  for (const k of main) count.set(k, (count.get(k) ?? 0) - 1);
  return [...count].filter(([, n]) => n !== 0).map(([k, n]) => `${n > 0 ? '+' : '-'}${k}`);
}

/**
 * `ORACLE_STRICT_READER=1`: the plan's refusal line must also name the reader the run refused on.
 * Off by default: a worst case may name another reader of the same segment (seeds 2, 3, 5).
 */
const STRICT_READER = process.env['ORACLE_STRICT_READER'] === '1';

/** Survey-mode counts: how many scenarios reached each outcome. */
const stats = { runs: 0, deleting: 0, refusing: 0, nestedDeletes: 0, kept: 0, precise: 0, childReads: 0, awsAsks: 0, awsDifferent: 0, revisits: 0, walkRows: 0, walkChildren: 0, narrowed: 0, madeSure: 0, holding: 0, holdOlder: 0, holdBeyond: 0, holdFailed: 0, holdRan: 0, holdTwin: 0, noReader: 0 };

/**
 * A newer segment's step may move what this reader's record depends on: a replaced or custom
 * resource's revert, or a failed replacement's re-create, whose id AWS answers. Read from the
 * scenario, not from the plan's own doubt, so an over-wide doubt there is still a finding.
 */
function moveDoubt(s: Scenario, at: { stack: string; runId: string | undefined }, id: string): boolean {
  const segments = s.journals[at.stack]?.segments ?? [];
  const from = segments.findIndex((g) => g.runId === at.runId);
  if (from < 0) return false;
  const newer = segments.slice(from + 1);
  const moving = new Set([
    ...newer
      .flatMap((g) => g.operations)
      .filter(
        (op) =>
          op.previousState !== undefined &&
          (op.resourceType.startsWith('Custom::') || op.previousState.physicalId !== op.physicalId)
      )
      .map((op) => op.logicalId),
    ...newer
      .flatMap((g) => g.failedOperations ?? [])
      .filter(
        (op) =>
          op.changeType === 'UPDATE' &&
          (op.replacementAttempt !== undefined ||
            ((op.oldDeletedBeforeCreate === true || op.replacementOrphaned === 'delete-first') &&
              !(op.recreatedPhysicalId === op.physicalId &&
                s.states[at.stack]?.resources[op.logicalId]?.physicalId === op.physicalId)))
      )
      .map((op) => op.logicalId),
  ]);
  const deps = s.states[at.stack]?.resources[id]?.dependencies ?? [];
  const own = s.states[at.stack]?.resources[id]?.resourceType.startsWith('Custom::') === true;
  return (own && moving.has(id)) || deps.some((on) => moving.has(on));
}

/** A block and the stacks above it: a refusal line printed after a grandchild's rows reads as its. */
const stacksUp = (stack: string): string[] =>
  stack.split('~').map((_, i, all) => all.slice(0, all.length - i).join('~'));

/**
 * A newer segment's run replays a failed op of this id (a child its own, the top level under
 * `--revert-failed`): the run refuses only if stripping it from the journal fails, which the plan
 * cannot know, so it may name the refusal.
 */
function stripDoubt(s: Scenario, at: { stack: string; runId: string | undefined }, id: string): boolean {
  const segments = s.journals[at.stack]?.segments ?? [];
  const from = segments.findIndex((g) => g.runId === at.runId);
  if (from < 0) return false;
  const replayed = at.stack.includes('~')
    ? nestedChildFailedOps(segments, s.states[at.stack]?.resources ?? {}).replay
    : undefined;
  const newer = segments.slice(from + 1);
  // Stripped or not, a failed op changes the run's newer ids only on an id a newer segment
  // completed or this one supersedes.
  const counted =
    newer.some((g) => g.operations.some((op) => op.logicalId === id)) ||
    (segments[from]!.supersededLogicalIds ?? []).includes(id);
  return (
    counted &&
    newer.some((g) =>
      (replayed ? (replayed.get(g) ?? []) : s.revertFailed ? (g.failedOperations ?? []) : []).some(
        (op) => op.logicalId === id
      )
    )
  );
}

/**
 * The run drops each parent run's settled pending child segments, carrying their proofs down, only
 * if that run's pass warned of nothing, which the plan cannot know: it may name what a drop of an
 * older one leaves while a newer segment that wrote the same id stays.
 */
function dropDoubt(s: Scenario, at: { stack: string; runId: string | undefined }, id: string): boolean {
  if (!at.stack.includes('~')) return false;
  const segments = s.journals[at.stack]?.segments ?? [];
  const from = segments.findIndex((g) => g.runId === at.runId);
  const newer = from < 0 ? [] : segments.slice(from + 1);
  const wrote = (g: (typeof newer)[number]) => g.operations.some((op) => op.logicalId === id);
  // A displaced op always warns, so that run's segments never drop.
  const warns = (runId: string | undefined) =>
    newer.some((g) => g.runId === runId && splitImportedOps(g.operations, g).displaced.length > 0);
  // A dropped segment's ids carry onto an older one as superseded, outside any saved proof.
  return newer.some(
    (g) => g.reason === 'nested-pending-parent' && g.runId !== at.runId && !warns(g.runId) && wrote(g)
  );
}

const key = (o: Outcome) =>
  JSON.stringify({
    deleted: [...o.deleted].sort(),
    refused: [...o.refused].sort(),
    calls: [...o.calls].sort(),
  });

/** The plan and run before segment holds (`_pre-hold/`). */
async function preHoldRun(s: Scenario): Promise<Outcome> {
  hooks.asPreHold = true;
  try {
    return await runCommand(s, true);
  } finally {
    hooks.asPreHold = false;
  }
}

/** A top-level newer-reader line, either form, as one token: the only lines holds reword. */
function mayHoldMapped(lines: readonly string[]): string[] {
  const blocks = planBlocks([...lines]);
  return lines.map((l, i) =>
    topSureNewer(l, blocks[i]!.stack)
      ? 'SURE-HOLD'
      : !blocks[i]!.stack.includes('~') &&
    (/^ *May be REFUSED at run time: (Not rolling back this journal segment|a resource this rollback may move|what an earlier row decided at run time leaves)/.test(l) ||
      holdOf(l)?.sure === false)
      ? 'MAY-HOLD'
      : l
  );
}

/**
 * A held run acts on nothing the same run would, finding no newer reader and stopping after the
 * held segment: it replays no older segment, and keeps the held segment and every older one.
 */
async function heldRunWider(s: Scenario, held: Outcome): Promise<string[]> {
  const found: string[] = [];
  const before = s.journals['S']!.segments;
  const after = held.journals?.['S']?.segments ?? [];
  const at = after.length - 1;
  const heldRun = held.refused.find((r) => r.split('|')[2] === 'HELD')!.split('|')[1];
  if (at < 0 || after[at]!.runId !== heldRun) found.push(`held-segment-popped ${heldRun}`);
  const ops = (g: (typeof before)[number] | undefined) => JSON.stringify([g?.operations, g?.failedOperations ?? []]);
  for (let i = 0; i < at; i++) if (ops(after[i]) !== ops(before[i])) found.push(`held-run-replays-older ${before[i]!.runId}`);
  if (at < 0) return found;
  hooks.noHolds = true;
  hooks.stopAt = held.heldAt;
  let free: Outcome;
  try {
    free = await runCommand(s, false);
  } finally {
    hooks.noHolds = false;
    hooks.stopAt = undefined;
  }
  // Not vacuous: the free run met the held segment and stopped there.
  if (free.journals?.['S']?.segments.length !== at + 1) found.push(`held-run-free-run-missed ${heldRun}`);
  const left = (mine: string[], theirs: string[]) => {
    const n = new Map<string, number>();
    for (const k of theirs) n.set(k, (n.get(k) ?? 0) + 1);
    return mine.filter((k) => (n.set(k, (n.get(k) ?? 0) - 1).get(k) ?? 0) < 0);
  };
  for (const d of left(held.deleted, free.deleted)) found.push(`held-run-wider delete ${d}`);
  for (const c of left(held.calls, free.calls)) found.push(`held-run-wider ${c}`);
  // A held op is sent nothing the run before holds, which refuses its segment, does not send.
  hooks.asPreHold = true;
  let pre: Outcome;
  try {
    pre = await runCommand(s, false);
  } finally {
    hooks.asPreHold = false;
  }
  const heldIds = new Set(/held=([^;]*)/.exec(held.refused.find((r) => r.includes('|HELD|'))!)![1]!.split(','));
  const on = (o: Outcome) => [
    ...o.deleted.filter((d) => heldIds.has(d.slice(0, d.indexOf(':')))).map((d) => `DELETE ${d}`),
    ...o.calls.filter((c) => heldIds.has(c.split(' ')[1]!)),
  ];
  for (const c of left(on(held), on(pre))) found.push(`held-op-acted ${c}`);
  // Every other op of the held segment acts as in the free run: the hold drops nothing it need not.
  // Deferred, not dropped: a copy the record lists or the kept segment leaves live, and a created
  // resource the run keeps because a held failed op, unreverted or its copy untracked, uses it.
  const ranHeld = new Set([...heldIds, ...(held.ranHeld ?? [])]);
  const heldSegment = before[at]!;
  const heldFailed = new Set(
    (heldSegment.failedOperations ?? []).map((op) => op.logicalId).filter((id) => ranHeld.has(id))
  );
  const deferred = new Set([
    ...(held.listedAfter ?? []),
    ...(after[at]!.leftLiveCopies ?? []).map((c) => `${c.logicalId}:${c.physicalId}`),
    ...held.errors.flatMap((line) => {
      const m =
        /keeping created (\S+) \((\S+)\): (.+?), whose (?:copy this rollback leaves in AWS without tracking it|failed update this rollback has not reverted)/.exec(
          line
        );
      return m && m[3]!.split(', ').every((id) => heldFailed.has(id)) ? [`${m[1]}:${m[2]}`] : [];
    }),
  ]);
  const unheld = new Set(
    [...heldSegment.operations, ...(heldSegment.failedOperations ?? [])]
      .map((op) => op.logicalId)
      .filter((id) => !ranHeld.has(id))
  );
  // A created resource's own op, or an update its record already matches as the held segment
  // starts, sends no update: one it is sent re-points it to what a held op reads back, which the
  // hold leaves as it is. Only when every segment op it reads is held: any other re-point stays.
  const segmentIds = new Set([...unheld, ...ranHeld]);
  const repointOnlyIn = (record: NonNullable<Outcome['heldStart']>) =>
    new Set(
      heldSegment.operations
        .filter(
          (op) =>
            op.changeType === 'CREATE' ||
            (op.changeType === 'UPDATE' &&
              JSON.stringify(op.previousState?.properties) === JSON.stringify(record[op.logicalId]?.properties))
        )
        .map((op) => op.logicalId)
        .filter((id) => {
          const reads = (record[id]?.dependencies ?? []).filter((dep) => segmentIds.has(dep));
          return reads.length > 0 && reads.every((dep) => ranHeld.has(dep));
        })
    );
  const repointOnly = repointOnlyIn(held.heldStart ?? {});
  const onUnheld = (o: Outcome) => [
    ...o.deleted
      .filter((d) => unheld.has(d.slice(0, d.indexOf(':'))) && !deferred.has(d))
      .map((d) => `DELETE ${d}`),
    ...o.calls.filter(
      (c) => unheld.has(c.split(' ')[1]!) && !(c.startsWith('UPDATE ') && repointOnly.has(c.split(' ')[1]!))
    ),
  ];
  if (onUnheld(free).length > 0) stats.holdRan++;
  for (const c of left(onUnheld(free), onUnheld(held))) found.push(`held-run-narrower ${c}`);
  return found;
}

function keptForRefusedReader(s: Scenario, run: Outcome, id: string, row: number): boolean {
  const block = planBlocks(run.plan)[row];
  const resources = s.states['S']?.resources;
  const segment = s.journals['S']?.segments.find((seg) => seg.runId === block?.runId);
  if (block?.stack !== 'S' || !segment || !resources) return false;
  const listed = (key: string) => resources[key] !== undefined &&
    run.listedAfter?.includes(`${key}:${resources[key].physicalId}`) === true;
  if (!listed(id)) return false;

  // Start at the actual refusal. Only the split delete also checks the reader's old record.
  const reads = new Set<string>();
  const steps = replaySteps(segment.operations, resources);
  for (const failure of run.refused) {
    const [stack, runId, code, reader] = failure.split('|') as [string, string, string, string];
    if (stack !== block.stack || runId !== block.runId || code === 'HELD' ||
      code === 'ROLLBACK_SEGMENT_READ_BY_NEWER') continue;
    if (!planNamesRefusal(run.plan, { stack, runId, code, reader, target: '' })) continue;
    const update = segment.operations.find((op) => op.logicalId === reader);
    for (const ref of run.resourcesAfter?.[reader]?.dependencies ?? []) {
      if (ref !== reader) reads.add(ref);
    }
    for (const ref of update?.previousState?.dependencies ?? []) {
      if (ref !== reader && steps.some((step) => step.part === 'delete-new' && step.op.logicalId === ref)) {
        reads.add(ref);
      }
    }
  }
  // Follow only the exact new copies the run kept. A Set visits each dependency once.
  for (const reader of reads) {
    if (!listed(reader)) continue;
    if (reader === id) return true;
    const key = `${reader}:${resources[reader]!.physicalId}`;
    for (const dep of run.listedReads?.[key] ?? []) reads.add(dep);
  }
  return false;
}

/** What the oracle finds wrong with one scenario: empty when the plan and the run agree. */
async function findings(s: Scenario): Promise<string[]> {
  const printed = await runCommand(s, true);
  const bare = await runCommand(s, false);
  const main = await mainPlan(s);
  const mainCalls = main.calls;
  // Runs where main's walk shows rows, and nested-stack previews, for the walk property to keep.
  const mainRows = rowsOf(main.lines);
  if (mainRows.some((t) => t.startsWith('row '))) stats.walkRows++;
  if (mainRows.some((t) => t.startsWith('child '))) stats.walkChildren++;
  if (mainCalls.some((k) => k.startsWith('S3.getState(S~'))) stats.childReads++;
  if (mainCalls.some((k) => k.startsWith('AWS.isSameResource('))) stats.awsAsks++;
  if (mainCalls.some((k) => k.startsWith('AWS.isSameResource(') && k.includes('-d1,'))) stats.awsDifferent++;
  // Runs where main's plan previews one nested child three or more times.
  const childVisits = new Map<string, number>();
  for (const k of mainCalls.filter((c) => c.startsWith('S3.getState(S~')))
    childVisits.set(k, (childVisits.get(k) ?? 0) + 1);
  if ([...childVisits.values()].some((n) => n >= 3)) stats.revisits++;
  stats.runs++;
  if (printed.deleted.length > 0) stats.deleting++;
  if (printed.refused.length > 0) stats.refusing++;
  if (printed.deleted.some((d) => d.startsWith('K'))) stats.nestedDeletes++;
  // A delete the run sends that a row names as sure, with no worst case above it.
  if (
    printed.deleted.some((d) => {
      const id = d.split(':')[0]!;
      return printed.plan.some(
        (l, i) =>
          new RegExp(`^\\s*- (?:delete\\S*|reverse-replace)\\s+${id} \\(`).test(l) &&
          !/\(decided at run time\)/.test(printed.plan[i - 1] ?? '')
      );
    })
  ) {
    stats.precise++;
  }
  const found: string[] = [];
  // #9639: the plan shows no row as decided at run time that #9598's fail-closed plan shows as
  // known, and no refusal #9598's plan states as sure as only possible.
  const closed = precisionOf(await failClosedPlan(s));
  const mine = precisionOf(printed.plan);
  for (const [key, n] of mine.undecided) {
    // From a top-level segment #9598's plan refuses, its plan shows nothing: the rows are the held run's.
    if (Number(key.split('|')[2]) >= closed.stop) continue;
    if (n > (closed.undecided.get(key) ?? 0)) found.push(`wider-than-fail-closed ${key}`);
  }
  for (const key of closed.sure) if (!mine.sure.has(key)) found.push(`weaker-than-fail-closed ${key}`);
  // A row counts as narrowed only where this plan still shows it, as known.
  if (
    [...closed.undecided].some(
      ([key, n]) => n > (mine.undecided.get(key) ?? 0) && mine.exact.has(key)
    )
  ) {
    stats.narrowed++;
  }
  if ([...mine.sure].some((key) => !closed.sure.has(key))) stats.madeSure++;
  // The plan reads exactly what main's plan reads (S3 state, journals, AWS), by key and count.
  for (const k of callDiff(printed.planCalls ?? [], mainCalls)) found.push(`plan-call-differs ${k}`);
  // The overlay adds markers, labels and rows past main's stop; it removes none of main's walk.
  // Main's plan stops at a top-level segment it refuses; the plan holds it there and walks on.
  const mainStop = toTopStop(main.lines);
  const walk =
    mainStop.length < main.lines.length && rowsOf(main.lines.slice(mainStop.length)).length === 0
      ? walkDiffers(toTopStop(printed.plan), mainStop)
      : walkDiffers(printed.plan, main.lines);
  if (walk !== undefined) found.push(`plan-walk-differs ${walk}`);
  // A delete the run's registry holds, of any kind, is never shown as one the plan will send: every
  // delete row of its id carries its worst case.
  const errors = printed.errors.join('\n');
  const kept = [
    ...new Set(
      [
        ...errors.matchAll(/keeping created (\S+) /g),
        ...errors.matchAll(/did not send the Delete of (\S+?):/g),
      ].map((m) => m[1]!)
    ),
  ];
  if (kept.length > 0) stats.kept++;
  for (const id of kept) {
    const lines = printed.plan;
    if (planLeavesStackToRun(lines, id)) continue;
    const worst = new RegExp(`(\\(decided at run time\\)|- keep +) ${id} \\(`);
    // The run does not say which segment held it: no delete row of its id may stand bare.
    const acts = new RegExp(`^ +- (delete\\S*|reverse-replace) +${id} \\(`);
    const bare = lines.some((l, i) => acts.test(l) && !worst.test(lines[i - 1] ?? ''));
    if (!lines.some((l) => worst.test(l)) || bare) found.push(`undecided-hold ${id}`);
  }
  for (const d of printed.deleted) {
    const id = d.slice(0, d.indexOf(':'));
    if (!planNamesDelete(printed.plan, id)) found.push(`unplanned-delete ${d}`);
  }
  const kinds = deleteKinds(printed.errors);
  for (const d of printed.deleted) {
    const id = d.slice(0, d.indexOf(':'));
    const kind = kinds.get(d) ?? 'other';
    if (planNamesDelete(printed.plan, id) && !planNamesDeleteOfKind(printed.plan, id, kind)) {
      found.push(`unplanned-${kind}-delete ${d}`);
    }
  }
  const byId = new Map<string, Set<string>>();
  for (const d of printed.deleted) {
    const at = d.indexOf(':');
    byId.set(d.slice(0, at), (byId.get(d.slice(0, at)) ?? new Set()).add(d.slice(at + 1)));
  }
  for (const [id, ids] of byId) {
    if (planLeavesStackToRun(printed.plan, id)) continue;
    const named = planDeleteCount(printed.plan, id);
    if (named > 0 && ids.size > named) found.push(`uncounted-delete ${id}:${[...ids].join(',')} (plan names ${named})`);
  }
  for (const r of printed.refused) {
    const [stack, runId, code, detail] = r.split('|') as [string, string, string, string];
    if (code === 'HELD') continue;
    const [reader, target = ''] = detail.split('->') as [string, string?];
    const refusal = { stack, runId, code, reader, target };
    // A stack the plan leaves to the run is one whose refusals it does not preview either.
    if (planLeavesStackToRun(printed.plan, reader)) continue;
    if (!planNamesRefusal(printed.plan, refusal)) {
      found.push(`unplanned-refusal ${detail} at ${stack}/${runId} ${code}`);
    } else if (
      STRICT_READER &&
      code === 'ROLLBACK_SEGMENT_READ_BY_NEWER' &&
      !planNamesRefusalReader(printed.plan, refusal)
    ) {
      found.push(`refusal-reader-differs ${detail} at ${stack}/${runId}`);
    }
  }
  // Every op the run holds is named by a hold line of its stack's block in its segment's run.
  const holds = printed.refused
    .map((r) => r.split('|') as [string, string, string, string])
    .filter(([, , code]) => code === 'HELD');
  for (const [stack, runId, , detail] of holds) {
    const preflight = /^held=([^;]*)/.exec(detail)![1]!.split(',');
    // The run's own closure: every id it left unstepped is a hold the plan must name too.
    const ran = stack === 'S' ? (printed.ranHeld ?? []) : [];
    for (const id of ran) if (!preflight.includes(id)) found.push(`run-widened-hold ${id} at ${stack}/${runId}`);
    for (const id of new Set([...preflight, ...ran])) {
      if (planLeavesStackToRun(printed.plan, id)) continue;
      if (!planNamesHold(printed.plan, { stack, runId, id })) found.push(`unplanned-hold ${id} at ${stack}/${runId}`);
    }
    // And back: every id a sure HELD line of that block names, the run holds.
    const blocks = planBlocks(printed.plan);
    printed.plan.forEach((line, i) => {
      const h = blocks[i]!.stack === stack && blocks[i]!.runId === runId ? holdOf(line) : undefined;
      if (h === undefined || !h.sure || h.ids === 'all') return;
      for (const id of h.ids) if (!preflight.includes(id) && !ran.includes(id)) found.push(`unheld-sure-hold ${id} at ${stack}/${runId}`);
    });
    // An op of a held op's type and id writes the held op's object: the run holds it too.
    const inRun = (s.journals[stack]?.segments ?? []).filter((g) => g.runId === runId);
    if (inRun.length === 1) {
      const ops = [...inRun[0]!.operations, ...(inRun[0]!.failedOperations ?? [])];
      const heldNow = new Set([...preflight, ...ran]);
      const twinOf = (a: (typeof ops)[number], b: (typeof ops)[number]) =>
        a.logicalId !== b.logicalId && !SLOT_ROW_TYPES.has(a.resourceType) && a.resourceType === b.resourceType && a.physicalId !== undefined && a.physicalId === b.physicalId;
      for (const a of ops)
        for (const b of ops)
          if (heldNow.has(a.logicalId) && twinOf(a, b)) {
            stats.holdTwin++;
            if (!heldNow.has(b.logicalId)) found.push(`unheld-twin ${b.logicalId} of ${a.logicalId} at ${stack}/${runId}`);
          }
    }
  }
  if (holds.length > 0) {
    stats.holding++;
    const segments = printed.journals?.['S']?.segments ?? [];
    const heldIds = /^held=([^;]*)/.exec(holds[0]![3])![1]!.split(',');
    const targets = new Set([...holds[0]![3].matchAll(/->([^,]+)/g)].map((m) => m[1]!));
    // Held segments with an older one behind, and holds past what a hit targets.
    const g = segments.at(-1);
    if (segments.length > 1) stats.holdOlder++;
    if (heldIds.some((id) => !targets.has(id))) stats.holdBeyond++;
    if (
      heldIds.some((id) => g?.operations.some((op) => op.logicalId === id)) &&
      heldIds.some((id) => g?.failedOperations?.some((op) => op.logicalId === id))
    ) {
      stats.holdFailed++;
    }
    found.push(...(await heldRunWider(s, printed)));
  }
  // With no newer reader anywhere, the plan and the run are the ones before holds, exactly.
  if (
    (printed.readerHits ?? 0) === 0 &&
    !printed.refused.some((r) => r.split('|')[2] === 'ROLLBACK_SEGMENT_READ_BY_NEWER')
  ) {
    stats.noReader++;
    const pre = await preHoldRun(s);
    if (key(pre) !== key(printed)) found.push(`no-reader-differs-from-main run ${key(pre)} -> ${key(printed)}`);
    // Where the plan before holds stops on a sure refusal, this one holds and prints the rest.
    const preStop = toTopStop(pre.plan).length;
    const cut = preStop < pre.plan.length && pre.plan.slice(preStop + 1).every((l) => l.trim() === '');
    const a = mayHoldMapped(cut ? pre.plan.slice(0, preStop + 1) : pre.plan);
    const b = mayHoldMapped(cut ? printed.plan.slice(0, toTopStop(printed.plan).length + 1) : printed.plan);
    // Before holds a refused reader's copy was shown as deleted even when the run kept it listed.
    const at = a.findIndex((l, i) => {
      if (l === b[i]) return false;
      const id = /reverse-replace (\S+) \(/.exec(l)?.[1];
      return id === undefined ||
        !keptForRefusedReader(s, printed, id, i) ||
        l.replace('(decided at run time; if not kept) ', '').replace('delete new', 'keep new listed for the next deploy, which still reads it') !== b[i];
    });
    if (at >= 0 || a.length !== b.length) {
      found.push(`no-reader-differs-from-main plan line ${at}: ${JSON.stringify(a[at])} -> ${JSON.stringify(b[at])}`);
    }
  }
  // A newer-reader refusal the plan names where the run refuses nothing and main's plan names none:
  // the overlay's markers may add worst cases, never a check of its own that the run does not make.
  const newerRefusal = /^ *(?:REFUSED|May be REFUSED at run time): Not rolling back this journal segment: (\S+?), which a newer deploy wrote/;
  // Main's line names a segment's first reader; a top-level hold line names each one it holds for.
  const readersOf = (l: string): string[] => {
    const m = newerRefusal.exec(l);
    return m ? [m[1]!] : (holdOf(l)?.readers ?? []);
  };
  const mainBlocks = planBlocks(main.lines);
  const mainNames = new Set(
    main.lines.flatMap((l, i) => {
      const m = newerRefusal.exec(l);
      return m ? [`${mainBlocks[i]!.stack}|${mainBlocks[i]!.runId}|${m[1]}`] : [];
    })
  );
  if (printed.refused.length === 0) {
    const blocks = planBlocks(printed.plan);
    // Past a stop the plan names, a run that skipped on a re-created copy never got there.
    // The ids the run skipped on a copy only an earlier run re-created, so it stopped after them.
    const linkSkipped = printed.errors.flatMap((l) => {
      const m =
        /Skipping (\S+) — its record holds .*which a run of this rollback re-created from this resource, but/.exec(l) ??
        /Skipping (\S+) at .*: AWS no longer answers the identity of the copy an earlier run/.exec(l);
      return m ? [m[1]!] : [];
    });
    const stopLine = (id: string) =>
      new RegExp(`^ *((STOPS here|May stop here at run time): (if )?the run skips|It may also skip) (\\S+, )*${id}\\b`);
    // A child the plan says it does not preview has no rows to stop after.
    const unpreviewed = (id: string) => {
      const depth = /^K*/.exec(id)![0].length;
      const stack = ['S', 'Child', ...Array.from({ length: depth - 1 }, (_, i) => `${'K'.repeat(i + 1)}Child`)]
        .slice(0, depth + 1)
        .join('~');
      return stacksUp(stack).some((up) =>
        printed.plan.some((l) => l.includes(`(nested stack ${up}: its revert is decided at run time, so the plan does not preview it)`))
      );
    };
    for (const id of new Set(linkSkipped)) {
      if (!unpreviewed(id) && !printed.plan.some((l) => stopLine(id).test(l))) {
        found.push(`unplanned-link-stop ${id}`);
      }
    }
    // Only the stack's older segments: the rest of a parent's segment still replays after a child stops.
    // The last such line: an earlier one naming the same id may be a stop the run did not take.
    const stopAt = printed.plan.findLastIndex(
      (l) =>
        linkSkipped.some((id) => stopLine(id).test(l))
    );
    const topSegment = (i: number) => printed.plan.slice(0, i + 1).filter((l) => /^ {2}Segment \d/.test(l)).length;
    // Within the stopped stack's block, its older segments the run never replays come after the stop too.
    const unreached = (i: number) =>
      linkSkipped.length > 0 &&
      stopAt >= 0 &&
      (topSegment(i) > topSegment(stopAt) ||
        (i > stopAt && topSegment(i) === topSegment(stopAt) && blocks[stopAt]!.stack !== 'S' &&
          stacksUp(blocks[i]!.stack).includes(blocks[stopAt]!.stack)));
    for (const [i, l] of printed.plan.entries()) {
      const readers = readersOf(l);
      const where = `${blocks[i]!.stack}|${blocks[i]!.runId}`;
      if (readers.length > 0 && !readers.some((reader) => mainNames.has(`${where}|${reader}`)) && !unreached(i) && !readers.some((reader) => stacksUp(blocks[i]!.stack).some(
          (stack) =>
            stripDoubt(s, { ...blocks[i]!, stack }, reader) ||
            moveDoubt(s, { ...blocks[i]!, stack }, reader) ||
            dropDoubt(s, { ...blocks[i]!, stack }, reader)
        ))) {
        found.push(`phantom-newer-refusal ${readers[0]} at ${where}|${readers.join(',')}`);
      }
      // A refusal or hold the plan states as sure, with no worst case above it, is one the run makes.
      const sure = /^ *REFUSED: /.test(l) || holdOf(l)?.sure === true || /^ *- \(REFUSED\) (\S+) /.exec(l);
      if (sure && !/\(decided at run time\)/.test(printed.plan[i - 1] ?? '')) {
        found.push(`phantom-sure-refusal ${(/\(REFUSED\) (\S+)/.exec(l) ?? [])[1] ?? 'segment'} at ${blocks[i]!.stack}|${blocks[i]!.runId}`);
      }
    }
  }
  if (key(printed) !== key(bare)) found.push(`plan-changes-run ${key(bare)} -> ${key(printed)}`);
  return found;
}

const SEED = Number(process.env['ORACLE_SEED'] ?? 9562);
// ~4 ms a scenario (two command runs): 1000 stay well under the 30 s budget.
const RUNS = Number(process.env['ORACLE_RUNS'] ?? 1000);
const DEPTH = Number(process.env['ORACLE_DEPTH'] ?? 2);
const OUT = process.env['ORACLE_OUT'];
/** Fail only on findings whose class matches: shrinks one class's counterexample. */
const CLASS = new RegExp(process.env['ORACLE_CLASS'] ?? '');

describe('a held segment runs its unheld ops as a run finding no reader does (#9469)', () => {
  it('deletes a created resource of the held segment that reads nothing held', async () => {
    // R, a newer record, reads X, whose replacement is held; B, created beside it, reads nothing.
    const s = build({
      stack: {
        nSeg: 3,
        x: { seg: 0, mode: 'delete-first', recreateOld: false },
        r: { target: 'X', custom: true, place: 'created-other', seg: 0, moves: 'created', accepted: false },
        ru: { seg: 1 },
        b: { seg: 0, dep: 'none' },
        held: false,
        rows: [null, null, null],
      },
      revertFailed: false,
      sharedRun: false,
    });
    const held = await runCommand(s, true);
    expect(held.refused.filter((r) => r.includes('|HELD|'))).toEqual([expect.stringMatching(/^S\|r1\|HELD\|held=X;/)]);
    const created = s.journals['S']!.segments[0]!.operations.find((op) => op.logicalId === 'B')!;
    expect(created.changeType).toBe('CREATE');
    expect(held.deleted).toContain(`B:${created.physicalId}`);
    // The run's own closed set, as the oracle reads it, is the preflight's here.
    expect(held.ranHeld).toEqual(['X']);
    expect(await heldRunWider(s, held)).toEqual([]);
    // The checker: an update re-pointing R to X alone is exempt, one that also re-points what an
    // unheld op of the segment moves is not.
    const dropped = { ...held, calls: held.calls.filter((c) => !c.startsWith('UPDATE R ')) };
    expect(held.calls.some((c) => c.startsWith('UPDATE R '))).toBe(true);
    expect(await heldRunWider(s, dropped)).toEqual([]);
    const start = structuredClone(held.heldStart!);
    start['R']!.dependencies = ['X', 'B'];
    expect(await heldRunWider(s, { ...dropped, heldStart: start })).toEqual([
      expect.stringMatching(/^held-run-narrower UPDATE R /),
    ]);
  });
});

describe('the rollback plan names every delete and refusal its run makes (#9562)', () => {
  it(
    'over generated journals, top-level and nested',
    async () => {
      if (OUT !== undefined) {
        // Survey mode: classify every failing scenario instead of stopping at the first.
        const { writeFileSync } = await import('node:fs');
        const samples = fc.sample(topSpec(DEPTH), { seed: SEED, numRuns: RUNS });
        const classes = new Map<string, { first: number; count: number; spec: unknown; found: string[] }>();
        for (const [i, spec] of samples.entries()) {
          const found = await findings(build(spec));
          for (const f of new Set(found.map(classOf))) {
            const c = classes.get(f) ?? { first: i + 1, count: 0, spec, found };
            c.count++;
            classes.set(f, c);
          }
        }
        writeFileSync(OUT, JSON.stringify({ stats, classes: Object.fromEntries(classes) }, null, 1));
        return;
      }
      Object.assign(stats, { runs: 0, deleting: 0, refusing: 0, nestedDeletes: 0, kept: 0, precise: 0, childReads: 0, awsAsks: 0, awsDifferent: 0, revisits: 0, walkRows: 0, walkChildren: 0, narrowed: 0, madeSure: 0, holding: 0, holdOlder: 0, holdBeyond: 0, holdFailed: 0, holdRan: 0, holdTwin: 0, noReader: 0 });
      await fc.assert(
        fc.asyncProperty(topSpec(DEPTH), async (spec) => {
          const s = build(spec);
          const found = (await findings(s)).filter((f) => CLASS.test(classOf(f)));
          expect(found.join(" | "), JSON.stringify(spec)).toBe("");
        }),
        { seed: SEED, numRuns: RUNS }
      );
      // Not vacuous: about half the rates seed 9562 shows (0.66 deleting, 0.21 refusing, 0.34 nested
      // deletes, 0.52 kept a created resource, 0.06 a sure delete row, 0.40 main's plan read a child, 0.31 it
      // asked AWS).
      expect(stats.runs).toBe(RUNS);
      expect(stats.deleting).toBeGreaterThanOrEqual(Math.floor(RUNS * 0.32));
      expect(stats.refusing).toBeGreaterThanOrEqual(Math.floor(RUNS * 0.1));
      if (DEPTH > 0) expect(stats.nestedDeletes).toBeGreaterThanOrEqual(Math.floor(RUNS * 0.17));
      expect(stats.kept).toBeGreaterThanOrEqual(Math.floor(RUNS * 0.26));
      // Runs where a row names a delete the run sends as sure: the gate leaves most to the run.
      expect(stats.precise).toBeGreaterThanOrEqual(Math.floor(RUNS * 0.025));
      // Runs where main's plan reads a nested child's state: the call-equality property has reads to see.
      expect(stats.childReads).toBeGreaterThanOrEqual(Math.floor(RUNS * 0.2));
      // Runs where main's plan asks AWS about a failed create whose id came from its error.
      expect(stats.awsAsks).toBeGreaterThanOrEqual(Math.floor(RUNS * 0.15));
      expect(stats.awsDifferent).toBeGreaterThanOrEqual(Math.floor(RUNS * 0.05));
      expect(stats.revisits).toBeGreaterThanOrEqual(Math.floor(RUNS * 0.06));
      // The walk property sees main's rows in nearly every run (a plan refused at once has none),
      // and its nested previews in half.
      expect(stats.walkRows).toBeGreaterThanOrEqual(Math.floor(RUNS * 0.99));
      expect(stats.walkChildren).toBeGreaterThanOrEqual(Math.floor(RUNS * 0.5));
      // Runs where a row #9598's plan left to the run is shown as known now (seed 9562: 0.019; #9639).
      expect(stats.narrowed).toBeGreaterThanOrEqual(Math.floor(RUNS * 0.01));
      // Runs that hold (seed 9562: 0.034), with an older segment behind (0.018), holding past a hit's
      // target (0.008); and runs with no newer reader, compared with the plan and run before holds (0.93).
      expect(stats.holding).toBeGreaterThanOrEqual(Math.floor(RUNS * 0.017));
      expect(stats.holdOlder).toBeGreaterThanOrEqual(Math.floor(RUNS * 0.009));
      expect(stats.holdBeyond).toBeGreaterThanOrEqual(Math.floor(RUNS * 0.004));
      expect(stats.noReader).toBeGreaterThanOrEqual(Math.floor(RUNS * 0.46));
      // Held runs whose free run acts on an op of the held segment the hold leaves (seed 9562: 0.026).
      expect(stats.holdRan).toBeGreaterThanOrEqual(Math.floor(RUNS * 0.013));
      // Held ops with an op of their type and id beside them (seed 9562: 0.010, counted per pair).
      expect(stats.holdTwin).toBeGreaterThanOrEqual(Math.floor(RUNS * 0.004));
    },
    600_000
  );
});

/** A finding's class: its kind and the depth it is at. */
function classOf(f: string): string {
  const [kind, what] = f.split(' ');
  if (kind === 'plan-changes-run' || kind === 'plan-call-differs' || kind === 'plan-walk-differs') return kind;
  const id = what!.split(/[:>-]/)[0]!;
  const depth = /^K*/.exec(id)![0].length;
  const code = kind === 'unplanned-refusal' ? ` ${f.split(' ').at(-1)}` : '';
  return `${kind} depth=${depth} ${id.replace(/^K*/, '')}${code}`;
}

/**
 * The shrunk counterexamples of each class found on 408ff4852 (seed 9562), and the hand-built D1.
 * `PROBE_SPEC=<file> PROBE_OUT=<file>` dumps one spec's plan, run log and journals instead.
 */
const SHAPES: Array<[string, string]> = [
  [
    "a held segment's unheld nested row the plan cannot preview is named as the run's to decide",
    '{"stack":{"nSeg":3,"g":{"seg":1,"already":false},"r":{"target":"G","custom":false,"place":"created-other","seg":2,"moves":"fresh","accepted":false},"held":false,"rows":[null,{"mode":"revert","reads":"X"},{"mode":"skip","reads":"X"}],"child":{"nSeg":2,"held":false,"own":false,"rows":[{"mode":"skip","reads":"G"},{"mode":"revert","reads":"G"}],"child":{"nSeg":2,"b":{"seg":0,"dep":"A"},"held":false,"own":false,"rows":[null,null]}}},"revertFailed":false,"sharedRun":true}',
  ],
  [
    "a held failed op's copy keeps what it may read, as the same run with no hold keeps it",
    '{"stack":{"nSeg":3,"x":{"seg":0,"mode":"failed-delete-first","recreateOld":true},"g":{"seg":2,"already":false},"c":{"seg":0,"vouched":true,"act":"revert","reader":true,"readsX":true,"shape":"completed"},"a":{"seg":1},"r":{"target":"A","custom":true,"place":"journaled-revert","seg":0,"moves":"fresh","accepted":true},"held":false,"su":{"older":1,"newer":0,"drift":false},"rows":[null,{"mode":"skip","reads":"X"},{"mode":"revert","reads":"G"}],"child":{"nSeg":2,"held":false,"own":false,"su":{"older":1,"newer":1,"drift":false},"rows":[null,null]}},"revertFailed":false,"sharedRun":false}',
  ],
  [
    "a held failed op's copy keeps a created resource it may read",
    '{"stack":{"nSeg":2,"x":{"seg":0,"mode":"failed-delete-first","recreateOld":false},"g":{"seg":1,"already":false},"a":{"seg":0},"b":{"seg":0,"dep":"A"},"r":{"target":"X","custom":true,"place":"created-other","seg":1,"moves":"fresh","accepted":false},"ru":{"seg":1},"o":{"target":"G"},"held":true,"su":{"older":0,"newer":0,"drift":true},"prevDeps":{"seg":0,"reader":"B","to":"remove"},"rows":[null,null]},"revertFailed":false,"sharedRun":false}',
  ],
  [
    "a possible hold an undecided newer row may widen names no closed set (seed 3)",
    '{"stack":{"nSeg":2,"x":{"seg":0,"mode":"failed-delete-first","recreateOld":true},"g":{"seg":1,"already":true},"c":{"seg":1,"vouched":true,"act":"revert","reader":false,"readsX":true,"shape":"failed"},"a":{"seg":0},"b":{"seg":1,"dep":"A"},"r":{"target":"X","custom":true,"place":"created-same","seg":0,"moves":"fresh","accepted":false},"ru":{"seg":1},"o":{"target":"X"},"held":true,"f":{"seg":0,"recovered":true,"different":false},"su":{"older":0,"newer":1,"drift":true},"prevDeps":{"seg":0,"reader":"R","to":"remove"},"rows":[{"mode":"revert","reads":"X"},null],"child":{"nSeg":1,"x":{"seg":0,"mode":"delete-first","recreateOld":false},"c":{"seg":0,"vouched":true,"act":"create","reader":false,"readsX":true,"shape":"replaced"},"a":{"seg":0},"b":{"seg":0,"dep":"X"},"r":{"target":"X","custom":false,"place":"created-same","seg":0,"moves":"fresh","accepted":true},"ru":{"seg":0},"held":false,"own":true,"f":{"seg":0,"recovered":false,"different":true},"su":{"older":0,"newer":0,"drift":true},"prevDeps":{"seg":0,"reader":"B","to":"restore"},"rows":[{"mode":"skip","reads":"X"}],"child":{"nSeg":1,"g":{"seg":0,"already":true},"c":{"seg":0,"vouched":true,"act":"update","reader":false,"readsX":true,"shape":"failed"},"a":{"seg":0},"b":{"seg":0,"dep":"A"},"r":{"target":"A","custom":true,"place":"failed","seg":0,"moves":"created","accepted":false},"ru":{"seg":0},"o":{"target":"A"},"held":false,"own":false,"su":{"older":0,"newer":0,"drift":false},"prevDeps":{"seg":0,"reader":"B","to":"remove"},"rows":[null]}}},"revertFailed":true,"sharedRun":false}',
  ],
  [
    "a possible hold an undecided newer row may widen names no closed set (seed 1)",
    '{"stack":{"nSeg":3,"x":{"seg":0,"mode":"create-first","recreateOld":false},"g":{"seg":0,"already":false},"c":{"seg":0,"vouched":true,"act":"update","reader":true,"readsX":false,"shape":"completed"},"a":{"seg":0},"b":{"seg":1,"dep":"X"},"r":{"target":"A","custom":true,"place":"created-same","seg":0,"moves":"created","accepted":false},"ru":{"seg":2},"o":{"target":"A"},"held":false,"f":{"seg":2,"recovered":true,"different":true},"su":{"older":0,"newer":2,"drift":true},"rows":[{"mode":"skip","reads":"X"},{"mode":"skip","reads":"none"},{"mode":"skip","reads":"none"}],"child":{"nSeg":3,"x":{"seg":1,"mode":"failed-delete-first","recreateOld":false},"g":{"seg":2,"already":true},"c":{"seg":1,"vouched":true,"act":"create","reader":true,"readsX":false,"shape":"replaced"},"r":{"target":"A","custom":false,"place":"outside","seg":2,"moves":"fresh","accepted":false},"ru":{"seg":2},"held":false,"own":true,"saved":{"seg":0},"prevDeps":{"seg":1,"reader":"R","to":"restore"},"rows":[{"mode":"revert","reads":"none"},null,null],"child":{"nSeg":1,"c":{"seg":0,"vouched":false,"act":"create","reader":true,"readsX":true,"shape":"failed"},"a":{"seg":0},"b":{"seg":0,"dep":"none"},"r":{"target":"X","custom":true,"place":"outside","seg":0,"moves":"none","accepted":true},"o":{"target":"G"},"held":false,"own":false,"f":{"seg":0,"recovered":true,"different":false},"su":{"older":0,"newer":0,"drift":false},"prevDeps":{"seg":0,"reader":"R","to":"remove"},"rows":[null]}}},"revertFailed":false,"sharedRun":false}',
  ],
  ['a child the run stops in replays none of its older segments: their refusals are not the run\'s', '{"stack":{"nSeg":3,"g":{"seg":1,"already":false},"c":{"seg":0,"vouched":false,"act":"create","reader":false,"readsX":true},"a":{"seg":1},"r":{"target":"G","custom":true,"place":"failed","seg":0,"moves":"fresh","accepted":false},"o":{"target":"G"},"held":true,"f":{"seg":2,"recovered":false,"different":true},"su":{"older":0,"newer":1,"drift":true},"rows":[{"mode":"revert","reads":"none"},{"mode":"revert","reads":"X"},{"mode":"revert","reads":"none"}],"child":{"nSeg":3,"x":{"seg":1,"mode":"create-first","recreateOld":false},"c":{"seg":2,"vouched":false,"act":"create","reader":false,"readsX":true},"a":{"seg":0},"r":{"target":"A","custom":false,"place":"outside","seg":0,"moves":"fresh","accepted":false},"ru":{"seg":1},"held":false,"own":false,"rows":[null,null,null]}},"revertFailed":false,"sharedRun":true}'],
  [
    "past a nested refusal main's walk stops at, a later parent segment previews the child as main does",
    '{"stack":{"nSeg":3,"x":{"seg":0,"mode":"create-first","recreateOld":true},"g":{"seg":1,"already":true},"c":{"seg":0,"vouched":false,"act":"update","reader":true},"b":{"seg":0,"dep":"X"},"r":{"target":"A","custom":true,"place":"outside","seg":1,"moves":"fresh","accepted":true},"ru":{"seg":2},"o":{"target":"G"},"held":true,"f":{"seg":2,"recovered":true,"different":false},"su":{"older":0,"newer":0,"drift":false},"prevDeps":{"seg":2,"reader":"B","to":"remove"},"rows":[{"mode":"revert","reads":"X"},{"mode":"revert","reads":"G"},{"mode":"revert","reads":"X"}],"child":{"nSeg":3,"x":{"seg":1,"mode":"delete-first","recreateOld":false},"b":{"seg":1,"dep":"X"},"r":{"target":"X","custom":false,"place":"created-other","seg":2,"moves":"fresh","accepted":false},"held":false,"own":false,"rows":[null,{"mode":"skip","reads":"G"},{"mode":"skip","reads":"X"}],"child":{"nSeg":2,"held":false,"own":false,"rows":[null,null]}}},"revertFailed":false,"sharedRun":true}',
  ],
  [
    "a copy only an earlier run re-created stops the run: an older segment's refusal is never reached",
    '{"stack":{"nSeg":3,"x":{"seg":1,"mode":"delete-first","recreateOld":true},"g":{"seg":0,"already":true},"c":{"seg":1,"vouched":false,"act":"create","reader":true},"a":{"seg":2},"b":{"seg":0,"dep":"A"},"r":{"target":"X","custom":true,"place":"created-other","seg":2,"moves":"none","accepted":true},"ru":{"seg":1},"o":{"target":"A"},"held":true,"f":{"seg":1,"recovered":true,"different":false},"su":{"older":0,"newer":1,"drift":true},"rows":[{"mode":"revert","reads":"G"},{"mode":"revert","reads":"none"},{"mode":"revert","reads":"none"}],"child":{"nSeg":3,"x":{"seg":1,"mode":"own-update","recreateOld":true},"g":{"seg":0,"already":false},"c":{"seg":0,"vouched":true,"act":"create","reader":false},"a":{"seg":0},"r":{"target":"X","custom":false,"place":"created-other","seg":1,"moves":"created","accepted":true},"ru":{"seg":0},"o":{"target":"X"},"held":true,"own":true,"f":{"seg":2,"recovered":true,"different":false},"su":{"older":0,"newer":2,"drift":false},"prevDeps":{"seg":1,"reader":"B","to":"remove"},"rows":[null,null,null]}},"revertFailed":false,"sharedRun":true}',
  ],
  [
    "a nested child stops on a copy only an earlier run re-created: its parent's older segments are never reached",
    '{"stack":{"nSeg":3,"a":{"seg":0},"b":{"seg":2,"dep":"X"},"r":{"target":"A","custom":true,"place":"created-other","seg":2,"moves":"created","accepted":false},"o":{"target":"A"},"held":false,"su":{"older":1,"newer":1,"drift":true},"rows":[{"mode":"skip","reads":"none"},{"mode":"revert","reads":"none"},{"mode":"skip","reads":"G"}],"child":{"nSeg":3,"g":{"seg":2,"already":false},"a":{"seg":0},"b":{"seg":2,"dep":"A"},"ru":{"seg":2},"o":{"target":"X"},"held":true,"own":true,"f":{"seg":0,"recovered":false,"different":true},"rows":[{"mode":"skip","reads":"G"},null,{"mode":"revert","reads":"X"}],"child":{"nSeg":2,"x":{"seg":1,"mode":"old-delete-sent","recreateOld":false},"c":{"seg":0,"vouched":false,"act":"create","reader":false},"a":{"seg":1},"ru":{"seg":1},"held":true,"own":false,"f":{"seg":1,"recovered":true,"different":true},"su":{"older":1,"newer":0,"drift":true},"prevDeps":{"seg":0,"reader":"B","to":"restore"},"rows":[null,null]}}},"revertFailed":false,"sharedRun":true}',
  ],
  [
    "a grandchild's newer segment its parent run may drop carries its ids onto an older one",
    '{"stack":{"nSeg":3,"x":{"seg":1,"mode":"delete-first","recreateOld":false},"g":{"seg":2,"already":true},"c":{"seg":0,"vouched":true,"act":"create","reader":true},"a":{"seg":1},"b":{"seg":0,"dep":"A"},"r":{"target":"A","custom":false,"place":"journaled-revert","seg":0,"moves":"fresh","accepted":false},"ru":{"seg":2},"o":{"target":"X"},"held":false,"rows":[{"mode":"revert","reads":"none"},{"mode":"revert","reads":"none"},{"mode":"revert","reads":"X"}],"child":{"nSeg":3,"x":{"seg":1,"mode":"create-first","recreateOld":true},"g":{"seg":0,"already":true},"c":{"seg":2,"vouched":true,"act":"create","reader":true},"b":{"seg":1,"dep":"X"},"ru":{"seg":0},"o":{"target":"X"},"held":false,"own":true,"f":{"seg":2,"recovered":false,"different":false},"su":{"older":2,"newer":1,"drift":true},"prevDeps":{"seg":1,"reader":"B","to":"remove"},"rows":[{"mode":"skip","reads":"none"},{"mode":"revert","reads":"X"},{"mode":"revert","reads":"G"}],"child":{"nSeg":3,"x":{"seg":2,"mode":"old-delete-sent","recreateOld":false},"g":{"seg":1,"already":false},"a":{"seg":0},"b":{"seg":0,"dep":"X"},"r":{"target":"A","custom":false,"place":"failed","seg":1,"moves":"fresh","accepted":false},"ru":{"seg":2},"o":{"target":"G"},"held":false,"own":false,"f":{"seg":0,"recovered":true,"different":false},"saved":{"seg":0},"su":{"older":0,"newer":2,"drift":false},"prevDeps":{"seg":2,"reader":"B","to":"restore"},"rows":[null,null,null]}}},"revertFailed":false,"sharedRun":false}',
  ],
  [
    'D1: a revision moves a newer parent row the plan skips; the older child it then shows REFUSED is reverted',
    '{"stack":{"nSeg":2,"held":false,"g":{"seg":1,"already":false},"rows":[{"mode":"revert","reads":"none"},{"mode":"skip","reads":"G"}],"child":{"nSeg":2,"held":false,"rows":[null,null],"x":{"seg":0,"mode":"create-first","recreateOld":false},"b":{"seg":1,"dep":"X"},"o":{"target":"X"}}},"revertFailed":false}',
  ],
  [
    "D1 at depth 2: the newer child's revert the plan previews apart changes a grandchild row the plan then skips",
    '{"stack":{"nSeg":2,"g":{"seg":1,"already":false},"held":false,"rows":[{"mode":"revert","reads":"G"},{"mode":"skip","reads":"G"}],"child":{"nSeg":2,"held":false,"rows":[{"mode":"skip","reads":"G"},{"mode":"revert","reads":"X"}],"child":{"nSeg":2,"b":{"seg":0,"dep":"A"},"held":false,"rows":[null,null]}}},"revertFailed":false}',
  ],
  [
    "D2: a re-point moves R back onto an older CREATE's recorded id, which that CREATE's rollback then deletes",
    '{"stack":{"nSeg":2,"x":{"seg":1,"mode":"create-first","recreateOld":false},"r":{"target":"X","custom":true,"place":"created-other","seg":0,"moves":"created"},"held":false,"rows":[null,null]},"revertFailed":false}',
  ],
  [
    'D3: the plan binds a child row it says may revert; the run keeps it, so an older grandchild segment is refused',
    '{"stack":{"nSeg":3,"held":false,"rows":[{"mode":"revert","reads":"X"},{"mode":"revert","reads":"X"},{"mode":"revert","reads":"none"}],"child":{"nSeg":3,"x":{"seg":1,"mode":"delete-first","recreateOld":false},"held":true,"rows":[{"mode":"skip","reads":"G"},{"mode":"skip","reads":"G"},{"mode":"skip","reads":"X"}],"child":{"nSeg":3,"a":{"seg":0},"b":{"seg":1,"dep":"A"},"held":false,"rows":[null,null,null]}}},"revertFailed":false}',
  ],
  [
    "D4: with --revert-failed a newer failed op moves R to a fresh id; the older in-place UPDATE of R the run then refuses as stale is not REFUSED in the plan",
    '{"stack":{"nSeg":2,"a":{"seg":1},"r":{"target":"A","custom":true,"place":"failed","seg":1,"moves":"fresh"},"ru":{"seg":0},"held":false,"rows":[null,null]},"revertFailed":true}',
  ],
  [
    "D4 nested: the same stale refusal in a child whose newest segment is its own failed deploy's",
    '{"stack":{"nSeg":2,"held":false,"rows":[{"mode":"revert","reads":"none"},{"mode":"revert","reads":"none"}],"child":{"nSeg":2,"a":{"seg":1},"r":{"target":"A","custom":true,"place":"failed","seg":1,"moves":"fresh"},"ru":{"seg":0},"held":false,"own":true,"rows":[null,null]}},"revertFailed":true}',
  ],
  [
    "a failed create's copy the failed-op pass leaves live holds a created resource's delete, so the older segment's check refuses",
    '{"stack":{"nSeg":3,"x":{"seg":0,"mode":"create-first","recreateOld":false},"b":{"seg":1,"dep":"X"},"held":false,"f":{"seg":1},"rows":[null,null,null]},"revertFailed":true}',
  ],
  [
    "a newer segment's failed update AWS may hold, never reverted, holds an older created resource's delete",
    '{"stack":{"nSeg":3,"x":{"seg":2,"mode":"own-update","recreateOld":false},"a":{"seg":0},"r":{"target":"A","custom":false,"place":"created-same","seg":1,"moves":"fresh"},"held":false,"rows":[null,null,null]},"revertFailed":false}',
  ],
  [
    "a child segment its parent never replays still binds once the run pops the planned one below it",
    '{"stack":{"nSeg":3,"a":{"seg":1},"b":{"seg":1,"dep":"A"},"r":{"target":"G","custom":true,"place":"created-other","seg":2,"moves":"none"},"ru":{"seg":1},"o":{"target":"G"},"held":true,"f":{"seg":2},"prevDeps":{"seg":0,"reader":"R","to":"remove"},"rows":[{"mode":"skip","reads":"G"},{"mode":"revert","reads":"G"},{"mode":"skip","reads":"X"}],"child":{"nSeg":3,"g":{"seg":0,"already":false},"held":false,"own":false,"rows":[null,{"mode":"skip","reads":"G"},{"mode":"skip","reads":"G"}],"child":{"nSeg":2,"held":false,"own":false,"rows":[null,null]}}},"revertFailed":false}',
  ],
  [
    'a newer failed update the run reverts and strips before the pop leaves its resource newer for the older segment',
    '{"stack":{"nSeg":3,"a":{"seg":0},"r":{"target":"A","custom":false,"place":"failed","seg":1,"moves":"fresh"},"ru":{"seg":2},"held":false,"rows":[null,null,null]},"revertFailed":true}',
  ],
  [
    "a failed update AWS accepted, never reverted, holds the delete of an older segment's created reader of its target",
    '{"stack":{"nSeg":3,"a":{"seg":0},"b":{"seg":0,"dep":"A"},"r":{"target":"A","custom":false,"place":"failed","seg":2,"moves":"fresh","accepted":true},"held":false,"rows":[null,null,null]},"revertFailed":false}',
  ],
  [
    "a re-point of a reader on a copy only an earlier run re-created skips it like any op: the run may stop there",
    '{"stack":{"nSeg":2,"x":{"seg":1,"mode":"create-first","recreateOld":false},"c":{"seg":0,"vouched":false,"act":"update","reader":false,"readsX":true},"held":false,"rows":[null,null]},"revertFailed":false,"sharedRun":false}',
  ],
  [
    "a refused update on a copy only an earlier run re-created still reads the new copy a delete-first reversal would delete",
    '{"stack":{"nSeg":3,"x":{"seg":2,"mode":"delete-first","recreateOld":false},"c":{"seg":2,"vouched":false,"act":"revert","reader":false,"readsX":true},"held":false,"rows":[null,null,null]},"revertFailed":false,"sharedRun":false}',
  ],
];

describe("the walk property's parser", () => {
  it('reads each row form the plan prints, with its segment and depth', () => {
    expect(
      rowsOf([
        '  Segment 2/2 (no-rollback-failure, run r2):',
        '  - (decided at run time; if not kept) delete   X (AWS::SNS::Topic)',
        '  - (decided at run time) Y (AWS::SNS::Topic) — may delete it',
        '  - revert   C (AWS::CloudFormation::Stack)',
        '      nested stack S~C replays its own journal:',
        '      - skip     KA (AWS::SNS::Topic) — already reverted',
        '      (nested stack S~D: its revert is decided at run time, so the plan does not preview it)',
        '      (nested stack S~E: no journal record for this run — its revert will FAIL and the segment is kept)',
        '  - (left as-is) F (AWS::SNS::Topic) — its UPDATE FAILED mid-deploy',
      ])
    ).toEqual([
      'segment 2',
      'row 2 X',
      'row 2 Y',
      'row 2 C',
      'child 6 S~C',
      'row 6 KA',
      'child 6 S~E',
      'row 2 F',
    ]);
  });
});

function refusedUpdate() {
  return build({
    stack: {
      nSeg: 2,
      x: { seg: 1, mode: 'create-first', recreateOld: false },
      c: { seg: 1, vouched: false, act: 'revert', reader: false, readsX: true },
      held: false,
      rows: [null, null],
    },
    revertFailed: false,
    sharedRun: false,
  });
}

it.each([true, false])('labels a split reversal with a refused reader (current read: %s)', async (readsNow) => {
  const scenario = refusedUpdate();
  if (!readsNow) {
    scenario.states['S']!.resources['C']!.dependencies = [];
    const update = scenario.journals['S']!.segments[1]!.operations.find((op) => op.logicalId === 'C')!;
    update.previousState!.dependencies = ['X'];
  }
  const d = {
    resourceType: 'AWS::SNS::Topic',
    physicalId: 'd-1',
    provisionedBy: 'sdk' as const,
    properties: { Tag: 'new' },
    attributes: {},
    dependencies: ['X'],
  };
  scenario.states['S']!.resources['D'] = d;
  scenario.journals['S']!.segments[1]!.operations.push({
    logicalId: 'D',
    changeType: 'UPDATE',
    ...d,
    previousState: { ...d, properties: { Tag: 'old' } },
  });
  const run = await runCommand(scenario, true);
  const lines = run.plan.filter((line) => /(?:reverse-replace X|revert +D|\(REFUSED\) C) \(/.test(line));
  expect(lines).toEqual([
    expect.stringContaining('reverse-replace X ('),
    expect.stringMatching(/revert +D \(/),
    expect.stringContaining('(REFUSED) C ('),
  ]);
  expect(run.listedAfter).toContain('X:x-new-2');
  expect(run.refused).toContain('S|r2|ROLLBACK_UPDATE_RECORD_ELSEWHERE|C');
  expect(lines[0]).toContain('keep new listed');
  expect(await findings(scenario)).toEqual([]);
  const row = run.plan.indexOf(lines[0]!);
  expect(keptForRefusedReader(scenario, run, 'X', row)).toBe(true);
  expect(keptForRefusedReader(scenario, { ...run, listedAfter: ['X:x-old-1'] }, 'X', row)).toBe(false);
  expect(keptForRefusedReader(scenario, { ...run, refused: [] }, 'X', row)).toBe(false);
  const update = scenario.journals['S']!.segments[1]!.operations.find((op) => op.logicalId === 'C')!;
  update.previousState!.dependencies = [];
  const unrelated = { ...run.resourcesAfter!['C']!, dependencies: ['D'] };
  expect(keptForRefusedReader(scenario, { ...run, resourcesAfter: { C: unrelated } }, 'X', row)).toBe(false);
});

it('keeps the replacement that a listed copy still reads', async () => {
  const scenario = refusedUpdate();
  const resources = scenario.states['S']!.resources;
  const ops = scenario.journals['S']!.segments[1]!.operations;
  const x = ops.find((op) => op.logicalId === 'X')!;
  resources['X']!.dependencies = ['Y'];
  x.previousState!.dependencies = ['Y'];
  const y = { ...resources['X']!, physicalId: 'y-new-2', dependencies: [] };
  resources['Y'] = y;
  scenario.world.createIds['Y'] = 'y-fresh-3';
  ops.unshift({
    ...x,
    logicalId: 'Y',
    physicalId: y.physicalId,
    previousState: { ...x.previousState!, physicalId: 'y-old-1', dependencies: [] },
  });
  const run = await runCommand(scenario, true);
  expect(run.deleted).toEqual([]);
  for (const id of ['X', 'Y']) {
    expect(run.listedAfter).toContain(id + ':' + resources[id]!.physicalId);
    expect(run.plan.find((line) => line.includes('reverse-replace ' + id + ' ('))).toContain('keep new listed');
  }
  const row = run.plan.findIndex((line) => line.includes('reverse-replace Y ('));
  expect(keptForRefusedReader(scenario, { ...run, listedReads: {} }, 'Y', row)).toBe(false);
  expect(keptForRefusedReader(scenario, { ...run, listedAfter: ['Y:y-new-2'] }, 'Y', row)).toBe(false);
  expect(await findings(scenario)).toEqual([]);
});

it.each([false, true])('keeps the copy a refused update reads with a second listed reader: %s', async (held) => {
  const scenario = build({
    stack: {
      nSeg: 2,
      x: { seg: 1, mode: 'create-first', recreateOld: false },
      c: { seg: 1, vouched: false, act: 'revert', reader: false, readsX: true },
      held,
      rows: [{ mode: 'skip', reads: 'G' }, null],
      child: { nSeg: 1, held: false, own: false, rows: [null] },
    },
    revertFailed: false,
    sharedRun: false,
  });
  const run = await runCommand(scenario, true);
  expect(run.listedAfter).toContain('X:x-new-2');
  expect(run.plan.find((line) => line.includes('reverse-replace X ('))).toContain('keep new listed');
  expect(await findings(scenario)).toEqual([]);
});

describe('the shapes the oracle found (#9562)', () => {
  it.each(SHAPES)('%s', async (_what, json) => {
    const file = process.env['PROBE_SPEC'];
    const fs = await import('node:fs');
    const s = build(JSON.parse(file ? fs.readFileSync(file, 'utf8') : json));
    if (process.env['PROBE_OUT'] !== undefined) {
      fs.writeFileSync(process.env['PROBE_OUT'], JSON.stringify({ out: await runCommand(s, true), pre: await preHoldRun(s), found: await findings(s), s }, null, 1));
      return;
    }
    expect(await findings(s)).toEqual([]);
  });
});

/** A delete the run's registry holds (delete-gate.ts): the plan shows it decided at run time. */
const HELD: Array<[string, string, string]> = [
  ['a copy a failed create left live', 'B', SHAPES.find(([w]) => w.startsWith("a failed create's copy"))![1]],
  ['a failed update AWS accepted', 'B', SHAPES.find(([w]) => w.startsWith('a failed update AWS accepted'))![1]],
  [
    "a nested child's copy left live",
    'KB',
    '{"stack":{"nSeg":3,"held":false,"rows":[{"mode":"revert","reads":"none"},{"mode":"revert","reads":"none"},{"mode":"revert","reads":"none"}],"child":{"nSeg":3,"x":{"seg":0,"mode":"create-first","recreateOld":false},"b":{"seg":1,"dep":"X"},"held":false,"own":true,"f":{"seg":2},"rows":[null,null,null]}},"revertFailed":false}',
  ],
  [
    'a copy a stopped pass saved',
    'B',
    '{"stack":{"nSeg":2,"b":{"seg":0},"saved":{"seg":1},"held":false,"rows":[null,null]},"revertFailed":false}',
  ],
  [
    "a nested child's copy a stopped pass saved on an older segment",
    'KB',
    '{"stack":{"nSeg":2,"held":false,"rows":[{"mode":"revert","reads":"none"},{"mode":"revert","reads":"none"}],"child":{"nSeg":2,"b":{"seg":1},"saved":{"seg":0},"held":false,"rows":[null,null]}},"revertFailed":false}',
  ],
];

describe('deletes the run holds for what it leaves live (#9562)', () => {
  it.each(HELD)('%s', async (_what, id, json) => {
    const s = build(JSON.parse(json));
    const out = await runCommand(s, true);
    // Not vacuous: the run kept it.
    expect(out.deleted.filter((d) => d.startsWith(`${id}:`))).toEqual([]);
    expect(out.errors.join('\n')).toMatch(new RegExp(`keeping created ${id} `));
    expect(out.plan.join('\n')).toMatch(new RegExp(`\\(decided at run time\\) ${id} \\(`));
    expect(await findings(s)).toEqual([]);
  });
});

/** Segments the run finishes, holding what a newer record reads: [what, held ids, spec]. */
const HOLDS: Array<[string, string, string]> = [
  [
    'a top-level held segment with an older segment behind: the older one is not run',
    'G',
    '{"stack":{"nSeg":3,"x":{"seg":1,"mode":"create-first","recreateOld":true},"g":{"seg":1,"already":false},"c":{"seg":0,"vouched":true,"act":"update","reader":false,"readsX":false,"shape":"completed"},"b":{"seg":2,"dep":"X"},"r":{"target":"G","custom":false,"place":"created-other","seg":2,"moves":"none","accepted":false},"o":{"target":"X"},"held":false,"f":{"seg":0,"recovered":false,"different":true},"rows":[{"mode":"revert","reads":"G"},null,null],"child":{"nSeg":1,"g":{"seg":0,"already":true},"r":{"target":"G","custom":false,"place":"failed","seg":0,"moves":"created","accepted":true},"o":{"target":"A"},"held":true,"own":false,"f":{"seg":0,"recovered":true,"different":true},"saved":{"seg":0},"su":{"older":0,"newer":0,"drift":true},"rows":[null]}},"revertFailed":false,"sharedRun":true}',
  ],
  [
    "a held op's order successor is held too",
    'Child,X',
    '{"stack":{"nSeg":2,"x":{"seg":0,"mode":"delete-first","recreateOld":true},"g":{"seg":1,"already":false},"b":{"seg":1,"dep":"X"},"r":{"target":"G","custom":false,"place":"created-other","seg":1,"moves":"created","accepted":false},"o":{"target":"X"},"held":true,"f":{"seg":1,"recovered":false,"different":false},"su":{"older":1,"newer":0,"drift":true},"rows":[{"mode":"skip","reads":"X"},{"mode":"revert","reads":"G"}],"child":{"nSeg":2,"x":{"seg":1,"mode":"old-delete-sent","recreateOld":true},"g":{"seg":0,"already":false},"a":{"seg":1},"b":{"seg":0,"dep":"X"},"ru":{"seg":0},"o":{"target":"A"},"held":false,"own":false,"f":{"seg":1,"recovered":false,"different":false},"su":{"older":1,"newer":1,"drift":false},"prevDeps":{"seg":0,"reader":"R","to":"remove"},"rows":[{"mode":"revert","reads":"G"},null],"child":{"nSeg":1,"x":{"seg":0,"mode":"delete-first","recreateOld":true},"g":{"seg":0,"already":true},"c":{"seg":0,"vouched":true,"act":"create","reader":true,"readsX":false,"shape":"completed"},"a":{"seg":0},"b":{"seg":0,"dep":"A"},"ru":{"seg":0},"o":{"target":"X"},"held":true,"own":false,"su":{"older":0,"newer":0,"drift":false},"rows":[null]}}},"revertFailed":true,"sharedRun":false}',
  ],
  [
    'a failed op is held with a completed op',
    'A,X',
    '{"stack":{"nSeg":3,"x":{"seg":0,"mode":"old-delete-sent","recreateOld":false},"g":{"seg":1,"already":false},"a":{"seg":0},"b":{"seg":2,"dep":"X"},"r":{"target":"A","custom":true,"place":"created-other","seg":1,"moves":"none","accepted":true},"o":{"target":"G"},"held":false,"f":{"seg":2,"recovered":false,"different":true},"saved":{"seg":2},"su":{"older":1,"newer":1,"drift":false},"rows":[{"mode":"revert","reads":"none"},{"mode":"skip","reads":"X"},{"mode":"revert","reads":"X"}],"child":{"nSeg":3,"x":{"seg":1,"mode":"old-delete-sent","recreateOld":true},"g":{"seg":0,"already":true},"c":{"seg":0,"vouched":true,"act":"update","reader":true,"readsX":true,"shape":"failed"},"a":{"seg":0},"b":{"seg":2,"dep":"none"},"r":{"target":"X","custom":true,"place":"failed","seg":0,"moves":"fresh","accepted":true},"ru":{"seg":2},"o":{"target":"G"},"held":false,"own":true,"f":{"seg":1,"recovered":true,"different":true},"su":{"older":1,"newer":0,"drift":false},"prevDeps":{"seg":2,"reader":"R","to":"restore"},"rows":[{"mode":"revert","reads":"X"},null,{"mode":"revert","reads":"G"}],"child":{"nSeg":2,"x":{"seg":0,"mode":"own-update","recreateOld":true},"a":{"seg":0},"b":{"seg":1,"dep":"A"},"r":{"target":"A","custom":false,"place":"created-other","seg":0,"moves":"created","accepted":true},"held":false,"own":false,"f":{"seg":0,"recovered":true,"different":false},"su":{"older":0,"newer":1,"drift":true},"prevDeps":{"seg":0,"reader":"R","to":"remove"},"rows":[null,null]}}},"revertFailed":true,"sharedRun":true}',
  ],
];

describe('the plan names every op its run holds for a newer reader', () => {
  it.each(HOLDS)('%s', async (_what, held, json) => {
    const s = build(JSON.parse(json));
    const out = await runCommand(s, true);
    // Not vacuous: the run holds exactly these, and keeps the held segment and every older one.
    expect(out.refused.filter((r) => r.includes('|HELD|')).map((r) => /held=([^;]*)/.exec(r)![1])).toEqual([held]);
    expect(out.errors.join('\n')).toMatch(/Rollback held \d+ operation\(s\)/);
    expect(await findings(s)).toEqual([]);
  });

  it('prints the older segments it does not run', async () => {
    const s = build(JSON.parse(HOLDS[0]![2]));
    const out = await runCommand(s, true);
    expect(out.plan).toContain('  Segments 1-1: not run: a newer segment still holds 1 operation(s).');
    // The held segment stays, with what its run recorded; the older one is as journaled.
    const after = out.journals?.['S']?.segments ?? [];
    expect(after.map((g) => g.runId)).toEqual(s.journals['S']!.segments.slice(0, 2).map((g) => g.runId));
    expect(after[0]).toEqual(s.journals['S']!.segments[0]);
  });
});

describe('minimize', () => {
  it.skipIf(process.env['MIN_SPEC'] === undefined)('greedily drops parts of a failing spec', async () => {
    const fs = await import('node:fs');
    const cls = new RegExp(process.env['MIN_CLASS'] ?? '');
    let spec = JSON.parse(fs.readFileSync(process.env['MIN_SPEC']!, 'utf8')) as Record<string, unknown>;
    const fails = async (sp: unknown) => {
      try {
        return (await findings(build(sp as never))).some((f) => cls.test(classOf(f)));
      } catch {
        return false;
      }
    };
    expect(await fails(spec)).toBe(true);
    const stacks = (sp: Record<string, unknown>): Array<Record<string, unknown>> => {
      const out: Array<Record<string, unknown>> = [];
      let s = sp['stack'] as Record<string, unknown> | undefined;
      while (s) {
        out.push(s);
        s = s['child'] as Record<string, unknown> | undefined;
      }
      return out;
    };
    let changed = true;
    while (changed) {
      changed = false;
      const depth = stacks(spec).length;
      for (let d = 0; d < depth; d++) {
        for (const key of ['child', 'x', 'g', 'a', 'b', 'r', 'ru', 'o', 'f', 'prevDeps', 'held', 'own', 'rows', 'revertFailed']) {
          const cand = structuredClone(spec);
          const st = stacks(cand)[d];
          if (st === undefined) continue;
          if (key === 'revertFailed') {
            if (d > 0 || cand['revertFailed'] !== true) continue;
            cand['revertFailed'] = false;
          } else if (key === 'held' || key === 'own') {
            if (st[key] !== true) continue;
            st[key] = false;
          } else if (key === 'rows') {
            const rows = st['rows'] as Array<unknown>;
            const i = rows.findIndex((r) => r !== null);
            if (i < 0) continue;
            // Drop one row and the child's matching segment.
            let done = false;
            for (let j = 0; j < rows.length && !done; j++) {
              if (rows[j] === null) continue;
              const c2 = structuredClone(spec);
              const s2 = stacks(c2)[d]!;
              const r2 = s2['rows'] as Array<unknown>;
              const k = r2.slice(0, j).filter((r) => r !== null).length;
              r2[j] = null;
              const child = s2['child'] as Record<string, unknown> | undefined;
              if (child) {
                if ((child['nSeg'] as number) <= 1) delete s2['child'];
                else {
                  // The child's segment goes; its own rows' grandchild segments with it.
                  (child['rows'] as unknown[])[k] ??= null;
                  dropSeg(child, k);
                }
              }
              if (await fails(c2)) {
                spec = c2;
                changed = true;
                done = true;
              }
            }
            continue;
          } else {
            if (st[key] === undefined || st[key] === null) continue;
            delete st[key];
            if (key === 'child') st['rows'] = (st['rows'] as unknown[]).map(() => null);
          }
          if (await fails(cand)) {
            spec = cand;
            changed = true;
          }
        }
        // Drop a segment of a top stack that no row maps.
        const st = stacks(spec)[d]!;
        if (d === 0 && (st['nSeg'] as number) > 1) {
          for (let k = (st['nSeg'] as number) - 1; k >= 0; k--) {
            if ((st['rows'] as unknown[])[k] !== null) continue;
            const cand = structuredClone(spec);
            dropSeg(stacks(cand)[0]!, k);
            if (await fails(cand)) {
              spec = cand;
              changed = true;
              break;
            }
          }
        }
      }
    }
    fs.writeFileSync(process.env['MIN_OUT']!, JSON.stringify(spec));
  }, 600_000);
});

/** Removes segment `k` of a stack spec, renumbering what sits in later segments. */
function dropSeg(st: Record<string, unknown>, k: number): void {
  const rows = st['rows'] as unknown[];
  const child = st['child'] as Record<string, unknown> | undefined;
  if (rows[k] !== null && child !== undefined) {
    if ((child['nSeg'] as number) <= 1) delete st['child'];
    else dropSeg(child, rows.slice(0, k).filter((r) => r !== null).length);
  }
  st['nSeg'] = (st['nSeg'] as number) - 1;
  (st['rows'] as unknown[]).splice(k, 1);
  for (const key of ['x', 'g', 'a', 'b', 'r', 'ru', 'f', 'prevDeps']) {
    const v = st[key] as { seg: number } | undefined;
    if (v === undefined || v === null) continue;
    if (v.seg === k) delete st[key];
    else if (v.seg > k) v.seg--;
  }
}

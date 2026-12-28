/**
 * go-to-k/cdkd#9562 differential oracle: the real `cdkd rollback` command prints its plan and
 * then replays the journal (the nested-stack provider reverting each child from its own journal).
 * Over generated journals: (1) every Delete the run sends is named in the plan, in the same
 * stack's block of the same segment, with the wording of what it deletes (the new copy, an id a
 * revert moves off, a created resource), (2) every
 * refusal the run makes (a newer reader, a stale or unroutable op, a kept new copy in use, ...) is
 * shown as REFUSED or May be REFUSED in the same stack's block of the same segment, and (3) printing the plan first leaves the run's deletes, refusals, updates
 * and creates as they are.
 */
import { describe, it, expect, vi } from 'vite-plus/test';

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
  /** A failure the fake AWS was told to make is not cdkd refusing. */
  injected: (_error: unknown): boolean => false,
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
// Every other refusal: the fake AWS fails only where told (`hooks.injected`), so each other op the
// replay counts as failed is cdkd refusing it (classify's refuse-* ops, a new copy still in use, a final snapshot it cannot take),
// and that failure keeps its segment. A nested provider's own wrapper of a child's failure is not
// counted: the child's refusal is, in the child's block.
vi.mock('../../../src/deployment/rollback-executor/failed-line.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/rollback-executor/failed-line.js')>();
  const note = (logicalId: string, error: unknown) => {
    const run = hooks.runOf?.();
    const message = error instanceof Error ? error.message : String(error);
    if (hooks.inPlan || run === undefined || message.startsWith('Cannot revert nested stack ')) return;
    if (hooks.injected(error)) return;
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
  return {
    ...actual,
    printRollbackPlanSegments: async (ctx: Parameters<typeof actual.printRollbackPlanSegments>[0]) => {
      if (!hooks.printPlan) return;
      const planLogger = Object.create(ctx.logger as object) as typeof ctx.logger;
      (planLogger as { info: (m: unknown) => void }).info = (m: unknown) =>
        hooks.plan.push(...String(m).split('\n'));
      hooks.inPlan = true;
      try {
        await actual.printRollbackPlanSegments({ ...ctx, logger: planLogger });
      } finally {
        hooks.inPlan = false;
      }
    },
  };
});

import fc from 'fast-check';
import { build, topSpec, type Built } from './_repoint-oracle-scenarios.js';
import { rollbackCommand } from '../../../src/cli/commands/rollback.js';
import { NestedStackProvider } from '../../../src/provisioning/providers/nested-stack-provider.js';
import { getNestedRevertRun } from '../../../src/deployment/nested-child-journal.js';
import { getCurrentNestedStackContext } from '../../../src/provisioning/nested-stack-context.js';
import {
  liveFrom,
  makeBucket,
  makeProvider,
  deleteKind,
  isInjected,
  nestedDeleting,
  planDeletes,
  planNamesRefusal,
  planNamesRefusalReader,
  sentFrom,
  type Outcome,
  type SentDelete,
} from './_repoint-oracle-world.js';

type Scenario = Built;

async function runCommand(s: Scenario, printPlan: boolean): Promise<Outcome> {
  const deleted: SentDelete[] = [];
  const thrown: string[] = [];
  const errors: string[] = [];
  hooks.printPlan = printPlan;
  hooks.plan = [];
  hooks.injected = isInjected;
  const readDeletes: string[] = [];
  hooks.provider = makeProvider(s.world, deleted, errors, thrown, {
    resources: liveFrom(s.states),
    readDeletes,
  });
  hooks.refusals = [];
  hooks.runOf = getNestedRevertRun;
  hooks.stackOf = getCurrentNestedStackContext;
  const nested = new NestedStackProvider();
  const nestedUpdate = nested.update.bind(nested);
  const nestedCalls: string[] = [];
  nested.update = (...args: Parameters<typeof nested.update>) => {
    nestedCalls.push(`UPDATE ${args[0]} ${args[1]}`);
    return nestedUpdate(...args);
  };
  const nestedDelete = nested.delete.bind(nested);
  nested.delete = (...args: Parameters<typeof nested.delete>) => {
    const at = sentFrom(args[0], args[1]);
    deleted.push(at);
    return nestedDeleting.run(at, () => nestedDelete(...args));
  };
  hooks.nested = nested;
  const { backend } = makeBucket(s.states, s.journals);
  hooks.setup = {
    stateBackend: backend,
    lockManager: {
      acquireLockWithRetry: async () => true,
      acquireLock: async () => true,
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
  const refused = [...new Set(hooks.refusals.map((r) => `${r.stack}|${r.runId}|${r.code}|${r.detail}`))];
  return { deleted, thrown, refused, calls, plan: [...hooks.plan], errors, readDeletes };
}

/**
 * `ORACLE_STRICT_READER=1`: the plan's refusal line must also name the reader the run refused on.
 * Off by default: a worst case may name another reader of the same segment (seeds 2, 3, 5).
 */
const STRICT_READER = process.env['ORACLE_STRICT_READER'] === '1';

/** How many scenarios reached each outcome and generator dimension. */
const REACH = [
  'deleting',
  'refusing',
  'nestedDeletes',
  'delete:new',
  'delete:moved-off',
  'delete:created',
  'delete:made',
  'delete:nested-stack',
  'revertFailed:failed-ops',
  'revertFailed:nested-failed-replay',
  'R:updates-in-several-segments',
  'failed-op-over-older-update',
  'thrown:update',
  'thrown:create',
  'thrown:create-made',
  'thrown:delete',
  'thrown:replacement-recreate',
  'thrown:delete-first-recreate',
  'thrown:reader-update-beside-reversal',
] as const;
type Reach = (typeof REACH)[number];
const stats: { runs: number } & Record<Reach, number> = {
  runs: 0,
  ...(Object.fromEntries(REACH.map((k) => [k, 0])) as Record<Reach, number>),
};

const opsOf = (s: Scenario, stack: string, failed: boolean) =>
  (s.journals[stack]?.segments ?? []).flatMap((seg, i) =>
    (failed ? (seg.failedOperations ?? []) : seg.operations).map((op) => ({ op, i }))
  );

/** The dimensions this scenario reached, from its journals and what the run sent. */
function reached(s: Scenario, o: Outcome): Set<Reach> {
  const hit = new Set<Reach>();
  const touched = (id: string) =>
    o.calls.some((c) => c.split(' ')[1] === id) || o.deleted.some((d) => d.logicalId === id);
  if (o.deleted.length > 0) hit.add('deleting');
  if (o.refused.length > 0) hit.add('refusing');
  if (o.deleted.some((d) => d.logicalId.startsWith('K'))) hit.add('nestedDeletes');
  for (const d of o.deleted) {
    const kind = deleteKind(d, s.journals);
    if (!kind.startsWith('unknown')) hit.add(`delete:${kind}` as Reach);
    if (d.site === 'nested') hit.add('delete:nested-stack');
  }
  for (const stack of Object.keys(s.journals)) {
    const failed = opsOf(s, stack, true);
    const done = opsOf(s, stack, false);
    if (s.revertFailed && failed.length > 0) {
      hit.add('revertFailed:failed-ops');
      if (stack.includes('~') && failed.some(({ op }) => touched(op.logicalId))) {
        hit.add('revertFailed:nested-failed-replay');
      }
    }
    const rUpdates = new Set(
      done.filter(({ op }) => op.logicalId.endsWith('R') && op.changeType === 'UPDATE').map(({ i }) => i)
    );
    if (rUpdates.size >= 2) hit.add('R:updates-in-several-segments');
    if (failed.some(({ op, i }) => done.some((d) => d.i < i && d.op.logicalId === op.logicalId && d.op.changeType === 'UPDATE'))) {
      hit.add('failed-op-over-older-update');
    }
    for (const t of o.thrown) {
      const [on, id] = t.split(' ') as [string, string];
      hit.add(`thrown:${on}` as Reach);
      const replacement = done.find(({ op }) => op.logicalId === id && (op as { wasReplaced?: boolean }).wasReplaced);
      if (on.startsWith('create') && replacement) {
        hit.add('thrown:replacement-recreate');
        if ((replacement.op as { oldDeletedBeforeCreate?: boolean }).oldDeletedBeforeCreate) hit.add('thrown:delete-first-recreate');
      }
      if (on === 'update' && /^K*[ROB]$/.test(id) && o.calls.some((c) => /^\S+ K*[XG] /.test(c))) {
        hit.add('thrown:reader-update-beside-reversal');
      }
    }
  }
  return hit;
}

const deleteKey = (d: SentDelete) => `${d.stack}|${d.runId}|${d.logicalId}:${d.physicalId}|${d.site}`;

/** What the oracle finds wrong with one scenario: empty when the plan and the run agree. */
async function findings(s: Scenario): Promise<string[]> {
  const printed = await runCommand(s, true);
  const bare = await runCommand(s, false);
  stats.runs++;
  for (const k of reached(s, printed)) stats[k]++;
  const found: string[] = [];
  const byRow = new Map<string, { d: SentDelete; kind: string; ids: Set<string> }>();
  for (const d of printed.deleted) {
    const kind = deleteKind(d, s.journals);
    const at = `at ${d.stack}/${d.runId}`;
    if (kind.startsWith('unknown')) {
      found.push(`unclassified-delete ${d.logicalId}:${d.physicalId} ${at} from ${kind}`);
      continue;
    }
    const row = `${d.stack}|${d.runId}|${d.logicalId}|${kind}`;
    const entry = byRow.get(row) ?? { d, kind, ids: new Set<string>() };
    byRow.set(row, entry.ids.add(d.physicalId) && entry);
  }
  for (const { d, kind, ids } of byRow.values()) {
    const named = planDeletes(printed.plan, d, kind as Parameters<typeof planDeletes>[2]);
    const at = `at ${d.stack}/${d.runId}`;
    if (named === 0) found.push(`unplanned-${kind}-delete ${d.logicalId}:${[...ids].join(',')} ${at}`);
    else if (ids.size > named) {
      found.push(`uncounted-${kind}-delete ${d.logicalId}:${[...ids].join(',')} ${at} (plan names ${named})`);
    }
  }
  for (const r of printed.refused) {
    const [stack, runId, code, detail] = r.split('|') as [string, string, string, string];
    const [reader, target = ''] = detail.split('->') as [string, string?];
    const refusal = { stack, runId, code, reader, target };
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
  const key = (o: Outcome) =>
    JSON.stringify({
      deleted: o.deleted.map(deleteKey).sort(),
      thrown: [...o.thrown].sort(),
      refused: [...o.refused].sort(),
      calls: [...o.calls].sort(),
    });
  if (key(printed) !== key(bare)) found.push(`plan-changes-run ${key(bare)} -> ${key(printed)}`);
  // The copy a failed re-create made is deleted whatever reads its id (failures.ts), as on main.
  const made = new Set(
    printed.deleted.filter((d) => deleteKind(d, s.journals) === 'made').map((d) => `${d.stack}|${d.runId}|${d.logicalId}:${d.physicalId}`)
  );
  // A reader whose op the run skips as stale stays as AWS has it, as on main (replay-completed.ts).
  // So does a failed op the run leaves as-is without --revert-failed.
  const stale = new Set([
    ...printed.errors.flatMap((l) => /Skipping (\S+) — its physical id changed since the failed deploy/.exec(l)?.[1] ?? []),
    ...printed.plan.flatMap((l) => /^\s*- \(left as-is\) (\S+) \(/.exec(l)?.[1] ?? []),
  ]);
  for (const r of printed.readDeletes ?? []) {
    const [stack, runId, what, readers] = r.split('|') as [string, string, string, string];
    if (made.has(`${stack}|${runId}|${what}`)) continue;
    if (!readers.startsWith('owner ') && readers.split(',').every((id) => stale.has(id))) continue;
    found.push(
      readers.startsWith('owner ')
        ? `run-deletes-other-owner ${what} at ${stack}/${runId} held by ${readers.slice(6)}`
        : `run-deletes-live-read ${what} at ${stack}/${runId} read by ${readers}`
    );
  }
  return found;
}

/** Per dimension, the least share of scenarios that must reach it. */
const FLOORS: Record<Reach, number> = {
  deleting: 0.47,
  refusing: 0.13,
  nestedDeletes: 0.27,
  'delete:new': 0.05,
  'delete:moved-off': 0.1,
  'delete:created': 0.46,
  'delete:made': 0.01,
  'delete:nested-stack': 0.39,
  'revertFailed:failed-ops': 0.22,
  'revertFailed:nested-failed-replay': 0.03,
  'R:updates-in-several-segments': 0.08,
  'failed-op-over-older-update': 0.07,
  'thrown:update': 0.03,
  'thrown:create': 0.006,
  'thrown:create-made': 0.013,
  'thrown:delete': 0.02,
  'thrown:replacement-recreate': 0.016,
  'thrown:delete-first-recreate': 0.005,
  'thrown:reader-update-beside-reversal': 0.005,
};
const NESTED_ONLY = new Set<Reach>(['nestedDeletes', 'revertFailed:nested-failed-replay']);

const SEED = Number(process.env['ORACLE_SEED'] ?? 9562);
// ~4 ms a scenario (two command runs): 1000 stay well under the 30 s budget.
const RUNS = Number(process.env['ORACLE_RUNS'] ?? 1000);
const DEPTH = Number(process.env['ORACLE_DEPTH'] ?? 2);
const OUT = process.env['ORACLE_OUT'];
/**
 * Fail only on findings whose class matches: shrinks one class's counterexample. By default every
 * plan class; the run-side `run-deletes-*` classes main's run also hits in generated journals, so
 * they are compared against main's run in survey mode (`ORACLE_OUT` on both trees) and pinned by
 * the R1 and R2 shapes below.
 */
const CLASS = new RegExp(process.env['ORACLE_CLASS'] ?? '^(?!run-deletes-)');

describe('the rollback plan names every delete and refusal its run makes (#9562)', () => {
  it(
    'over generated journals, top-level and nested',
    async () => {
      if (OUT !== undefined) {
        // Survey mode: classify every failing scenario instead of stopping at the first.
        const { writeFileSync } = await import('node:fs');
        const samples = fc.sample(topSpec(DEPTH), { seed: SEED, numRuns: RUNS });
        const classes = new Map<string, { first: number; count: number; spec: unknown; found: string[] }>();
        const perSample: string[][] = [];
        for (const [i, spec] of samples.entries()) {
          const found = await findings(build(spec));
          perSample.push(found.some((f) => f.startsWith("run-")) ? [...found, JSON.stringify(spec)] : found);
          for (const f of new Set(found.map(classOf))) {
            const c = classes.get(f) ?? { first: i + 1, count: 0, spec, found };
            c.count++;
            classes.set(f, c);
          }
        }
        writeFileSync(OUT, JSON.stringify({ stats, classes: Object.fromEntries(classes), perSample }, null, 1));
        return;
      }
      for (const k of ['runs', ...REACH] as const) stats[k] = 0;
      await fc.assert(
        fc.asyncProperty(topSpec(DEPTH), async (spec) => {
          const s = build(spec);
          const found = (await findings(s)).filter((f) => CLASS.test(classOf(f)));
          expect(found, JSON.stringify(spec)).toEqual([]);
        }),
        { seed: SEED, numRuns: RUNS }
      );
      // Not vacuous: each dimension's floor is about half the rate a survey at seed 9562 saw.
      expect(stats.runs).toBe(RUNS);
      for (const [k, rate] of Object.entries(FLOORS) as Array<[Reach, number]>) {
        if (DEPTH === 0 && NESTED_ONLY.has(k)) continue;
        expect(stats[k], k).toBeGreaterThanOrEqual(Math.floor(RUNS * rate));
      }
    },
    600_000
  );
});

/** A finding's class: its kind and the depth it is at. */
function classOf(f: string): string {
  const [kind, what] = f.split(' ');
  if (kind === 'plan-changes-run') return kind;
  const id = what!.split(/[:>-]/)[0]!;
  const depth = /^K*/.exec(id)![0].length;
  const code = kind === 'unplanned-refusal' ? ` ${f.split(' ').at(-1)}` : '';
  return `${kind} depth=${depth} ${id.replace(/^K*/, '')}${code}`;
}

/**
 * The shrunk counterexamples of each class found on 408ff4852 (seed 9562), the hand-built D1, and the
 * run-side R1 and R2, which a run before their fix fails and main's run passes.
 * `PROBE_SPEC=<file> PROBE_OUT=<file>` dumps one spec's plan, run log and journals instead.
 */
const SHAPES: Array<[string, string]> = [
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
    "R1 (#9641): a created C waiting on R's moved-id cleanup reads X's new copy; X's delete-first reversal deleted it first",
    '{"stack":{"nSeg":1,"g":{"seg":0,"already":true},"held":false,"rows":[{"mode":"skip","reads":"G"}],"child":{"nSeg":1,"x":{"seg":0,"mode":"delete-first","recreateOld":true},"r":{"target":"C","custom":true,"place":"journaled-revert","seg":0,"moves":"fresh"},"c":{"seg":0},"held":false,"own":false,"rows":[null]}},"revertFailed":false}',
  ],
  [
    "R2 (#9641): Y's revert answers X's new physical id after X's delete was deferred; the deferred delete sent it anyway",
    '{"stack": {"nSeg": 1, "x": {"seg": 0, "mode": "create-first", "recreateOld": false}, "r": {"target": "X", "custom": true, "place": "journaled", "seg": 0, "moves": "fresh", "onNew": true}, "y": {"seg": 0}, "held": false, "rows": [null]}, "revertFailed": false}',
  ],
];

describe('the shapes the oracle found (#9562)', () => {
  it.each(SHAPES)('%s', async (_what, json) => {
    const file = process.env['PROBE_SPEC'];
    const fs = await import('node:fs');
    const s = build(JSON.parse(file ? fs.readFileSync(file, 'utf8') : json));
    if (process.env['PROBE_OUT'] !== undefined) {
      fs.writeFileSync(process.env['PROBE_OUT'], JSON.stringify({ out: await runCommand(s, true), s }, null, 1));
      return;
    }
    expect(await findings(s)).toEqual([]);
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
        for (const key of ['child', 'x', 'xu', 'g', 'a', 'b', 'c', 'y', 'r', 'ru', 'o', 'f', 'fail', 'childNew', 'prevDeps', 'held', 'own', 'rows', 'revertFailed']) {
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
  for (const key of ['x', 'xu', 'g', 'a', 'b', 'r', 'ru', 'f', 'childNew', 'prevDeps']) {
    const v = st[key] as { seg: number; more?: number[] } | undefined;
    if (v === undefined || v === null) continue;
    if (v.more) v.more = v.more.filter((m) => m !== k).map((m) => (m > k ? m - 1 : m));
    if (v.seg === k) delete st[key];
    else if (v.seg > k) v.seg--;
  }
}

/**
 * go-to-k/cdkd#9562 oracle: an in-memory bucket and an AWS fake for driving the real
 * `cdkd rollback` command (its plan, then its replay, the nested-stack provider's child reverts
 * included) over one journal. The journal methods are the real backend's, bound to this fake.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { vi, type Mock } from 'vite-plus/test';
import * as journalOps from '../../../src/state/s3-state-backend/rollback-journal.js';
import { getNestedRevertRun } from '../../../src/deployment/nested-child-journal.js';
import { getCurrentNestedStackContext } from '../../../src/provisioning/nested-stack-context.js';
import { markCreatedBeforeFailure } from '../../../src/provisioning/auxiliary-failure.js';
import { ProvisioningError } from '../../../src/utils/error-handler/base-errors.js';
import type { RollbackJournal, RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

export const REGION = 'us-east-1';

export interface AwsWorld {
  /** By logical id, the physical id a create answers. */
  createIds: Record<string, string>;
  /** By logical id, the id a custom resource's update answers instead of its own. */
  movesTo: Record<string, string>;
  /** By logical id, the attributes each update answers, in turn (the last repeats). */
  updateAttributes: Record<string, Array<Record<string, unknown>>>;
  /**
   * By logical id, the call AWS fails: `create-made` fails after the create returned, so the
   * error carries the id it made.
   */
  fails: Record<string, FailOn>;
}

export type FailOn = 'update' | 'create' | 'create-made' | 'delete';
export const INJECTED = 'OracleInjectedFailure';

/**
 * Which copy a Delete removes: the new copy, the old one, an id a revert moved off, a created
 * one, or the copy a failed re-create made.
 */
export type DeleteKind = 'new' | 'old' | 'moved-off' | 'created' | 'made';

/** One Delete the run sent: what it deleted, the replay block it was sent from, and its call site. */
export interface SentDelete {
  logicalId: string;
  physicalId: string;
  /** The stack whose journal the replay was replaying, and its segment's run. */
  stack: string;
  runId: string | undefined;
  /** The `src/` file that called the provider's delete (`nested` inside a nested stack's delete). */
  site: string;
}

/** Inside a nested stack's delete: the row of the parent's replay that sent it. */
export const nestedDeleting = new AsyncLocalStorage<SentDelete>();

function callSite(): string {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 40;
  const stack = new Error().stack ?? '';
  Error.stackTraceLimit = limit;
  for (const frame of stack.split('\n').slice(1)) {
    const m = /\/src\/(\S+?\.ts)/.exec(frame);
    if (m && !m[1]!.startsWith('provisioning/providers/nested-stack')) return m[1]!;
  }
  return 'unknown';
}

/** Where the replay is: the stack it replays and the segment's run (`S` at the top level). */
export function sentFrom(logicalId: string, physicalId: string): SentDelete {
  const outer = nestedDeleting.getStore();
  if (outer !== undefined) return { ...outer, site: 'nested' };
  return {
    logicalId,
    physicalId,
    stack: getCurrentNestedStackContext()?.parentStackName ?? 'S',
    runId: getNestedRevertRun()?.runId,
    site: callSite(),
  };
}

const RECREATE_SITES = [
  'deployment/rollback-executor/replay-revert.ts',
  'deployment/rollback-executor/replay-reverse-replacement/recreate.ts',
  'deployment/rollback-executor/replay-reverse-replacement/finish.ts',
];

/**
 * What a Delete removed, from its call site and the journal: a replacement's delete removes the
 * new copy unless the id it sent is the copy the op replaced.
 */
export function deleteKind(d: SentDelete, journals: Record<string, RollbackJournal>): DeleteKind | `unknown ${string}` {
  if (d.site === 'nested') return 'created';
  if (d.site.endsWith('replay-moved-id-cleanup.ts')) return 'moved-off';
  if (d.site.endsWith('replay-orphan-delete.ts') || d.site.endsWith('rollback-executor/replay-failed.ts')) return 'created';
  if (d.site.endsWith('replay-reverse-replacement/failures.ts')) return 'made';
  if (!RECREATE_SITES.includes(d.site)) return `unknown ${d.site}`;
  const ops = (journals[d.stack]?.segments ?? []).flatMap((s) => [...s.operations, ...(s.failedOperations ?? [])]);
  const old = ops.some(
    (o) =>
      o.logicalId === d.logicalId &&
      (o as { previousState?: ResourceState }).previousState?.physicalId === d.physicalId &&
      o.physicalId !== d.physicalId
  );
  const created = ops.some((o) => o.logicalId === d.logicalId && o.physicalId === d.physicalId);
  return old && !created ? 'old' : 'new';
}

function injected(world: AwsWorld, logicalId: string, verb: FailOn, resourceType: string, thrown: string[], madeId?: string): void {
  const on = world.fails[logicalId];
  if (on !== verb && !(verb === 'create' && on === 'create-made')) return;
  thrown.push(`${on} ${logicalId}`);
  const cause = Object.assign(new Error(`${INJECTED}: AWS failed the ${verb} of ${logicalId}`), {
    name: INJECTED,
    $fault: 'client',
    $metadata: { httpStatusCode: 400 },
  });
  const error = new ProvisioningError(cause.message, resourceType, logicalId, madeId, cause);
  throw on === 'create-made' && madeId !== undefined
    ? markCreatedBeforeFailure(error, logicalId, resourceType, madeId)
    : error;
}

/** Whether an error, or one it wraps, is a failure the fake AWS was told to make. */
export function isInjected(error: unknown): boolean {
  for (let e = error, i = 0; typeof e === 'object' && e !== null && i < 10; e = (e as { cause?: unknown }).cause, i++) {
    if (String((e as { message?: unknown }).message ?? '').includes(INJECTED)) return true;
  }
  return String(error).includes(INJECTED);
}

export interface Outcome {
  /** Every Delete sent, at any depth. */
  deleted: SentDelete[];
  /** Every call the fake AWS failed, as `<fail-on> <logicalId>`. */
  thrown: string[];
  /**
   * Every refusal the run made, as `<stack>|<run>|<code>|<detail>`: a newer-reader refusal's detail
   * is `<reader>-><target>`, any other's the first logical id its message names.
   */
  refused: string[];
  /** Every Update and Create the run sent, as `<verb> <logicalId> <physicalId?>`. */
  calls: string[];
  /** The plan's lines (empty when it was not printed). */
  plan: string[];
  /** Every error line the run logged. */
  errors: string[];
  /**
   * Each Delete of a physical id another live resource reads, or another logical id's resource now
   * holds: `<stack>|<run>|<id>:<physical>|<readers>` or `...|owner <id>`.
   */
  readDeletes?: string[];
}

const clone = <T>(v: T): T => structuredClone(v);

export function makeBucket(
  states: Record<string, StackState>,
  journals: Record<string, RollbackJournal>
) {
  const st: Record<string, StackState> = clone(states);
  const jr: Record<string, RollbackJournal> = clone(journals);
  const keyOf = (stack: string) => `journal/${stack}`;
  const backend: Record<string, unknown> = {
    prefix: 'cdkd',
    getRegistryMarker: vi.fn().mockResolvedValue(null),
    claimRegistryMarker: vi.fn().mockResolvedValue('claimed'),
    lockUnderPrefix: vi.fn().mockResolvedValue(false),
    listTopLevelPrefixes: vi.fn().mockResolvedValue([]),
    recordUnderPrefix: vi.fn().mockResolvedValue('absent'),
    listRawKeys: vi.fn().mockResolvedValue([]),
    ensureRetainedTombstone: vi.fn().mockResolvedValue(undefined),
    listStacks: vi.fn(async () => Object.keys(st).map((stackName) => ({ stackName, region: REGION }))),
    getState: vi.fn(async (name: string) =>
      st[name] === undefined
        ? null
        : { state: clone(st[name]), etag: '"e"', migrationPending: undefined }
    ),
    saveState: vi.fn(async (name: string, _r: string, state: StackState) => {
      st[name] = clone(state);
      return '"e"';
    }),
    readOwnStateWrite: vi.fn(async () => ({ kind: 'own', etag: '"e"' })),
    deleteState: vi.fn(async (name: string) => {
      delete st[name];
    }),
    stackRef: (stack: string) => stack,
    loadCreateTokenLedger: vi.fn().mockResolvedValue(null),
    saveCreateTokenLedger: vi.fn().mockResolvedValue(undefined),
    deleteCreateTokenLedger: vi.fn().mockResolvedValue(undefined),
    getRollbackJournalKey: keyOf,
    rollbackJournalKey: keyOf,
    loadRollbackJournal: vi.fn(async (name: string) => (jr[name] === undefined ? null : clone(jr[name]))),
    putRawObject: vi.fn(async (key: string, body: string) => {
      jr[key.slice('journal/'.length)] = JSON.parse(body) as RollbackJournal;
    }),
    deleteRollbackJournal: vi.fn(async (name: string) => {
      delete jr[name];
      return true;
    }),
  };
  for (const name of [
    'setRollbackJournalFailedOperations',
    'dropRollbackJournalFailedOperations',
    'rewriteRollbackJournalFailedOperations',
    'rewriteRollbackJournalOperations',
    'addRollbackJournalEvidence',
    'popRollbackJournalSegment',
    'dropRollbackJournalSegments',
  ] as const) {
    const fn = journalOps[name] as (...args: unknown[]) => unknown;
    backend[name] = vi.fn((...args: unknown[]) => fn.apply(backend, args));
  }
  for (const name of [
    'appendRollbackJournalSegment',
    'reduceRollbackJournalToFailedOperations',
    'markRollbackJournalSuperseded',
    'markRollbackJournalImported',
  ]) {
    backend[name] = () => {
      throw new Error(`${name} is not modelled by the oracle bucket`);
    };
  }
  return { backend, states: st, journals: jr };
}

/**
 * What AWS holds, by physical id: the logical id it was made for and the properties it was last
 * sent, which name the physical ids it reads.
 */
export type LiveResources = Map<string, { logicalId: string; properties: unknown }>;

/** Every record and listed copy of every stack, as live resources. */
export function liveFrom(states: Record<string, StackState>): LiveResources {
  const live: LiveResources = new Map();
  for (const state of Object.values(states)) {
    for (const [logicalId, r] of Object.entries(state.resources ?? {})) {
      if (typeof r?.physicalId === 'string') live.set(r.physicalId, { logicalId, properties: r.properties });
    }
    for (const row of state.supersededResources ?? []) {
      live.set(row.state.physicalId, { logicalId: row.logicalId, properties: row.state.properties });
    }
  }
  return live;
}

/** The other logical ids whose live resource reads `physicalId`. */
export function liveReadersOf(live: LiveResources, logicalId: string, physicalId: string): string[] {
  const needle = JSON.stringify(physicalId);
  return [...live.values()]
    .filter((r) => r.logicalId !== logicalId && JSON.stringify(r.properties ?? {}).includes(needle))
    .map((r) => r.logicalId)
    .sort();
}

/** The AWS fake: one provider for every non-nested type. */
export function makeProvider(
  world: AwsWorld,
  deleted: SentDelete[],
  log: string[] = [],
  thrown: string[] = [],
  live?: { resources: LiveResources; readDeletes: string[] }
): Record<string, Mock> {
  const updates: Record<string, number> = {};
  return {
    create: vi.fn(async (logicalId: string, resourceType: string, properties?: unknown) => {
      const physicalId = world.createIds[logicalId] ?? `${logicalId}-created`;
      if (world.fails[logicalId] === 'create-made') live?.resources.set(physicalId, { logicalId, properties });
      injected(world, logicalId, 'create', resourceType, thrown, physicalId);
      live?.resources.set(physicalId, { logicalId, properties });
      return { physicalId, attributes: {} };
    }),
    update: vi.fn(async (logicalId: string, physicalId: string, resourceType: string, properties?: unknown) => {
      injected(world, logicalId, 'update', resourceType, thrown);
      const n = (updates[logicalId] = (updates[logicalId] ?? 0) + 1);
      const to = world.movesTo[logicalId];
      if (to !== undefined && resourceType.startsWith('Custom::')) {
        live?.resources.set(to, { logicalId, properties });
        return { physicalId: to, wasReplaced: true, attributes: {}, oldPhysicalIdLeftForCleanup: true };
      }
      live?.resources.set(physicalId, { logicalId, properties });
      const list = world.updateAttributes[logicalId] ?? [];
      return { physicalId, wasReplaced: false, attributes: list[Math.min(n, list.length) - 1] ?? {} };
    }),
    delete: vi.fn(async (logicalId: string, physicalId: string, resourceType: string) => {
      const at = sentFrom(logicalId, physicalId);
      deleted.push(at);
      log.push(`DELETE ${logicalId}:${physicalId}`);
      if (live !== undefined) {
        const readers = liveReadersOf(live.resources, logicalId, physicalId);
        if (readers.length > 0) {
          live.readDeletes.push(`${at.stack}|${at.runId}|${logicalId}:${physicalId}|${readers.join(',')}`);
        }
        const owner = live.resources.get(physicalId)?.logicalId;
        if (owner !== undefined && owner !== logicalId) {
          live.readDeletes.push(`${at.stack}|${at.runId}|${logicalId}:${physicalId}|owner ${owner}`);
        }
      }
      injected(world, logicalId, 'delete', resourceType, thrown);
      live?.resources.delete(physicalId);
    }),
    getAttribute: vi.fn(),
  };
}

export const stackState = (stackName: string, resources: Record<string, ResourceState>, extra: Partial<StackState> = {}): StackState =>
  ({
    version: 19,
    stackName,
    region: REGION,
    resources,
    outputs: {},
    lastModified: 1,
    ...extra,
  }) as unknown as StackState;

export const journalOf = (stackName: string, segments: RollbackJournalSegment[]): RollbackJournal =>
  ({ journalVersion: 1, stackName, region: REGION, segments }) as RollbackJournal;

const REFUSAL = /Not rolling back this journal segment: (\S+), which a newer deploy wrote and its rollback left in state, depends on (\S+),/;

export const refusalsIn = (lines: string[]): string[] =>
  lines.flatMap((l) => {
    const m = REFUSAL.exec(l);
    return m ? [`${m[1]}->${m[2]}`] : [];
  });

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The deletes of each kind one plan line names for `logicalId`: one per row or clause. */
export function lineDeletes(line: string, logicalId: string): Record<DeleteKind, number> {
  const id = escape(logicalId);
  const n: Record<DeleteKind, number> = { new: 0, old: 0, 'moved-off': 0, created: 0, made: 0 };
  if (!new RegExp(`^\\s*- (?:\\([^)]*\\) )?(?:\\S+\\s+)?${id} \\(`).test(line)) return n;
  const count = (re: RegExp) => (line.match(re) ?? []).length;
  n.created =
    (new RegExp(`^\\s*- (?:\\([^)]*\\) )?delete\\s+${id} \\(`).test(line) ? 1 : 0) + count(/\bmay delete it\b/g);
  n.new = count(/\bdelete new\b|\bdelete the new one\b/g);
  n['moved-off'] = count(/the one it moves off is deleted|delete a physical id it moves off/g);
  n.made = count(/the copy a failed re-create made is deleted/g);
  return n;
}

/**
 * How many deletes of `logicalId` of `kind` the plan names in that stack's block of that segment
 * (every block of the stack when the run sent it outside a segment's replay).
 */
export function planDeletes(plan: string[], d: Pick<SentDelete, 'stack' | 'runId' | 'logicalId'>, kind: DeleteKind): number {
  const blocks = planBlocks(plan);
  return plan.reduce(
    (n, l, i) =>
      blocks[i]!.stack === d.stack && (d.runId === undefined || blocks[i]!.runId === d.runId)
        ? n + lineDeletes(l, d.logicalId)[kind]
        : n,
    0
  );
}

/** A refusal the run made: the stack it refused, and the deploy run of the segment. */
export interface RunRefusal {
  stack: string;
  runId: string | undefined;
  /** The refusal's error code (`ROLLBACK_SEGMENT_READ_BY_NEWER` for a newer-reader refusal). */
  code: string;
  reader: string;
  target: string;
}

/**
 * Each plan line's block: the stack whose journal it previews and the run of the top-level segment
 * it sits under (a nested preview replays its child's segments of that same run). A nested block
 * opens at its `nested stack <name> replays its own journal:` header and closes at the next row
 * indented less than its own rows (which sit at the header's indent).
 */
export function planBlocks(plan: string[]): Array<{ stack: string; runId: string | undefined }> {
  let runId: string | undefined;
  let open: Array<{ stack: string; rowIndent: number }> = [{ stack: 'S', rowIndent: 2 }];
  return plan.map((line) => {
    const segment = /^ {2}Segment \d+\/\d+ \(.*\brun (\S+?)\):/.exec(line);
    if (segment) {
      runId = segment[1];
      open = [{ stack: 'S', rowIndent: 2 }];
      return { stack: 'S', runId };
    }
    const header = /^( *)nested stack (\S+) replays its own journal:/.exec(line);
    if (header) {
      while (open.length > 1 && open[open.length - 1]!.rowIndent >= header[1]!.length) open.pop();
      const at = { stack: open[open.length - 1]!.stack, runId };
      open.push({ stack: header[2]!, rowIndent: header[1]!.length });
      return at;
    }
    const row = /^( *)- /.exec(line);
    if (row) while (open.length > 1 && open[open.length - 1]!.rowIndent > row[1]!.length) open.pop();
    return { stack: open[open.length - 1]!.stack, runId };
  });
}

/** A refusal mention the plan can make: a `(REFUSED)` row, a `be REFUSED` clause, `REFUSED if ...`. */
const PLAN_REFUSAL = /\(REFUSED\)|\bbe REFUSED\b|\bREFUSED (if|instead)\b/;
const NEWER_READER = 'ROLLBACK_SEGMENT_READ_BY_NEWER';

/**
 * Whether the plan shows a refusal in the same stack's block of the same segment. A newer-reader
 * refusal: a `REFUSED:` or `May be REFUSED at run time:` line, whichever reader it names (the run's
 * worst case may name another one). Any other: a row of the refused op's logical id that says it is
 * or may be REFUSED, or a `REFUSED:` line naming that id; the segment's newer-reader worst case is
 * another check and does not stand for it.
 */
export function planNamesRefusal(plan: string[], refusal: RunRefusal): boolean {
  const blocks = planBlocks(plan);
  const id = escape(refusal.reader);
  const row = new RegExp(`^\\s*- (?:\\([^)]*\\) )?(?:\\S+\\s+)?${id} \\(`);
  const line = new RegExp(`^ *(REFUSED|May be REFUSED at run time):.*\\b${id}\\b`);
  return plan.some(
    (l, i) =>
      blocks[i]!.stack === refusal.stack &&
      blocks[i]!.runId === refusal.runId &&
      (refusal.code === NEWER_READER
        ? /^ *(REFUSED|May be REFUSED at run time):/.test(l)
        : (row.test(l) && PLAN_REFUSAL.test(l)) || line.test(l))
  );
}

/** Whether that refusal line names the reader the run refused on, or a check a move decides. */
export function planNamesRefusalReader(plan: string[], refusal: RunRefusal): boolean {
  const blocks = planBlocks(plan);
  return plan.some(
    (l, i) =>
      blocks[i]!.stack === refusal.stack &&
      blocks[i]!.runId === refusal.runId &&
      /^ *(REFUSED|May be REFUSED at run time):/.test(l) &&
      (l.includes(`Not rolling back this journal segment: ${refusal.reader},`) ||
        /May be REFUSED at run time: (a resource this rollback may move|what an earlier row decided at run time leaves)/.test(l))
  );
}

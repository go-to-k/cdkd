/**
 * go-to-k/cdkd#9562 oracle: an in-memory bucket and an AWS fake for driving the real
 * `cdkd rollback` command (its plan, then its replay, the nested-stack provider's child reverts
 * included) over one journal. The journal methods are the real backend's, bound to this fake.
 */
import { vi, type Mock } from 'vite-plus/test';
import * as journalOps from '../../../src/state/s3-state-backend/rollback-journal.js';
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
}

/**
 * What each Delete the run sent was, from the run's own log around it: a created resource's delete,
 * the delete of an id a re-point moved off, or another (a replacement's copy).
 */
export function deleteKinds(log: string[]): Map<string, 'created' | 'moved-off' | 'other'> {
  const kinds = new Map<string, 'created' | 'moved-off' | 'other'>();
  log.forEach((line, i) => {
    const m = /^DELETE (\S+?):(.*)$/.exec(line);
    if (!m) return;
    const [, id, phys] = m;
    const before = log.slice(0, i).reverse().find((l) => l.startsWith('INFO '));
    const after = log.slice(i + 1).find((l) => l.startsWith('INFO '));
    kinds.set(
      `${id}:${phys}`,
      before?.includes(`Deleting created resource ${id} (`)
        ? 'created'
        : after?.includes(`${id}'s old physical id (${phys}) deleted`)
          ? 'moved-off'
          : 'other'
    );
  });
  return kinds;
}

/** Whether the plan names a delete of `logicalId` of the kind the run sent. */
export function planNamesDeleteOfKind(plan: string[], logicalId: string, kind: 'created' | 'moved-off' | 'other'): boolean {
  if (kind !== 'created' || planLeavesStackToRun(plan, logicalId)) return planNamesDelete(plan, logicalId);
  const id = escape(logicalId);
  const row = new RegExp(`^\\s*- (?:\\([^)]*\\) )?delete\\s+${id} \\(`);
  const worst = new RegExp(`^\\s*- \\(decided at run time\\) ${id} \\(.*may delete it`);
  return plan.some((l) => row.test(l) || worst.test(l));
}

export interface Outcome {
  /** Every S3 and AWS call the plan made (the oracle's `planCalls`). */
  planCalls?: string[];
  /** `<logicalId>:<physicalId>` of every Delete sent, at any depth. */
  deleted: string[];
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
  /** The journals as the run left them. */
  journals?: Record<string, RollbackJournal>;
  /** Top-level segments whose run found a newer reader. */
  readerHits?: number;
  /** The run and completed ops of the segment the run held, as JSON. */
  heldAt?: string;
  /** The ids the top-level run left unstepped, closed over its own order (`heldOrder`). */
  ranHeld?: string[];
  /** The top-level records as the held segment's completed ops start from (`heldOrder`). */
  heldStart?: Record<string, { properties?: unknown; dependencies?: string[] }>;
  /** `<logicalId>:<physicalId>` of each copy the top-level record lists after the run. */
  listedAfter?: string[];
  /** Saved dependencies of the copies still listed, keyed by logical and physical id. */
  listedReads?: Record<string, readonly string[]>;
  /** The top stack's surviving records, including refused readers. */
  resourcesAfter?: StackState['resources'] | undefined;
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

/** The AWS fake: one provider for every non-nested type. */
export function makeProvider(
  world: AwsWorld,
  deleted: string[],
  log: string[] = []
): Record<string, Mock> {
  const updates: Record<string, number> = {};
  return {
    create: vi.fn(async (logicalId: string) => ({
      physicalId: world.createIds[logicalId] ?? `${logicalId}-created`,
      attributes: {},
    })),
    update: vi.fn(async (logicalId: string, physicalId: string, resourceType: string) => {
      const n = (updates[logicalId] = (updates[logicalId] ?? 0) + 1);
      const to = world.movesTo[logicalId];
      if (to !== undefined && resourceType.startsWith('Custom::')) {
        return { physicalId: to, wasReplaced: true, attributes: {}, oldPhysicalIdLeftForCleanup: true };
      }
      const list = world.updateAttributes[logicalId] ?? [];
      return { physicalId, wasReplaced: false, attributes: list[Math.min(n, list.length) - 1] ?? {} };
    }),
    delete: vi.fn(async (logicalId: string, physicalId: string) => {
      deleted.push(`${logicalId}:${physicalId}`);
      log.push(`DELETE ${logicalId}:${physicalId}`);
    }),
    getAttribute: vi.fn(),
    // The plan's re-check of a failed create whose id came from its error (recheckFailedPlan).
    // Both verdicts the contract allows, by id, so the plan and the run see the same one.
    isSameResource: vi.fn(async (journaled: string) =>
      journaled.endsWith('-d1') ? ('different' as const) : ('unknown' as const)
    ),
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
// A top-level stack's hold names each reader as `R, which a newer deploy wrote ..., reads T`.
const HOLD_REASON = /(?:because |; )(\S+), which a newer deploy wrote and its rollback left in state, reads (\S+?)(?=;|$)/g;

export const refusalsIn = (lines: string[]): string[] =>
  lines.flatMap((l) => {
    const m = REFUSAL.exec(l);
    if (m) return [`${m[1]}->${m[2]}`];
    return HOLD_LINE.test(l) ? [...l.matchAll(HOLD_REASON)].map((h) => `${h[1]}->${h[2]}`) : [];
  });

/** A hold line: `HELD <ids>: left as ...` (sure) or `May be HELD at run time: <ids>: left as ...`. */
const HOLD_LINE = /^ *(HELD|May be HELD at run time:) (.+?): left as the newer deploy left them, because (.*)$/;
const UNDECIDED_MORE_TAIL = /; and (what an earlier row decided at run time leaves|a resource this rollback may move) may hold other operations of this segment(;|$)/;
/** A possible hold that names no ids: what a move or an earlier undecided row leaves decides them. */
const HOLD_UNNAMED = /^ *May be HELD at run time: (a resource this rollback may move|what an earlier row decided at run time leaves)/;

/** A plan line's hold: whether it is sure, the ids it holds (`all` when it names none), its readers. */
export function holdOf(line: string): { sure: boolean; ids: string[] | 'all'; readers: string[] } | undefined {
  const m = HOLD_LINE.exec(line);
  if (m) {
    const readers = [...m[3]!.matchAll(/(?:^|; )(?:the copy of )?(\S+?)(?:,| at )/g)].map((r) => r[1]!);
    // A line an undecided row or a move may widen names no closed set of ids.
    const ids = UNDECIDED_MORE_TAIL.test(line) ? ('all' as const) : m[2]!.split(', ');
    return { sure: m[1] === 'HELD', ids, readers };
  }
  return HOLD_UNNAMED.test(line) ? { sure: false, ids: 'all', readers: [] } : undefined;
}

/**
 * Whether the plan names a held op in the top-level block of its segment's run: a `HELD` or
 * `May be HELD at run time` line listing it, or one whose ops a move or an undecided row decides.
 */
export function planNamesHold(plan: string[], hold: { stack: string; runId: string | undefined; id: string }): boolean {
  const blocks = planBlocks(plan);
  return plan.some((l, i) => {
    const h = blocks[i]!.stack === hold.stack && blocks[i]!.runId === hold.runId ? holdOf(l) : undefined;
    return h !== undefined && (h.ids === 'all' || h.ids.includes(hold.id));
  });
}

/** The delete phrases the plan emits beside a row's own `delete` / `reverse-replace` action. */
const DELETE_WORDS = /\bdelete new\b|delete the new one|the one it moves off is deleted|may delete it/;
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Whether the plan leaves `logicalId`'s stack, or a stack above it, to the run without previewing
 * it. A nested id carries one `K` per level (`KB` is in `S~Child`), and no base id starts with one.
 */
export function planLeavesStackToRun(plan: string[], logicalId: string): boolean {
  const depth = /^K*/.exec(logicalId)![0].length;
  let stack = 'S';
  for (let level = 0; level < depth; level++) {
    stack = `${stack}~${'K'.repeat(level)}Child`;
    const line = `(nested stack ${stack}: its revert is decided at run time, so the plan does not preview it)`;
    if (plan.some((l) => l.trim() === line)) return true;
  }
  return false;
}

/** Whether the plan names a delete of `logicalId` in any segment, or leaves its stack to the run. */
export function planNamesDelete(plan: string[], logicalId: string): boolean {
  if (planLeavesStackToRun(plan, logicalId)) return true;
  const id = escape(logicalId);
  const row = new RegExp(`^\\s*- (?:\\([^)]*\\) )?(?:delete|reverse-replace)\\s+${id} \\(`);
  const named = new RegExp(`^\\s*- (?:\\([^)]*\\) )?(?:\\S+\\s+)?${id} \\(`);
  return plan.some((l) => row.test(l) || (named.test(l) && DELETE_WORDS.test(l)));
}

/**
 * How many deletes of `logicalId` the plan names, in any segment: one per delete row, and one per
 * delete clause of a row (a re-point line may name the new copy's delete and the moved-off one).
 */
export function planDeleteCount(plan: string[], logicalId: string): number {
  const id = escape(logicalId);
  const row = new RegExp(`^\\s*- (?:\\([^)]*\\) )?(?:delete|reverse-replace)\\s+${id} \\(`);
  const named = new RegExp(`^\\s*- (?:\\([^)]*\\) )?(?:\\S+\\s+)?${id} \\(`);
  let n = 0;
  for (const l of plan) {
    if (!named.test(l) && !row.test(l)) continue;
    const clauses = (l.match(/delete the new one|the one it moves off is deleted|may delete it/g) ?? []).length;
    n += (row.test(l) ? 1 : 0) + clauses || (DELETE_WORDS.test(l) ? 1 : 0);
  }
  return n;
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
  // A child's refusal line printed after a grandchild's rows reads as the grandchild's: credit it
  // only where it names this stack's reader, which no grandchild line names.
  return plan.some(
    (l, i) =>
      (blocks[i]!.stack === refusal.stack ||
        (blocks[i]!.stack.startsWith(`${refusal.stack}~`) &&
          /^ *(REFUSED|May be REFUSED at run time):/.test(l) &&
          l.includes(`Not rolling back this journal segment: ${refusal.reader},`))) &&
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

import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import type { ConsoleLogger } from '../../../utils/logger.js';
import type { FailedOpPlanItem } from '../../../deployment/rollback-executor.js';
import type { PlannedRepoints } from './preview-holds.js';
import type { PlannedGate } from './preview-left-live.js';

type ChildBackend = Pick<S3StateBackend, 'getState' | 'loadRollbackJournal'>;

/** One preview of one stack as main's walk made it: what it read, and each child it previewed. */
export interface Visit {
  /** The nested stack this visit previews. */
  readonly name?: string;
  read?: { state: Promise<unknown>; both: Promise<unknown> };
  readonly rechecks: Map<number, FailedOpPlanItem[]>;
  /** By row of this visit, the child preview main's walk made from it. */
  readonly children: Map<string, Visit>;
  /** Rows main's walk met twice here (one id journaled twice in a segment): no subtree is theirs. */
  readonly repeated: Set<string>;
}

export const newVisit = (name?: string): Visit => ({
  ...(name !== undefined && { name }),
  rechecks: new Map(),
  children: new Map(),
  repeated: new Set(),
});

/**
 * Main's walk (`recording`) reads, asks AWS and descends by main's rules, building a tree of
 * visits. The overlay then walks that tree with the gate and predictions on: it reads nothing,
 * and each visit sees only its own subtree.
 */
export class PlanWalk {
  readonly recording: boolean;
  readonly visit: Visit;
  /** The logger a re-check of AWS reports through: main's walk prints nothing else. */
  readonly logger: ConsoleLogger;

  constructor(recording: boolean, visit: Visit, logger: ConsoleLogger) {
    this.recording = recording;
    this.visit = visit;
    this.logger = logger;
  }

  /**
   * The walk into a row's child: main's rule in main's walk, the tree's answer in the overlay. A
   * row is its op's logical id: the overlay's view may order a segment's rows otherwise.
   */
  descend(row: string, mainReads: boolean, name: string): PlanWalk | undefined {
    if (!this.recording) {
      const child = this.visit.children.get(row);
      return child?.name === name ? new PlanWalk(false, child, this.logger) : undefined;
    }
    if (this.seen.has(row)) {
      this.visit.repeated.add(row);
      this.visit.children.delete(row);
    }
    this.seen.add(row);
    if (!mainReads) return undefined;
    const child = newVisit(name);
    if (!this.visit.repeated.has(row)) this.visit.children.set(row, child);
    return new PlanWalk(true, child, this.logger);
  }

  /** Main's walk notes a segment phase's rows first: one met twice is repeated, walked or not. */
  noteRows(rows: readonly string[]): void {
    if (!this.recording) return;
    const once = new Set<string>();
    for (const row of rows) {
      if (once.has(row)) {
        this.visit.repeated.add(row);
        this.visit.children.delete(row);
      }
      once.add(row);
    }
  }

  /** A row whose child preview the overlay cannot tell apart from another's: it shows none. */
  repeated(row: string): boolean {
    return this.visit.repeated.has(row);
  }

  private readonly seen = new Set<string>();

  /** Main's AWS re-check of a segment's failed plan, which the overlay reuses. */
  async recheck(
    segment: number,
    planned: FailedOpPlanItem[],
    ask: (() => Promise<FailedOpPlanItem[]>) | undefined
  ): Promise<FailedOpPlanItem[]> {
    if (!this.recording) return this.visit.rechecks.get(segment) ?? planned;
    if (ask === undefined) return planned;
    const out = await ask();
    this.visit.rechecks.set(segment, out);
    return out;
  }

  /** A child's state and journal reads, made once by main's walk; the overlay settles alike. */
  childRead<S, J>(
    read: () => { state: Promise<S>; both: Promise<[S, J]> }
  ): { state: Promise<S>; both: Promise<[S, J]> } {
    if (this.recording) this.visit.read = read();
    // Each pass gets its own copy: neither sees what the other's walk changes in them.
    const made = this.visit.read ?? NOT_READ;
    return {
      state: made.state.then((v) => structuredClone(v)),
      both: made.both.then((v) => structuredClone(v)),
    } as { state: Promise<S>; both: Promise<[S, J]> };
  }

  /** In main's walk, the plan's predictions and its gate say nothing. */
  silence(repoints: PlannedRepoints, gate: PlannedGate): void {
    if (!this.recording) return;
    Object.assign(repoints, {
      note: () => new Map(),
      readers: () => [],
      reaches: () => undefined,
      mayDecideNewerCheck: () => false,
    });
    Object.assign(gate, { held: () => new Set() });
  }
}

const refusedRead = (): Promise<never> =>
  Promise.reject(new Error("the plan reads nothing past main's walk"));

/** The overlay's backend: main's walk made every read, so any call here is a bug. */
export const NO_READS: ChildBackend = {
  getState: refusedRead as never,
  loadRollbackJournal: refusedRead as never,
};

const NOT_READ = (() => {
  const state = refusedRead();
  const both = refusedRead();
  state.catch(() => undefined);
  both.catch(() => undefined);
  return { state, both };
})();

/** A logger that prints nothing: main's walk's lines are the overlay's to print. */
export function silentLogger(logger: ConsoleLogger): ConsoleLogger {
  const quiet = Object.create(logger as object) as Record<string, unknown>;
  for (const level of ['debug', 'info', 'warn', 'error']) quiet[level] = () => undefined;
  return quiet as unknown as ConsoleLogger;
}

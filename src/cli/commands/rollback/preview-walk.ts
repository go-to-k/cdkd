import type { ResourceState } from '../../../types/state.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import type { ConsoleLogger } from '../../../utils/logger.js';
import type { FailedOpPlanItem } from '../../../deployment/rollback-executor.js';
import type { RevisionMoves } from '../../../deployment/rollback-executor/revision-readers.js';
import type { PlannedRepoints } from './preview-holds.js';
import type { PlannedGate } from './preview-left-live.js';

type ChildBackend = Pick<S3StateBackend, 'getState' | 'loadRollbackJournal'>;
type Outcome = { ok: true; value: unknown } | { ok: false; error: unknown };

/**
 * The plan runs twice. The first pass is main's walk: predictions and the gate off, it alone reads
 * S3 and asks AWS, and it records where it descends into a nested child. The second pass, with
 * both on, descends exactly there and is served every read the first made, so it reads nothing.
 */
export class PlanWalk {
  recording = true;
  private readonly descents = new Set<string>();
  private readonly reads = new Map<string, Outcome[]>();
  private readonly rechecks = new Map<string, FailedOpPlanItem[]>();
  /** The first pass's child maps, carried across calls as the second pass's are. */
  readonly childViews = new Map<string, Record<string, ResourceState>>();
  readonly childMoves = new Map<string, RevisionMoves>();

  /** The logger a re-check of AWS reports through: the first pass prints nothing else. */
  readonly logger: ConsoleLogger;

  constructor(logger: ConsoleLogger) {
    this.logger = logger;
  }

  /** Main's rule decides in the first pass; the second descends where the first did. */
  descend(key: string, mainReads: boolean): boolean {
    if (!this.recording) return this.descents.has(key);
    if (mainReads) this.descents.add(key);
    return mainReads;
  }

  /** The first pass's AWS re-check of a segment's failed plan, which the second reuses. */
  async recheck(
    key: string,
    planned: FailedOpPlanItem[],
    ask: (() => Promise<FailedOpPlanItem[]>) | undefined
  ): Promise<FailedOpPlanItem[]> {
    if (!this.recording) return this.rechecks.get(key) ?? planned;
    if (ask === undefined) return planned;
    const out = await ask();
    this.rechecks.set(key, out);
    return out;
  }

  /** A backend that reads in the first pass and answers the second from what it read. */
  backend(real: ChildBackend): ChildBackend {
    const call = (key: string, read: () => Promise<unknown>): Promise<never> => {
      if (this.recording) {
        const queue = this.reads.get(key) ?? [];
        this.reads.set(key, queue);
        return read().then(
          (value) => {
            queue.push({ ok: true, value: structuredClone(value) });
            return value as never;
          },
          (error: unknown) => {
            queue.push({ ok: false, error });
            throw error;
          }
        );
      }
      const seen = this.reads.get(key)?.shift();
      if (seen === undefined) return read() as Promise<never>;
      return seen.ok
        ? Promise.resolve(structuredClone(seen.value) as never)
        : Promise.reject(seen.error as Error);
    };
    return {
      getState: ((name: string, region: string, options?: object) =>
        call(`getState|${name}|${region}`, () =>
          real.getState(name, region, options as never)
        )) as ChildBackend['getState'],
      loadRollbackJournal: ((name: string, region: string) =>
        call(`loadRollbackJournal|${name}|${region}`, () =>
          real.loadRollbackJournal(name, region)
        )) as ChildBackend['loadRollbackJournal'],
    };
  }

  /** In the first pass, the plan's predictions and its gate say nothing. */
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

/** A logger that prints nothing: the first pass's own lines are the second's to print. */
export function silentLogger(logger: ConsoleLogger): ConsoleLogger {
  const quiet = Object.create(logger as object) as Record<string, unknown>;
  for (const level of ['debug', 'info', 'warn', 'error']) quiet[level] = () => undefined;
  return quiet as unknown as ConsoleLogger;
}

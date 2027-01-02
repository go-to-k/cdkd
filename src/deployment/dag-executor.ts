import { AsyncLocalStorage } from 'node:async_hooks';
import { getLogger } from '../utils/logger.js';
import { phaseTimingsEnabled, recordPhase } from '../utils/phase-timings.js';
import { safeMsg } from '../utils/display-safe.js';

export type DagNodeState = 'pending' | 'running' | 'completed' | 'failed' | 'skipped';

export interface DagNode<T = unknown> {
  id: string;
  dependencies: Set<string>;
  state: DagNodeState;
  data: T;
}

export interface DagExecuteOptions {
  continueAfterFailure?: boolean;
}

const STOPPED_BY_SIBLING = Symbol.for('cdkd.stoppedBySibling');

/** For a node that stops because another one failed: its error is never reported as the cause. */
export function markStoppedBySibling<E extends Error>(error: E): E {
  return Object.defineProperty(error, STOPPED_BY_SIBLING, { value: true });
}

function isStoppedBySibling(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 10 && current instanceof Error; depth++) {
    if (STOPPED_BY_SIBLING in current) return true;
    current = current.cause;
  }
  return false;
}

export class DagExecutor<T = unknown> {
  private nodes = new Map<string, DagNode<T>>();
  private logger = getLogger().child('DagExecutor');

  private priorityById: Map<string, number> | null = null;

  private readonly timingScope: string | undefined;

  private hold:
    | {
        isGate: (node: DagNode<T>) => boolean;
        released: Set<string>;
        opened: Promise<void>;
        open: () => void;
        isOpen: boolean;
      }
    | undefined;

  /**
   * A release can come from a nested child's engine, so re-dispatch in `execute`'s own async
   * context, not the caller's.
   */
  private redispatch: (() => void) | undefined;

  constructor(timingScope?: string) {
    this.timingScope = timingScope;
  }

  add(node: DagNode<T>): void {
    this.nodes.set(node.id, node);
  }

  holdUntilReleased(isGate: (node: DagNode<T>) => boolean): void {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    this.hold = { isGate, released: new Set(), opened, open, isOpen: false };
  }

  releaseGate(id: string): void {
    const hold = this.hold;
    if (hold === undefined || hold.isOpen) return;
    const node = this.nodes.get(id);
    if (node === undefined || !hold.isGate(node)) return;
    hold.released.add(id);
    this.redispatch?.();
  }

  holdOpened(): Promise<void> {
    return this.hold?.opened ?? Promise.resolve();
  }

  private holdVerdict(): { verdict: 'open' | 'closed' | 'failed'; passes: Set<string> } {
    const hold = this.hold;
    const passes = new Set<string>();
    if (hold === undefined || hold.isOpen) return { verdict: 'open', passes };
    let verdict: 'open' | 'closed' | 'failed' = 'open';
    const walk = (id: string): void => {
      if (passes.has(id)) return;
      passes.add(id);
      for (const dep of this.nodes.get(id)?.dependencies ?? []) {
        if (this.nodes.has(dep)) walk(dep);
      }
    };
    for (const node of this.nodes.values()) {
      if (!hold.isGate(node)) continue;
      walk(node.id);
      if (hold.released.has(node.id)) continue;
      // No early exit: `passes` must hold every gate's dependencies.
      if (node.state === 'failed' || node.state === 'skipped') verdict = 'failed';
      else if (node.state !== 'completed' && verdict === 'open') verdict = 'closed';
    }
    if (verdict === 'failed') return { verdict, passes };
    if (verdict === 'open') {
      hold.isOpen = true;
      hold.open();
    }
    return { verdict, passes };
  }

  private computePriorities(): Map<string, number> {
    if (this.priorityById) return this.priorityById;

    const dependentsOf = new Map<string, Set<string>>();
    for (const node of this.nodes.values()) {
      for (const depId of node.dependencies) {
        if (!this.nodes.has(depId)) continue;
        let set = dependentsOf.get(depId);
        if (!set) {
          set = new Set<string>();
          dependentsOf.set(depId, set);
        }
        set.add(node.id);
      }
    }

    const memo = new Map<string, Set<string>>();
    const visiting = new Set<string>();
    const collect = (id: string): Set<string> => {
      const cached = memo.get(id);
      if (cached) return cached;
      const acc = new Set<string>();
      if (visiting.has(id)) return acc;
      visiting.add(id);
      for (const dependent of dependentsOf.get(id) ?? []) {
        acc.add(dependent);
        for (const t of collect(dependent)) acc.add(t);
      }
      visiting.delete(id);
      memo.set(id, acc);
      return acc;
    };

    const priorities = new Map<string, number>();
    for (const id of this.nodes.keys()) priorities.set(id, collect(id).size);
    this.priorityById = priorities;
    return priorities;
  }

  has(id: string): boolean {
    return this.nodes.has(id);
  }

  size(): number {
    return this.nodes.size;
  }

  values(): IterableIterator<DagNode<T>> {
    return this.nodes.values();
  }

  async execute(
    concurrency: number,
    fn: (node: DagNode<T>) => Promise<void>,
    cancelled: () => boolean = () => false,
    options: DagExecuteOptions = {}
  ): Promise<void> {
    let active = 0;
    const errors: Array<{ id: string; error: unknown }> = [];
    const halted = (): boolean =>
      cancelled() || (errors.length > 0 && options.continueAfterFailure !== true);
    const priority = this.computePriorities();
    const timingScope = phaseTimingsEnabled() ? this.timingScope : undefined;
    const readySince = new Map<string, number>();

    return new Promise<void>((resolve, reject) => {
      const dispatch = (): void => {
        let hold!: ReturnType<DagExecutor<T>['holdVerdict']>;
        let changed = true;
        while (changed) {
          changed = false;
          hold = this.holdVerdict();
          for (const node of this.nodes.values()) {
            if (node.state !== 'pending') continue;
            if (hold.verdict === 'failed' && !hold.passes.has(node.id)) {
              node.state = 'skipped';
              changed = true;
              this.logger.debug(safeMsg`Skipped ${node.id}: a nested stack it waited on failed`);
              continue;
            }
            const hasFailedDep = [...node.dependencies].some((depId) => {
              const dep = this.nodes.get(depId);
              return dep && (dep.state === 'failed' || dep.state === 'skipped');
            });
            if (hasFailedDep) {
              node.state = 'skipped';
              changed = true;
              this.logger.debug(`Skipped ${node.id}: dependency failed or was skipped`);
            }
          }
        }

        const ready: DagNode<T>[] = [];
        for (const node of this.nodes.values()) {
          if (node.state !== 'pending') continue;
          if (hold.verdict === 'closed' && !hold.passes.has(node.id)) continue;
          const depsReady = [...node.dependencies].every((depId) => {
            const dep = this.nodes.get(depId);
            return !dep || dep.state === 'completed';
          });
          if (depsReady) ready.push(node);
        }

        ready.sort((a, b) => (priority.get(b.id) ?? 0) - (priority.get(a.id) ?? 0));
        if (timingScope !== undefined) {
          const now = performance.now();
          for (const node of ready) if (!readySince.has(node.id)) readySince.set(node.id, now);
        }

        if (!halted()) {
          for (const node of ready) {
            if (active >= concurrency) break;
            node.state = 'running';
            active++;
            if (timingScope !== undefined) {
              recordPhase(
                timingScope,
                'ready, waiting for a --concurrency slot',
                performance.now() - (readySince.get(node.id) ?? performance.now()),
                node.id
              );
            }

            fn(node)
              .then(() => {
                node.state = 'completed';
              })
              .catch((error) => {
                node.state = 'failed';
                errors.push({ id: node.id, error });
              })
              .finally(() => {
                active--;
                dispatch();
              });
          }
        }

        if (active === 0) {
          // Reject only after all in-flight nodes settle: the caller needs their successes for
          // state save and rollback.
          if (errors.length > 0) {
            this.redispatch = undefined;
            reject((errors.find((e) => !isStoppedBySibling(e.error)) ?? errors[0]!).error);
            return;
          }
          const stillPending = [...this.nodes.values()].some((n) => n.state === 'pending');
          if (stillPending && !cancelled()) {
            const pending = [...this.nodes.values()]
              .filter((n) => n.state === 'pending')
              .map((n) => n.id);
            this.redispatch = undefined;
            reject(
              new Error(
                `Deadlock detected: ${pending.length} node(s) stuck with unresolvable dependencies (${pending.join(', ')})`
              )
            );
            return;
          }
          this.redispatch = undefined;
          resolve();
        }
      };

      const ownContext = AsyncLocalStorage.snapshot();
      this.redispatch = () => ownContext(dispatch);
      dispatch();
    });
  }
}

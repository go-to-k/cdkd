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

/**
 * Event-driven DAG executor with bounded concurrency.
 *
 * Dispatches a node as soon as ALL of its dependencies are completed —
 * unlike level-synchronized execution, downstream work does not wait for
 * unrelated siblings in the same "level" to finish.
 *
 * Failure handling:
 * - A failed node marks its transitive downstream as 'skipped' (not started)
 * - In-flight nodes drain naturally; no new dispatch after first failure.
 *   The executor enforces this itself from the first rejection it records
 *   (go-to-k/cdkd#7540), whether or not the caller's cancelled() turns true;
 *   a node left undispatched this way stays 'pending'. A caller whose nodes
 *   are independent best-effort work (`cdkd destroy`'s deletes, the deploy's
 *   cleanup pass) opts out with `continueAfterFailure`: independent nodes
 *   still run, and only the failed node's downstream is skipped.
 * - On drain, rejects with the FIRST failure (matches prior behavior)
 *
 * Cancellation:
 * - When cancelled() returns true, no new nodes are started.
 *   In-flight nodes complete normally. After drain, resolves cleanly
 *   if no errors — caller is responsible for translating cancellation
 *   into a thrown error (e.g., InterruptedError on SIGINT).
 *
 * Dependencies pointing to nodes outside the registered set are treated
 * as already-completed (e.g., NO_CHANGE resources excluded from the DAG).
 */
export interface DagExecuteOptions {
  /**
   * go-to-k/cdkd#7540: keep dispatching nodes the failure does not reach
   * after a node rejects (its downstream is still skipped, and `execute`
   * still rejects with the first failure once everything settled). Off by
   * default: the first rejection stops new dispatch.
   */
  continueAfterFailure?: boolean;
}

export class DagExecutor<T = unknown> {
  private nodes = new Map<string, DagNode<T>>();
  private logger = getLogger().child('DagExecutor');

  /**
   * Per-node scheduling priority = number of transitive dependents (how many
   * other registered nodes ultimately wait on this one). Computed once, lazily,
   * on the first dispatch and cached for the run.
   *
   * The ready set is ordered by this priority (descending) so bottleneck-feeding
   * resources on the critical path start as early as their deps allow, instead
   * of in template logical-id (node insertion) order.
   *
   * Motivation: a zero-dependency `AWS::EC2::EIP` was starting 28th of 43 in a
   * VPC deploy because it sorts late by logical id, which pushed its dependent
   * NAT Gateway (a ~2 min AWS-side create) to the tail of the run. Front-loading
   * by transitive-dependent count starts the EIP -> NAT chain immediately so the
   * long NAT wait overlaps the rest of the stack — the effect CloudFormation's
   * parallel walk already achieves. Ties keep insertion order (stable sort).
   */
  private priorityById: Map<string, number> | null = null;

  /**
   * go-to-k/cdkd#5209: the `CDKD_PHASE_TIMINGS` scope a run's slot waits are
   * reported under — how long each node sat READY (every dependency done)
   * before a `concurrency` slot freed. Unset, nothing is recorded.
   */
  private readonly timingScope: string | undefined;

  /**
   * go-to-k/cdkd#7312: a HOLD. While it is closed, a pending node that is
   * neither a gate node (`isGate`) nor a transitive dependency of one is not
   * dispatched. Gates and their dependencies are read from the registered
   * nodes at each dispatch, so a node added during the run (a lost child, a
   * promoted reader) is held too unless a gate waits on it. The hold opens
   * once every gate node is released ({@link releaseGate}) or completed, and
   * stays open; a gate node that fails or is skipped unreleased skips the held
   * nodes instead. Unset, nothing is held.
   */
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
   * Re-runs the dispatch loop of the `execute` in progress, in that
   * `execute`'s own async context: a release arrives from inside a nested
   * child's engine, whose stack scope a dispatched node must not inherit.
   */
  private redispatch: (() => void) | undefined;

  constructor(timingScope?: string) {
    this.timingScope = timingScope;
  }

  add(node: DagNode<T>): void {
    this.nodes.set(node.id, node);
  }

  /** go-to-k/cdkd#7312: install the hold (see {@link hold}). Set before {@link execute}. */
  holdUntilReleased(isGate: (node: DagNode<T>) => boolean): void {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    this.hold = { isGate, released: new Set(), opened, open, isOpen: false };
  }

  /** go-to-k/cdkd#7312: the gate node `id` no longer holds anything back. */
  releaseGate(id: string): void {
    const hold = this.hold;
    if (hold === undefined || hold.isOpen) return;
    const node = this.nodes.get(id);
    if (node === undefined || !hold.isGate(node)) return;
    hold.released.add(id);
    this.redispatch?.();
  }

  /**
   * go-to-k/cdkd#7312: resolves once the hold opens (every gate node released,
   * or settled without failing); at once when nothing is held. Never resolves
   * when a gate node fails first.
   */
  holdOpened(): Promise<void> {
    return this.hold?.opened ?? Promise.resolve();
  }

  /**
   * The hold's verdict, plus the ids it lets through while closed (the gate
   * nodes and everything they transitively depend on).
   */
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
      // Finish the walk first: `passes` must hold every gate's dependencies.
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

  /**
   * Compute the transitive-dependent count for every node, once. A node's
   * dependents are the registered nodes that list it in their `dependencies`;
   * the transitive count is the size of the union of its direct dependents and
   * all of theirs. Memoized per node; a cycle guard keeps a malformed graph
   * from recursing forever (the executor itself rejects on deadlock later).
   */
  private computePriorities(): Map<string, number> {
    if (this.priorityById) return this.priorityById;

    // Reverse adjacency: dependentsOf[dep] = nodes that depend on `dep`.
    const dependentsOf = new Map<string, Set<string>>();
    for (const node of this.nodes.values()) {
      for (const depId of node.dependencies) {
        if (!this.nodes.has(depId)) continue; // external-to-DAG dep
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
      if (visiting.has(id)) return acc; // cycle guard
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
    // go-to-k/cdkd#7540: the first rejection halts new dispatch, as
    // cancelled() does, unless the caller continues past failures.
    const halted = (): boolean =>
      cancelled() || (errors.length > 0 && options.continueAfterFailure !== true);
    const priority = this.computePriorities();
    const timingScope = phaseTimingsEnabled() ? this.timingScope : undefined;
    // When each pending node was first seen ready (timing only).
    const readySince = new Map<string, number>();

    return new Promise<void>((resolve, reject) => {
      const dispatch = (): void => {
        // Mark nodes whose dependencies failed/skipped as skipped — to a
        // fixed point, so transitive dependents propagate within a single
        // dispatch (e.g., A→B→C where A failed must mark BOTH B and C as
        // skipped, regardless of node insertion order).
        // go-to-k/cdkd#7312: held nodes wait for the gate, and are skipped
        // (with what depends on them) when a gate node failed before
        // releasing them.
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

        // Find ready nodes (deps completed or external-to-DAG).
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

        // Order the ready set longest-pole-first: a node blocking more
        // transitive dependents starts before a leaf. Array.sort is stable, so
        // nodes of equal priority keep their insertion (template) order.
        ready.sort((a, b) => (priority.get(b.id) ?? 0) - (priority.get(a.id) ?? 0));
        if (timingScope !== undefined) {
          const now = performance.now();
          for (const node of ready) if (!readySince.has(node.id)) readySince.set(node.id, now);
        }

        // Dispatch up to concurrency limit, unless cancellation was requested
        // or a node already failed.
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
          // Drain-before-reject guarantee: we only reach this point after every
          // in-flight node has settled (success OR failure), because each fn()
          // promise's .finally() decrements `active` and re-runs dispatch. So
          // when a node fails early, sibling nodes already running are allowed
          // to complete normally — their successful completion is visible to
          // the caller (e.g., for state-save and rollback bookkeeping) BEFORE
          // execute() rejects. Don't change to "reject as soon as errors[] is
          // non-empty" without revisiting the deploy-engine catch path.
          if (errors.length > 0) {
            this.redispatch = undefined;
            reject(errors[0]!.error);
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

      // go-to-k/cdkd#7312: a release re-dispatches in THIS context.
      const ownContext = AsyncLocalStorage.snapshot();
      this.redispatch = () => ownContext(dispatch);
      dispatch();
    });
  }
}

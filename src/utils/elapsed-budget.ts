/** Monotonic, not `Date.now()`: an NTP step would stretch or drain the budget. */
export const monotonicNowMs: () => number =
  typeof globalThis.performance?.now === 'function'
    ? () => globalThis.performance.now()
    : () => Date.now();

export class ElapsedBudget {
  readonly totalMs: number;
  private readonly clock: () => number;
  private readonly startedAt: number;

  constructor(totalMs: number, clock: () => number = monotonicNowMs) {
    if (!Number.isFinite(totalMs) || totalMs <= 0) {
      throw new RangeError(
        `ElapsedBudget: totalMs must be a positive finite number (got ${totalMs})`
      );
    }
    this.totalMs = totalMs;
    this.clock = clock;
    this.startedAt = clock();
  }

  elapsedMs(): number {
    return Math.max(0, this.clock() - this.startedAt);
  }

  remainingMs(): number {
    return Math.max(0, this.totalMs - this.elapsedMs());
  }

  isExhausted(): boolean {
    return this.remainingMs() <= 0;
  }

  /**
   * `minAttempts` defaults to 1 so a spent budget still polls once before reporting "did not
   * settle".
   */
  attemptsWithin(cap: number, perAttemptMs: number, minAttempts = 1): number {
    if (!Number.isFinite(cap) || cap <= 0) return 0;
    // An unusable per-attempt cost must fail closed to the floor, not grant the full cap.
    if (!Number.isFinite(perAttemptMs) || perAttemptMs <= 0) {
      return Math.min(minAttempts, cap);
    }
    const affordable = Math.floor(this.remainingMs() / perAttemptMs);
    return Math.max(Math.min(minAttempts, cap), Math.min(cap, affordable));
  }
}

/**
 * Release only on a terminal outcome, never between retries; keys must be scoped (e.g. by region)
 * so resources cannot share a budget.
 */
export class ElapsedBudgetRegistry {
  private readonly budgets = new Map<string, ElapsedBudget>();

  acquire(
    key: string,
    totalMs: number,
    clock: () => number = monotonicNowMs,
    reuseWithinMs?: number
  ): ElapsedBudget {
    const existing = this.budgets.get(key);
    if (existing) {
      const stale = reuseWithinMs !== undefined && existing.elapsedMs() > reuseWithinMs;
      if (!stale) return existing;
      this.budgets.delete(key);
    }
    const created = new ElapsedBudget(totalMs, clock);
    this.budgets.set(key, created);
    return created;
  }

  release(key: string): void {
    this.budgets.delete(key);
  }

  get size(): number {
    return this.budgets.size;
  }

  clear(): void {
    this.budgets.clear();
  }
}

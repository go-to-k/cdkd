import { describe, it, expect } from 'vite-plus/test';
import {
  ElapsedBudget,
  ElapsedBudgetRegistry,
  monotonicNowMs,
} from '../../../src/utils/elapsed-budget.js';

function fakeClock(): { now: () => number; advance: (ms: number) => void } {
  let t = 1_000_000;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

describe('ElapsedBudget', () => {
  it('reports the whole total as remaining before any time passes', () => {
    const clock = fakeClock();
    const budget = new ElapsedBudget(60_000, clock.now);

    expect(budget.totalMs).toBe(60_000);
    expect(budget.elapsedMs()).toBe(0);
    expect(budget.remainingMs()).toBe(60_000);
    expect(budget.isExhausted()).toBe(false);
  });

  it('drains as the clock moves and never reports negative remaining', () => {
    const clock = fakeClock();
    const budget = new ElapsedBudget(60_000, clock.now);

    clock.advance(45_000);
    expect(budget.remainingMs()).toBe(15_000);
    expect(budget.isExhausted()).toBe(false);

    clock.advance(60_000);
    expect(budget.remainingMs()).toBe(0);
    expect(budget.isExhausted()).toBe(true);
  });

  it('treats a clock that steps BACKWARDS as zero elapsed, never as extra budget', () => {
    let t = 1_000_000;
    const budget = new ElapsedBudget(60_000, () => t);
    t -= 5_000;

    expect(budget.elapsedMs()).toBe(0);
    expect(budget.remainingMs()).toBe(60_000);
  });

  it('refuses a non-positive or non-finite total', () => {
    expect(() => new ElapsedBudget(0)).toThrow(RangeError);
    expect(() => new ElapsedBudget(-1)).toThrow(RangeError);
    expect(() => new ElapsedBudget(Number.NaN)).toThrow(RangeError);
    expect(() => new ElapsedBudget(Number.POSITIVE_INFINITY)).toThrow(RangeError);
  });

  describe('attemptsWithin', () => {
    it('returns the caller`s own cap while the budget can afford it', () => {
      const clock = fakeClock();
      const budget = new ElapsedBudget(60_000, clock.now);

      expect(budget.attemptsWithin(10, 1_200)).toBe(10);
    });

    it('clamps to what the REMAINING budget affords', () => {
      const clock = fakeClock();
      const budget = new ElapsedBudget(60_000, clock.now);
      clock.advance(48_000);

      expect(budget.attemptsWithin(900, 1_200)).toBe(10);
    });

    it('still grants ONE poll when the budget is spent', () => {
      const clock = fakeClock();
      const budget = new ElapsedBudget(60_000, clock.now);
      clock.advance(120_000);

      expect(budget.isExhausted()).toBe(true);
      expect(budget.attemptsWithin(900, 1_200)).toBe(1);
    });

    it('never exceeds the cap, even for a cap below the one-poll floor', () => {
      const clock = fakeClock();
      const budget = new ElapsedBudget(60_000, clock.now);
      clock.advance(120_000);

      expect(budget.attemptsWithin(0, 1_200)).toBe(0);
    });

    it('fails CLOSED on an unusable per-attempt cost — the floor, not the cap', () => {
      const budget = new ElapsedBudget(60_000, fakeClock().now);
      expect(budget.attemptsWithin(900, 0)).toBe(1);
      expect(budget.attemptsWithin(900, Number.NaN)).toBe(1);
      expect(budget.attemptsWithin(900, Number.POSITIVE_INFINITY)).toBe(1);
      expect(budget.attemptsWithin(900, -5)).toBe(1);
      expect(budget.attemptsWithin(0, Number.NaN)).toBe(0);
    });

    it('defaults to a MONOTONIC clock rather than the wall clock', () => {
      expect(monotonicNowMs).not.toBe(Date.now);
      const before = monotonicNowMs();
      expect(Number.isFinite(before)).toBe(true);
      expect(monotonicNowMs()).toBeGreaterThanOrEqual(before);
    });
  });
});

describe('ElapsedBudgetRegistry', () => {
  it('REUSES the entry on re-acquire, so a re-entry cannot restart the clock', () => {
    const clock = fakeClock();
    const registry = new ElapsedBudgetRegistry();

    const first = registry.acquire('orders-table', 60_000, clock.now);
    clock.advance(50_000);

    const second = registry.acquire('orders-table', 60_000, clock.now);
    expect(second).toBe(first);
    expect(second.remainingMs()).toBe(10_000);
  });

  it('keys by resource, so a concurrent sibling gets its OWN allowance', () => {
    const clock = fakeClock();
    const registry = new ElapsedBudgetRegistry();

    const orders = registry.acquire('orders-table', 60_000, clock.now);
    clock.advance(50_000);
    const events = registry.acquire('events-table', 60_000, clock.now);

    expect(events).not.toBe(orders);
    expect(orders.remainingMs()).toBe(10_000);
    expect(events.remainingMs()).toBe(60_000);
  });

  it('release drops the entry so the NEXT operation starts fresh', () => {
    const clock = fakeClock();
    const registry = new ElapsedBudgetRegistry();

    const first = registry.acquire('orders-table', 60_000, clock.now);
    clock.advance(50_000);
    registry.release('orders-table');
    expect(registry.size).toBe(0);

    const second = registry.acquire('orders-table', 60_000, clock.now);
    expect(second).not.toBe(first);
    expect(second.remainingMs()).toBe(60_000);
  });

  it('releasing an unknown key is a no-op', () => {
    const registry = new ElapsedBudgetRegistry();
    expect(() => registry.release('never-acquired')).not.toThrow();
    expect(registry.size).toBe(0);
  });

  describe('reuseWithinMs', () => {
    it('reuses FOREVER when the bound is omitted, so the caller opts INTO staleness', () => {
      const clock = fakeClock();
      const registry = new ElapsedBudgetRegistry();

      const first = registry.acquire('orders-table', 60_000, clock.now);
      clock.advance(10 * 365 * 24 * 60 * 60_000);

      expect(registry.acquire('orders-table', 60_000, clock.now)).toBe(first);
      expect(first.remainingMs()).toBe(0);
    });

    it('drops the entry once the bound has elapsed, and the replacement gets a FULL allowance', () => {
      const clock = fakeClock();
      const registry = new ElapsedBudgetRegistry();
      const WINDOW_MS = 30_000;

      const first = registry.acquire('orders-table', 26_000, clock.now, WINDOW_MS);
      clock.advance(20_000);

      expect(registry.acquire('orders-table', 26_000, clock.now, WINDOW_MS)).toBe(first);
      expect(first.remainingMs()).toBe(6_000);

      clock.advance(WINDOW_MS);
      const replacement = registry.acquire('orders-table', 26_000, clock.now, WINDOW_MS);

      expect(replacement).not.toBe(first);
      expect(replacement.remainingMs()).toBe(26_000);
      expect(registry.size).toBe(1);
    });

    it('still reuses at EXACTLY the bound — the comparison is strictly greater', () => {
      const clock = fakeClock();
      const registry = new ElapsedBudgetRegistry();
      const WINDOW_MS = 30_000;

      const first = registry.acquire('orders-table', 26_000, clock.now, WINDOW_MS);
      clock.advance(WINDOW_MS);
      expect(registry.acquire('orders-table', 26_000, clock.now, WINDOW_MS)).toBe(first);

      clock.advance(1);
      expect(registry.acquire('orders-table', 26_000, clock.now, WINDOW_MS)).not.toBe(first);
    });

    it('measures the bound from CREATION, not from the last reuse — this window does NOT slide', () => {
      const clock = fakeClock();
      const registry = new ElapsedBudgetRegistry();
      const WINDOW_MS = 30_000;

      const first = registry.acquire('orders-table', 26_000, clock.now, WINDOW_MS);

      clock.advance(WINDOW_MS - 1_000);
      expect(registry.acquire('orders-table', 26_000, clock.now, WINDOW_MS)).toBe(first);

      clock.advance(WINDOW_MS - 1_000);
      const third = registry.acquire('orders-table', 26_000, clock.now, WINDOW_MS);
      expect(third).not.toBe(first);
      expect(registry.size).toBe(1);
    });
  });
});

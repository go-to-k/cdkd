import { AsyncLocalStorage } from 'node:async_hooks';
import { ElapsedBudget, monotonicNowMs } from '../../../utils/elapsed-budget.js';
import { isInterruptedWaitError } from '../../interrupt-watch.js';
import {
  isMarkedNonRetryable,
  isRetryableDeleteFailure,
  retryClassificationText,
} from '../../../deployment/retryable-errors.js';
import { longestExplicitResourceTimeoutMs } from '../../resource-timeout-registry.js';
import { LONGEST_DEFAULT_DEADLINE_MS } from '../../slow-cc-operation-timeouts.js';
import { injectiveKey } from '../../../state/record-keys.js';

export interface ProtectionFlipRecord {
  /**
   * Set true only if the guard was observed on and the flip accepted. Latching: a re-entered
   * delete() sees it off, so never assign false.
   */
  flippedOffByThisRun: boolean;

  /**
   * Once AWS accepts the delete, never re-enable the guard. Latching, except Cloud Control, which
   * decides it per attempt.
   */
  deleteAccepted: boolean;
}

export class ProtectionFlipRegistry {
  private readonly records = new Map<
    string,
    { readonly record: ProtectionFlipRecord; idle: ElapsedBudget }
  >();

  acquire(
    key: string,
    windowMs: number,
    clock: () => number = monotonicNowMs
  ): ProtectionFlipRecord {
    const reuseWithinMs = Math.max(windowMs, longestExplicitResourceTimeoutMs());
    const existing = this.records.get(key);
    if (existing) {
      if (existing.idle.elapsedMs() <= reuseWithinMs) {
        // Restart the idle clock on each reuse, so a long retry sequence cannot age out its own
        // record.
        existing.idle = new ElapsedBudget(reuseWithinMs, clock);
        return existing.record;
      }
      this.records.delete(key);
    }
    const created = {
      record: { flippedOffByThisRun: false, deleteAccepted: false },
      idle: new ElapsedBudget(reuseWithinMs, clock),
    };
    this.records.set(key, created);
    return created.record;
  }

  /** Call only on a terminal outcome, never between retries. */
  release(key: string): void {
    this.records.delete(key);
  }

  get size(): number {
    return this.records.size;
  }

  clear(): void {
    this.records.clear();
  }
}

/** The type is part of the key: clusters and instances have separate identifier namespaces. */
export function protectionFlipKey(
  resourceType: string,
  physicalId: string,
  region: string | undefined
): string {
  return injectiveKey(resourceType, region ?? '', physicalId);
}

/**
 * The idle clock starts when an attempt does, so the window must outlast the longest attempt: an
 * expired record forgets that cdkd turned the guard off, and nothing turns it back on.
 */
export const PROTECTION_FLIP_REUSE_WINDOW_MS = LONGEST_DEFAULT_DEADLINE_MS;

const finalDeleteAttempt = new AsyncLocalStorage<boolean | ((error: unknown) => boolean)>();

/**
 * Pass isFinal on every attempt, false included, so a nested stack's child does not inherit its
 * parent's "final".
 */
export function runDeleteAttempt<T>(
  isFinal: boolean | ((error: unknown) => boolean),
  attempt: () => Promise<T>
): Promise<T> {
  return finalDeleteAttempt.run(isFinal, attempt);
}

/** Must mirror the re-entry condition in destroy-runner's delete loop. */
export function isTerminalDeleteFailure(error: unknown): boolean {
  if (isInterruptedWaitError(error)) return true;
  const finalAttempt = finalDeleteAttempt.getStore();
  if (finalAttempt === true || (typeof finalAttempt === 'function' && finalAttempt(error)))
    return true;
  if (isMarkedNonRetryable(error)) return true;
  // Classify the cause-chain text, as the loop does: a redacted wrap's top-level message can read
  // as terminal.
  return !isRetryableDeleteFailure(error, retryClassificationText(error));
}

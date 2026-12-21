/**
 * Property test of the real `withRetry` under the real `withResourceDeadline`,
 * the twin of the TLA+ model `specs/tla/deadline-retry/CdkdDeadlineRetry.tla`
 * (go-to-k/cdkd#8836):
 *
 *   NoAttemptAfterTimeout -> no attempt starts after the deadline fired.
 *   NoEarlyGiveUp -> while the deadline has not fired, a retryable refusal is
 *     retried until the budget or a success ends the loop.
 *
 * Random attempt durations, outcomes and deadline; fake timers drive the clock.
 * Replay a failure with the `{ seed, path, endOnFailure: true }` fast-check
 * prints, pasted into the `fc.assert` parameters below.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import fc from 'fast-check';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { withRetry } from '../../../src/deployment/retry.js';

const MAX_RETRIES = 3;

const dependencyViolation = (): Error =>
  Object.assign(new Error('DependencyViolation: resource sg-1 has a dependent object'), {
    name: 'DependencyViolation',
  });

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('withRetry under --resource-timeout (property, #8836)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('starts no attempt after the deadline and never stops early inside it', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.record({ ms: fc.integer({ min: 1, max: 400 }), ok: fc.boolean() }), {
          minLength: MAX_RETRIES + 1,
          maxLength: MAX_RETRIES + 1,
        }),
        fc.integer({ min: 20, max: 3_000 }),
        async (attempts, timeoutMs) => {
          const t0 = Date.now();
          const starts: number[] = [];
          let inner: Promise<unknown> | undefined;
          const outer = withResourceDeadline(
            () => {
              inner = withRetry(
                async () => {
                  const step = attempts[starts.length]!;
                  starts.push(Date.now() - t0);
                  await delay(step.ms);
                  if (!step.ok) throw dependencyViolation();
                  return 'ok';
                },
                'Res',
                { stopAtResourceDeadline: true, maxRetries: MAX_RETRIES, initialDelayMs: 100, maxDelayMs: 400 }
              );
              return inner;
            },
            { warnAfterMs: 10, timeoutMs, onTimeout: () => new Error('deadline fired') }
          );
          const settled = Promise.allSettled([outer]);
          await vi.advanceTimersByTimeAsync(20_000);
          const [outcome] = await settled;
          await Promise.allSettled([inner]);

          // NoAttemptAfterTimeout: every start precedes the deadline.
          for (const start of starts) expect(start).toBeLessThan(timeoutMs);
          // NoEarlyGiveUp: a run that never timed out ended on a success or the budget.
          if (outcome!.status === 'fulfilled' || !String(outcome!.reason).includes('deadline')) {
            const firstOk = attempts.findIndex((a) => a.ok);
            const expected = firstOk === -1 ? MAX_RETRIES + 1 : firstOk + 1;
            expect(starts.length).toBe(expected);
          }
        }
      ),
      { numRuns: 100, seed: 8836 }
    );
  });
});

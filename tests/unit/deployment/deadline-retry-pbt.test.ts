/**
 * Property test of the real `withRetry` under the real `withResourceDeadline`,
 * the twin of the TLA+ model `specs/tla/deadline-retry/CdkdDeadlineRetry.tla`
 * (go-to-k/cdkd#8836):
 *
 *   NoAttemptAfterTimeout -> no attempt starts after the deadline fired.
 *   NoEarlyGiveUp -> while the deadline has not fired, a retryable refusal is
 *     retried until the budget or a success ends the loop.
 *
 * and of the provider-loop invariants (go-to-k/cdkd#8837), each over a random
 * point at which the deadline fires:
 *
 *   NoPollAfterTimeout (CdkdDeadlineRetry.tla:245) -> a `deadlineSleep` loop
 *     sends nothing once the deadline fired.
 *   NoCleanupAbandoned (CdkdDeadlineRetry.tla:248) -> a loop under
 *     `continueAfterDeadline` runs its own budget to the end.
 *   NoChangeStranded (CdkdDeadlineRetry.tla:251) -> once `runSwap`'s first
 *     half was accepted, its second half or its recovery completes, with a
 *     failing second half and with Ctrl-C.
 *
 *   NoCopySendPastLimit (go-to-k/cdkd#9055) -> the in-use loop of a delete no
 *     resource row encloses, run as its callers run it, sends nothing once
 *     `--resource-timeout` has passed.
 *
 * Random attempt durations, outcomes and deadline; fake timers drive the clock.
 * Replay a failure with the `{ seed, path, endOnFailure: true }` fast-check
 * prints, pasted into the `fc.assert` parameters below.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import fc from 'fast-check';
import {
  continueAfterDeadline,
  deadlineSleep,
  runSwap,
  withResourceDeadline,
} from '../../../src/deployment/resource-deadline.js';
import {
  disarmInterruptWatchForTests,
  interruptWatchTestSeam,
} from '../../../src/provisioning/interrupt-watch.js';
import { withRetry } from '../../../src/deployment/retry.js';
import { withOwnDeleteDeadline } from '../../../src/deployment/own-delete-deadline.js';
import { retryWhileInUse } from '../../../src/deployment/superseded-resources.js';
import {
  clearResolvedResourceTimeouts,
  setResolvedResourceTimeouts,
} from '../../../src/provisioning/resource-timeout-registry.js';

const MAX_RETRIES = 3;

const dependencyViolation = (): Error =>
  Object.assign(new Error('DependencyViolation: resource sg-1 has a dependent object'), {
    name: 'DependencyViolation',
  });

/** A handler's throttle, which Cloud Control reports only in its status message. */
const relayedThrottle = (): Error =>
  Object.assign(
    new Error('DELETE failed for Old: Rate exceeded (Service: SageMaker, Status Code: 400)'),
    { name: 'CloudControlOperationFailedError', ccErrorCode: 'GeneralServiceException' }
  );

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

/**
 * Run `work` under a deadline of `timeoutMs` on fake time to its end. `fired`
 * reads whether the deadline has fired, at the moment it is called.
 */
async function underDeadline(
  timeoutMs: number,
  work: (fired: () => boolean) => Promise<unknown>
): Promise<void> {
  let fired = false;
  let inner: Promise<unknown> | undefined;
  const outer = withResourceDeadline(
    () => {
      inner = work(() => fired);
      return inner;
    },
    {
      warnAfterMs: 1,
      timeoutMs,
      onTimeout: () => {
        fired = true;
        return new Error('deadline fired');
      },
    }
  );
  const outerSettled = outer.catch(() => undefined);
  await vi.advanceTimersByTimeAsync(60_000);
  await outerSettled;
  await inner?.catch(() => undefined);
}

describe('provider loops under --resource-timeout (property, #8837)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('NoPollAfterTimeout: a deadlineSleep loop sends nothing once the deadline fired', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 2, max: 2_000 }),
        fc.array(fc.integer({ min: 1, max: 400 }), { minLength: 1, maxLength: 12 }),
        async (timeoutMs, sleeps) => {
          const sentAfterFire: number[] = [];
          await underDeadline(timeoutMs, async (fired) => {
            for (const ms of sleeps) {
              await deadlineSleep(ms);
              if (fired()) sentAfterFire.push(ms);
            }
          });
          expect(sentAfterFire).toEqual([]);
        }
      ),
      { numRuns: 100, seed: 8837 }
    );
  });

  it('NoCleanupAbandoned: a continueAfterDeadline loop runs its own budget to the end', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 2, max: 2_000 }),
        fc.array(fc.integer({ min: 1, max: 400 }), { minLength: 1, maxLength: 12 }),
        async (timeoutMs, sleeps) => {
          let steps = 0;
          await underDeadline(timeoutMs, () =>
            continueAfterDeadline(async () => {
              for (const ms of sleeps) {
                await deadlineSleep(ms);
                steps += 1;
              }
            })
          );
          expect(steps).toBe(sleeps.length);
        }
      ),
      { numRuns: 100, seed: 8837 }
    );
  });

  describe('NoChangeStranded', () => {
    beforeEach(() => {
      disarmInterruptWatchForTests();
      interruptWatchTestSeam.commandOwnsInterrupts = () => true;
    });
    afterEach(() => {
      disarmInterruptWatchForTests();
      delete interruptWatchTestSeam.commandOwnsInterrupts;
    });

    it('once the first half was accepted, the second half or the recovery completes', async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.record({
            timeoutMs: fc.integer({ min: 2, max: 2_000 }),
            firstMs: fc.integer({ min: 0, max: 600 }),
            secondSleeps: fc.array(fc.integer({ min: 1, max: 400 }), { maxLength: 6 }),
            secondFails: fc.boolean(),
            recoverSleeps: fc.array(fc.integer({ min: 1, max: 400 }), { maxLength: 6 }),
            // Ctrl-C at this point of fake time, or never.
            interruptAtMs: fc.option(fc.integer({ min: 0, max: 2_500 }), { nil: undefined }),
          }),
          async (run) => {
            disarmInterruptWatchForTests();
            let accepted = false;
            let secondDone = false;
            let recoverDone = false;
            if (run.interruptAtMs !== undefined) {
              setTimeout(() => process.emit('SIGINT'), run.interruptAtMs);
            }
            await underDeadline(run.timeoutMs, () =>
              runSwap({
                what: 'property swap',
                first: async (accept) => {
                  await delay(run.firstMs);
                  accept();
                  accepted = true;
                  return 'first';
                },
                second: async () => {
                  for (const ms of run.secondSleeps) await deadlineSleep(ms);
                  if (run.secondFails) throw new Error('second half refused');
                  secondDone = true;
                },
                recover: async () => {
                  for (const ms of run.recoverSleeps) await deadlineSleep(ms);
                  recoverDone = true;
                },
              })
            );
            if (accepted) expect(secondDone || recoverDone).toBe(true);
          }
        ),
        { numRuns: 150, seed: 8837 }
      );
    });
  });
});

describe('a delete no row encloses under --resource-timeout (property, #9055)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
    clearResolvedResourceTimeouts();
  });

  it('sends nothing past the limit, and spends its budget inside it', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 1, max: 60_000 }), { minLength: 6, maxLength: 6 }),
        fc.array(fc.boolean(), { minLength: 6, maxLength: 6 }),
        fc.integer({ min: 1_000, max: 500_000 }),
        async (durations, throttled, timeoutMs) => {
          setResolvedResourceTimeouts({ globalMs: timeoutMs }, { globalMs: timeoutMs / 2 });
          const t0 = Date.now();
          const starts: number[] = [];
          const done = withOwnDeleteDeadline(
            {
              logicalId: 'Sg',
              resourceType: 'AWS::EC2::SecurityGroup',
              region: 'us-east-1',
              minTimeoutMs: 0,
              label: 'Old Sg',
              warn: () => undefined,
            },
            () =>
              retryWhileInUse(
                async () => {
                  const ms = durations[starts.length]!;
                  const refusal = throttled[starts.length]! ? relayedThrottle : dependencyViolation;
                  starts.push(Date.now() - t0);
                  await delay(ms);
                  throw refusal();
                },
                () => false
              )
          );
          const settled = Promise.allSettled([done]);
          await vi.advanceTimersByTimeAsync(1_000_000);
          const [outcome] = await settled;
          for (const start of starts) expect(start).toBeLessThan(timeoutMs);
          expect(outcome!.status).toBe('rejected');
          if (!String((outcome as PromiseRejectedResult).reason).includes('timed out after')) {
            expect(starts.length).toBe(6);
          }
        }
      ),
      { numRuns: 100, seed: 9055 }
    );
  });
});

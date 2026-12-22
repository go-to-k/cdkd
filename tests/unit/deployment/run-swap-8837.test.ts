import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// go-to-k/cdkd#8837: `runSwap`, the one way a two-half change runs under the
// per-resource deadline and Ctrl-C. Each case runs it under a real
// `withResourceDeadline` with fake time.

import {
  enclosingDeadlineRemainingMs,
  isResourceDeadlineStop,
  runSwap,
  throwIfDeadlineExpired,
  withResourceDeadline,
  type DeadlineSwap,
} from '../../../src/deployment/resource-deadline.js';
import {
  deferInterrupts,
  disarmInterruptWatchForTests,
  interruptWatchTestSeam,
  isInterruptedWaitError,
  startInterruptWatch,
} from '../../../src/provisioning/interrupt-watch.js';

async function underDeadline<T>(timeoutMs: number, work: () => Promise<T>): Promise<{ inner: Promise<T> }> {
  let inner!: Promise<T>;
  const outer = withResourceDeadline(
    () => {
      inner = work();
      return inner;
    },
    { warnAfterMs: 1, timeoutMs, onTimeout: () => new Error('deadline fired') }
  );
  const settled = Promise.allSettled([outer, inner]);
  await vi.advanceTimersByTimeAsync(3_600_000);
  await settled;
  return { inner };
}

const later = <T>(ms: number, value: () => T): Promise<T> =>
  new Promise((resolve, reject) =>
    setTimeout(() => {
      try {
        resolve(value());
      } catch (error) {
        reject(error as Error);
      }
    }, ms)
  );

const caught = (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    () => 'resolved',
    (e: unknown) => e
  );

/** A swap recording its steps; `over` replaces any step. */
function swap(over: Partial<DeadlineSwap<string>> = {}) {
  const steps: string[] = [];
  const base: DeadlineSwap<string> = {
    what: 'test swap',
    first: async (accepted) => {
      steps.push('first');
      accepted();
      return 'one';
    },
    second: async (first) => {
      steps.push(`second ${first}`);
    },
    recover: async (error) => {
      steps.push(`recover ${(error as Error).message}`);
    },
  };
  return { steps, spec: { ...base, ...over } };
}

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
  });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('runSwap (#8837)', () => {
  it('starts nothing once the deadline has passed', async () => {
    const { steps, spec } = swap();
    const { inner } = await underDeadline(1_000, async () => {
      await later(2_000, () => undefined);
      return runSwap(spec);
    });
    expect(isResourceDeadlineStop(await caught(inner))).toBe(true);
    expect(steps).toEqual([]);
  });

  it('runs the second half past the deadline once the first was accepted, then stops', async () => {
    const { steps, spec } = swap({
      first: async (accepted) => {
        await later(5_000, () => undefined);
        steps.push('first');
        accepted();
        return 'one';
      },
    });
    const { inner } = await underDeadline(1_000, () => runSwap(spec));
    expect(isResourceDeadlineStop(await caught(inner))).toBe(true);
    expect(steps).toEqual(['first', 'second one']);
  });

  it('bounds the first half until its write is accepted, then lets the swap run on (X6-1)', async () => {
    const seen: number[] = [];
    const { inner } = await underDeadline(1_000, () =>
      runSwap({
        what: 'test swap',
        first: async (accepted) => {
          seen.push(enclosingDeadlineRemainingMs());
          accepted();
          seen.push(enclosingDeadlineRemainingMs());
          await later(5_000, () => undefined);
        },
        second: async () => {
          seen.push(enclosingDeadlineRemainingMs());
        },
      })
    );
    await caught(inner);
    expect(seen[0]).toBeLessThanOrEqual(1_000);
    expect(seen.slice(1)).toEqual([Infinity, Infinity]);
  });

  it("stops a first half's read or retry at the deadline before any write (X6-1)", async () => {
    const { steps, spec } = swap({
      first: async (accepted) => {
        // A read that outlives the deadline, then a deadline-checked write.
        await later(5_000, () => undefined);
        throwIfDeadlineExpired();
        steps.push('first');
        accepted();
        return 'one';
      },
    });
    const { inner } = await underDeadline(1_000, () => runSwap(spec));
    expect(isResourceDeadlineStop(await caught(inner))).toBe(true);
    expect(steps).toEqual([]);
  });

  it('runs a first half that wrote nothing into an ordinary second half: checked, never recovered (X6-1)', async () => {
    const { steps, spec } = swap({
      first: async () => {
        await later(5_000, () => undefined);
        return 'none';
      },
    });
    const { inner } = await underDeadline(1_000, () => runSwap(spec));
    expect(isResourceDeadlineStop(await caught(inner))).toBe(true);
    expect(steps).toEqual([]);
  });

  it('recovers an ordinary second half that failed after its own write was accepted (X8-2)', async () => {
    const refusal = new Error('confirmation failed');
    const { steps, spec } = swap({
      first: async () => 'none',
      second: async (_first, accepted) => {
        accepted();
        steps.push('second write');
        throw refusal;
      },
    });
    expect(await caught(runSwap(spec))).toBe(refusal);
    expect(steps).toEqual(['second write', 'recover confirmation failed']);
  });

  it('leaves an ordinary second half that failed before any accepted write unrecovered', async () => {
    const refusal = new Error('attach refused');
    const { steps, spec } = swap({
      first: async () => 'none',
      second: async () => {
        throw refusal;
      },
    });
    expect(await caught(runSwap(spec))).toBe(refusal);
    expect(steps).toEqual([]);
  });

  it('lets a deadline opened inside the swap bound its own work', async () => {
    const seen: number[] = [];
    await runSwap({
      what: 'test swap',
      first: async (accepted) => {
        accepted();
      },
      second: async () => {
        const nested = withResourceDeadline(
          async () => {
            seen.push(enclosingDeadlineRemainingMs());
          },
          { warnAfterMs: 1, timeoutMs: 2_000, onTimeout: () => new Error('inner deadline') }
        );
        await vi.advanceTimersByTimeAsync(0);
        await nested;
      },
    });
    expect(seen[0]).toBeLessThanOrEqual(2_000);
  });

  it('leaves the post-swap check to a caller that finishes the change', async () => {
    const { steps, spec } = swap({
      first: async (accepted) => {
        await later(5_000, () => undefined);
        accepted();
        steps.push('first');
        return 'one';
      },
      callerFinishes: true,
    });
    const { inner } = await underDeadline(1_000, () => runSwap(spec));
    expect(await caught(inner)).toBe('resolved');
    expect(steps).toEqual(['first', 'second one']);
  });

  it('rethrows a first half that failed before anything was accepted, restoring nothing', async () => {
    const refusal = new Error('refused');
    const { steps, spec } = swap({
      first: async () => {
        throw refusal;
      },
    });
    expect(await caught(runSwap(spec))).toBe(refusal);
    expect(steps).toEqual([]);
  });

  it('recovers a first half that failed after a write was accepted', async () => {
    const refusal = new Error('second write refused');
    const { steps, spec } = swap({
      first: async (accepted) => {
        accepted();
        throw refusal;
      },
    });
    expect(await caught(runSwap(spec))).toBe(refusal);
    expect(steps).toEqual(['recover second write refused']);
  });

  it('recovers a failed second half and keeps its refusal', async () => {
    const refusal = new Error('attach refused');
    const { steps, spec } = swap({
      second: async () => {
        throw refusal;
      },
    });
    expect(await caught(runSwap(spec))).toBe(refusal);
    expect(steps).toEqual(['first', 'recover attach refused']);
  });

  it("lets a failed recovery's own error replace the one it was given", async () => {
    const restore = new Error('restore failed');
    const { spec } = swap({
      second: async () => {
        throw new Error('attach refused');
      },
      recover: async () => {
        throw restore;
      },
    });
    expect(await caught(runSwap(spec))).toBe(restore);
  });

  describe('with the command owning interrupts', () => {
    beforeEach(() => {
      disarmInterruptWatchForTests();
      interruptWatchTestSeam.commandOwnsInterrupts = () => true;
    });
    afterEach(() => {
      disarmInterruptWatchForTests();
      delete interruptWatchTestSeam.commandOwnsInterrupts;
    });

    it('recovers instead of the second half on Ctrl-C after the first, then rethrows the interrupt', async () => {
      const { steps, spec } = swap({
        first: async (accepted) => {
          steps.push('first');
          accepted();
          process.emit('SIGINT');
          return 'one';
        },
      });
      const error = await caught(runSwap(spec));
      expect(isInterruptedWaitError(error)).toBe(true);
      expect(steps).toEqual(['first', expect.stringMatching(/^recover /)]);
    });

    it('finishes with the second half on Ctrl-C when there is nothing to recover with', async () => {
      const { steps, spec } = swap({
        first: async (accepted) => {
          steps.push('first');
          accepted();
          process.emit('SIGINT');
          return 'one';
        },
        recover: undefined,
      });
      const error = await caught(runSwap(spec));
      expect(isInterruptedWaitError(error)).toBe(true);
      expect(steps).toEqual(['first', 'second one']);
    });

    it('refuses to start on a Ctrl-C already pressed', async () => {
      const { steps, spec } = swap();
      // An earlier wait armed the handler (before any, go-to-k/cdkd#8860).
      startInterruptWatch('earlier wait').dispose();
      process.emit('SIGINT');
      expect(isInterruptedWaitError(await caught(runSwap(spec)))).toBe(true);
      expect(steps).toEqual([]);
    });

    it('does not let the sticky Ctrl-C abort a swap nested in the recovery (X5-8, X6-3)', async () => {
      const steps: string[] = [];
      const error = await caught(
        runSwap({
          what: 'outer',
          first: async (accepted) => {
            accepted();
            process.emit('SIGINT');
          },
          second: async () => {
            steps.push('outer second');
          },
          recover: async () => {
            await runSwap({
              what: 'nested',
              first: async (accepted) => {
                steps.push('nested first');
                accepted();
              },
              second: async () => {
                steps.push('nested second');
              },
            });
          },
        })
      );
      expect(isInterruptedWaitError(error)).toBe(true);
      expect(steps).toEqual(['nested first', 'nested second']);
    });

    it('keeps a wait inside the deferral to its own cap, then the next watch outside reads the Ctrl-C (conditions 2, 4)', async () => {
      const seen: string[] = [];
      // A capped poll: it ends at its own bound, never on the deferred Ctrl-C.
      const cappedWait = async (): Promise<void> => {
        const watch = startInterruptWatch('capped wait');
        try {
          for (let polls = 0; polls < 3; polls++) {
            if (watch.isInterrupted()) throw watch.onInterrupted();
            await later(1_000, () => undefined);
          }
          seen.push('wait ended at its cap');
        } finally {
          watch.dispose();
        }
      };
      const run = caught(
        runSwap({
          what: 'test swap',
          first: async (accepted) => {
            accepted();
            process.emit('SIGINT');
          },
          second: cappedWait,
          recover: async () => {
            seen.push('recover');
            await cappedWait();
          },
        })
      );
      await vi.advanceTimersByTimeAsync(10_000);
      expect(isInterruptedWaitError(await run)).toBe(true);
      expect(seen).toEqual(['recover', 'wait ended at its cap']);
      const after = startInterruptWatch('after the swap');
      expect(after.isInterrupted()).toBe(true);
      after.dispose();
    });

    it('marks a Ctrl-C pressed inside the deferral for the first watch after it', async () => {
      await deferInterrupts(async () => {
        const inside = startInterruptWatch('inside');
        process.emit('SIGINT');
        expect(inside.isInterrupted()).toBe(false);
        inside.dispose();
      });
      const after = startInterruptWatch('after');
      expect(after.isInterrupted()).toBe(true);
      after.dispose();
    });

    it('recovers a second half that failed while Ctrl-C was pressed, and rethrows its refusal', async () => {
      const refusal = new Error('attach refused');
      const { steps, spec } = swap({
        second: async () => {
          process.emit('SIGINT');
          throw refusal;
        },
      });
      expect(await caught(runSwap(spec))).toBe(refusal);
      expect(steps).toEqual(['first', 'recover attach refused']);
    });
  });
});

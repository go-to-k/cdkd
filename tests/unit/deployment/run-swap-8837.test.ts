import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// go-to-k/cdkd#8837: `runSwap`, the one way a two-half change runs under the
// per-resource deadline and Ctrl-C. Each case runs it under a real
// `withResourceDeadline` with fake time.

import {
  enclosingDeadlineRemainingMs,
  isResourceDeadlineStop,
  runSwap,
  withResourceDeadline,
  type DeadlineSwap,
} from '../../../src/deployment/resource-deadline.js';
import {
  disarmInterruptWatchForTests,
  interruptWatchTestSeam,
  isInterruptedWaitError,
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

  it('gives each half no deadline, so its own waits run their own bound', async () => {
    const seen: number[] = [];
    const { inner } = await underDeadline(1_000, () =>
      runSwap({
        what: 'test swap',
        first: async () => {
          seen.push(enclosingDeadlineRemainingMs());
          await later(5_000, () => undefined);
        },
        second: async () => {
          seen.push(enclosingDeadlineRemainingMs());
        },
      })
    );
    await caught(inner);
    expect(seen).toEqual([Infinity, Infinity]);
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

  });
});

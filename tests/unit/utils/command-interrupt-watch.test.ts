import { describe, it, expect, vi, afterEach } from 'vite-plus/test';
import {
  forwardSigtermToSigint,
  prependPostCleanupSigintListener,
  watchCommandInterrupt,
} from '../../../src/utils/interrupt-signals.js';
import {
  beginCommandInterruptScope,
  disarmInterruptWatchForTests,
  endCommandInterruptScope,
  interruptWatchListenerCount,
  startInterruptWatch,
} from '../../../src/provisioning/interrupt-watch.js';

/**
 * Replace `process.stderr.write` itself; `vi.spyOn` is not equivalent for the binding the helper
 * captures.
 */
function captureStderr(): { output: string[]; restore: () => void } {
  const output: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    output.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
    return true;
  }) as typeof process.stderr.write;
  return {
    output,
    restore: () => {
      process.stderr.write = original;
    },
  };
}

const disposers: Array<() => void> = [];
function arm(command = 'cdkd destroy'): ReturnType<typeof watchCommandInterrupt> {
  const w = watchCommandInterrupt({ command });
  disposers.push(w.dispose);
  return w;
}

afterEach(() => {
  while (disposers.length > 0) disposers.pop()?.();
  vi.restoreAllMocks();
});

describe('watchCommandInterrupt (issue #2117)', () => {
  it('starts clean and records the first signal', () => {
    const cap = captureStderr();
    try {
      const watch = arm();
      expect(watch.interrupted()).toBe(false);

      process.emit('SIGINT', 'SIGINT');

      expect(watch.interrupted()).toBe(true);
      expect(cap.output.join('')).toContain('cdkd destroy will stop before starting another stack');
    } finally {
      cap.restore();
    }
  });

  it('names the invoking command in the notice, so the state twin is not mislabelled', () => {
    const cap = captureStderr();
    try {
      arm('cdkd state destroy');
      process.emit('SIGINT', 'SIGINT');
      expect(cap.output.join('')).toContain('cdkd state destroy will stop');
      expect(cap.output.join('')).not.toContain('cdkd destroy will stop');
    } finally {
      cap.restore();
    }
  });

  it('force-quits on a SECOND signal delivered between stacks', () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const cap = captureStderr();
    try {
      arm();
      process.emit('SIGINT', 'SIGINT');
      expect(exitSpy).not.toHaveBeenCalled();

      process.emit('SIGINT', 'SIGINT');

      expect(exitSpy).toHaveBeenCalledWith(130);
      expect(cap.output.join('')).toContain('Force-quit.');
      expect(cap.output.join('')).toContain('cdkd force-unlock \'<stack-name>\'');
    } finally {
      cap.restore();
    }
  });

  it('does NOT print the recovery line on the first signal', () => {
    const cap = captureStderr();
    try {
      arm();
      process.emit('SIGINT', 'SIGINT');
      expect(cap.output.join('')).toContain('will stop before starting another stack');
      expect(cap.output.join('')).not.toContain('cdkd force-unlock');
    } finally {
      cap.restore();
    }
  });

  /**
   * Stands in for the runner's SIGINT handler; without it the deferral case passes because nobody
   * is listening.
   */
  function installRunnerHandler(): () => void {
    const runnerHandler = (): void => {};
    process.on('SIGINT', runnerHandler);
    return () => process.removeListener('SIGINT', runnerHandler);
  }

  it('leaves the force-quit to the runner while its handler is ARMED', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const cap = captureStderr();
    const removeRunner = installRunnerHandler();
    try {
      const watch = arm();
      await watch.runStack(async () => {
        process.emit('SIGINT', 'SIGINT');
        process.emit('SIGINT', 'SIGINT');
      });
      expect(exitSpy).not.toHaveBeenCalled();
      expect(cap.output.join('')).toBe('');
      expect(watch.interrupted()).toBe(true);
    } finally {
      removeRunner();
      cap.restore();
    }
  });

  it('go-to-k/cdkd#4705 P1: a previous stack\'s post-cleanup listener is NOT a graceful owner -- the next stack\'s pre-registration window still quits', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const cap = captureStderr();
    const remove = prependPostCleanupSigintListener(() => undefined);
    try {
      const watch = arm();
      await watch.runStack(async () => {
        process.emit('SIGINT', 'SIGINT');
      });
      expect(exitSpy).toHaveBeenCalledWith(130);
      expect(cap.output.join('')).toContain('armed its per-stack teardown');
    } finally {
      remove();
      exitSpy.mockRestore();
      cap.restore();
    }
  });

  it('QUITS instead of deferring when the runner has not armed yet', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const cap = captureStderr();
    try {
      const watch = arm();
      await watch.runStack(async () => {
        process.emit('SIGINT', 'SIGINT');
      });
      expect(exitSpy).toHaveBeenCalledWith(130);
      expect(cap.output.join('')).toContain('armed its per-stack teardown');
      expect(cap.output.join('')).toContain('No delete was issued for this stack');
      expect(cap.output.join('')).toContain(
        'on a multi-stack run, stacks processed earlier are already destroyed'
      );
      expect(cap.output.join('')).not.toContain('no stack lock is held');
      expect(cap.output.join('')).toContain('cdkd force-unlock \'<stack-name>\'');
    } finally {
      cap.restore();
    }
  });

  it('does NOT count the interrupt-watch latch as a graceful owner', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const cap = captureStderr();
    beginCommandInterruptScope();
    const probe = startInterruptWatch('a provider wait');
    try {
      expect(interruptWatchListenerCount()).toBe(1);
      const watch = arm();
      await watch.runStack(async () => {
        process.emit('SIGINT', 'SIGINT');
      });
      expect(exitSpy).toHaveBeenCalledWith(130);
      expect(cap.output.join('')).toContain('armed its per-stack teardown');
    } finally {
      probe.dispose();
      endCommandInterruptScope();
      cap.restore();
    }
  });

  it('re-arms the force-quit once the stack bracket has exited', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const cap = captureStderr();
    const removeRunner = installRunnerHandler();
    try {
      const watch = arm();
      await watch.runStack(async () => {
        process.emit('SIGINT', 'SIGINT');
      });
      expect(exitSpy).not.toHaveBeenCalled();
      removeRunner();

      process.emit('SIGINT', 'SIGINT');

      expect(exitSpy).toHaveBeenCalledWith(130);
      expect(watch.interrupted()).toBe(true);
    } finally {
      cap.restore();
    }
  });

  it('decrements the in-flight depth even when the stack THROWS', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const cap = captureStderr();
    // Remove in the outer `finally` too: a leaked SIGINT listener changes which branch later cases
    // take.
    const removeRunner = installRunnerHandler();
    let runnerRemoved = false;
    const removeRunnerOnce = (): void => {
      if (runnerRemoved) return;
      runnerRemoved = true;
      removeRunner();
    };
    try {
      const watch = arm();
      await expect(
        watch.runStack(async () => {
          process.emit('SIGINT', 'SIGINT');
          throw new Error('destroy blew up');
        })
      ).rejects.toThrow('destroy blew up');
      expect(exitSpy).not.toHaveBeenCalled();
      removeRunnerOnce();

      process.emit('SIGINT', 'SIGINT');
      expect(exitSpy).toHaveBeenCalledWith(130);
    } finally {
      removeRunnerOnce();
      cap.restore();
    }
  });

  it('propagates the stack result unchanged', async () => {
    const watch = arm();
    await expect(watch.runStack(async () => ({ errorCount: 3 }))).resolves.toEqual({
      errorCount: 3,
    });
  });

  it('stops recording after dispose, so the listener does not leak into the next command', () => {
    const before = process.listenerCount('SIGINT');
    const watch = watchCommandInterrupt({ command: 'cdkd destroy' });
    expect(process.listenerCount('SIGINT')).toBe(before + 1);

    watch.dispose();

    expect(process.listenerCount('SIGINT')).toBe(before);
    expect(watch.interrupted()).toBe(false);
  });
});

describe('forwardSigtermToSigint unwinds its own interrupt scope on a throw', () => {
  afterEach(() => {
    disarmInterruptWatchForTests();
  });

  it('leaves the provider-side watch UNARMED when the SIGTERM registration throws', () => {
    const originalOn = process.on.bind(process);
    const onSpy = vi.spyOn(process, 'on').mockImplementation(((
      event: string,
      listener: (...args: unknown[]) => void
    ) => {
      if (event === 'SIGTERM') throw new Error('SIGTERM registration blew up');
      return originalOn(event as never, listener as never);
    }) as never);
    try {
      expect(() => forwardSigtermToSigint()).toThrow('SIGTERM registration blew up');
    } finally {
      onSpy.mockRestore();
    }

    const probe = startInterruptWatch('a provider wait');
    try {
      expect(interruptWatchListenerCount()).toBe(0);
    } finally {
      probe.dispose();
    }
  });

  it('DOES arm inside a scope that opened cleanly, so the case above is not vacuous', () => {
    const unforward = forwardSigtermToSigint();
    const probe = startInterruptWatch('a provider wait');
    try {
      expect(interruptWatchListenerCount()).toBe(1);
    } finally {
      probe.dispose();
      unforward();
    }
  });
});

import { describe, it, expect, beforeEach, afterEach } from 'vite-plus/test';

import { isRetryableDeleteFailure, isRetryableTransientError } from '../../../src/deployment/retryable-errors.js';
import {
  isInterruptWatchSigintListener,
  InterruptedWaitError,
  beginCommandInterruptScope,
  disarmInterruptWatchForTests,
  endCommandInterruptScope,
  interruptWatchListenerCount,
  interruptWatchTestSeam,
  isInterruptedWaitError,
  resetInterruptWatchLatch,
  startInterruptWatch,
} from '../../../src/provisioning/interrupt-watch.js';

function installCommandHandler(): () => void {
  const handler = (): void => {};
  process.on('SIGINT', handler);
  return () => process.removeListener('SIGINT', handler);
}

let forcedQuits: number[] = [];

function fireSigint(exclude: readonly unknown[]): void {
  for (const listener of process.listeners('SIGINT')) {
    if (exclude.includes(listener) && !isInterruptWatchSigintListener(listener)) continue;
    (listener as unknown as () => void)();
  }
}

describe('interrupt watch — arming (issue #2053 review item 4)', () => {
  let removeCommandHandler: (() => void) | undefined;

  beforeEach(() => {
    disarmInterruptWatchForTests();
    forcedQuits = [];
    interruptWatchTestSeam.forceQuit = (code) => forcedQuits.push(code);
    delete interruptWatchTestSeam.commandOwnsInterrupts;
  });

  afterEach(() => {
    removeCommandHandler?.();
    removeCommandHandler = undefined;
    disarmInterruptWatchForTests();
    delete interruptWatchTestSeam.commandOwnsInterrupts;
    delete interruptWatchTestSeam.forceQuit;
  });

  it('latches a Ctrl-C that arrives after the scope opens but before any wait starts', () => {
    beginCommandInterruptScope();
    removeCommandHandler = installCommandHandler();
    fireSigint([]);
    const watch = startInterruptWatch('first wait of the run');
    try {
      expect(watch.isInterrupted()).toBe(true);
      expect(forcedQuits).toEqual([]);
    } finally {
      watch.dispose();
      endCommandInterruptScope();
    }
  });

  it('does NOT arm outside a command scope — default terminate must survive', () => {
    const before = process.listeners('SIGINT');

    const watch = startInterruptWatch('unarmed wait');
    try {
      expect(interruptWatchListenerCount()).toBe(0);
      expect(process.listeners('SIGINT')).toEqual(before);
      expect(watch.isInterrupted()).toBe(false);
    } finally {
      watch.dispose();
    }
  });

  it('is NOT armed by a concurrent provider`s TRANSIENT listener', () => {
    const transient = installCommandHandler();
    try {
      const watch = startInterruptWatch('an ELBv2 update during a CloudFront wait');
      try {
        expect(interruptWatchListenerCount()).toBe(0);
      } finally {
        watch.dispose();
      }
    } finally {
      transient();
    }
    expect(interruptWatchListenerCount()).toBe(0);
  });

  it('DOES arm inside a command scope', () => {
    beginCommandInterruptScope();
    removeCommandHandler = installCommandHandler();
    const commandListeners = process.listeners('SIGINT');

    const watch = startInterruptWatch('armed wait');
    try {
      expect(interruptWatchListenerCount()).toBe(1);
      fireSigint(commandListeners);
      expect(watch.isInterrupted()).toBe(true);
    } finally {
      watch.dispose();
      endCommandInterruptScope();
    }
  });

  it('re-attempts arming on every watch, so an early wait cannot poison later ones', () => {
    const early = startInterruptWatch('before the command opened its scope');
    early.dispose();
    expect(interruptWatchListenerCount()).toBe(0);

    beginCommandInterruptScope();
    removeCommandHandler = installCommandHandler();
    const commandListeners = process.listeners('SIGINT');
    const later = startInterruptWatch('after the command opened its scope');
    try {
      expect(interruptWatchListenerCount()).toBe(1);
      fireSigint(commandListeners);
      expect(later.isInterrupted()).toBe(true);
    } finally {
      later.dispose();
      endCommandInterruptScope();
    }
  });

  it('closing the scope removes the listener, restoring default terminate', () => {
    beginCommandInterruptScope();
    const watch = startInterruptWatch('a wait');
    expect(interruptWatchListenerCount()).toBe(1);
    watch.dispose();
    endCommandInterruptScope();
    expect(interruptWatchListenerCount()).toBe(0);
  });
});

describe('interrupt watch — the sticky latch (issue #1952 blocker)', () => {
  let removeCommandHandler: (() => void) | undefined;
  let commandListeners: readonly unknown[] = [];

  beforeEach(() => {
    disarmInterruptWatchForTests();
    forcedQuits = [];
    interruptWatchTestSeam.forceQuit = (code) => forcedQuits.push(code);
    interruptWatchTestSeam.commandOwnsInterrupts = () => true;
    removeCommandHandler = installCommandHandler();
    commandListeners = [...process.listeners('SIGINT')];
  });

  afterEach(() => {
    removeCommandHandler?.();
    removeCommandHandler = undefined;
    disarmInterruptWatchForTests();
    delete interruptWatchTestSeam.commandOwnsInterrupts;
    delete interruptWatchTestSeam.forceQuit;
  });

  it('a wait STARTED after the signal is already interrupted', () => {
    const first = startInterruptWatch('the #1521 gate');
    fireSigint(commandListeners);
    expect(first.isInterrupted()).toBe(true);
    first.dispose();

    const second = startInterruptWatch('the index-busy retry loop');
    try {
      expect(second.isInterrupted()).toBe(true);
    } finally {
      second.dispose();
    }

    const third = startInterruptWatch('the gone-wait');
    try {
      expect(third.isInterrupted()).toBe(true);
    } finally {
      third.dispose();
    }
  });

  it('survives the live set emptying — dispose must not clear it', () => {
    const only = startInterruptWatch('a wait');
    fireSigint(commandListeners);
    only.dispose();

    const next = startInterruptWatch('the next wait');
    try {
      expect(next.isInterrupted()).toBe(true);
    } finally {
      next.dispose();
    }
  });

  it('is cleared by the per-command reset, and ONLY by it', () => {
    const first = startInterruptWatch('command one');
    fireSigint(commandListeners);
    first.dispose();

    resetInterruptWatchLatch();

    const second = startInterruptWatch('command two');
    try {
      expect(second.isInterrupted()).toBe(false);
    } finally {
      second.dispose();
    }
  });

  it('the reset also clears watches that are still LIVE', () => {
    const live = startInterruptWatch('a wait spanning the reset');
    try {
      fireSigint(commandListeners);
      expect(live.isInterrupted()).toBe(true);
      resetInterruptWatchLatch();
      expect(live.isInterrupted()).toBe(false);
    } finally {
      live.dispose();
    }
  });
});

describe('interrupt watch — OVERLAPPING waits share one listener', () => {
  let removeCommandHandler: (() => void) | undefined;
  let commandListeners: readonly unknown[] = [];

  beforeEach(() => {
    disarmInterruptWatchForTests();
    forcedQuits = [];
    interruptWatchTestSeam.forceQuit = (code) => forcedQuits.push(code);
    interruptWatchTestSeam.commandOwnsInterrupts = () => true;
    removeCommandHandler = installCommandHandler();
    commandListeners = [...process.listeners('SIGINT')];
  });

  afterEach(() => {
    removeCommandHandler?.();
    removeCommandHandler = undefined;
    disarmInterruptWatchForTests();
    delete interruptWatchTestSeam.commandOwnsInterrupts;
    delete interruptWatchTestSeam.forceQuit;
  });

  it('ten concurrent waits add ONE listener, and all ten see the signal', () => {
    const watches = Array.from({ length: 10 }, (_, i) => startInterruptWatch(`resource ${i}`));
    try {
      expect(interruptWatchListenerCount()).toBe(1);
      expect(process.listeners('SIGINT').length - commandListeners.length).toBe(1);

      fireSigint(commandListeners);
      expect(watches.every((w) => w.isInterrupted())).toBe(true);
    } finally {
      for (const w of watches) w.dispose();
    }
  });

  it('a watch that starts mid-flight joins the same listener and inherits the latch', () => {
    const early = startInterruptWatch('resource A');
    try {
      fireSigint(commandListeners);
      const late = startInterruptWatch('resource B');
      try {
        expect(interruptWatchListenerCount()).toBe(1);
        expect(late.isInterrupted()).toBe(true);
        expect(early.isInterrupted()).toBe(true);
      } finally {
        late.dispose();
      }
    } finally {
      early.dispose();
    }
  });

  it('double dispose is a no-op', () => {
    const watch = startInterruptWatch('a wait');
    watch.dispose();
    expect(() => watch.dispose()).not.toThrow();
  });
});

describe('interrupt watch — the LAST-listener force-quit (multi-stack destroy gap)', () => {
  let forced: number[] = [];

  beforeEach(() => {
    disarmInterruptWatchForTests();
    forced = [];
    interruptWatchTestSeam.forceQuit = (code) => forced.push(code);
    beginCommandInterruptScope();
  });

  afterEach(() => {
    endCommandInterruptScope();
    disarmInterruptWatchForTests();
    delete interruptWatchTestSeam.forceQuit;
    delete interruptWatchTestSeam.commandOwnsInterrupts;
  });

  it('does NOT force-quit while a command`s graceful handler is live', () => {
    const removeCommandHandler = installCommandHandler();
    const commandListeners = process.listeners('SIGINT');
    const watch = startInterruptWatch('a wait');
    try {
      fireSigint(commandListeners);
      expect(watch.isInterrupted()).toBe(true);
      expect(forced).toEqual([]);
    } finally {
      watch.dispose();
      removeCommandHandler();
    }
  });

  it('DOES force-quit once every graceful handler is gone', () => {
    // No current command reaches this; it guards one opening the interrupt scope without holding a
    // SIGINT handler, which would swallow Ctrl-C.
    const removeCommandHandler = installCommandHandler();
    const stackOne = startInterruptWatch('stack 1 wait');
    stackOne.dispose();
    removeCommandHandler();

    const ours = process.listeners('SIGINT');
    expect(ours).toHaveLength(1);
    fireSigint([]);

    expect(forced).toEqual([130]);
  });

  it('prints the lock-recovery command, not just \'Interrupted.\'', () => {
    // Replace `process.stderr.write`, don't spy: vitest swallows the real write and the assertion
    // would read an empty buffer.
    const realWrite = process.stderr.write.bind(process.stderr);
    const written: string[] = [];
    process.stderr.write = ((chunk: string) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      const removeCommandHandler = installCommandHandler();
      const watch = startInterruptWatch('a wait');
      watch.dispose();
      removeCommandHandler();
      fireSigint([]);
    } finally {
      process.stderr.write = realWrite;
    }

    const all = written.join('');
    expect(all).toContain('Interrupted.');
    expect(all).toContain('cdkd force-unlock');
    expect(forced).toEqual([130]);
  });

  it('does NOT force-quit while a command handler is present but ABOUT to be removed', () => {
    const removeCommandHandler = installCommandHandler();
    const commandListeners = process.listeners('SIGINT');
    const watch = startInterruptWatch('a wait while the lock is held');
    try {
      fireSigint(commandListeners);
      expect(forced).toEqual([]);
      expect(watch.isInterrupted()).toBe(true);
    } finally {
      watch.dispose();
      removeCommandHandler();
    }
  });

  it('force-quits on the FIRST Ctrl-C in that gap, not the second', () => {
    const removeCommandHandler = installCommandHandler();
    const watch = startInterruptWatch('a wait');
    watch.dispose();
    removeCommandHandler();

    fireSigint([]);
    expect(forced).toEqual([130]);
  });
});

describe('interrupt watch — command scopes NEST', () => {
  beforeEach(() => {
    disarmInterruptWatchForTests();
    interruptWatchTestSeam.forceQuit = () => {};
  });

  afterEach(() => {
    disarmInterruptWatchForTests();
    delete interruptWatchTestSeam.forceQuit;
    delete interruptWatchTestSeam.commandOwnsInterrupts;
  });

  it('an INNER scope closing does not disarm the outer command', () => {
    beginCommandInterruptScope();
    const removeCommandHandler = installCommandHandler();
    const commandListeners = process.listeners('SIGINT');
    const outer = startInterruptWatch('outer command wait');
    expect(interruptWatchListenerCount()).toBe(1);

    beginCommandInterruptScope();
    endCommandInterruptScope();

    try {
      expect(interruptWatchListenerCount()).toBe(1);
      fireSigint(commandListeners);
      expect(outer.isInterrupted()).toBe(true);
    } finally {
      outer.dispose();
      removeCommandHandler();
      endCommandInterruptScope();
    }
    expect(interruptWatchListenerCount()).toBe(0);
  });

  it('an INNER scope opening does not clear a latch the outer command already has', () => {
    beginCommandInterruptScope();
    const removeCommandHandler = installCommandHandler();
    const commandListeners = process.listeners('SIGINT');
    const outer = startInterruptWatch('outer command wait');
    fireSigint(commandListeners);
    expect(outer.isInterrupted()).toBe(true);

    beginCommandInterruptScope();
    try {
      expect(outer.isInterrupted()).toBe(true);
      const inner = startInterruptWatch('inner command wait');
      expect(inner.isInterrupted()).toBe(true);
      inner.dispose();
    } finally {
      endCommandInterruptScope();
      outer.dispose();
      removeCommandHandler();
      endCommandInterruptScope();
    }
  });
});

describe('isInterruptedWaitError — the cause-chain classifier', () => {
  it('recognises the error itself', () => {
    expect(isInterruptedWaitError(new InterruptedWaitError('a wait'))).toBe(true);
  });

  it('survives the subclass losing `instanceof`', () => {
    expect(new InterruptedWaitError('a wait')).toBeInstanceOf(InterruptedWaitError);
    expect(new InterruptedWaitError('a wait')).toBeInstanceOf(Error);
  });

  it('recognises it ONE hop down — the normal case, not the edge case', () => {
    const wrapped = new Error('Failed to delete table X', {
      cause: new InterruptedWaitError('a wait'),
    });
    expect(isInterruptedWaitError(wrapped)).toBe(true);
  });

  it('recognises it under DEEP nesting — there is no ceiling', () => {
    for (const levels of [2, 5, 6, 20]) {
      const chain = Array.from({ length: levels }).reduce<Error>(
        (inner) => new Error('nested stack wrap', { cause: inner }),
        new InterruptedWaitError('a wait')
      );
      expect(isInterruptedWaitError(chain), `${levels} levels`).toBe(true);
    }
  });

  it('terminates on a CYCLIC cause chain instead of hanging the failure path', () => {
    const a = new Error('a');
    const b = new Error('b', { cause: a });
    (a as { cause?: unknown }).cause = b;
    expect(isInterruptedWaitError(a)).toBe(false);
  });

  it('finds an interrupt sitting BEYOND a cycle`s entry point', () => {
    const interrupt = new InterruptedWaitError('a wait');
    const deep = new Error('deep', { cause: interrupt });
    const outer = new Error('outer', { cause: deep });
    (deep as { cause?: unknown }).cause = interrupt;
    expect(isInterruptedWaitError(outer)).toBe(true);
  });

  it('refuses an unrelated error, a non-Error cause, and a non-error value', () => {
    expect(isInterruptedWaitError(new Error('AccessDenied'))).toBe(false);
    expect(isInterruptedWaitError(new Error('wrap', { cause: 'interrupted by user' }))).toBe(false);
    expect(isInterruptedWaitError('interrupted by user (SIGINT)')).toBe(false);
    expect(isInterruptedWaitError(undefined)).toBe(false);
    expect(isInterruptedWaitError(null)).toBe(false);
  });

  it('refuses a LOOK-ALIKE — the message is not the signal', () => {
    const lookAlike = new Error('a wait interrupted by user (SIGINT)');
    lookAlike.name = 'InterruptedWaitError';
    expect(isInterruptedWaitError(lookAlike)).toBe(false);
  });
});

// Every provider wraps the error with its logical id, whose text can match a transient pattern.
describe('an interrupted wait is final for every retry loop (go-to-k/cdkd#9121)', () => {
  it.each(['user', 'sibling-failure'] as const)('whatever the wrapper says (%s)', (cause) => {
    const wrapped = new Error('Failed to delete DependencyViolationConnection: stopped', {
      cause: new InterruptedWaitError('The wait', cause),
    });
    expect(isRetryableDeleteFailure(new Error(wrapped.message))).toBe(true);
    expect(isRetryableDeleteFailure(wrapped)).toBe(false);
    expect(isRetryableTransientError(wrapped, wrapped.message)).toBe(false);
  });
});

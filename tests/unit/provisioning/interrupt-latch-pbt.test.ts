/**
 * Property twin of specs/tla/interrupt-latch (go-to-k/cdkd#8860): over random
 * sequences of scope opens and closes, Ctrl-Cs and provider watches, run
 * against the real interrupt-watch module, a watch started after a Ctrl-C of
 * its scope reads interrupted (LateWatchInterrupted), and no listener of the
 * module stays outside a scope (NoListenerOutsideScope).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import fc from 'fast-check';
import {
  beginCommandInterruptScope,
  disarmInterruptWatchForTests,
  endCommandInterruptScope,
  interruptWatchListenerCount,
  interruptWatchTestSeam,
  startInterruptWatch,
  type InterruptWatch,
} from '../../../src/provisioning/interrupt-watch.js';

type Op = 'begin' | 'sigint' | 'watch' | 'end';

const commandHandler = (): void => {};

describe('interrupt latch property twin (#8860)', () => {
  beforeEach(() => {
    disarmInterruptWatchForTests();
    interruptWatchTestSeam.forceQuit = () => {};
  });

  afterEach(() => {
    process.removeListener('SIGINT', commandHandler);
    disarmInterruptWatchForTests();
    delete interruptWatchTestSeam.forceQuit;
  });

  it('LateWatchInterrupted and NoListenerOutsideScope hold on every sequence', () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom<Op>('begin', 'sigint', 'watch', 'end'), { maxLength: 12 }),
        (ops) => {
          disarmInterruptWatchForTests();
          process.removeListener('SIGINT', commandHandler);
          const baseline = process.listeners('SIGINT');
          let inScope = false;
          let signalled = false;
          const watches: { after: boolean; watch: InterruptWatch }[] = [];
          try {
            for (const op of ops) {
              if (op === 'begin' && !inScope) {
                beginCommandInterruptScope();
                process.on('SIGINT', commandHandler);
                inScope = true;
                signalled = false;
              } else if (op === 'sigint' && inScope) {
                for (const listener of process.listeners('SIGINT')) {
                  (listener as () => void)();
                }
                signalled = true;
              } else if (op === 'watch' && inScope) {
                watches.push({ after: signalled, watch: startInterruptWatch('wait') });
              } else if (op === 'end' && inScope) {
                for (const { watch } of watches) watch.dispose();
                watches.length = 0;
                process.removeListener('SIGINT', commandHandler);
                endCommandInterruptScope();
                inScope = false;
              }
              for (const { after, watch } of watches) {
                if (after) expect(watch.isInterrupted()).toBe(true);
              }
              if (!inScope) {
                expect(interruptWatchListenerCount()).toBe(0);
                expect(process.listeners('SIGINT')).toEqual(baseline);
              }
            }
          } finally {
            for (const { watch } of watches) watch.dispose();
            if (inScope) endCommandInterruptScope();
          }
        }
      ),
      { seed: 8860, numRuns: 300 }
    );
  });
});

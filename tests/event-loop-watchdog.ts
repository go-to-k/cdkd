/**
 * Checks from a worker thread: a microtask-only loop starves vitest's timeout timer. Needs one
 * test file per child process; `threads` would kill the run.
 */
import inspector from 'node:inspector';
import { Worker } from 'node:worker_threads';

import { afterEach, beforeEach } from 'vite-plus/test';

import { CONTENDED_CASE_TIMEOUT_MS } from './contended-case-timeout.js';

export const WATCHDOG_GRACE_MS = 5_000;
export const WATCHDOG_MARKER = '[event-loop-watchdog]';

/** Vitest's default `hookTimeout`; keep in sync if `vite.config.ts` overrides it. */
export const HOOK_TIMEOUT_FLOOR_MS = 10_000;
/**
 * Also covers a describe's `beforeAll`, which can walk the real tree synchronously. The env
 * override is for the watchdog's own test.
 */
export const BETWEEN_TESTS_MS =
  Number(process.env.CDKD_TEST_WATCHDOG_BETWEEN_MS) > 0
    ? Number(process.env.CDKD_TEST_WATCHDOG_BETWEEN_MS)
    : CONTENDED_CASE_TIMEOUT_MS;
const HEARTBEAT_MS = 200;
const CHECK_MS = 250;
const LABEL_BYTES = 4096;
// Int32 slots: last heartbeat (ms since `origin`), running test's timeout (0 = no test), label
// length in bytes.
const BEAT = 0;
const TIMEOUT = 1;
const LABEL_LENGTH = 2;

interface WatchdogState {
  readonly origin: number;
  // Monotonic, and captured at start because fake timers replace `performance` and `Date`; the
  // worker's `timeOrigin` differs from this thread's.
  readonly now: () => number;
  readonly slots: Int32Array;
  readonly label: Uint8Array;
}

const WORKER_SOURCE = `
const { workerData } = require('node:worker_threads');
const fs = require('node:fs');
const { origin, slotsBuffer, labelBuffer, graceMs, checkMs, marker } = workerData;
const slots = new Int32Array(slotsBuffer);
const label = new Uint8Array(labelBuffer);
setInterval(() => {
  const timeout = Atomics.load(slots, ${TIMEOUT});
  if (timeout <= 0) return;
  const stale =
    performance.timeOrigin + performance.now() - origin - Atomics.load(slots, ${BEAT});
  if (stale <= timeout + graceMs) return;
  const name = Buffer.from(label.subarray(0, Atomics.load(slots, ${LABEL_LENGTH}))).toString('utf8');
  fs.writeSync(
    2,
    '\\n' + marker + ' ' + name + ': the event loop has not turned for ' + Math.round(stale) +
      ' ms, past the bound of ' + timeout + ' ms plus ' + graceMs + ' ms, so vitest cannot fail the test. ' +
      'A loop awaiting only already-resolved promises (a sleep double that resolves at once, ' +
      'beside a wait the test never satisfies) or a synchronous block starves the timeout ' +
      'timer. Killing the test worker (go-to-k/cdkd#7042).\\n'
  );
  process.kill(process.pid, 'SIGKILL');
}, checkMs);
`;

const STATE_KEY = Symbol.for('cdkd.eventLoopWatchdog');

function startWatchdog(): WatchdogState | null {
  if (inspector.url() !== undefined || process.env.CDKD_TEST_WATCHDOG === '0') return null;
  const realNow = performance.now.bind(performance);
  const { timeOrigin } = performance;
  const now = (): number => timeOrigin + realNow();
  const origin = now();
  const slotsBuffer = new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT);
  const labelBuffer = new SharedArrayBuffer(LABEL_BYTES);
  const state: WatchdogState = {
    origin,
    now,
    slots: new Int32Array(slotsBuffer),
    label: new Uint8Array(labelBuffer),
  };
  new Worker(WORKER_SOURCE, {
    eval: true,
    workerData: {
      origin,
      slotsBuffer,
      labelBuffer,
      graceMs: WATCHDOG_GRACE_MS,
      checkMs: CHECK_MS,
      marker: WATCHDOG_MARKER,
    },
  }).unref();
  setInterval(() => beat(state), HEARTBEAT_MS).unref();
  return state;
}

function beat(state: WatchdogState): void {
  Atomics.store(state.slots, BEAT, state.now() - state.origin);
}

export function installEventLoopWatchdog(): void {
  const holder = process as unknown as Record<symbol, WatchdogState | null | undefined>;
  if (holder[STATE_KEY] === undefined) holder[STATE_KEY] = startWatchdog();
  const state = holder[STATE_KEY];
  if (state === null || state === undefined) return;

  Atomics.store(state.slots, TIMEOUT, 0);
  let current = '';

  beforeEach((context) => {
    current = context.task.fullName;
    setLabel(state, current);
    beat(state);
    const timeout = context.task.timeout;
    Atomics.store(
      state.slots,
      TIMEOUT,
      Number.isFinite(timeout) && timeout > 0
        ? Math.min(Math.max(timeout, HOOK_TIMEOUT_FLOOR_MS), 2 ** 30)
        : 0
    );
  });
  // Stay armed after the test: a wait it started and never awaited keeps spinning once the runner
  // moves on.
  afterEach(() => {
    setLabel(state, `after ${current}`);
    beat(state);
    Atomics.store(state.slots, TIMEOUT, Math.min(BETWEEN_TESTS_MS, 2 ** 30));
  });
}

function setLabel(state: WatchdogState, label: string): void {
  // At most 4 UTF-8 bytes per code point, so cutting by code points always fits and never splits a
  // character.
  const bytes = new TextEncoder().encode(
    Array.from(label)
      .slice(0, LABEL_BYTES / 4)
      .join('')
  );
  state.label.set(bytes);
  Atomics.store(state.slots, LABEL_LENGTH, bytes.length);
}

/**
 * Tells a scope when AWS accepts a write, from the SDK's own per-call log line, so it costs no
 * request. Names only: never read the entry's input or output. No `.js` import (plain node loads
 * this).
 */
import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * `error`: the SDK gave up on the call, which AWS may still have made. `unanswered`: it is being
 * sent, and its answer comes in a second note.
 */
type OnWrite = (commandName: string, error?: unknown, unanswered?: true) => void;

const scope = new AsyncLocalStorage<OnWrite | undefined>();

const READ_VERB =
  /^(Get|List|Describe|Head|Search|Lookup|BatchGet|BatchDescribe|BatchCheck|Query|Scan|Select|Simulate|Check|Validate|Test|Estimate|Preview|View|Detect|Filter|Discover|Assume|Decode)(?![a-z])/;

/** Each marks its own keys, or is a tool other code uses beside the update itself. */
const NOT_THE_UPDATE: ReadonlySet<string> = new Set([
  'STSClient',
  'SSOClient',
  'SSOOIDCClient',
  'CloudControlClient',
]);

export function withAcceptedWrites<T>(onWrite: OnWrite | undefined, fn: () => T): T {
  return scope.run(onWrite, fn);
}

const failedCalls = new AsyncLocalStorage<(error: unknown) => void>();

/** Hands `onFailed` each call under `fn` the SDK gave up on, swallowed by its caller or not. */
export function withFailedCallNotes<T>(onFailed: (error: unknown) => void, fn: () => T): T {
  return failedCalls.run(onFailed, fn);
}

export function isWriteCommand(clientName: unknown, commandName: unknown): boolean {
  if (typeof commandName !== 'string' || READ_VERB.test(commandName)) return false;
  return typeof clientName !== 'string' || !NOT_THE_UPDATE.has(clientName);
}

/** The SDK logs an accepted call with `info` and a failed one with `error`. */
export function noteAcceptedCall(entry: unknown): void {
  const onWrite = scope.getStore();
  const onFailed = failedCalls.getStore();
  if (onFailed !== undefined && entry !== null && typeof entry === 'object') {
    const { error } = entry as Record<string, unknown>;
    if (error !== undefined) onFailed(error);
  }
  if (onWrite === undefined || entry === null || typeof entry !== 'object') return;
  const { clientName, commandName, error } = entry as Record<string, unknown>;
  if (isWriteCommand(clientName, commandName)) onWrite(String(commandName), error);
}

/** For a call AWS answers only when its work is done, such as a handler that runs for minutes. */
export function noteUnansweredCall(commandName: string): void {
  scope.getStore()?.(commandName, undefined, true);
}

export interface CallLogger {
  trace: (...args: unknown[]) => void;
  debug: (...args: unknown[]) => void;
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

/** A plain literal: the SDK's credential chain tells loggers apart by constructor name. */
export function notingAcceptedCalls(base: CallLogger): CallLogger {
  return {
    trace: base.trace,
    debug: base.debug,
    info: (...args) => {
      noteAcceptedCall(args[0]);
      base.info(...args);
    },
    warn: base.warn,
    error: (...args) => {
      noteAcceptedCall(args[0]);
      base.error(...args);
    },
  };
}

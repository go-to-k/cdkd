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

export interface CallNotes {
  /** A call the SDK gave up on, swallowed by its caller or not. */
  failed: (error: unknown) => void;
  /** A call the SDK had to send more than once. */
  resent?: () => void;
}

const callNotes = new AsyncLocalStorage<CallNotes>();

export function withCallNotes<T>(notes: CallNotes, fn: () => T): T {
  return callNotes.run(notes, fn);
}

/** For a reader that waited on another reader's call: that failure is its own too. */
export function noteFailedCall(error: unknown): void {
  callNotes.getStore()?.failed(error);
}

export function isWriteCommand(clientName: unknown, commandName: unknown): boolean {
  if (typeof commandName !== 'string' || READ_VERB.test(commandName)) return false;
  return typeof clientName !== 'string' || !NOT_THE_UPDATE.has(clientName);
}

/** The SDK logs an accepted call with `info` and a failed one with `error`. */
export function noteAcceptedCall(entry: unknown): void {
  const onWrite = scope.getStore();
  if (entry !== null && typeof entry === 'object') {
    const { error, metadata } = entry as Record<string, unknown>;
    if (error !== undefined) noteFailedCall(error);
    const attempts = (metadata as { attempts?: unknown } | undefined)?.attempts;
    if (typeof attempts === 'number' && attempts > 1) callNotes.getStore()?.resent?.();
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

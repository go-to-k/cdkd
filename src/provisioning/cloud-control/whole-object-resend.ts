/**
 * Where AWS stores a declared member under other names, a member-by-member re-send leaves both and
 * AWS refuses it; the whole object, as an ordinary update sends it, replaces them.
 */
import { isDeepStrictEqual } from 'node:util';
import { throwIfDeadlineExpired } from '../../deployment/resource-deadline.js';
import {
  isRetryableTransientError,
  isThrottleRefusal,
  retryClassificationText,
} from '../../deployment/retryable-errors.js';
import { isOpaqueHandlerFailure } from '../../deployment/retryable-errors/fresh-principal-provenance.js';
import { displayIdent } from '../../utils/display-safe.js';
import { withAppendedCause } from '../cc-create-only-empty-member.js';
import { isContentRefusalCode } from '../cc-named-member-retry.js';
import { refusalText } from '../cc-up-front-removal-fallback.js';
import { serviceStepWholeKeys } from './omics-workflow-update.js';
import { InterruptedWaitError, startInterruptWatch } from '../interrupt-watch.js';
import { maskCallerIdentity } from './caller-identity.js';
import { holdsRespelledMembers, mayHoldRespelledMember } from './unapplied-update.js';

interface ResendState {
  readonly whole: Set<string>;
  /** Objects this attempt sends member by member whose read-back may respell one. */
  readonly split: Set<string>;
  refused: string | undefined;
  memberwise: string | undefined;
  stopped: boolean;
}

const states = new WeakMap<object, ResendState>();

function stateOf(update: object): ResendState {
  let state = states.get(update);
  if (state === undefined) {
    state = {
      whole: new Set(),
      split: new Set(),
      refused: undefined,
      memberwise: undefined,
      stopped: false,
    };
    states.set(update, state);
  }
  return state;
}

/** `update` is the id log of the `update()` call, so a confirmation re-send keeps the choice. */
export function objectResendOf(
  update: object,
  resourceType: string
): [whole: Pick<ReadonlySet<string>, 'has'>, onRespelled: (name: string) => void] {
  const state = stateOf(update);
  const always = serviceStepWholeKeys(resourceType);
  return [
    { has: (name) => always?.has(name) === true || state.whole.has(name) },
    (name) => state.split.add(name),
  ];
}

const DENIED = /\b(?:not authori[sz]ed|unauthori[sz]ed|access ?denied(?:exception)?|forbidden)\b/i;

/** Call with the final answer to the Cloud Control request, before it is wrapped. */
export function noteRefusal(update: object, error: unknown): unknown {
  const state = stateOf(update);
  const text = refusalText(error);
  if (text === undefined) return error;
  const code = (error as { ccErrorCode?: unknown }).ccErrorCode;
  // The caller re-sends a transient refusal itself, and that keeps the AWS-filled members.
  if (
    isContentRefusalCode(code) &&
    !isRetryableTransientError(error, retryClassificationText(error)) &&
    !isThrottleRefusal(error) &&
    !isOpaqueHandlerFailure(error) &&
    !DENIED.test(text)
  ) {
    state.refused = maskCallerIdentity(text);
  }
  // The caller recognizes an opaque refusal, which it retries for a new role, by its whole text.
  if (state.memberwise === undefined || isOpaqueHandlerFailure(error)) return error;
  return withAppendedCause(
    error,
    `\ncdkd: this was a re-send of the whole ${shown(state.whole)} (go-to-k/cdkd#9131); the first attempt, member by member, was refused: ${state.memberwise}`
  );
}

type Model = Readonly<Record<string, unknown>>;

export interface RespelledWatch {
  see(live: Model | undefined, at: number): void;
  /** Objects AWS accepted whole and has shown, under its own names, unchanged for `ms`. */
  held(ms: number): string[];
}

/**
 * The read-back never shows a respelled member by name, so the ordinary compare would keep the
 * object unsettled for good. Its value under another name, held for the window, proves it.
 */
export function respelledWatch(update: object, desired: Model): RespelledWatch {
  const seen = new Map<string, { value: unknown; since: number }>();
  // Not the clock: a re-send after the last read proves nothing.
  let lastRead = 0;
  return {
    see: (live, at) => {
      if (live === undefined) return;
      lastRead = at;
      for (const name of states.get(update)?.whole ?? []) {
        const value = live[name];
        const sent = desired[name];
        if (!mayHoldRespelledMember(sent, value) || !holdsRespelledMembers(sent, value)) {
          seen.delete(name);
        } else if (!isDeepStrictEqual(seen.get(name)?.value, value))
          seen.set(name, { value, since: at });
      }
    },
    held: (ms) => [...seen].filter(([, { since }]) => lastRead - since >= ms).map(([name]) => name),
  };
}

function shown(names: Iterable<string>): string {
  return [...names].map((name) => displayIdent(name)).join(', ');
}

function interrupted(): boolean {
  const watch = startInterruptWatch('the whole-object re-send');
  try {
    return watch.isInterrupted();
  } finally {
    watch.dispose();
  }
}

/** Call right before the request: Ctrl-C can come during the reads that prepare a re-send. */
export function stopInterruptedResend(update: object): void {
  const state = states.get(update);
  if (state === undefined || state.whole.size === 0 || !interrupted()) return;
  // Once AWS accepted the whole object, the first refusal is no longer the answer to report.
  state.stopped = state.memberwise !== undefined;
  throw new InterruptedWaitError('the whole-object re-send');
}

export async function resendingRefusedObjectsWhole<T>(
  update: object,
  attempt: () => Promise<T>,
  onResend: (names: string) => void
): Promise<T> {
  const state = stateOf(update);
  const run = (): Promise<T> => {
    state.split.clear();
    state.refused = undefined;
    return attempt();
  };
  try {
    return await run();
  } catch (error) {
    if (state.refused === undefined || state.split.size === 0) throw error;
    throwIfDeadlineExpired(error);
    if (interrupted()) throw error;
    for (const name of state.split) state.whole.add(name);
    state.memberwise = state.refused;
    onResend(shown(state.split));
    try {
      return await run();
    } catch (second) {
      throw state.stopped ? error : second;
    } finally {
      state.memberwise = undefined;
    }
  }
}

import { AsyncLocalStorage } from 'node:async_hooks';
import type { LambdaClient } from '@aws-sdk/client-lambda';
import {
  deadlineAllowsRetryAfter,
  deadlineRetrySleep,
  deadlineSleep,
  throwIfDeadlineExpired,
  whileEnclosingDeadlinesPaused,
} from '../deployment/resource-deadline.js';
import { getPriorAttempts } from '../deployment/prior-attempt-scope.js';
import {
  hasReplayMayCollide,
  markReplayMayCollide,
} from '../deployment/retryable-errors/name-collision.js';
import { isAmbiguousOutcomeError } from '../deployment/retryable-errors/transient.js';
import { injectiveKey } from '../state/record-keys.js';
import { safeMsg } from '../utils/display-safe.js';
import { lambdaFunctionNameForMask } from '../utils/lambda-function-name.js';
import { getLogger } from '../utils/logger.js';
import { regionOrUndefined } from './cloud-control/handler-settle.js';
import { createRestoresDeleted } from './deferred-readiness.js';
import { type InterruptWatch, startInterruptWatch } from './interrupt-watch.js';
import { KeyedLine, untilSettled } from './keyed-line.js';
import { createStopCheck, throwIfSiblingFailed } from './unsent-create.js';

/** A call that never answers must not hold the others: their own clocks are paused in line. */
export const POLICY_TURN_HOLD_MS = 30_000;
const CONFLICT_RETRIES = 5;
const FIRST_CONFLICT_DELAY_MS = 250;
const POLL_MS = 250;

const functions = new KeyedLine();
const holding = new AsyncLocalStorage<ReadonlySet<string>>();

export interface PolicyChange {
  logicalId: string;
  /** Set for a create alone: it also stops when the deploy did, and then reports it was not sent. */
  createOf?: string;
}

/** Sends one policy change, again after a conflict with another process. */
export type SendPolicyChange = (send: () => Promise<unknown>) => Promise<void>;

/**
 * Lambda refuses a change of a function's resource policy while another one is running, so this
 * process sends them one after another. Re-entrant within one async chain: a create inside an
 * update's turn follows its remove, so nothing but the deadline stops it.
 */
export async function inLambdaPolicyTurn<T>(
  client: LambdaClient,
  functionNames: readonly string[],
  change: PolicyChange,
  run: (send: SendPolicyChange) => Promise<T>
): Promise<T> {
  // The client's Region: a call always goes there, whatever Region an ARN names.
  const region = (await regionOrUndefined(client)) ?? '';
  // No qualifier and no account: a bare name, an ARN and an alias can all mean one function.
  const keys = new Set(
    functionNames.map((name) => injectiveKey(region, lambdaFunctionNameForMask(name)))
  );
  const held = holding.getStore();
  if (held !== undefined && [...keys].every((key) => held.has(key))) {
    const goOn = (): void => undefined;
    return run((send) => sendPolicyChange(send, change, goOn, goOn));
  }

  const { ahead, leave } = functions.join(keys);
  const watch = startInterruptWatch(waitingTo(change));
  const throwIfStopped = stopCheck(change, watch);
  let hold: NodeJS.Timeout | undefined;
  try {
    if (ahead !== undefined) await waitBehind(ahead, throwIfStopped);
    hold = setTimeout(leave, POLICY_TURN_HOLD_MS);
    hold.unref();
    return await holding.run(keys, () =>
      run((send) =>
        sendPolicyChange(send, change, throwIfStopped, () => {
          // A retry of the whole create can come back after the failure, with nobody ahead.
          if (change.createOf !== undefined) {
            throwIfSiblingFailed(change.logicalId, change.createOf, waitingTo(change));
          }
        })
      )
    );
  } finally {
    clearTimeout(hold);
    watch.dispose();
    leave();
  }
}

function waitingTo(change: PolicyChange): string {
  return safeMsg`Waiting to change a Lambda function's resource policy for ${change.logicalId}`;
}

function stopCheck(change: PolicyChange, watch: InterruptWatch): () => void {
  if (change.createOf !== undefined) {
    const { logicalId, createOf } = change;
    const check = createStopCheck(logicalId, createOf, waitingTo(change), watch);
    // After its old statement is gone the create runs to its end, which the turns ahead and
    // CONFLICT_RETRIES bound.
    return () => {
      if (!createRestoresDeleted(logicalId, createOf)) check();
    };
  }
  return () => {
    if (watch.isInterrupted()) throw watch.onInterrupted();
  };
}

async function waitBehind(ahead: Promise<void>, throwIfStopped: () => void): Promise<void> {
  // Each turn ahead is bounded, so this one's budget starts after them.
  await whileEnclosingDeadlinesPaused(() =>
    untilSettled(ahead, throwIfStopped, deadlineSleep, POLL_MS)
  );
  // The change ahead may have just failed this deploy.
  throwIfStopped();
  throwIfDeadlineExpired();
}

/** Lambda names an existing StatementId ResourceConflictException too, so match the message. */
function isPolicyChangeConflict(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === 'ResourceConflictException' &&
    error.message.includes('concurrent update operation')
  );
}

async function sendPolicyChange(
  send: () => Promise<unknown>,
  change: PolicyChange,
  throwIfStopped: () => void,
  beforeFirstSend: () => void
): Promise<void> {
  const creates = change.createOf !== undefined;
  let mayHaveLanded = false;
  try {
    for (let retry = 0; ; retry++) {
      if (retry === 0) beforeFirstSend();
      else throwIfStopped();
      try {
        await send();
        return;
      } catch (error) {
        // The SDK resends after a reset connection itself, so a refusal can follow a lost answer.
        if (creates && (isAmbiguousOutcomeError(error) || hasReplayMayCollide(error))) {
          mayHaveLanded = true;
          getPriorAttempts(change.logicalId)?.notePossiblyLanded();
        }
        if (retry >= CONFLICT_RETRIES || !isPolicyChangeConflict(error)) throw error;
        const ceiling = FIRST_CONFLICT_DELAY_MS * 2 ** retry;
        const delayMs = Math.round(ceiling / 2 + (Math.random() * ceiling) / 2);
        if (!deadlineAllowsRetryAfter(delayMs)) throw error;
        getLogger().debug(
          safeMsg`Resending the policy change of ${change.logicalId} in ${delayMs} ms: Lambda refused it because of a concurrent one`
        );
        throwIfStopped();
        await deadlineRetrySleep(delayMs, error);
      }
    }
  } catch (error) {
    // An "already exists" can then be this create's own statement.
    throw mayHaveLanded ? markReplayMayCollide(error) : error;
  }
}

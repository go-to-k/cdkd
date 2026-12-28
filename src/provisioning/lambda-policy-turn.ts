import { AsyncLocalStorage } from 'node:async_hooks';
import type { LambdaClient } from '@aws-sdk/client-lambda';
import {
  deadlineAllowsRetryAfter,
  deadlineRetrySleep,
  deadlineSleep,
  throwIfDeadlineExpired,
  whileEnclosingDeadlinesPaused,
} from '../deployment/resource-deadline.js';
import { injectiveKey } from '../state/record-keys.js';
import { lambdaFunctionNameForMask } from '../utils/lambda-function-name.js';
import { regionOrUndefined } from './cloud-control/handler-settle.js';
import { startInterruptWatch } from './interrupt-watch.js';
import { KeyedLine, untilSettled } from './keyed-line.js';

/** A call that never answers must not hold the others: their own clocks are paused in line. */
export const POLICY_TURN_HOLD_MS = 30_000;
const CONFLICT_RETRIES = 5;
const FIRST_CONFLICT_DELAY_MS = 250;
const POLL_MS = 250;

const functions = new KeyedLine();
const holding = new AsyncLocalStorage<ReadonlySet<string>>();

/**
 * Lambda refuses a change of a function's resource policy while another one is running, so this
 * process sends them one after another. Re-entrant within one async chain.
 */
export async function inLambdaPolicyTurn<T>(
  client: LambdaClient,
  functionNames: readonly string[],
  run: () => Promise<T>
): Promise<T> {
  // The client's Region: a call always goes there, whatever Region an ARN names.
  const region = (await regionOrUndefined(client)) ?? '';
  // No qualifier and no account: a bare name, an ARN and an alias can all mean one function.
  const keys = new Set(
    functionNames.map((name) => injectiveKey(region, lambdaFunctionNameForMask(name)))
  );
  const held = holding.getStore();
  if (held !== undefined && [...keys].every((key) => held.has(key))) return run();

  const { ahead, leave } = functions.join(keys);
  let hold: NodeJS.Timeout | undefined;
  try {
    if (ahead !== undefined) await waitBehind(ahead);
    hold = setTimeout(leave, POLICY_TURN_HOLD_MS);
    hold.unref();
    return await holding.run(keys, run);
  } finally {
    clearTimeout(hold);
    leave();
  }
}

async function waitBehind(ahead: Promise<void>): Promise<void> {
  const watch = startInterruptWatch("Waiting to change a Lambda function's resource policy");
  const throwIfInterrupted = (): void => {
    if (watch.isInterrupted()) throw watch.onInterrupted();
  };
  try {
    // Each turn ahead is bounded, so this one's budget starts after them.
    await whileEnclosingDeadlinesPaused(() =>
      untilSettled(ahead, throwIfInterrupted, deadlineSleep, POLL_MS)
    );
    throwIfInterrupted();
    throwIfDeadlineExpired();
  } finally {
    watch.dispose();
  }
}

/** Lambda names an existing StatementId ResourceConflictException too, so match the message. */
function isPolicyChangeConflict(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === 'ResourceConflictException' &&
    error.message.includes('concurrent update operation')
  );
}

/** Another process can still collide: a refused change was not applied, so send it again. */
export async function sendLambdaPolicyChange(send: () => Promise<unknown>): Promise<void> {
  for (let retry = 0; ; retry++) {
    try {
      await send();
      return;
    } catch (error) {
      if (retry >= CONFLICT_RETRIES || !isPolicyChangeConflict(error)) throw error;
      const ceiling = FIRST_CONFLICT_DELAY_MS * 2 ** retry;
      const delayMs = Math.round(ceiling / 2 + (Math.random() * ceiling) / 2);
      if (!deadlineAllowsRetryAfter(delayMs)) throw error;
      const watch = startInterruptWatch("Retrying a change of a Lambda function's resource policy");
      try {
        await deadlineRetrySleep(delayMs, error);
        if (watch.isInterrupted()) throw watch.onInterrupted();
      } finally {
        watch.dispose();
      }
    }
  }
}

// Keep the namespace import: command tests mock node:readline/promises without a default export.
import * as readline from 'node:readline/promises';
import { terminalSafe } from '../../utils/display-safe.js';
import { CdkdError } from '../../utils/error-handler.js';
import {
  isInterruptedQuestion,
  QUESTION_INTERRUPTED,
  questionListeners,
} from '../../utils/interrupt-signals.js';
import { throwIfInterruptHeld } from '../../state/lock-interrupt-guard.js';

let promptQueue: Promise<unknown> = Promise.resolve();

/** Serialize prompts: concurrent stacks share one stdin, and two open questions take the same line. */
export function serializePrompt<T>(ask: () => Promise<T>): Promise<T> {
  const asked = promptQueue.then(ask);
  // Ctrl-C at one question also answers the ones behind it.
  promptQueue = asked.catch((error: unknown) => {
    if (isInterruptedQuestion(error)) throw error;
  });
  promptQueue.catch(() => undefined);
  return asked;
}

/**
 * With stdout piped, readline leaves Ctrl-C to the process, where a listener that waits for the
 * work in progress would wait for this answer.
 */
export async function askQuestion(
  rl: Pick<readline.Interface, 'question'>,
  text: string
): Promise<string> {
  throwIfInterruptHeld('Nothing was confirmed.');
  const shown = terminalSafe(text);
  const stop = new AbortController();
  let exitCode = 130;
  const onSigint = (): void => stop.abort();
  const onSigterm = (): void => {
    exitCode = 143;
    stop.abort();
  };
  const listening =
    process.listenerCount('SIGINT') + process.listenerCount('SIGTERM') > 0
      ? ([
          ['SIGINT', onSigint],
          ['SIGTERM', onSigterm],
        ] as const)
      : [];
  for (const [signal, listener] of listening) {
    questionListeners.add(listener);
    process.on(signal, listener);
  }
  try {
    return await (listening.length > 0
      ? rl.question(shown, { signal: stop.signal })
      : rl.question(shown));
  } catch (error) {
    // Readline rejects like this too when it takes Ctrl-C itself, at a terminal.
    if (!(error instanceof Error) || error.name !== 'AbortError') throw error;
    throw Object.assign(
      new CdkdError('Interrupted. Nothing was confirmed.', QUESTION_INTERRUPTED),
      { exitCode }
    );
  } finally {
    for (const [signal, listener] of listening) process.removeListener(signal, listener);
  }
}

/** No non-TTY guard: callers must not reach this on a non-interactive stdin. */
export async function promptYesNo(prompt: string): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const ans = await askQuestion(rl, `${prompt} [Y/n] `);
    return /^(y(es)?)?$/i.test(ans.trim());
  } finally {
    rl.close();
  }
}

export const DEFAULT_CONFIRM_SUFFIX = ' [y/N] ';

export interface ConfirmOrRefuseOptions {
  /** Must name the command and the flag that skips the prompt: it is all a CI user sees. */
  refusal: string;
  suffix?: string;
  output?: NodeJS.WritableStream;
}

/**
 * rl.question never settles at stdin EOF: refuse non-TTY (don't race 'close'), and call only
 * behind the --yes/--force check.
 */
export async function confirmOrRefuse(
  prompt: string,
  options: ConfirmOrRefuseOptions
): Promise<boolean> {
  if (process.stdin.isTTY !== true) {
    throw new CdkdError(options.refusal, 'NON_INTERACTIVE_CONFIRM');
  }
  const rl = readline.createInterface({
    input: process.stdin,
    output: options.output ?? process.stdout,
  });
  try {
    const ans = await askQuestion(rl, `${prompt}${options.suffix ?? DEFAULT_CONFIRM_SUFFIX}`);
    return /^y(es)?$/i.test(ans.trim());
  } finally {
    rl.close();
  }
}

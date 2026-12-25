// Keep the namespace import: command tests mock node:readline/promises without a default export.
import * as readline from 'node:readline/promises';
import { terminalSafe } from '../../utils/display-safe.js';
import { CdkdError } from '../../utils/error-handler.js';

let promptQueue: Promise<unknown> = Promise.resolve();

/** Serialize prompts: concurrent stacks share one stdin, and two open questions take the same line. */
export function serializePrompt<T>(ask: () => Promise<T>): Promise<T> {
  const asked = promptQueue.then(ask);
  promptQueue = asked.catch(() => undefined);
  return asked;
}

/** No non-TTY guard: callers must not reach this on a non-interactive stdin. */
export async function promptYesNo(prompt: string): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const ans = await rl.question(terminalSafe(`${prompt} [Y/n] `));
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
    const ans = await rl.question(
      terminalSafe(`${prompt}${options.suffix ?? DEFAULT_CONFIRM_SUFFIX}`)
    );
    return /^y(es)?$/i.test(ans.trim());
  } finally {
    rl.close();
  }
}

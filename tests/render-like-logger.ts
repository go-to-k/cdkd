import { displaySafe, terminalSafe } from '../src/utils/display-safe.js';

/**
 * Must mirror ConsoleLogger.formatMessage minus the prefix; displaySafe applies once to the joined
 * args, strings included.
 */
export function renderLikeLogger(call: readonly unknown[]): string {
  const [message, ...args] = call;
  const formattedArgs =
    args.length > 0 ? ' ' + displaySafe(args.map((a) => JSON.stringify(a)).join(' ')) : '';
  return terminalSafe(String(message)) + formattedArgs;
}

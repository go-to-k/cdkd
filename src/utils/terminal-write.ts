import { terminalSafe } from './display-safe.js';

/** Human text only: a --json payload goes through stringifyJsonPayload instead. */
export function writeStdout(text: string): void {
  process.stdout.write(terminalSafe(text));
}

export function writeStderr(text: string): void {
  process.stderr.write(terminalSafe(text));
}

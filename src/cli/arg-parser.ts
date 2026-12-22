import { CommanderError, InvalidArgumentError } from 'commander';
import { displayIdent, displaySafe } from '../utils/display-safe.js';
import { CLI_USAGE_ERROR_CODE } from './run-cli.js';

/** Commander echoes the raw argument for InvalidArgumentError; this avoids printing control bytes. */
export class CliUsageError extends CommanderError {
  constructor(message: string) {
    super(1, CLI_USAGE_ERROR_CODE, message);
    this.name = 'CliUsageError';
  }
}

export function cliArgParser<T, P>(
  parse: (value: string, previous: P) => T
): (value: string, previous: P) => T {
  return (value, previous) => {
    try {
      return parse(value, previous);
    } catch (error) {
      if (error instanceof CommanderError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      if (displaySafe(value) === value) throw new InvalidArgumentError(message);
      throw new CliUsageError(`error: ${displaySafe(message)}`);
    }
  };
}

export const parsePositiveIntegerOption = cliArgParser((value: string): number => {
  const trimmed = value.trim();
  const n = Number(trimmed);
  if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(n) || n < 1) {
    throw new Error(`Expected a positive integer, got ${displayIdent(value)}.`);
  }
  return n;
});

import { displayAwsMessage } from '../display-safe.js';
import { getLogger } from '../logger.js';
import { safeStringify } from '../aws-failure-text.js';
import { exitAfterOutput } from '../exit-after-output.js';
import { CdkdError, isSoftAbort } from './base-errors.js';

export function isCdkdError(error: unknown): error is CdkdError {
  return error instanceof CdkdError;
}

export function formatError(error: unknown): string {
  if (isCdkdError(error)) {
    let message = `${error.name}: ${error.message}`;
    if (error.cause && !error.message.includes(error.cause.message)) {
      // Sanitize the whole cause, newlines included (it can quote state-file input), and bound it;
      // secret masking must happen before this truncation.
      const cause = displayAwsMessage(error.cause.message);
      if (cause) message += `\nCaused by: ${cause}`;
    }
    return message;
  }

  if (error instanceof Error) {
    return `${error.name}: ${error.message}`;
  }

  return safeStringify(error);
}

function reportError(error: unknown): number {
  const logger = getLogger();
  const silent = error instanceof CdkdError && (error as CdkdError & { silent?: boolean }).silent;
  if (isSoftAbort(error)) {
    logger.warn((error as Error).message);
  } else if (!silent) {
    logger.error(formatError(error));
  }

  if (error instanceof Error && error.stack) {
    logger.debug('Stack trace:', error.stack);
  }

  const customExitCode =
    error instanceof CdkdError ? (error as CdkdError & { exitCode?: number }).exitCode : undefined;
  return typeof customExitCode === 'number' ? customExitCode : 1;
}

/** Exits at once, so only for an error raised before the command wrote any output. */
export function handleError(error: unknown): never {
  process.exit(reportError(error));
}

export function withErrorHandling<Args extends unknown[], Return extends Promise<void> | void>(
  fn: (...args: Args) => Return
): (...args: Args) => Promise<void> {
  return async (...args: Args): Promise<void> => {
    try {
      await fn(...args);
    } catch (error) {
      await exitAfterOutput(reportError(error));
    }
  };
}

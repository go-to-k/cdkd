import { MAX_CAUSE_CHAIN_DEPTH } from '../deployment/retryable-errors/marks.js';

const RUNNING_OPERATION = /Concurrent operation found\b[^\n]*?\bRequestToken ([0-9a-f-]{36})\b/i;

/** Cloud Control runs one operation per resource, and its refusal names the one that runs. */
export function runningOperationToken(error: unknown): string | undefined {
  let current: unknown = error;
  for (
    let depth = 0;
    depth < MAX_CAUSE_CHAIN_DEPTH && current !== null && typeof current === 'object';
    depth++
  ) {
    const { message, cause } = current as { message?: unknown; cause?: unknown };
    const token = typeof message === 'string' ? RUNNING_OPERATION.exec(message)?.[1] : undefined;
    if (token !== undefined) return token;
    current = cause;
  }
  return undefined;
}

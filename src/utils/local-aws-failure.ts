import { describeAwsFailureForWarn } from 'cdk-local/internal';
import { displaySafe } from './display-safe.js';
import { CdkdError } from './error-handler.js';
import { redactedCause } from './docker-cmd.js';

/**
 * Only service-exception and CdkdError messages print: other error text can leak
 * credential_process command lines.
 */
export function describeLocalAwsFailureForWarn(err: unknown, operation: string): string {
  if (err instanceof CdkdError) return withoutTrailingPeriod(displaySafe(err.message));
  const rendered = describeAwsFailureForWarn(err, operation);
  return withoutTrailingPeriod(displaySafe(rendered));
}

function withoutTrailingPeriod(text: string): string {
  return text.endsWith('.') && !text.endsWith('..') ? text.slice(0, -1) : text;
}

/**
 * Classifiers need the `cause`, but formatError prints cause messages, so pass a redacted copy
 * that keeps the classification fields.
 */
export function redactedAwsCause(err: unknown, message: string): Error | undefined {
  if (!(err instanceof Error)) return undefined;
  let source: Error = err;
  if (err instanceof CdkdError) {
    for (
      let depth = 0;
      depth < 3 && source.cause instanceof Error && !hasSdkMetadata(source);
      depth++
    ) {
      source = source.cause;
    }
  }
  return redactedCause(source, message);
}

function hasSdkMetadata(error: Error): boolean {
  return (error as { $metadata?: unknown }).$metadata !== undefined;
}

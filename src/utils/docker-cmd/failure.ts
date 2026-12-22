import { redactDockerArgvInText } from './argv-in-text.js';

export function describeDockerExecFailure(error: unknown, args: readonly string[]): string {
  const message = thrownMessageText(error) || safeStringify(error);
  const stderrText = capturedStreamText(error, 'stderr');
  return redactDockerArgvInText(stderrText ? `${message}\n${stderrText}` : message, args);
}

/**
 * Duck-type, never `instanceof Error`: thrown values include plain objects and cross-realm Errors
 * that carry stderr.
 */
function capturedStreamText(error: unknown, field: 'stderr' | 'stdout'): string {
  // Must never throw: it runs in catch blocks during cleanup, where a throw skips teardown and
  // leaks Docker resources.
  try {
    const raw = (error as Record<string, unknown> | null | undefined)?.[field];
    if (typeof raw === 'string') return raw.trim();
    if (ArrayBuffer.isView(raw)) {
      return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8').trim();
    }
  } catch {
    /** a diagnostic is never worth aborting cleanup for */
  }
  return '';
}

function thrownMessageText(error: unknown): string {
  try {
    const raw = (error as Record<string, unknown> | null | undefined)?.['message'];
    return typeof raw === 'string' ? raw : '';
  } catch {
    return '';
  }
}

function safeStringify(error: unknown): string {
  try {
    return String(error);
  } catch {
    return '[unstringifiable rejection]';
  }
}

export function describeDockerFailure(error: unknown, args: readonly string[]): string {
  return redactDockerArgvInText(
    capturedStreamText(error, 'stderr') || thrownMessageText(error) || safeStringify(error),
    args
  );
}

/** Allowlist only: never add `cmd`, `stderr` or `stdout`, which hold unredacted text. */
const CLASSIFICATION_FIELDS = [
  'exitCode',
  'code',
  'errno',
  'signal',
  'status',
  'statusCode',
  '$metadata',
  '$fault',
  '$retryable',
  '__type',
] as const;

// The cause is printed: give it only the redacted message, no chained cause, and allowlisted
// fields (`err.cmd` holds the full command line).
export function redactedDockerCause(error: unknown, args: readonly string[]): Error | undefined {
  if (!(error instanceof Error)) return undefined;
  return redactedCause(error, describeDockerFailure(error, args));
}

export function redactedCause(error: Error, message: string): Error {
  const cause = new Error(message);
  try {
    cause.name = error.name;
  } catch {
    /** leave the default 'Error' */
  }
  // The non-retryable marker is a symbol, so copy it explicitly; `Symbol.for` avoids importing
  // from `src/deployment`.
  const NON_RETRYABLE_MARKER = Symbol.for('cdkd.nonRetryable');
  try {
    if ((error as unknown as Record<symbol, unknown>)[NON_RETRYABLE_MARKER] === true) {
      Object.defineProperty(cause, NON_RETRYABLE_MARKER, {
        value: true,
        enumerable: false,
        configurable: true,
      });
    }
  } catch {
    /** a marker that cannot be read is simply not carried */
  }

  const source = error as unknown as Record<string, unknown>;
  const target = cause as unknown as Record<string, unknown>;
  for (const key of CLASSIFICATION_FIELDS) {
    try {
      if (key in source) target[key] = source[key];
    } catch {
      /** a field that cannot be read is simply not carried */
    }
  }
  return cause;
}

export function describeDockerCapturedOutput(
  error: unknown,
  args: readonly string[],
  fallback: string
): string {
  return redactDockerArgvInText(
    capturedStreamText(error, 'stderr') || capturedStreamText(error, 'stdout') || fallback,
    args
  );
}

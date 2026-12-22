/**
 * A shorter thrown message can break substring retry and not-found checks. Thrown text is
 * persisted: keep AWS wording (caller ARN) in debug logs.
 */
export interface AwsFailureText {
  readonly summary: string;
  /**
   * Unredacted: a thrown message built from this is persisted, and AWS AccessDenied text names the
   * caller's ARN.
   */
  readonly detail: string;
  readonly redacted: boolean;
}

export const VERBOSE_POINTER = "Re-run with --verbose for AWS's own message.";

/** A probe registered by logger.ts, not an import: this module must stay a leaf. */
let verboseRunProbe: () => boolean = () => false;

export function registerVerboseRunProbe(probe: () => boolean): void {
  verboseRunProbe = probe;
}

function verboseRun(): boolean {
  try {
    return verboseRunProbe();
  } catch {
    return false;
  }
}

export function verbosePointerSentence(): string {
  return verboseRun() ? '' : `${VERBOSE_POINTER} `;
}

export function verbosePointerTail(): string {
  return verboseRun() ? '' : ` ${VERBOSE_POINTER}`;
}

export function verboseAwareText(quiet: string, verbose: string): string {
  return verboseRun() ? verbose : quiet;
}

function withVerbosePointer(lead: string): string {
  return `${lead}. ${verbosePointerSentence()}`.trimEnd();
}

function redactedAwsFailureSummary(error: Error): string {
  // `name` can be any value and this runs inside a catch, so it must not throw.
  const raw: unknown = error.name;
  const name = raw ? safeStringify(raw) : '';
  return withVerbosePointer(name || 'Error');
}

/**
 * Don't key on `$metadata` presence (smithy retry stamps socket errors) or a `*ProviderError`
 * suffix (TokenProviderError's message is the remedy).
 */
export function isAwsAuthoredFailure(error: Error): boolean {
  const candidate = error as {
    $metadata?: { httpStatusCode?: unknown };
    $fault?: unknown;
  };
  return (
    candidate.$fault !== undefined ||
    typeof candidate.$metadata?.httpStatusCode === 'number' ||
    error.name === 'CredentialsProviderError'
  );
}

/**
 * Like `String(value)`, keeping the Error name that `describeAwsFailure().detail` drops, but never
 * throws.
 */
export function safeStringify(value: unknown): string {
  try {
    return String(value);
  } catch {
    return 'a value that could not be converted to text';
  }
}

export function describeAwsFailure(error: unknown): AwsFailureText {
  if (error instanceof Error) {
    if (!isAwsAuthoredFailure(error)) {
      return { summary: error.message, detail: error.message, redacted: false };
    }
    return {
      summary: redactedAwsFailureSummary(error),
      detail: error.message,
      redacted: true,
    };
  }

  // Must not throw: callers are inside a catch, and `String()` can throw.
  let detail: string;
  try {
    detail = String(error);
  } catch {
    detail = 'a value that could not be converted to text';
  }
  return {
    summary: withVerbosePointer(`a non-Error value of type ${typeof error}`),
    detail,
    redacted: true,
  };
}

/**
 * Keep the colon glued to the code: `isNameCollisionError` skips `AlreadyExists` right after `:`.
 * One ASCII token only, as it is persisted.
 */
export function failureCodeWithoutMessage(
  code: string | undefined,
  source: string,
  field: string = 'code'
): string | undefined {
  const token = code?.trim();
  if (token === undefined || !/^[!-~]+$/.test(token)) return undefined;
  return `${field}:${token} (${source} returned no message).`;
}

/**
 * AWS status reasons can name IAM role ARNs and thrown messages are persisted, so `summary`
 * withholds the text.
 */
export function describeAwsStatusReason(
  reason: { code?: string | undefined; message?: string | undefined } | undefined,
  fallback: string
): AwsFailureText {
  const message = reason?.message;
  const code = reason?.code;
  if (message === undefined || message === '') {
    const text = failureCodeWithoutMessage(code, 'AWS');
    if (text !== undefined) return { summary: text, detail: text, redacted: false };
    return { summary: fallback, detail: fallback, redacted: false };
  }
  return {
    summary: code
      ? withVerbosePointer(code)
      : verbosePointerSentence().trimEnd() || "AWS's reason is in the debug output above.",
    detail: message,
    redacted: true,
  };
}

/** Debug-only: holds AWS's text unredacted. Never throws. */
export function describeAwsErrorDiagnostics(error: unknown): string {
  try {
    return awsErrorDiagnostics(error);
  } catch {
    return 'the failure could not be inspected';
  }
}

const SDK_PLACEHOLDER_MESSAGES = new Set(['', 'UnknownError', 'Unknown']);

interface SdkErrorShape extends Error {
  Code?: unknown;
  code?: unknown;
  cause?: unknown;
  $fault?: unknown;
  $metadata?: {
    httpStatusCode?: unknown;
    requestId?: unknown;
    extendedRequestId?: unknown;
    cfId?: unknown;
    attempts?: unknown;
  };
  $response?: { statusCode?: unknown; headers?: Record<string, unknown> };
}

function responseStatus(e: SdkErrorShape): number | undefined {
  const status = e.$metadata?.httpStatusCode ?? e.$response?.statusCode;
  return typeof status === 'number' ? status : undefined;
}

function layerFields(e: SdkErrorShape): string[] {
  const parts = [`name ${safeStringify(e.name)}`];
  if (e.Code !== undefined && e.Code !== e.name) parts.push(`Code ${safeStringify(e.Code)}`);
  if (e.code !== undefined) parts.push(`code ${safeStringify(e.code)}`);
  const message = typeof e.message === 'string' ? e.message : safeStringify(e.message);
  parts.push(`message ${JSON.stringify(message)}`);
  return parts;
}

function exchangeFields(e: SdkErrorShape): string[] {
  const parts: string[] = [];
  const status = responseStatus(e);
  if (status !== undefined) parts.push(`HTTP ${status}`);
  if (e.$fault !== undefined) parts.push(`fault ${safeStringify(e.$fault)}`);
  const meta = e.$metadata;
  if (meta?.requestId !== undefined) parts.push(`request id ${safeStringify(meta.requestId)}`);
  if (meta?.extendedRequestId !== undefined) {
    parts.push(`extended request id ${safeStringify(meta.extendedRequestId)}`);
  }
  if (meta?.cfId !== undefined) parts.push(`cf id ${safeStringify(meta.cfId)}`);
  if (meta?.attempts !== undefined) parts.push(`attempts ${safeStringify(meta.attempts)}`);
  const length = e.$response?.headers?.['content-length'];
  if (length !== undefined) parts.push(`response content-length ${safeStringify(length)}`);
  return parts;
}

function awsErrorDiagnostics(error: unknown): string {
  if (!(error instanceof Error)) {
    return `a non-Error value of type ${typeof error}: ${safeStringify(error)}`;
  }
  const layers: SdkErrorShape[] = [];
  const segments: string[] = [];
  let current: unknown = error;
  for (let depth = 0; current !== undefined && current !== null && depth < 4; depth++) {
    if (!(current instanceof Error)) {
      segments.push(`cause ${safeStringify(current)}`);
      break;
    }
    const layer = current as SdkErrorShape;
    layers.push(layer);
    const fields = [...exchangeFields(layer), ...layerFields(layer)].join(', ');
    segments.push(depth === 0 ? fields : `cause: ${fields}`);
    current = layer.cause;
  }

  const answered = layers.find((l) => responseStatus(l) !== undefined || l.$fault !== undefined);
  let verdict = '';
  if (answered !== undefined) {
    const message = typeof answered.message === 'string' ? answered.message : '';
    if (SDK_PLACEHOLDER_MESSAGES.has(message) && answered.Code === undefined) {
      const length = answered.$response?.headers?.['content-length'];
      verdict =
        ' AWS returned no error message' +
        (length === '0' || length === 0 ? ' (the response body was empty).' : '.');
    }
  } else if (
    layers.some(
      (l) => l.$metadata !== undefined || (typeof l.code === 'string' && /^E[A-Z]+$/.test(l.code))
    )
  ) {
    verdict = ' No AWS response was received: the request failed before AWS answered.';
  }
  return `${segments.join('; ')}.${verdict}`;
}

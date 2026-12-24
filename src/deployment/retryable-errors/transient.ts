import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import {
  MAX_CAUSE_CHAIN_DEPTH,
  THROTTLING_ERROR_NAMES,
  isMarkedNonRetryable,
  isThrottlingError,
  hasRedactedCause,
} from './marks.js';
import { DEPENDENT_RELEASE_ERROR_MESSAGE_PATTERNS } from './dependent-release.js';
import { hasFreshRoleRefusalShape } from './fresh-role-patterns.js';
import {
  RETRYABLE_ERROR_MESSAGE_PATTERNS,
  IAM_PROPAGATION_ERROR_MESSAGE_PATTERNS,
  RESOURCE_POLICY_PRINCIPAL_PATTERNS,
} from './patterns.js';

/**
 * Keep apart from RETRYABLE_HTTP_STATUS_CODES: isThrottlingError callers want throttles only, not
 * server errors.
 */
export const TRANSIENT_SERVER_ERROR_STATUS_CODES: ReadonlySet<number> = new Set([
  500, 502, 503, 504,
]);

export function isTransientServerError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_CHAIN_DEPTH && current != null; depth++) {
    const status = (current as { $metadata?: { httpStatusCode?: number } }).$metadata
      ?.httpStatusCode;
    if (status !== undefined && TRANSIENT_SERVER_ERROR_STATUS_CODES.has(status)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** Only codes that can follow a sent request; ECONNREFUSED and unreachable hosts never connected. */
const AMBIGUOUS_SOCKET_ERROR_CODES: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'EADDRNOTAVAIL',
]);

/**
 * GeneralServiceException and handler Throttling count: a handler can report them after creating
 * the resource.
 */
const AMBIGUOUS_CC_HANDLER_ERROR_CODES: ReadonlySet<string> = new Set([
  'InternalFailure',
  // Not in the SDK's HandlerErrorCode enum, but a CloudFormation handler can still emit it.
  'HandlerInternalFailure',
  'ServiceInternalError',
  'NetworkFailure',
  'NotStabilized',
  'ServiceTimeout',
  'GeneralServiceException',
  'Throttling',
]);

export function isAmbiguousCcHandlerErrorCode(code: string | undefined): boolean {
  return code !== undefined && AMBIGUOUS_CC_HANDLER_ERROR_CODES.has(code);
}

/**
 * Errs toward true: a false positive only withholds delete-first; a false negative deletes a live
 * resource. Must never throw.
 */
export function isAmbiguousOutcomeError(error: unknown): boolean {
  try {
    let current: unknown = error;
    for (
      let depth = 0;
      depth < MAX_CAUSE_CHAIN_DEPTH && typeof current === 'object' && current !== null;
      depth++
    ) {
      const link = current as {
        name?: unknown;
        code?: unknown;
        ccErrorCode?: unknown;
        $retryable?: { throttling?: unknown };
        $metadata?: { httpStatusCode?: unknown };
        cause?: unknown;
      };
      if (typeof link.name === 'string' && THROTTLING_ERROR_NAMES.has(link.name)) return false;
      if (link.$retryable?.throttling === true) return false;
      const status = link.$metadata?.httpStatusCode;
      if (typeof status === 'number' && TRANSIENT_SERVER_ERROR_STATUS_CODES.has(status)) {
        return true;
      }
      if (typeof link.code === 'string' && AMBIGUOUS_SOCKET_ERROR_CODES.has(link.code)) return true;
      if (link.name === 'TimeoutError') return true;
      if (
        typeof link.ccErrorCode === 'string' &&
        AMBIGUOUS_CC_HANDLER_ERROR_CODES.has(link.ccErrorCode)
      ) {
        return true;
      }
      current = link.cause;
    }
  } catch {
    // Unreadable chain: not ambiguous, per the doc above.
  }
  return false;
}

/** Use only for calls declared safe to replay (idempotent create). Must never throw. */
export function isAmbiguousSocketError(error: unknown): boolean {
  try {
    let current: unknown = error;
    for (
      let depth = 0;
      depth < MAX_CAUSE_CHAIN_DEPTH && typeof current === 'object' && current !== null;
      depth++
    ) {
      const link = current as {
        name?: unknown;
        code?: unknown;
        $retryable?: { throttling?: unknown };
        cause?: unknown;
      };
      if (typeof link.name === 'string' && THROTTLING_ERROR_NAMES.has(link.name)) return false;
      if (link.$retryable?.throttling === true) return false;
      if (typeof link.code === 'string' && AMBIGUOUS_SOCKET_ERROR_CODES.has(link.code)) return true;
      if (link.name === 'TimeoutError') return true;
      current = link.cause;
    }
  } catch {
    // Unreadable chain: not a socket error, per the doc above.
  }
  return false;
}

export interface RetryClassificationSignals {
  name?: string | undefined;
  httpStatusCode?: number | undefined;
  requestId?: string | undefined;
  noMetadata: boolean;
}

export function describeRetryClassificationSignals(error: unknown): RetryClassificationSignals {
  let current: unknown = error;
  let deepestName: string | undefined;
  let sawMetadata = false;
  let metadataName: string | undefined;
  let metadataRequestId: string | undefined;

  for (let depth = 0; depth < MAX_CAUSE_CHAIN_DEPTH && current != null; depth++) {
    const name = (current as { name?: unknown }).name;
    // Depth 0 is normally cdkd's own wrapper, so its name is not used as the fallback; it counts
    // only when that link itself carries $metadata.
    if (depth > 0 && typeof name === 'string' && name !== '') {
      deepestName = name;
    }

    const metadata = (current as { $metadata?: unknown }).$metadata;
    if (metadata != null && typeof metadata === 'object' && !Array.isArray(metadata)) {
      const { httpStatusCode, requestId } = metadata as {
        httpStatusCode?: unknown;
        requestId?: unknown;
      };
      const linkName = typeof name === 'string' && name !== '' ? name : undefined;
      if (!sawMetadata) {
        sawMetadata = true;
        metadataName = linkName;
        metadataRequestId =
          typeof requestId === 'string' && requestId !== '' ? requestId : undefined;
      }
      // Return only on a link with a status: a network failure's $metadata has none while its
      // cause may.
      if (typeof httpStatusCode === 'number') {
        return {
          name: linkName ?? deepestName,
          httpStatusCode,
          requestId:
            (typeof requestId === 'string' && requestId !== '' ? requestId : undefined) ??
            metadataRequestId,
          noMetadata: false,
        };
      }
    }
    current = (current as { cause?: unknown }).cause;
  }

  return {
    name: metadataName ?? deepestName,
    requestId: metadataRequestId,
    noMetadata: !sawMetadata,
  };
}

export function formatRetryClassificationSignals(error: unknown): string {
  const signals = describeRetryClassificationSignals(error);
  if (
    signals.name === undefined &&
    signals.httpStatusCode === undefined &&
    signals.requestId === undefined
  ) {
    return '';
  }
  const parts: string[] = [];
  if (signals.name !== undefined) parts.push(`name=${signals.name}`);
  if (signals.httpStatusCode !== undefined) parts.push(`http=${signals.httpStatusCode}`);
  if (signals.requestId !== undefined) parts.push(`requestId=${signals.requestId}`);
  if (signals.noMetadata) parts.push('no-$metadata');
  return ` [${parts.join(' ')}]`;
}

/**
 * Kept out of isThrottlingError: unlike an API-level throttle, a handler throttle is also
 * ambiguous.
 */
export function isCcHandlerThrottlingError(error: unknown): boolean {
  return hasCcErrorCode(error, 'Throttling');
}

export function isCcHandlerDenial(error: unknown): boolean {
  return hasCcErrorCode(error, 'AccessDenied');
}

function hasCcErrorCode(error: unknown, code: string): boolean {
  try {
    let current: unknown = error;
    for (
      let depth = 0;
      depth < MAX_CAUSE_CHAIN_DEPTH && typeof current === 'object' && current !== null;
      depth++
    ) {
      const link = current as { ccErrorCode?: unknown; cause?: unknown };
      if (link.ccErrorCode === code) return true;
      current = link.cause;
    }
  } catch {
    // Unreadable chain: no code.
  }
  return false;
}

export function isRetryableTransientError(error: unknown, message: string): boolean {
  if (isMarkedNonRetryable(error)) return false;
  // An explicit Deny must be rejected before the `not authorized to perform` pattern matches it.
  if (isExplicitDenyError(message)) return false;
  if (isThrottlingError(error)) return true;
  if (isCcHandlerThrottlingError(error)) return true;
  if (isTransientServerError(error)) return true;

  return (
    RETRYABLE_ERROR_MESSAGE_PATTERNS.some((p) => message.includes(p)) ||
    isFreshRoleRefusalError(message) ||
    DEPENDENT_RELEASE_ERROR_MESSAGE_PATTERNS.some((p) => p.test(message))
  );
}

/**
 * Classification only: never log or throw the result, as it includes text that redaction
 * withholds.
 */
export function retryClassificationText(error: unknown): string {
  const top = describeAwsFailure(error).detail;
  // Join causes only for redacted chains: always joining makes unmarked `Failed to <op> resource`
  // wrappers retryable.
  if (!hasRedactedCause(error)) return top;

  const parts: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (
    let depth = 0;
    depth < MAX_CAUSE_CHAIN_DEPTH && current != null && !seen.has(current);
    depth++
  ) {
    seen.add(current);
    if (current instanceof Error) {
      if (current.message) parts.push(current.message);
    } else {
      // String() can throw (Object.create(null)), and callers run this inside catch blocks.
      try {
        parts.push(String(current));
      } catch {
        // No text to add; this function must not log.
      }
    }
    current = (current as { cause?: unknown } | undefined)?.cause;
  }
  return parts.join('\n');
}

/**
 * In withRetry this selects only the cadence; patterns must also be in
 * RETRYABLE_ERROR_MESSAGE_PATTERNS. The custom-resource Invoke classifier reads it too.
 */
export function isIamPropagationError(message: string): boolean {
  if (isExplicitDenyError(message)) return false;
  return IAM_PROPAGATION_ERROR_MESSAGE_PATTERNS.some((p) => message.includes(p));
}

/**
 * Keep out of isIamPropagationError: the custom-resource Invoke classifier reads that, and a retry
 * can replay a customer's handler.
 */
export function isFreshRoleRefusalError(message: string): boolean {
  return hasFreshRoleRefusalShape(message);
}

export function isResourcePolicyPrincipalError(message: string): boolean {
  return RESOURCE_POLICY_PRINCIPAL_PATTERNS.some((p) => message.includes(p));
}

/** No trailing `in`: older messages end at `deny`, and the role-trust form reads `in the`. */
const EXPLICIT_DENY_PHRASE = 'with an explicit deny';

/**
 * Fixed constants so thrown messages never echo AWS text, which names the caller's account and
 * role.
 */
const EXPLICIT_DENY_POLICY_KINDS: readonly string[] = [
  'service control policy',
  'resource control policy',
  'identity-based policy',
  'resource-based policy',
  'permissions boundary',
  'session policy',
  'VPC endpoint policy',
  'role trust policy',
];

/** Pass retryClassificationText: S3's wrapper leaves this phrase only on the cause chain. */
export function isExplicitDenyError(message: string): boolean {
  return message.includes(EXPLICIT_DENY_PHRASE);
}

export function explicitDenyPolicyKind(message: string): string | undefined {
  const at = message.indexOf(EXPLICIT_DENY_PHRASE);
  if (at < 0) return undefined;
  const rest = message.slice(at + EXPLICIT_DENY_PHRASE.length);
  const article = /^ in (?:a|an|the) /.exec(rest);
  if (article === null) return undefined;
  const tail = rest.slice(article[0].length);
  return EXPLICIT_DENY_POLICY_KINDS.find((kind) => tail.startsWith(kind));
}

const THROTTLE_STATUS: ReadonlySet<number> = new Set([429]);

/** Throttles only, one Cloud Control relays in a status message included; not a 503. */
export function isThrottleRefusal(error: unknown): boolean {
  if (isThrottlingError(error, THROTTLE_STATUS) || isCcHandlerThrottlingError(error)) return true;
  const text = retryClassificationText(error);
  return text.includes('Rate exceeded') || text.includes('Too Many Requests');
}

/** Destroy, rollback deletes and isTerminalDeleteFailure share this verdict and must agree. */
export function isRetryableDeleteFailure(
  error: unknown,
  classificationText: string = retryClassificationText(error)
): boolean {
  return (
    !isMarkedNonRetryable(error) &&
    (isRetryableTransientError(error, classificationText) ||
      classificationText.includes('Too Many Requests'))
  );
}

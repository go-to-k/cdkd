import { isAwsAuthoredFailure, VERBOSE_POINTER } from '../../utils/aws-failure-text.js';
import { escapeRegExp } from '../../utils/regexp.js';
import { hasRedactedCause, MAX_CAUSE_CHAIN_DEPTH } from './marks.js';
import { NAME_COOLDOWN_ERROR_MESSAGE_PATTERNS } from './patterns.js';

/** Lookarounds skip tokens inside names or ARNs, such as a logical id containing AlreadyExists. */
const ALREADY_EXISTS_CODE = /(?<![-:/])\b[A-Za-z0-9]*AlreadyExists(?:Exception|Fault)?\b(?!-)/;

/**
 * A match can license a DELETE. Lambda says "already exist"; skip "must already exist". Not by
 * name: PENDING is also a conflict.
 */
export function isNameCollisionError(message: string): boolean {
  return (
    /(?<!\b(?:must|not|should|may|cannot)\s)already exists?\b/i.test(message) ||
    ALREADY_EXISTS_CODE.test(message)
  );
}

/** Lets a wrap that withholds AWS's text still be recognized as a name collision. */
export function relayedNameCollision(withheldText: string): string {
  return isNameCollisionError(withheldText) ? ' AWS reports that it already exists.' : '';
}

/** Add only names that mean nothing but "name taken": a false positive leads to a DELETE. */
export const NAME_COLLISION_ERROR_NAMES: ReadonlySet<string> = new Set([
  'DuplicateTargetGroupNameException',
  'DuplicateLoadBalancerNameException',
  'DuplicateTrustStoreNameException',
]);

const NAME_COLLISION_MARKER = Symbol.for('cdkd.nameCollision');

export function markNameCollision<E extends Error>(error: E): E {
  if (!Object.isExtensible(error)) return error;
  Object.defineProperty(error, NAME_COLLISION_MARKER, {
    value: true,
    enumerable: false,
    configurable: true,
  });
  return error;
}

const REPLAY_MAY_COLLIDE_MARKER = Symbol.for('cdkd.replayMayCollide');

/**
 * An earlier attempt may have made the resource, so "already exists" may be itself; the stamp
 * blocks delete-first.
 */
export function markReplayMayCollide<E>(error: E): E {
  try {
    if (
      (typeof error !== 'object' && typeof error !== 'function') ||
      error === null ||
      !Object.isExtensible(error)
    ) {
      return error;
    }
    Object.defineProperty(error, REPLAY_MAY_COLLIDE_MARKER, {
      value: true,
      enumerable: false,
      configurable: true,
      writable: false,
    });
  } catch {
    // Unstampable: return as is, never throw.
  }
  return error;
}

export function hasReplayMayCollide(error: unknown): boolean {
  try {
    let current: unknown = error;
    for (
      let depth = 0;
      depth < MAX_CAUSE_CHAIN_DEPTH &&
      (typeof current === 'object' || typeof current === 'function') &&
      current !== null;
      depth++
    ) {
      if (Object.getOwnPropertyDescriptor(current, REPLAY_MAY_COLLIDE_MARKER)?.value === true) {
        return true;
      }
      current = (current as { cause?: unknown }).cause;
    }
  } catch {
    // Unreadable chain: unstamped.
  }
  return false;
}

/** A true verdict licenses a DELETE; providers must thread the SDK error as `cause`. */
export function isNameCollisionErrorFrom(error: unknown, logicalId: string): boolean {
  if (hasReplayMayCollide(error)) return false;
  return relaysNameCollision(error, logicalId, () => false);
}

/**
 * ADVICE ONLY: never gate a delete on this, as the collision is likely with this create's own
 * earlier attempt.
 */
export function isReplayedNameCollisionFrom(
  error: unknown,
  logicalId: string,
  isRetryAnchor: (link: unknown) => boolean
): boolean {
  if (!hasReplayMayCollide(error)) return false;
  return relaysNameCollision(error, logicalId, isRetryAnchor);
}

function relaysNameCollision(
  error: unknown,
  logicalId: string,
  isRetryAnchor: (link: unknown) => boolean
): boolean {
  const topRelaysIt =
    error instanceof Error &&
    typeof error.message === 'string' &&
    isNameCollisionError(error.message);
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_CHAIN_DEPTH && current != null; depth++) {
    const link = current as {
      name?: unknown;
      message?: unknown;
      logicalId?: unknown;
      ccErrorCode?: unknown;
      $metadata?: unknown;
      cause?: unknown;
    };

    // Anchor check first: an error naming another resource must never classify this one.
    if (
      typeof link.logicalId === 'string' &&
      link.logicalId !== logicalId &&
      !isRetryAnchor(current)
    ) {
      return false;
    }

    if (typeof link.name === 'string' && NAME_COLLISION_ERROR_NAMES.has(link.name)) return true;

    if (link.ccErrorCode === 'AlreadyExists') return true;

    if ((link as Record<symbol, unknown>)[NAME_COLLISION_MARKER] === true) return true;

    if (
      topRelaysIt &&
      current instanceof Error &&
      isAwsAuthoredFailure(current) &&
      typeof link.message === 'string' &&
      isNameCollisionError(link.message)
    ) {
      return true;
    }

    current = link.cause;
  }
  return false;
}

/**
 * Keep cooldowns out of isNameCollisionError: deleting the new resource would not release the old
 * name.
 */
export function isNameCooldownError(message: string): boolean {
  return NAME_COOLDOWN_ERROR_MESSAGE_PATTERNS.some((p) => message.includes(p));
}

/** Strip only for `markRedactedCause` errors: an unstamped wrap has no other text to classify. */
const REDACTED_ALREADY_EXISTS_CLASS = new RegExp(
  `\\b[A-Za-z0-9]*AlreadyExists(?:Exception|Fault)?(?=\\.(?: ${escapeRegExp(VERBOSE_POINTER)})?(?:\\s|$|[;)'"]))`,
  'g'
);

export function isRecreateRetryableError(message: string, error?: unknown): boolean {
  const collisionText =
    error !== undefined && hasRedactedCause(error)
      ? message.replace(REDACTED_ALREADY_EXISTS_CLASS, '')
      : message;
  return isNameCollisionError(collisionText) || isNameCooldownError(message);
}

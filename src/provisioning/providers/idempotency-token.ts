import { createHash, randomUUID } from 'node:crypto';
import { getCurrentStackName } from '../resource-name.js';
import { injectiveKey } from '../../state/record-keys.js';
import { ambientRegion } from '../../utils/stack-aws-scope.js';

/** Keeps a later run from deriving the same token. */
const PROCESS_NONCE = randomUUID();

const inFlight = new Map<string, string>();

/**
 * Release count, hashed into the token so a re-acquire after a successful create (--replace
 * delete-then-create) gets a different token.
 */
const generations = new Map<string, number>();

const MAX_TRACKED_GENERATIONS = 100_000;

export interface IdempotencyToken {
  readonly value: string;
  /** Call only after the create succeeds; releasing on failure breaks retry idempotency. */
  release(): void;
}

export interface AcquireIdempotencyTokenOptions {
  scope: string;
  logicalId: string;
  maxLength?: number;
  /** `alphanumeric` omits the hyphen: ACM `RequestCertificate` tokens must match `\w+`. */
  charset?: 'default' | 'alphanumeric';
}

const tokenKey = (
  scope: string,
  logicalId: string,
  maxLength: number,
  charset: 'default' | 'alphanumeric'
): string =>
  injectiveKey(
    scope,
    ambientRegion() ?? '',
    getCurrentStackName() ?? '',
    logicalId,
    maxLength,
    charset
  );

const derive = (
  key: string,
  generation: number,
  maxLength: number,
  charset: 'default' | 'alphanumeric'
): string => {
  const digest = createHash('sha256')
    .update(`${PROCESS_NONCE}\u0000${key}\u0000${generation}`)
    .digest('hex');
  const separator = charset === 'alphanumeric' ? '' : '-';
  return `cdkd${separator}${digest}`.slice(0, maxLength);
};

export function acquireIdempotencyToken(options: AcquireIdempotencyTokenOptions): IdempotencyToken {
  const { scope, logicalId, maxLength = 64, charset = 'default' } = options;
  const key = tokenKey(scope, logicalId, maxLength, charset);
  const existing = inFlight.get(key);
  const value = existing ?? derive(key, generations.get(key) ?? 0, maxLength, charset);
  if (existing === undefined) {
    inFlight.set(key, value);
  }
  return {
    value,
    release: (): void => {
      if (!inFlight.has(key)) {
        return;
      }
      inFlight.delete(key);
      const generation = (generations.get(key) ?? 0) + 1;
      if (!generations.has(key) && generations.size >= MAX_TRACKED_GENERATIONS) {
        const oldest = generations.keys().next();
        if (!oldest.done) {
          generations.delete(oldest.value);
        }
      }
      generations.set(key, generation);
    },
  };
}

let unscopedCreateTokensAllowed = false;

export function allowUnscopedCreateTokensForTests(allowed: boolean): boolean {
  const previous = unscopedCreateTokensAllowed;
  unscopedCreateTokensAllowed = allowed;
  return previous;
}

const STACK_SCOPED_DIGEST_LENGTH = 12;

export interface StackScopedCreateTokenOptions {
  logicalId: string;
  /** Keep the order fixed: the token must be identical across runs. */
  immutableInputs: readonly unknown[];
  maxLength: number;
}

/** Must stay deterministic across runs: these APIs bind the token for the life of the resource. */
export function stackScopedCreateToken(options: StackScopedCreateTokenOptions): string {
  const { logicalId, immutableInputs, maxLength } = options;
  const stackName = getCurrentStackName();
  if (stackName === undefined && !unscopedCreateTokensAllowed) {
    throw new Error(
      `cdkd internal error: a create token for ${logicalId} was requested outside a stack scope (withStackScope), so it cannot be scoped to its stack`
    );
  }
  const digest = createHash('sha256')
    .update(
      injectiveKey(
        stackName ?? '',
        ambientRegion() ?? '',
        logicalId,
        ...immutableInputs.map((v) => JSON.stringify(v ?? null))
      )
    )
    .digest('hex')
    .slice(0, STACK_SCOPED_DIGEST_LENGTH);
  const prefixLength = maxLength - 'cdkd-'.length - 1 - STACK_SCOPED_DIGEST_LENGTH;
  return `cdkd-${logicalId.slice(0, prefixLength)}-${digest}`;
}

export function resetIdempotencyTokensForTests(): void {
  inFlight.clear();
  generations.clear();
}

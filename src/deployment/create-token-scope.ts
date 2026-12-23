import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

interface Unanswered {
  readonly request: string;
  readonly token: string;
}

interface CreateTokenScope {
  readonly logicalId: string;
  unanswered: Unanswered | undefined;
}

const store = new AsyncLocalStorage<CreateTokenScope>();

/** Bind around every attempt of one resource operation, so a retry can find the earlier token. */
export function withCreateTokens<T>(logicalId: string, fn: () => T): T {
  return store.run({ logicalId, unanswered: undefined }, fn);
}

function scopeOf(logicalId: string): CreateTokenScope | undefined {
  const scope = store.getStore();
  return scope?.logicalId === logicalId ? scope : undefined;
}

/**
 * The Cloud Control token to send a create with. While AWS has not answered, the same request gets
 * the same token, so a create that landed is returned instead of made twice. AWS keeps no token of
 * a request it refused.
 */
export function createTokenFor(logicalId: string, request: string): string {
  const scope = scopeOf(logicalId);
  if (scope?.unanswered?.request === request) return scope.unanswered.token;
  const token = randomUUID();
  if (scope) scope.unanswered = { request, token };
  return token;
}

export function noteCreateAnswered(logicalId: string): void {
  const scope = scopeOf(logicalId);
  if (scope) scope.unanswered = undefined;
}

/** A sent create that AWS has not accepted by an answer cdkd received: it may have landed. */
export function hasUnansweredCreate(logicalId: string): boolean {
  return scopeOf(logicalId)?.unanswered !== undefined;
}

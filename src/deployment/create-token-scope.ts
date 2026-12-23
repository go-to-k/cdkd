import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

interface CreateTokenScope {
  readonly logicalId: string;
  /**
   * Request to token. One attempt can send two requests (the second without the read-only values
   * AWS refused), so the first must not displace the token of an unanswered second.
   */
  readonly unanswered: Map<string, string>;
}

const store = new AsyncLocalStorage<CreateTokenScope>();

/** Bind around every attempt of one resource operation, so a retry can find the earlier token. */
export function withCreateTokens<T>(logicalId: string, fn: () => T): T {
  return store.run({ logicalId, unanswered: new Map() }, fn);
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
  const earlier = scope?.unanswered.get(request);
  if (earlier !== undefined) return earlier;
  const token = randomUUID();
  scope?.unanswered.set(request, token);
  return token;
}

export function noteCreateAnswered(logicalId: string): void {
  scopeOf(logicalId)?.unanswered.clear();
}

/** A sent create that AWS has not accepted by an answer cdkd received: it may have landed. */
export function hasUnansweredCreate(logicalId: string): boolean {
  return (scopeOf(logicalId)?.unanswered.size ?? 0) > 0;
}

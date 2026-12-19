/**
 * go-to-k/cdkd#8661: a scope in which drift's comparison makes no AWS call.
 *
 * `computeDriftChanges` runs a provider's `canonicalizeDriftPair`, and a few
 * of those look AWS up to tell two spellings of one value apart (an EC2
 * instance's AMI and snapshot sizes, a DynamoDB global table replica's KMS
 * key manager, an RDS backup replication key's alias, an AppSync schema's S3
 * object). A writer that compares a fresh read with the record it is about to
 * become the baseline of (`deployment/expected-baseline.ts`) runs inside this
 * scope: such a lookup answers nothing, the pair stays as read, and the
 * difference is reported rather than hidden, as on a failed lookup. Each
 * lookup site consults {@link driftLookupsBarred} before its call. LEAF.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const scope = new AsyncLocalStorage<true>();

/** Run `fn` with every drift canonicalizer lookup barred. */
export function withoutDriftLookups<T>(fn: () => Promise<T>): Promise<T> {
  return scope.run(true, fn);
}

/** Whether the caller runs inside {@link withoutDriftLookups}. */
export function driftLookupsBarred(): boolean {
  return scope.getStore() === true;
}

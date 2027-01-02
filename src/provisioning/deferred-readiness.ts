import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Import no project modules here: every provider may import this file, and it must not pull the
 * engine onto their startup path.
 */

/** Must resolve when ready, reject on failure or timeout, and stop polling once `signal` aborts. */
export type ReadinessWait = (signal: AbortSignal) => Promise<unknown>;

/** Runs the wait in the skipping operation's async context (secret masking), not the consumer's. */
export interface DeferredReadinessEntry {
  readonly wait: ReadinessWait;
  readonly inContext: <R>(fn: () => R) => R;
  readonly kind?: ReadinessKind;
  readonly remainingMs?: () => number;
  readonly notAfterRefusal?: boolean;
}

export interface DeferReadinessOptions {
  readonly kind?: ReadinessKind;
  readonly remainingMs?: () => number;
  /**
   * A refused dependent does not run this wait: it can last until somebody acts, or AWS accepts
   * every reference to the resource before it ends.
   */
  readonly notAfterRefusal?: boolean;
}

export type ReadinessKind = 'skipped-wait' | 'iam-propagation';

export function throwIfReadinessAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw new Error('readiness wait aborted');
}

export function abortableSleep(
  sleep: (ms: number) => Promise<void>,
  ms: number,
  signal: AbortSignal | undefined
): Promise<void> {
  if (signal === undefined) return sleep(ms);
  throwIfReadinessAborted(signal);
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error('readiness wait aborted'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Waits for the resources a refused call depends on. */
export interface UpstreamWait {
  (): Promise<void>;
  /** Whether AWS's text holds the physical id of one of them. */
  readonly names?: (text: string) => boolean;
}

export interface DeferredReadinessScope {
  readonly logicalId: string;
  readonly resourceType: string;
  /** Keyed by physical id, so a retry replaces its wait. */
  readonly deferred: Map<string, DeferredReadinessEntry>;
  readonly awaitUpstreamReadiness: () => Promise<void>;
  readonly awaitUpstreamReadinessRaw: () => Promise<void>;
  readonly awaitDeferredResource: (physicalId: string, reason: string) => Promise<void> | undefined;
  /**
   * The waits still open for the resources this one depends on directly, read as its call is sent.
   * Undefined when there is none. Running it resolves once they are ready.
   */
  readonly unreadyUpstream?: () => UpstreamWait | undefined;
  /** Why the deploy starts nothing more, or undefined while it goes on. */
  readonly stoppedBy?: () => 'user' | 'sibling-failure' | undefined;
  /** A replacement has deleted the old resource, so its create is all that puts one back. */
  readonly oldDeleted?: () => boolean;
}

const storage = new AsyncLocalStorage<DeferredReadinessScope>();

export function withDeferredReadinessScope<T>(
  scope: DeferredReadinessScope,
  fn: () => Promise<T>
): Promise<T> {
  return storage.run(scope, fn);
}

function anchoredScope(
  logicalId: string,
  resourceType: string
): DeferredReadinessScope | undefined {
  const scope = storage.getStore();
  return scope !== undefined && scope.logicalId === logicalId && scope.resourceType === resourceType
    ? scope
    : undefined;
}

export function deferReadiness(
  logicalId: string,
  resourceType: string,
  physicalId: string,
  wait: ReadinessWait,
  options: DeferReadinessOptions = {}
): void {
  if (typeof physicalId !== 'string' || physicalId === '') return;
  const scope = anchoredScope(logicalId, resourceType);
  if (scope === undefined) return;
  scope.deferred.set(physicalId, {
    wait,
    inContext: AsyncLocalStorage.snapshot(),
    kind: options.kind ?? 'skipped-wait',
    ...(options.remainingMs !== undefined && { remainingMs: options.remainingMs }),
    ...(options.notAfterRefusal === true && { notAfterRefusal: true }),
  });
}

export function awaitDeferredResource(
  logicalId: string,
  resourceType: string,
  physicalId: string,
  reason: string
): Promise<void> | undefined {
  return anchoredScope(logicalId, resourceType)?.awaitDeferredResource(physicalId, reason);
}

/**
 * Anchored: a nested stack's rollback runs inside its parent's scope, and must go on after the
 * failure that stopped the deploy.
 */
export function deployStopCause(
  logicalId: string,
  resourceType: string
): 'user' | 'sibling-failure' | undefined {
  return anchoredScope(logicalId, resourceType)?.stoppedBy?.();
}

export function createRestoresDeleted(logicalId: string, resourceType: string): boolean {
  return anchoredScope(logicalId, resourceType)?.oldDeleted?.() === true;
}

export function unreadyUpstreamOf(logicalId: string): UpstreamWait | undefined {
  const scope = storage.getStore();
  return scope?.logicalId === logicalId ? scope.unreadyUpstream?.() : undefined;
}

export function currentDeferredReadinessScope(): DeferredReadinessScope | undefined {
  return storage.getStore();
}

export function awaitUpstreamReadiness(logicalId: string): Promise<void> {
  const scope = storage.getStore();
  return scope !== undefined && scope.logicalId === logicalId
    ? scope.awaitUpstreamReadiness()
    : Promise.resolve();
}

import type { DestructiveChange } from '../../analyzer/destructive-changes.js';
import type { LockRecoveryContext } from '../../state/lock-contention-message.js';
import type { ForeignHolding } from '../../deployment/rollback-executor/journaled-orphans.js';
import type { StackState } from '../../types/state.js';
import { displayIdent, safeMsg } from '../../utils/display-safe.js';
import { getLogger } from '../../utils/logger.js';
import {
  applyCrossPrefixScan,
  crossPrefixDeniedWarning,
  type CrossPrefixScanResult,
} from '../../state/cross-prefix-stack-scan.js';
import type { CrossPrefixGuard } from '../../state/stack-registry.js';
import type { S3StateBackend } from '../../state/s3-state-backend.js';
import { releaseRegistryMarkerQuietly } from './registry-release.js';

export type CrossPrefixSource = Pick<CrossPrefixGuard, 'full'> &
  Partial<Pick<CrossPrefixGuard, 'knownMarker'>>;

/** The engine and cross-prefix checks must share this so both read the same state key. */
export function deployStackRegion(
  stack: { region?: string | undefined },
  baseRegion: string
): string {
  return stack.region || baseRegion;
}

export function createCrossPrefixDeployGate(opts: {
  stackName: string;
  region: string;
  bucket: string;
  recovery?: LockRecoveryContext | undefined;
  guard: Pick<CrossPrefixGuard, 'firstDeploy'>;
}): (stackName: string, state: StackState | undefined) => Promise<void> {
  return async (gateStackName, state) => {
    if (gateStackName !== opts.stackName) return;
    if (state !== undefined) return;
    const result = await opts.guard.firstDeploy(opts.stackName, opts.region);
    applyCrossPrefixScan(
      result,
      {
        stackName: opts.stackName,
        region: opts.region,
        bucket: opts.bucket,
        recovery: opts.recovery,
      },
      'deploy',
      ...reportOnce(result)
    );
  };
}

const reported = new WeakSet<object>();
function reportOnce(
  result: CrossPrefixScanResult
): [(message: string) => void, (message: string) => void] {
  const first = !reported.has(result);
  reported.add(result);
  return first
    ? [(message) => getLogger().warn(message), (message) => getLogger().info(message)]
    : [() => undefined, () => undefined];
}

export function createCrossPrefixDestructiveGate(opts: {
  region: string;
  bucket: string;
  recovery?: LockRecoveryContext | undefined;
  cache: CrossPrefixSource;
}): (
  stackName: string,
  destructive: readonly DestructiveChange[],
  stage?: 'late'
) => Promise<void> {
  return async (stackName, _destructive, stage) => {
    const result = await opts.cache.full(stackName, opts.region);
    applyCrossPrefixScan(
      result,
      { stackName, region: opts.region, bucket: opts.bucket, recovery: opts.recovery },
      stage === 'late' ? 'deploy-late-replace' : 'deploy-destructive',
      ...reportOnce(result)
    );
  };
}

/** 403 only warns (identities may be scoped to one prefix); other check failures keep the resource. */
export function createCrossPrefixHolder(opts: {
  region: string;
  bucket: string;
  cache: CrossPrefixSource;
}): (stackName: string) => Promise<ForeignHolding> {
  return async (stackName) => {
    const result = await opts.cache.full(stackName, opts.region);
    switch (result.kind) {
      case 'found':
        return {
          kind: 'unreadable',
          what: safeMsg`bucket ${opts.bucket} also records this stack under another state prefix (${displayIdent(result.prefixes[0])}), whose record may hold it`,
        };
      case 'in-progress':
        return {
          kind: 'unreadable',
          what: safeMsg`bucket ${opts.bucket} assigns this stack to another state prefix (${displayIdent(result.prefix)}), where a deploy may be in progress`,
        };
      case 'failed':
        return {
          kind: 'unreadable',
          what: safeMsg`the other state prefixes of bucket ${opts.bucket} could not be checked`,
          retryable: true,
        };
      case 'denied':
        reportOnce(result)[0](
          crossPrefixDeniedWarning(
            { stackName, region: opts.region, bucket: opts.bucket },
            result.error,
            result.stage
          )
        );
        return undefined;
      default:
        return undefined;
    }
  };
}

export function crossPrefixEngineOptions(opts: {
  stackName: string;
  region: string;
  bucket: string;
  recovery?: LockRecoveryContext | undefined;
  guard: Pick<CrossPrefixGuard, 'full' | 'firstDeploy'> &
    Partial<Pick<CrossPrefixGuard, 'knownMarker'>>;
  backend?: Pick<S3StateBackend, 'releaseRegistryMarker'>;
}): {
  firstDeployGate: (stackName: string, state: StackState | undefined) => Promise<void>;
  onFirstDeployLeftNoRecord?: (stackName: string) => Promise<void>;
  onDestructivePlan: (
    stackName: string,
    destructive: readonly DestructiveChange[],
    stage?: 'late'
  ) => Promise<void>;
  crossPrefixHolder: (stackName: string) => Promise<ForeignHolding>;
} {
  const backend = opts.backend;
  return {
    ...(backend !== undefined && {
      onFirstDeployLeftNoRecord: async (stackName: string): Promise<void> => {
        if (stackName !== opts.stackName) return;
        const known = await opts.guard.knownMarker?.(stackName, opts.region);
        await releaseRegistryMarkerQuietly(backend, stackName, opts.region, getLogger(), known);
      },
    }),
    firstDeployGate: createCrossPrefixDeployGate({
      stackName: opts.stackName,
      region: opts.region,
      bucket: opts.bucket,
      recovery: opts.recovery,
      guard: opts.guard,
    }),
    onDestructivePlan: createCrossPrefixDestructiveGate({
      region: opts.region,
      bucket: opts.bucket,
      recovery: opts.recovery,
      cache: opts.guard,
    }),
    crossPrefixHolder: createCrossPrefixHolder({
      region: opts.region,
      bucket: opts.bucket,
      cache: opts.guard,
    }),
  };
}

type DestructivePlanHook = (
  stackName: string,
  destructive: readonly DestructiveChange[],
  stage?: 'late'
) => Promise<void>;

/**
 * Forward `asked` so the engine re-reads generated-name lookups after a question that may have
 * waited.
 */
export function composeDestructivePlanHooks(
  crossPrefix: DestructivePlanHook,
  migration:
    | { destructivePlan: DestructivePlanHook; prompted: (stackName: string) => boolean }
    | undefined
): DestructivePlanHook {
  if (migration === undefined) return crossPrefix;
  const hook: DestructivePlanHook = async (stackName, destructive, stage) => {
    await crossPrefix(stackName, destructive, stage);
    await migration.destructivePlan(stackName, destructive, stage);
  };
  return Object.assign(hook, { asked: migration.prompted });
}

export function composeStateLoadedGates(
  crossPrefix: (stackName: string, state: StackState | undefined) => Promise<void>,
  migration: ((stackName: string, state: StackState | undefined) => Promise<void>) | undefined
): (stackName: string, state: StackState | undefined) => Promise<void> {
  return async (stackName, state) => {
    await crossPrefix(stackName, state);
    if (migration) await migration(stackName, state);
  };
}

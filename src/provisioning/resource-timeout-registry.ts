import { enclosingDeadlineRemainingMs } from '../deployment/resource-deadline.js';
/**
 * Process-wide registry of the user's resolved `--resource-timeout` input.
 *
 * Providers with an INNER waiter cap (`ECSProvider.settleService`'s
 * steady-state waiter, which the default runs (issue #1280, go-to-k/cdkd#5571), and
 * `CloudFrontDistributionProvider.waitForDistributionStable`'s Deployed-wait
 * budget, issue #1282) consult this so the inner cap can never undercut the
 * OUTER per-resource deadline the same flag already lifts in the deploy
 * engine / destroy runner. This is the SDK-provider
 * analogue of `slow-cc-operation-timeouts.ts`, which closes the identical
 * inner-undercuts-outer gap for Cloud Control types — but sourced from the
 * user's CLI input rather than a hardcoded per-type floor, because the ECS
 * 600s default is already the right floor (Terraform parity) and only an
 * explicit user override should raise it.
 *
 * Deliberately NOT threaded through the `ResourceProvider` interface: the
 * timeout is per-CLI-invocation state (one flag set per process), and widening
 * every provider method signature for one consumer would touch ~50 files.
 * Commands seed it immediately after `validateResourceTimeouts(options)` (the
 * wiring is pinned by a source-level test, same pattern as
 * `applyWaitFlagEnv`), so only validated values ever land here.
 */

/**
 * Structurally identical to `ResourceTimeoutOption` in `src/cli/options.ts`.
 * Re-declared locally so the provisioning layer does not import CLI types.
 */
export interface ResolvedResourceTimeouts {
  globalMs?: number;
  perTypeMs?: Record<string, number>;
}

let resolved: ResolvedResourceTimeouts | undefined;

/**
 * Seed the registry with the validated `--resource-timeout` input. Call once
 * per CLI invocation, right after `validateResourceTimeouts`. Passing
 * `undefined` (flag not supplied) clears the registry, so consumers fall back
 * to their own compile-time floors.
 */
export function setResolvedResourceTimeouts(opt: ResolvedResourceTimeouts | undefined): void {
  resolved = opt;
}

/**
 * The user's resolved timeout for `resourceType` in milliseconds, or
 * `undefined` when the user supplied nothing applicable. Resolution matches
 * the outer-deadline sites: per-type override wins, else the explicit global
 * value. The compile-time default (`DEFAULT_RESOURCE_TIMEOUT_MS`) is
 * deliberately NOT applied here — an inner waiter's own floor (e.g. ECS 600s)
 * must only be raised by an EXPLICIT user value, never by the generic 30m
 * default silently multiplying every steady-state wait failure by 3x.
 */
export function resolvedResourceTimeoutMs(resourceType: string): number | undefined {
  if (!resolved) return undefined;
  return resolved.perTypeMs?.[resourceType] ?? resolved.globalMs;
}

/**
 * The user's `--resource-timeout <TYPE>=<duration>` for `resourceType` alone,
 * `undefined` when none: the one value that can set a per-resource deadline
 * BELOW a provider's `getMinResourceTimeoutMs`, so a provider whose own wait
 * outlasts it caps itself here.
 */
export function resolvedPerTypeResourceTimeoutMs(resourceType: string): number | undefined {
  return resolved?.perTypeMs?.[resourceType];
}

/**
 * The cap of an SDK provider's wait for its resource's own create, update or
 * delete (go-to-k/cdkd#8731). With no explicit `--resource-timeout` for the
 * type, the wait's own cap, unchanged. With one, the larger of the two, so a
 * value the user raised reaches the wait, but ending a little before the
 * per-resource deadline enclosing the wait: that deadline counts from the start
 * of the operation and does not stop it, so a wait outliving it would act (or
 * leave a guard down) after the run reported the resource failed. Outside a
 * deadline (a rollback, `drift --revert`) nothing bounds it further.
 */
export function sdkWaitCapMs(resourceType: string, ownCapMs: number): number {
  const explicit = resolvedResourceTimeoutMs(resourceType);
  if (explicit === undefined) return ownCapMs;
  return withinEnclosingDeadlineMs(Math.max(ownCapMs, explicit));
}

/**
 * `capMs`, ending a little before the per-resource deadline enclosing the
 * caller, if any: for a wait that runs with a guard lowered, whose failure
 * path (the guard's restore) must still run inside the deadline.
 */
export function withinEnclosingDeadlineMs(capMs: number): number {
  const remainingMs = enclosingDeadlineRemainingMs();
  if (!Number.isFinite(remainingMs)) return capMs;
  return Math.min(
    capMs,
    Math.max(0, remainingMs - Math.min(DEADLINE_HEADROOM_MS, remainingMs / 4))
  );
}

/** What {@link sdkWaitCapMs} leaves of an enclosing deadline: one poll and the failure path. */
const DEADLINE_HEADROOM_MS = 30_000;

/**
 * The cap of a wait that must leave half of an explicit `--resource-timeout`
 * for the rest of its operation: half that value, lower or higher than the
 * wait's own cap (go-to-k/cdkd#8731: these waits used to take only the lower
 * of the two, so a raised value never reached them). The own cap without one.
 */
export function halfTimeoutWaitCapMs(resourceType: string, ownCapMs: number): number {
  const explicit = resolvedResourceTimeoutMs(resourceType);
  return explicit === undefined ? ownCapMs : explicit / 2;
}

/**
 * {@link sdkWaitCapMs} as an SDK waiter's `maxWaitTime` in seconds: never at
 * or below the waiter's `minDelay`, which the waiter rejects as a configuration
 * error instead of timing out (a deadline nearly used up).
 */
export function sdkWaiterSeconds(
  resourceType: string,
  ownCapMs: number,
  minDelaySeconds: number
): number {
  return Math.max(minDelaySeconds + 1, sdkWaitCapMs(resourceType, ownCapMs) / 1000);
}

/** {@link sdkWaitCapMs} for a wait bounded by a number of polls `pollMs` apart. */
export function sdkWaitPolls(resourceType: string, ownPolls: number, pollMs: number): number {
  // With no flag the count is the caller's own, unchanged (go-to-k/cdkd#8742).
  if (resolvedResourceTimeoutMs(resourceType) === undefined) return ownPolls;
  // At least one read, even with the deadline nearly used up.
  return Math.max(1, Math.ceil(sdkWaitCapMs(resourceType, ownPolls * pollMs) / pollMs));
}

/** Test-only: reset to the unseeded state. */
export function clearResolvedResourceTimeouts(): void {
  resolved = undefined;
}

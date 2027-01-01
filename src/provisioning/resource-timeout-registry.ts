import { enclosingDeadlineRemainingMs } from '../deployment/resource-deadline.js';
import { commandHole } from '../utils/pasteable-command.js';

/** Re-declared so the provisioning layer does not import CLI types. */
export interface ResolvedResourceTimeouts {
  globalMs?: number;
  perTypeMs?: Record<string, number>;
}

let resolved: ResolvedResourceTimeouts | undefined;
let resolvedWarnAfter: ResolvedResourceTimeouts | undefined;
let commandTakesTimeoutFlag = false;

/** Call only from a command that accepts `--resource-timeout`: messages then name the flag. */
export function setResolvedResourceTimeouts(
  opt: ResolvedResourceTimeouts | undefined,
  warnAfter?: ResolvedResourceTimeouts
): void {
  resolved = opt;
  resolvedWarnAfter = warnAfter;
  commandTakesTimeoutFlag = true;
}

export function resolvedResourceWarnAfterMs(resourceType: string): number | undefined {
  return resolvedWarnAfter?.perTypeMs?.[resourceType] ?? resolvedWarnAfter?.globalMs;
}

/** Empty on a command without the flag (`cdkd rollback`). */
export function raiseTimeoutHint(resourceType: string): string {
  if (!commandTakesTimeoutFlag) return '';
  return `; to change the limit, re-run with --resource-timeout ${resourceType}=${commandHole('duration')}`;
}

/** No default timeout on purpose: only an explicit user value may raise an inner waiter's floor. */
export function resolvedResourceTimeoutMs(resourceType: string): number | undefined {
  if (!resolved) return undefined;
  return resolved.perTypeMs?.[resourceType] ?? resolved.globalMs;
}

/** 0 when the user set none. */
export function longestExplicitResourceTimeoutMs(): number {
  return Math.max(0, resolved?.globalMs ?? 0, ...Object.values(resolved?.perTypeMs ?? {}));
}

export function resolvedPerTypeResourceTimeoutMs(resourceType: string): number | undefined {
  return resolved?.perTypeMs?.[resourceType];
}

/**
 * With an explicit timeout, ends before the enclosing deadline, which does not stop the operation:
 * a longer wait would act after the failure is reported.
 */
export function sdkWaitCapMs(resourceType: string, ownCapMs: number): number {
  const explicit = resolvedResourceTimeoutMs(resourceType);
  if (explicit === undefined) return ownCapMs;
  return withinEnclosingDeadlineMs(Math.max(ownCapMs, explicit));
}

export interface SdkWaitDeadline {
  readonly expiresAt: number;
  readonly capMs: number;
}

/** Keep the original cap for diagnostics even after the enclosing budget is spent. */
export function sdkWaitDeadline(capMs: number): SdkWaitDeadline {
  return { expiresAt: Date.now() + capMs, capMs };
}

export function withinEnclosingDeadlineMs(capMs: number): number {
  const remainingMs = enclosingDeadlineRemainingMs();
  if (!Number.isFinite(remainingMs)) return capMs;
  return Math.min(
    capMs,
    Math.max(0, remainingMs - Math.min(DEADLINE_HEADROOM_MS, remainingMs / 4))
  );
}

const DEADLINE_HEADROOM_MS = 30_000;

export function halfTimeoutWaitCapMs(resourceType: string, ownCapMs: number): number {
  const explicit = resolvedResourceTimeoutMs(resourceType);
  return explicit === undefined ? ownCapMs : explicit / 2;
}

/**
 * Never at or below the waiter's `minDelay`, which the waiter rejects as a configuration error
 * instead of timing out.
 */
export function sdkWaiterSeconds(
  resourceType: string,
  ownCapMs: number,
  minDelaySeconds: number
): number {
  return Math.max(minDelaySeconds + 1, sdkWaitCapMs(resourceType, ownCapMs) / 1000);
}

export function sdkWaitPolls(resourceType: string, ownPolls: number, pollMs: number): number {
  if (resolvedResourceTimeoutMs(resourceType) === undefined) return ownPolls;
  return Math.max(1, Math.ceil(sdkWaitCapMs(resourceType, ownPolls * pollMs) / pollMs));
}

export function clearResolvedResourceTimeouts(): void {
  resolved = undefined;
  resolvedWarnAfter = undefined;
  commandTakesTimeoutFlag = false;
}

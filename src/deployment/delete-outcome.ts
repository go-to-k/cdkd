import type { IndeterminateGuard, ResourceDeleteResult } from '../types/resource.js';
import { ROLE_ARN_MAX_CODE_POINTS, displayIdent } from '../utils/display-safe.js';
import { physicalIdShownBesideCommand, plainOrDescribed } from '../utils/pasteable-command.js';

/**
 * Must stay a leaf (only types and `src/utils/` leaves): importing more closes an import cycle
 * with the engine and rollback executor.
 */

export function deleteSkipReason(result: void | ResourceDeleteResult): string | undefined {
  if (!result || result.outcome !== 'skipped') return undefined;
  // A 'skipped' outcome with a missing or non-string reason (untyped producer) must never read as
  // deleted.
  if (typeof result.reason !== 'string') return UNSPECIFIED_SKIP_REASON;
  const trimmed = result.reason.trim();
  return trimmed === '' ? UNSPECIFIED_SKIP_REASON : trimmed;
}

export function deleteSkipRetryNeedsDependencies(result: void | ResourceDeleteResult): boolean {
  return result?.outcome === 'skipped' && result.retryNeedsDependencies === true;
}

export function deleteLeftInPlace(result: void | ResourceDeleteResult): string | undefined {
  if (result === undefined || result.outcome !== 'deleted') return undefined;
  const left = result.leftInPlace;
  return typeof left === 'string' && left.length > 0 ? left : undefined;
}

export function deleteHandedOver(result: void | ResourceDeleteResult): boolean {
  return result?.outcome === 'deleted' && result.handedOver === true;
}

export const UNSPECIFIED_SKIP_REASON = 'no reason reported by the provider';

/**
 * The message must not contain any "not found" / "does not exist" phrase that callers'
 * already-deleted classifiers match.
 */
export function deleteSkippedMessage(
  logicalId: string,
  physicalId: string,
  reason: string,
  duringClause: string,
  opts?: { commandFreeLine?: boolean }
): string {
  // State/provider values can sit beside commands: show only plain ones. Pass `commandFreeLine`
  // only when the caller's line holds no command.
  return (
    `cdkd did not confirm ${plainOrDescribed(logicalId, 'logical id')} ` +
    `(${
      opts?.commandFreeLine === true
        ? displayIdent(physicalId, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS })
        : skipPhysicalIdShown(physicalId)
    }) was ` +
    `deleted ${duringClause}, so it may still exist: ${skipReasonShown(reason)}`
  );
}

function skipPhysicalIdShown(physicalId: string): string {
  return physicalIdShownBesideCommand(physicalId) ?? 'a physical id that is not a plain identifier';
}

/**
 * Allow-list of shell-inert text. A selection can start mid-reason, so producers must pass state
 * values through `plainOrDescribed`.
 */
const PLAIN_SKIP_REASON =
  /^(?:[\p{L}\p{N} .,:/_\u2013\u2014-]|(?<=\p{L})\(s\)|(?<=[\p{L}\p{N}])~(?=[\p{L}\p{N}]))+$/u;

function skipReasonShown(reason: string): string {
  return PLAIN_SKIP_REASON.test(reason) ? reason : 'a reason that cannot be shown safely here';
}

export function withIndeterminateGuard(
  result: void | ResourceDeleteResult,
  guard: IndeterminateGuard | undefined
): void | ResourceDeleteResult {
  if (!guard) return result;
  const existing = Array.isArray(result?.indeterminateGuards) ? result.indeterminateGuards : [];
  const indeterminateGuards = [...existing, guard];
  if (result && result.outcome === 'skipped') {
    return { ...result, indeterminateGuards };
  }
  return { ...(result ?? {}), outcome: 'deleted', indeterminateGuards };
}

export function deleteIndeterminateGuards(
  result: void | ResourceDeleteResult
): readonly IndeterminateGuard[] {
  const raw = result?.indeterminateGuards;
  if (!Array.isArray(raw)) return [];
  const out: IndeterminateGuard[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const { guard, reason } = entry as { guard?: unknown; reason?: unknown };
    if (typeof guard !== 'string' || typeof reason !== 'string') continue;
    const trimmedGuard = guard.trim();
    const trimmedReason = reason.trim();
    if (trimmedGuard === '' || trimmedReason === '') continue;
    out.push({ guard: trimmedGuard, reason: trimmedReason });
  }
  return out;
}

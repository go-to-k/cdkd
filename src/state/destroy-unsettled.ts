import type { DestroyUnsettledMarker, StackState } from '../types/state.js';
import { CdkdError } from '../utils/error-handler.js';
import { safeMsg } from '../utils/display-safe.js';
import { pasteableCommand } from '../utils/pasteable-command.js';

/** `'all'`: every record may name a resource the interrupted destroy deleted. */
export type DestroySuspects = undefined | 'all' | ReadonlySet<string>;

export function destroySuspectsOf(state: Pick<StackState, 'destroyUnsettled'>): DestroySuspects {
  if (!Object.hasOwn(state, 'destroyUnsettled') || state.destroyUnsettled === undefined) {
    return undefined;
  }
  const marker: unknown = state.destroyUnsettled;
  if (typeof marker !== 'object' || marker === null || Array.isArray(marker)) return 'all';
  const inFlight = (marker as { inFlight?: unknown }).inFlight;
  if (inFlight === undefined) return 'all';
  if (!Array.isArray(inFlight) || inFlight.some((id) => typeof id !== 'string')) return 'all';
  return new Set(inFlight as string[]);
}

/**
 * A record renamed or moved away from its marker would lose the suspicion. A deploy's checked
 * marker names only records read present: refactoring any other is safe.
 */
export function refuseDestroyUnsettledForRefactor(
  state: Pick<StackState, 'destroyUnsettled'>,
  stackName: string,
  touched?: Iterable<string>
): void {
  const suspects = destroySuspectsOf(state);
  if (suspects === undefined) return;
  const checkedAt: unknown = (state.destroyUnsettled as { checkedAt?: unknown } | null)?.checkedAt;
  const checked = typeof checkedAt === 'number' && suspects !== 'all';
  if (checked && (touched === undefined || ![...touched].some((id) => suspects.has(id)))) return;
  const deploy = pasteableCommand('cdkd deploy', [{ value: stackName, hole: 'stack' }]).command;
  const destroy = pasteableCommand('cdkd destroy', [{ value: stackName, hole: 'stack' }]).command;
  const next = checked
    ? 'A deploy found the resources this refactor would rename or move still in AWS while that ' +
      'destroy may still be deleting them. Deploy again once AWS no longer lists them being ' +
      'deleted (each deploy checks them again), or finish the destroy:'
    : 'Deploy the stack first, which checks each one in AWS and re-creates what is gone, or ' +
      'finish the destroy:';
  throw new CdkdError(
    safeMsg`The last cdkd destroy of ${stackName} was interrupted, so its state may name resources ` +
      `that destroy deleted, and nothing was refactored. ${next}` +
      `\n  ${deploy}\n  ${destroy}`,
    'REFACTOR_DESTROY_UNSETTLED'
  );
}

export function destroyUnsettledMarker(
  since: number,
  inFlight?: Iterable<string>,
  checkedAt?: number
): DestroyUnsettledMarker {
  return {
    since,
    ...(inFlight !== undefined && { inFlight: [...inFlight].sort() }),
    ...(checkedAt !== undefined && { checkedAt }),
  };
}

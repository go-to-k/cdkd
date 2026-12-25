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

/** A marker naming only a deploy's removal or replacement deletes: its messages name that deploy. */
export function unsettledByDeploy(state: Pick<StackState, 'destroyUnsettled'>): boolean {
  const marker: unknown = state.destroyUnsettled;
  return (
    typeof marker === 'object' &&
    marker !== null &&
    (marker as { by?: unknown }).by === 'deploy' &&
    destroySuspectsOf(state) !== 'all'
  );
}

/** What a message names as the run that left the suspects. */
export function unsettledRunHead(
  state: Pick<StackState, 'destroyUnsettled'>,
  stackName: string
): string {
  return unsettledByDeploy(state)
    ? safeMsg`The last cdkd deploy or rollback of ${stackName} did not confirm deleting the resources it removed from its template, replaced or rolled back`
    : safeMsg`The last cdkd destroy of ${stackName} was interrupted`;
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
  const byDeploy = unsettledByDeploy(state);
  const deploy = pasteableCommand('cdkd deploy', [{ value: stackName, hole: 'stack' }]).command;
  const destroy = pasteableCommand('cdkd destroy', [{ value: stackName, hole: 'stack' }]).command;
  const finish = byDeploy ? ':' : ', or finish the destroy:';
  const next = checked
    ? 'A deploy found the resources this refactor would rename or move still in AWS while that ' +
      `${byDeploy ? 'deploy' : 'destroy'} may still be deleting them. Deploy again once AWS no ` +
      `longer lists them being deleted (each deploy checks them again)${finish}`
    : `Deploy the stack first, which checks each one in AWS and re-creates what is gone${finish}`;
  throw new CdkdError(
    unsettledRunHead(state, stackName) +
      ', so its state may name resources ' +
      `that ${byDeploy ? 'it' : 'destroy'} deleted, and nothing was refactored. ${next}` +
      `\n  ${deploy}${byDeploy ? '' : `\n  ${destroy}`}`,
    'REFACTOR_DESTROY_UNSETTLED'
  );
}

export function destroyUnsettledMarker(
  since: number,
  inFlight?: Iterable<string>,
  checkedAt?: number,
  byDeploy = false
): DestroyUnsettledMarker {
  return {
    since,
    ...(inFlight !== undefined && { inFlight: [...new Set(inFlight)].sort() }),
    ...(checkedAt !== undefined && { checkedAt }),
    ...(byDeploy && { by: 'deploy' as const }),
  };
}

type Marker = StackState['destroyUnsettled'];

function hostOf(marker: Marker): Pick<StackState, 'destroyUnsettled'> {
  return marker === undefined ? {} : { destroyUnsettled: marker };
}

/**
 * What a deploy saves before its first removal delete: the held suspects plus those removals.
 * `undefined`: the held marker already names every record.
 */
export function markerWithRemovals(
  prior: Marker,
  removals: Iterable<string>,
  now: number
): DestroyUnsettledMarker | undefined {
  const suspects = destroySuspectsOf(hostOf(prior));
  if (suspects === 'all') return undefined;
  return destroyUnsettledMarker(
    now,
    [...(suspects ?? []), ...removals],
    undefined,
    suspects === undefined || unsettledByDeploy(hostOf(prior))
  );
}

/**
 * What a removal pass leaves: the held suspects whose record it kept, and `mayBeDeleted` (deletes
 * still running, or abandoned while AWS may carry them out) whose record it kept.
 */
export function markerAfterRemovals(
  prior: Marker,
  mayBeDeleted: Iterable<string>,
  resources: Record<string, unknown>,
  now: number
): Marker {
  const suspects = destroySuspectsOf(hostOf(prior));
  if (suspects === 'all') return prior;
  const kept = (id: string): boolean => Object.hasOwn(resources, id);
  const left = [...(suspects ?? [])].filter(kept);
  const pending = [...mayBeDeleted].filter((id) => kept(id) && !left.includes(id));
  if (left.length + pending.length === 0) return undefined;
  if (pending.length === 0) return { ...prior!, inFlight: left.sort() };
  return destroyUnsettledMarker(
    now,
    [...left, ...pending],
    undefined,
    suspects === undefined || unsettledByDeploy(hostOf(prior))
  );
}

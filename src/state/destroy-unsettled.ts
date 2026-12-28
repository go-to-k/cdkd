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
  byDeploy = false,
  markedAt: Readonly<Record<string, number>> = {}
): DestroyUnsettledMarker {
  const ids = inFlight === undefined ? undefined : [...new Set(inFlight)].sort();
  const stamps = stampMap(
    (ids ?? []).flatMap((id) => (Object.hasOwn(markedAt, id) ? [[id, markedAt[id]!] as const] : []))
  );
  return {
    since,
    ...(ids !== undefined && { inFlight: ids }),
    ...(checkedAt !== undefined && { checkedAt }),
    ...(byDeploy && { by: 'deploy' as const }),
    ...(Object.keys(stamps).length > 0 && { markedAt: stamps }),
  };
}

type Marker = StackState['destroyUnsettled'];

/** A stamp map with no prototype: an id such as `constructor` or `__proto__` is only its own entry. */
export function stampMap(
  entries: Iterable<readonly [string, number]> = []
): Record<string, number> {
  const map: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const [id, at] of entries) map[id] = at;
  return map;
}

function hostOf(marker: Marker): Pick<StackState, 'destroyUnsettled'> {
  return marker === undefined ? {} : { destroyUnsettled: marker };
}

/** When a delete of each named suspect was last sent; a missing or malformed entry is unknown. */
export function markedAtOf(marker: Marker): Record<string, number> {
  const suspects = destroySuspectsOf(hostOf(marker));
  const raw: unknown = (marker as { markedAt?: unknown } | null | undefined)?.markedAt;
  if (suspects === undefined || suspects === 'all') return stampMap();
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return stampMap();
  return stampMap(
    Object.entries(raw).filter(
      (entry): entry is [string, number] =>
        suspects.has(entry[0]) && Number.isSafeInteger(entry[1]) && (entry[1] as number) >= 0
    )
  );
}

/** The marker names `logicalId` with a delete last sent no later than `at`. */
export function markedNoLaterThan(marker: Marker, logicalId: string, at: number): boolean {
  const stamps = markedAtOf(marker);
  return Object.hasOwn(stamps, logicalId) && stamps[logicalId]! <= at;
}

/** `marker` without `ids`, stamps included; `undefined` once it names none. */
export function markerWithout(marker: Marker, ids: Iterable<string>): Marker {
  const suspects = destroySuspectsOf(hostOf(marker));
  if (suspects === undefined || suspects === 'all') return marker;
  const drop = new Set(ids);
  if (![...suspects].some((id) => drop.has(id))) return marker;
  const left = [...suspects].filter((id) => !drop.has(id));
  if (left.length === 0) return undefined;
  const { markedAt: _stamps, ...rest } = marker!;
  const stamps = stampMap(Object.entries(markedAtOf(marker)).filter(([id]) => left.includes(id)));
  return {
    ...rest,
    inFlight: left,
    ...(Object.keys(stamps).length > 0 && { markedAt: stamps }),
  };
}

function stamped(prior: Marker, sent: Iterable<string>, now: number): Record<string, number> {
  const stamps = markedAtOf(prior);
  for (const id of sent) stamps[id] = now;
  return stamps;
}

/**
 * What a deploy saves before its first removal delete: the held suspects plus those removals, each
 * removal stamped `now`. `undefined`: the held marker already names every record.
 */
export function markerWithRemovals(
  prior: Marker,
  removals: Iterable<string>,
  now: number
): DestroyUnsettledMarker | undefined {
  const suspects = destroySuspectsOf(hostOf(prior));
  if (suspects === 'all') return undefined;
  const sent = [...removals];
  return destroyUnsettledMarker(
    now,
    [...(suspects ?? []), ...sent],
    undefined,
    suspects === undefined || unsettledByDeploy(hostOf(prior)),
    stamped(prior, sent, now)
  );
}

/**
 * What a removal pass leaves: the held suspects whose record it kept, and `mayBeDeleted` (deletes
 * still running, or abandoned while AWS may carry them out) whose record it kept, stamped `now`:
 * a held suspect it deleted again included.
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
  const sent = [...mayBeDeleted].filter(kept);
  const pending = sent.filter((id) => !left.includes(id));
  if (left.length + pending.length === 0) return undefined;
  const stamps = stamped(prior, sent, now);
  if (pending.length === 0) {
    const { markedAt: _stamps, ...rest } = prior!;
    return destroyUnsettledMarker(
      rest.since,
      left,
      rest.checkedAt,
      unsettledByDeploy(hostOf(prior)),
      stamps
    );
  }
  return destroyUnsettledMarker(
    now,
    [...left, ...pending],
    undefined,
    suspects === undefined || unsettledByDeploy(hostOf(prior)),
    stamps
  );
}

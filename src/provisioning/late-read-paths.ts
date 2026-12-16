/**
 * A drift baseline captured before the provider's read returned a member
 * (go-to-k/cdkd#8456).
 *
 * When an SDK provider's `readCurrentState` starts returning a block it used
 * to leave out (a Glue view's `TableInput.ViewDefinition`, a Glue connection's
 * `ConnectionInput.AuthenticationConfiguration`), every `observedProperties`
 * captured before lacks it, and the union walk reports it ADDED on the first
 * `cdkd drift`, although nothing changed. Completing such a baseline from the
 * template guesses its provenance (an unresolved reference, a list's order, a
 * block the template does not spell the way AWS holds it), and the baseline
 * alone cannot tell it from one captured after the change on a resource that
 * held no block then: the same absence.
 *
 * So the capture records the proof, the way `ccUnsetKeysAtCapture` records
 * an unset top-level key: {@link stampLateReadPaths} lists, on each full
 * capture, the provider's declared late-read paths (`getDriftLateReadPaths`)
 * its read found UNSET. A baseline lacking a path the list does not name was
 * captured by a read that never looked: {@link withLateReadPathsHealed}
 * compares it with the live value there, so a block that was there all along
 * is not reported, at the cost that a change to it before the next capture is
 * not either. A listed path stays compared, so a block added out of band is
 * reported. The limit: an older binary carries the list over its own
 * capture, so a block that binary's deploy adds where the list names the
 * path is reported added (and its revert refused) until `cdkd drift --accept`
 * or a capture by a reading binary records it. Comparison only: nothing writes
 * the healed value to state.
 */
import type { ResourceState } from '../types/state.js';
import type { ResourceProvider } from '../types/resource.js';
import { hasOwnKey, defineOwnKey } from '../utils/own-keys.js';

type Bag = Record<string, unknown>;

const isBag = (value: unknown): value is Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The provider's declared late-read paths for `resourceType`: dotted, no `*`. */
export function lateReadPathsOf(
  provider: Pick<ResourceProvider, 'getDriftLateReadPaths'> | undefined,
  resourceType: string
): string[] {
  const paths = provider?.getDriftLateReadPaths?.(resourceType);
  return Array.isArray(paths)
    ? paths.filter((p): p is string => typeof p === 'string' && p !== '' && !p.includes('*'))
    : [];
}

/** Whether `bag` holds a value at the dotted `path`. */
function holdsValueAt(bag: unknown, path: string): boolean {
  let node: unknown = bag;
  for (const segment of path.split('.')) {
    if (!isBag(node) || !hasOwnKey(node, segment)) return false;
    node = node[segment];
  }
  return node !== undefined && node !== null;
}

/**
 * Stamp {@link ResourceState.lateReadPathsUnsetAtCapture} on a record whose
 * `observedProperties` a full read just replaced: the paths `provider`
 * declares that the read left unset, when the read was its own (`routedTo` not
 * `cc-api`); removed when there are none, so a list never outlives the read it
 * describes. Mutates `record`.
 */
export function stampLateReadPaths(
  record: Pick<
    ResourceState,
    'resourceType' | 'observedProperties' | 'lateReadPathsUnsetAtCapture'
  >,
  provider: Pick<ResourceProvider, 'getDriftLateReadPaths'> | undefined,
  routedTo: ResourceState['provisionedBy']
): void {
  const observed = record.observedProperties;
  const paths =
    observed === undefined || routedTo === 'cc-api'
      ? []
      : lateReadPathsOf(provider, record.resourceType).filter((p) => !holdsValueAt(observed, p));
  if (paths.length === 0) delete record.lateReadPathsUnsetAtCapture;
  else record.lateReadPathsUnsetAtCapture = [...new Set(paths)].sort();
}

/**
 * `cdkd drift --accept`'s update of the list on the record it wrote, whose
 * baseline (`record.observedProperties`) now holds what AWS does at each
 * accepted path: a declared path the baseline holds a value at leaves the
 * list; one it lacks joins it when the baseline was seeded from a full read
 * (`seeded`) or an accepted change sits at, under or above it (an accepted
 * removal). Any other entry is kept. Mutates `record`.
 */
export function stampAcceptedLateReadPaths(
  record: Pick<
    ResourceState,
    'resourceType' | 'observedProperties' | 'lateReadPathsUnsetAtCapture'
  >,
  provider: Pick<ResourceProvider, 'getDriftLateReadPaths'> | undefined,
  seeded: boolean,
  acceptedPaths: readonly string[]
): void {
  const listed = new Set(
    Array.isArray(record.lateReadPathsUnsetAtCapture)
      ? record.lateReadPathsUnsetAtCapture.filter((p) => typeof p === 'string')
      : []
  );
  for (const path of lateReadPathsOf(provider, record.resourceType)) {
    if (holdsValueAt(record.observedProperties, path)) {
      listed.delete(path);
    } else if (
      seeded ||
      acceptedPaths.some((a) => a === path || a.startsWith(`${path}.`) || path.startsWith(`${a}.`))
    ) {
      listed.add(path);
    }
  }
  if (listed.size > 0) record.lateReadPathsUnsetAtCapture = [...listed].sort();
  else delete record.lateReadPathsUnsetAtCapture;
}

/**
 * `baseline` (an observed baseline) with the live value (`aws`) at each path
 * `provider` declares a late read that `record`'s list does not name, where
 * the baseline's container holds nothing there and `aws` a value. A listed
 * path compares as recorded; an unreadable list names none. Returns
 * `baseline` by identity when nothing applies; never mutates it.
 */
export function withLateReadPathsHealed(
  record: Pick<ResourceState, 'resourceType' | 'lateReadPathsUnsetAtCapture'>,
  provider: Pick<ResourceProvider, 'getDriftLateReadPaths'> | undefined,
  baseline: Bag,
  aws: Bag
): Bag {
  const stamped = Array.isArray(record.lateReadPathsUnsetAtCapture)
    ? new Set(record.lateReadPathsUnsetAtCapture.filter((p) => typeof p === 'string'))
    : new Set<string>();
  let out = baseline;
  for (const path of lateReadPathsOf(provider, record.resourceType)) {
    if (stamped.has(path)) continue;
    out = healAt(out, aws, path.split('.'));
  }
  return out;
}

function healAt(node: Bag, live: unknown, segments: readonly string[]): Bag {
  const [segment, ...rest] = segments;
  if (segment === undefined || !isBag(live) || !hasOwnKey(live, segment)) return node;
  const liveChild = live[segment];
  if (rest.length === 0) {
    if (liveChild === undefined || liveChild === null) return node;
    if (hasOwnKey(node, segment) && node[segment] !== undefined && node[segment] !== null) {
      return node;
    }
    const out: Bag = { ...node };
    defineOwnKey(out, segment, structuredClone(liveChild));
    return out;
  }
  const child = hasOwnKey(node, segment) ? node[segment] : undefined;
  if (!isBag(child)) return node;
  const healed = healAt(child, liveChild, rest);
  if (healed === child) return node;
  const out: Bag = { ...node };
  defineOwnKey(out, segment, healed);
  return out;
}

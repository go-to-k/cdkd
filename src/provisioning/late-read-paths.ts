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
 * So the capture records the proof: {@link stampLateReadPaths} lists, on each
 * full capture, the provider's declared late-read paths
 * (`getDriftLateReadPaths`) its read returned. A record without the list was
 * captured before; {@link withLateReadPathsHealed} compares it with the live
 * value at each such path its baseline lacks. A block that was there all along
 * is then not reported, at the cost that a change to it before the next
 * capture is not either: the older read never captured it to compare with.
 * Comparison only: nothing writes the healed value to state, and the next
 * capture (any update, `cdkd state refresh-observed`) stamps the record.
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

/**
 * Stamp {@link ResourceState.lateReadPathsAtCapture} on a record whose
 * `observedProperties` a full read just replaced: the paths `provider`
 * declares, when the read was its own (`routedTo` not `cc-api`); removed
 * otherwise, so a list never outlives the read it describes. Mutates `record`.
 */
export function stampLateReadPaths(
  record: Pick<ResourceState, 'resourceType' | 'observedProperties' | 'lateReadPathsAtCapture'>,
  provider: Pick<ResourceProvider, 'getDriftLateReadPaths'> | undefined,
  routedTo: ResourceState['provisionedBy']
): void {
  const paths =
    record.observedProperties === undefined || routedTo === 'cc-api'
      ? []
      : lateReadPathsOf(provider, record.resourceType);
  if (paths.length === 0) delete record.lateReadPathsAtCapture;
  else record.lateReadPathsAtCapture = [...new Set(paths)].sort();
}

/**
 * `baseline` (an observed baseline) with the live value (`aws`) at each path
 * `provider` declares a late read that `record`'s capture did not stamp, where
 * the baseline's container holds nothing there and `aws` a value. A path the
 * stamp lists compares as recorded; an unreadable stamp lists none. Returns
 * `baseline` by identity when nothing applies; never mutates it.
 */
export function withLateReadPathsHealed(
  record: Pick<ResourceState, 'resourceType' | 'lateReadPathsAtCapture'>,
  provider: Pick<ResourceProvider, 'getDriftLateReadPaths'> | undefined,
  baseline: Bag,
  aws: Bag
): Bag {
  const stamped = Array.isArray(record.lateReadPathsAtCapture)
    ? new Set(record.lateReadPathsAtCapture.filter((p) => typeof p === 'string'))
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

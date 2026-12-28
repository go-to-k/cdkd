/** Members AWS fills in inside the elements of a list, which nobody sent. */
import { calculateResourceDrift } from '../../analyzer/drift-calculator.js';
import type { UpdateContext } from '../../types/resource.js';
import { registryDriftUnorderedPaths } from '../registry-unordered-paths.js';
import {
  memberNode,
  namedMember,
  scalarTypeTreeFor,
  type ScalarTypeTree,
} from '../schema-scalar-coerce.js';
import { holdsStandIn, sameUncutValue, showsDesired } from './unapplied-update.js';

type Bag = Readonly<Record<string, unknown>>;
type Node = ScalarTypeTree[string] | undefined;

/** The entries of `side` left once each entry of `sent` has accounted for one equal to it. */
function beyond(side: readonly unknown[], sent: readonly unknown[]): unknown[] {
  const open = [...sent];
  return side.filter((entry) => {
    const at = open.findIndex((s) => sameUncutValue(s, entry));
    if (at !== -1) open.splice(at, 1);
    return at === -1;
  });
}

const isBag = (value: unknown): value is Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Whether a value cdkd recorded or attempted sets `key`; one of another shape may. */
const mayName = (side: unknown, key: string): boolean =>
  side !== undefined && (!isBag(side) || side[key] !== undefined);

/**
 * `live` less the scalar members its list elements hold beyond the sent ones. A member stays when
 * one of `sides` names it: that is a failed update's leftover. So does a key the schema does not
 * name, as in a free-form map.
 */
function withoutFilled(
  live: unknown,
  sent: unknown,
  sides: readonly unknown[],
  node: Node,
  inElement: boolean
): unknown {
  if (typeof node !== 'object') return live;
  if (Array.isArray(live) && Array.isArray(sent)) {
    const changed = sides.flatMap((side) => (Array.isArray(side) ? beyond(side, sent) : [side]));
    const open = [...(sent as unknown[])];
    return live.map((entry: unknown) => {
      const at = open.findIndex((s) => holdsAll(s, entry));
      if (at === -1) return entry;
      return withoutFilled(entry, open.splice(at, 1)[0], changed, node['[]'], true);
    });
  }
  if (!isBag(live) || !isBag(sent)) return live;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(live)) {
    if (sent[key] !== undefined) {
      const below = sides
        .map((side) => (isBag(side) ? side[key] : side))
        .filter((side) => side !== undefined);
      out[key] = withoutFilled(value, sent[key], below, memberNode(node, key), inElement);
    } else if (
      !inElement ||
      typeof namedMember(node, key) !== 'string' ||
      sides.some((side) => mayName(side, key))
    ) {
      out[key] = value;
    }
  }
  return out;
}

/** Whether `live` holds every member `sent` names; `showsDesired` passes over an absent one. */
function holdsAll(sent: unknown, live: unknown): boolean {
  if (!isBag(sent) || !isBag(live)) return showsDesired(sent, live);
  return Object.keys(sent).every(
    (key) => sent[key] === undefined || (live[key] !== undefined && holdsAll(sent[key], live[key]))
  );
}

const hasList = (value: unknown): boolean =>
  Array.isArray(value) || (isBag(value) && Object.values(value).some(hasList));

/**
 * The names whose live value is the sent one once the members AWS filled in are left out. Without
 * `attemptsKnown` an extra member may be a change AWS never applied, so none is.
 */
export async function filledListNames(
  resourceType: string,
  names: readonly string[],
  desired: Bag,
  live: Bag | undefined,
  context: UpdateContext | undefined
): Promise<string[]> {
  const candidates = names.filter(
    (name) =>
      context?.attemptsKnown?.has(name) === true &&
      live?.[name] !== undefined &&
      hasList(desired[name]) &&
      !holdsStandIn(desired[name]) &&
      !sameUncutValue(desired[name], live[name])
  );
  if (candidates.length === 0) return [];
  const tree = await scalarTypeTreeFor(resourceType);
  if (tree === undefined) return [];
  const unorderedPaths = [...registryDriftUnorderedPaths(resourceType)];
  const declaredProperties = { ...desired };
  return candidates.filter((name) => {
    const sides = [
      context?.unsettledRecordedValues?.[name],
      context?.unsettledForwardValues?.[name],
    ];
    const known = sides.filter((side) => side !== undefined);
    if (known.some(holdsStandIn)) return false;
    const rest = withoutFilled(live![name], desired[name], known, tree[name], false);
    const compared = { unorderedPaths, resourceType, declaredProperties, sentScalarTypes: tree };
    return (
      calculateResourceDrift({ [name]: desired[name] }, { [name]: rest }, compared).length === 0
    );
  });
}

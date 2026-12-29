import { isDeepStrictEqual } from 'node:util';
import {
  CC_TOP_LEVEL_REMOVALS,
  keepsRemovedValue,
} from '../../provisioning/cc-top-level-removals.js';
import {
  forwardLeftovers,
  isSetBy,
  type ForwardLeftover,
  type LeftoverBags,
} from './forward-leftovers.js';

type Bag = Record<string, unknown>;
type Path = ForwardLeftover['path'];

/** How many steps the two paths share. */
const sharedDepth = (a: Path, b: Path): number => {
  const ends = a.findIndex((step, i) => !isDeepStrictEqual(step, b[i]));
  return ends === -1 ? a.length : ends;
};

/**
 * `found`, compared with a snapshot from before a deploy in between that dropped settings. What this
 * revert resets, that deploy reset too, so it is no loss, unless AWS keeps what a template drops.
 * What the failed deploy set again to the snapshot's value is left too, though nothing differs.
 */
export function settledWithDropped(
  found: readonly ForwardLeftover[],
  bags: LeftoverBags,
  dropped: {
    readonly before: Bag;
    readonly after: Bag;
    readonly later: readonly Bag[];
    readonly onCloudControl: boolean;
  }
): ForwardLeftover[] {
  const again = forwardLeftovers({ ...bags, earlier: bags.desired ?? {} }).filter(
    (one) => one.reset !== true && isSetBy(dropped.before, one)
  );
  const held = [...found, ...again].filter((one) => one.reset !== true);
  const isDropped = (path: Path): boolean =>
    !isSetBy(dropped.after, { path, live: undefined, sendable: false, secret: false });
  const isKept = ({ path }: ForwardLeftover): boolean =>
    held.some((other) => {
      const depth = sharedDepth(path, other.path);
      return depth > 0 && isDropped(path.slice(0, depth));
    });
  const told = found.filter(
    (one) => one.reset !== true || !isSetBy(dropped.before, one) || isKept(one)
  );
  const measured = dropped.onCloudControl
    ? CC_TOP_LEVEL_REMOVALS.get(bags.resourceType)
    : undefined;
  const isKeptByAws = ({ path }: ForwardLeftover): boolean => {
    const key = path[0] as string;
    const row = path.length === 1 ? measured?.[key] : undefined;
    // A deploy in between that set another value moved what AWS keeps.
    const moved = dropped.later.some(
      (bag) => bag[key] !== undefined && !isDeepStrictEqual(bag[key], dropped.before[key])
    );
    return row !== undefined && keepsRemovedValue(row) && !moved;
  };
  const isTold = ({ path }: ForwardLeftover): boolean =>
    told.some((one) => sharedDepth(path, one.path) === Math.min(path.length, one.path.length));
  return [...told, ...again.filter((one) => !isTold(one) && !isKeptByAws(one))];
}

/**
 * AWS may read one value back under two properties: a global table's table-level read limit is also
 * its replica's. The template declares it under the one, so at the other, where AWS holds what the
 * template says, the difference from an earlier baseline is cdkd's own write (go-to-k/cdkd#9060).
 * So is a member AWS chose again because the write left it out.
 */
import { CLASSIC_ELB_RESOURCE_TYPE } from '../provisioning/cloud-control/elb-classic-held-before.js';
import {
  hasHiddenPolicy,
  withClassicElbMirrors,
} from '../provisioning/cloud-control/elb-classic-mirrors.js';
import { MIRRORED_TOP_LEVEL_VALUES } from '../provisioning/mirrored-values.js';
import { repickedPaths } from '../provisioning/repicked-members.js';
import { sentUnshownKeysOf, setSentUnshownKeys } from '../state/sent-unshown-keys.js';
import { unsettledPropertiesOf } from '../state/unsettled-properties.js';
import { defineOwnKey, hasOwnKey } from '../utils/own-keys.js';
import type { MirroredMember } from '../types/resource.js';
import type { ResourceState } from '../types/state.js';
import { keyOrderFreeJson } from './deploy-value-equality.js';

type Bag = Record<string, unknown>;
type Step = MirroredMember['path'][number];

const isBag = (value: unknown): value is Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function child(value: unknown, step: Step): unknown {
  if (typeof step === 'string') {
    return isBag(value) && hasOwnKey(value, step) ? value[step] : undefined;
  }
  const found = Array.isArray(value)
    ? value.filter((entry) => isBag(entry) && entry[step.by] === step.is)
    : [];
  return found.length === 1 ? found[0] : undefined;
}

/** `value` with AWS's member at `path`. An entry only that member made goes with it. */
function withMember(value: unknown, live: unknown, path: readonly Step[]): unknown {
  const [step, ...rest] = path;
  if (step === undefined) return live;
  const now = child(live, step);
  const next = withMember(child(value, step), now, rest);
  if (typeof step === 'string') {
    if (value !== undefined && !isBag(value)) return value;
    const { [step]: _was, ...others } = value ?? {};
    if (next !== undefined) defineOwnKey(others, step, next);
    return value === undefined && next === undefined ? undefined : others;
  }
  if (value !== undefined && !Array.isArray(value)) return value;
  const list = (value ?? []) as unknown[];
  const named = list.filter((entry) => isBag(entry) && entry[step.by] === step.is);
  if (named.length > 1) return value;
  const at = list.indexOf(named[0]);
  if (named.length === 0)
    return next === undefined || step.leftOutEmpty !== true
      ? value
      : [...list, { [step.by]: step.is, ...(next as Bag) }];
  const emptied =
    step.leftOutEmpty === true &&
    now === undefined &&
    isBag(next) &&
    Object.keys(next).length === 1;
  const out = emptied ? list.toSpliced(at, 1) : list.toSpliced(at, 1, next);
  return out.length === 0 && live === undefined ? undefined : out;
}

const isSet = (value: unknown): boolean => value !== undefined && value !== null && value !== '';

/** The copies of the top-level values the write sent, or removed. */
export function mirroredTopLevelValues(
  resourceType: string,
  declared: Bag,
  sentFrom: readonly Bag[]
): MirroredMember[] {
  if (!hasOwnKey(MIRRORED_TOP_LEVEL_VALUES, resourceType)) return [];
  return Object.entries(MIRRORED_TOP_LEVEL_VALUES[resourceType]!).flatMap(([parent, members]) =>
    Object.entries(members)
      .filter(
        ([member, source]) =>
          !isSet(child(child(declared, parent), member)) &&
          [declared, ...sentFrom].some((bag) => isSet(child(bag, source)))
      )
      .map(([member, source]) => ({
        path: [parent, member],
        removed: !isSet(child(declared, source)),
        holdsDeclared: (live: unknown): boolean => {
          const own = child(declared, source);
          return isSet(own) ? String(live) === String(own) : !isSet(live);
        },
      }))
  );
}

/** The members a write from `sentFrom` had AWS choose again: any value there is AWS's own. */
export function repickedMembers(
  { resourceType, properties, provisionedBy }: ResourceState,
  sentFrom: readonly Bag[]
): MirroredMember[] {
  const declared = properties ?? {};
  const differs = (a: unknown, b: unknown): boolean => keyOrderFreeJson(a) !== keyOrderFreeJson(b);
  return repickedPaths(resourceType, declared)
    .filter(({ path: [key], sentWithEveryUpdate }) =>
      sentFrom.some((from) =>
        sentWithEveryUpdate && provisionedBy !== 'cc-api'
          ? differs(from, declared)
          : differs(child(from, key as string), child(declared, key as string))
      )
    )
    .map(({ path }) => ({ path, holdsDeclared: () => true }));
}

/**
 * `record` with a note of each property whose read right after the write still shows an earlier
 * value where AWS chooses again: AWS may not have applied the write yet, and nothing else of it can
 * tell. Without a read after the write, each such property is noted.
 */
export function withChosenNoted(
  record: ResourceState,
  sentFrom: readonly Bag[],
  read: Readonly<Bag> | undefined,
  ...earlier: readonly (ResourceState | undefined)[]
): ResourceState {
  // An unsettled key was sent again, whatever it holds.
  const known = earlier.map((one) => {
    const resent = unsettledPropertiesOf(one);
    return Object.fromEntries(
      Object.entries(one?.properties ?? record.properties ?? {}).filter(([key]) => !resent.has(key))
    );
  });
  const writes = [...sentFrom, ...known];
  const keys = repickedMembers(record, writes)
    .filter(({ path }) => {
      const at = (bag: unknown): unknown => path.reduce<unknown>(child, bag);
      if (read === undefined) return at(record.observedProperties) !== undefined;
      const shown = at(read);
      return (
        shown !== undefined &&
        [...sentFrom, ...earlier.flatMap((one) => [one?.properties, one?.observedProperties])].some(
          (bag) => keyOrderFreeJson(at(bag)) === keyOrderFreeJson(shown)
        )
      );
    })
    .map(({ path: [key] }) => key as string);
  if (keys.length === 0) return record;
  const noted = { ...record };
  setSentUnshownKeys(noted, [...sentUnshownKeysOf(record), ...keys]);
  return noted;
}

export function withMirroredMembers(
  earlier: Bag,
  read: Bag,
  mirrored: readonly MirroredMember[],
  keys: ReadonlySet<string>
): Bag {
  let out = earlier;
  for (const { path, holdsDeclared, removed } of mirrored) {
    const [key] = path;
    if (typeof key !== 'string' || !keys.has(key) || !hasOwnKey(earlier, key)) continue;
    if (holdsDeclared(path.reduce<unknown>(child, read))) out = withMember(out, read, path) as Bag;
    else if (removed === true) out = withMember(out, {}, path) as Bag;
  }
  return out;
}

/** Only `keys` change, and none where one of `beside` hides a policy. */
export function withMirroredEntries(
  resourceType: string,
  declared: Bag,
  sentFrom: readonly Bag[],
  { earlier, read, beside = [] }: { earlier: Bag; read: Bag; beside?: readonly Bag[] },
  keys: ReadonlySet<string>
): Bag {
  if (resourceType !== CLASSIC_ELB_RESOURCE_TYPE || hasHiddenPolicy(beside)) return earlier;
  const settled = withClassicElbMirrors(resourceType, { declared, sentFrom, earlier, read });
  if (settled === earlier) return earlier;
  const out = { ...earlier };
  for (const key of keys) if (hasOwnKey(settled, key)) defineOwnKey(out, key, settled[key]);
  return out;
}

/**
 * AWS may read one value back under two properties: a global table's table-level read limit is also
 * its replica's. The template declares it under the one, so at the other, where AWS holds what the
 * template says, the difference from an earlier baseline is cdkd's own write (go-to-k/cdkd#9060).
 */
import { defineOwnKey, hasOwnKey } from '../utils/own-keys.js';
import type { MirroredMember } from '../types/resource.js';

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

export function withMirroredMembers(
  earlier: Bag,
  read: Bag,
  mirrored: readonly MirroredMember[],
  keys: ReadonlySet<string>
): Bag {
  let out = earlier;
  for (const { path, holdsDeclared } of mirrored) {
    const [key] = path;
    if (typeof key !== 'string' || !keys.has(key) || !hasOwnKey(earlier, key)) continue;
    if (holdsDeclared(path.reduce<unknown>(child, read))) out = withMember(out, read, path) as Bag;
  }
  return out;
}

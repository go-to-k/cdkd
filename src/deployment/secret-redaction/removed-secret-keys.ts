import { isPlainObject } from './rules.js';
import { identityKeyFor } from './identity-keys.js';
import type { NoEchoCoordinate } from './noecho-leaves.js';

/**
 * go-to-k/cdkd#7602: a value KEPT on template removal.
 *
 * A keep-on-removal update (#7538, and every removed key the update caller
 * warns is left at its live value) sends nothing for a key the template
 * removes, as CloudFormation does, so AWS keeps the value. When the previous
 * record held a secret there (a `{{resolve:secretsmanager:...}}` /
 * `{{resolve:ssm-secure:...}}` reference, a `NoEcho` position, the mask), the
 * next readback returns the PLAINTEXT under a key the template no longer sets,
 * where neither the template's positions nor this deploy's needles reach.
 *
 * What the previous generation of a record says about the positions it held
 * as secret. Any record shape: a stored `ResourceState`, a journal op's
 * template bag.
 */
export interface PriorSecretRecord {
  readonly properties?: unknown;
  readonly noEchoLeaves?: unknown;
  readonly observedMaskedLeaves?: unknown;
}

/** Where a prior secret position left the template. */
export interface RemovedSecretKey {
  /** The removed key, as a coordinate of the CURRENT `properties` (its last segment is the key they lack). */
  readonly removed: NoEchoCoordinate;
  /** The secret position below the removed key, as a coordinate of the PRIOR value there. */
  readonly rest: NoEchoCoordinate;
}

/**
 * The key, at or above `coordinate` of `prior`, that `next` no longer sets:
 * the first object key along the path `next` lacks. `undefined` when the
 * position is still declared (the template owns it) or when the path cannot
 * be followed into `next` (a list element neither an identity field nor an
 * equal length pairs, or the element itself removed: AWS answers a changed
 * list as a whole, so no value is kept there).
 */
export function removedKeyOf(
  coordinate: NoEchoCoordinate,
  prior: unknown,
  next: unknown
): RemovedSecretKey | undefined {
  const out: (string | number)[] = [];
  let before = prior;
  let after = next;
  for (let i = 0; i < coordinate.length; i++) {
    const segment = coordinate[i]!;
    if (typeof segment === 'number') {
      if (!Array.isArray(before) || !Array.isArray(after)) return undefined;
      const key = identityKeyFor(after, before);
      const element: unknown = before[segment];
      let index: number;
      if (key !== undefined) {
        index = isPlainObject(element)
          ? after.findIndex((item) => isPlainObject(item) && item[key] === element[key])
          : -1;
      } else {
        index = after.length === before.length ? segment : -1;
      }
      if (index < 0) return undefined;
      out.push(index);
      before = element;
      after = after[index];
      continue;
    }
    if (!isPlainObject(after)) return undefined;
    if (!Object.hasOwn(after, segment)) {
      return { removed: [...out, segment], rest: coordinate.slice(i + 1) };
    }
    out.push(segment);
    before = isPlainObject(before) ? before[segment] : undefined;
    after = after[segment];
  }
  return undefined;
}

/** Each coordinate of a string leaf of `bag` that holds the mask. */
export function maskedStringLeaves(
  bag: unknown,
  holdsMask: (text: string) => boolean
): NoEchoCoordinate[] {
  const out: NoEchoCoordinate[] = [];
  const walk = (node: unknown, path: (string | number)[]): void => {
    if (typeof node === 'string') {
      if (holdsMask(node)) out.push(path);
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item, i) => walk(item, [...path, i]));
      return;
    }
    if (isPlainObject(node)) {
      for (const [key, value] of Object.entries(node)) walk(value, [...path, key]);
    }
  };
  walk(bag, []);
  return out;
}

/**
 * May `coordinate` still be under a key `properties` lacks, judged on
 * `properties` alone? For a record saved WITHOUT a readback, whose recorded
 * positions are kept for the next writer that has one. Only a path the
 * template declares through object keys alone is its own; anything this
 * cannot judge (a list index, which only a readback pairs; a shape that
 * differs) is KEPT, since that next writer re-judges it against the readback.
 */
export function isOffTemplateByProperties(
  properties: unknown,
  coordinate: NoEchoCoordinate
): boolean {
  let source = properties;
  for (const segment of coordinate) {
    if (typeof segment === 'number' || !isPlainObject(source)) return true;
    if (!Object.hasOwn(source, segment)) return true;
    source = source[segment];
  }
  return false;
}

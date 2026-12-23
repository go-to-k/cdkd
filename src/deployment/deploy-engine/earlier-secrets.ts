import type { ResourceState } from '../../types/state.js';
import { secretBearingKey } from '../expected-baseline.js';
import { mentionsDynamicReference, mentionsMask } from '../secret-redaction/recorded-secrecy.js';
import { deepEqualJsonValue } from '../secret-redaction/redact-path/json-equality.js';

/** What of an earlier record must not come back into the state with its drift baseline. */

type Bag = Record<string, unknown>;

const isBag = (value: unknown): value is Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Equal to no value of a template or of AWS, so the key counts as sent. */
const NOT_KNOWN = { 'cdkd:not-known': true };

export const withKeysNotKnown = (bag: Bag, keys: Iterable<string>): Bag => ({
  ...bag,
  ...Object.fromEntries([...keys].map((key) => [key, NOT_KNOWN])),
});

const isSecretText = (value: string): boolean =>
  mentionsMask(value) || mentionsDynamicReference(value);

/** Where the newer bodies hold a mask or a secret reference. */
export class SecretPositions {
  private readonly at = new Map<string, readonly (string | number)[]>();

  note(body: unknown): void {
    const walk = (node: unknown, path: readonly (string | number)[]): void => {
      if (typeof node === 'string') {
        if (isSecretText(node)) this.at.set(JSON.stringify(path), path);
      } else if (Array.isArray(node)) node.forEach((item, i) => walk(item, [...path, i]));
      else if (isBag(node)) for (const [k, v] of Object.entries(node)) walk(v, [...path, k]);
    };
    walk(body, []);
  }

  /**
   * What an older body holds there. `plain`: the plaintext, so a readback can echo it anywhere.
   * `moved`: nothing at one of them, so it can be the plaintext of another place.
   */
  in(body: unknown): 'secret' | 'moved' | 'plain' {
    let found: 'secret' | 'moved' = 'secret';
    for (const path of this.at.values()) {
      let node = body;
      for (const segment of path) {
        node =
          typeof node === 'object' && node !== null && Object.hasOwn(node, segment)
            ? (node as Record<string | number, unknown>)[segment]
            : undefined;
      }
      if (node === undefined || node === null) found = 'moved';
      else if (typeof node !== 'string' || !isSecretText(node)) return 'plain';
    }
    return found;
  }
}

function scalarsOf(value: unknown, out = new Set<string>()): Set<string> {
  if (typeof value === 'string' || typeof value === 'number') out.add(String(value));
  else if (typeof value === 'object' && value !== null) {
    for (const member of Object.values(value)) scalarsOf(member, out);
  }
  return out;
}

/** The snapshot's keys that may hold a secret, if there can be one: AWS can echo it anywhere. */
export function keysNotTaken(
  before: ResourceState,
  now: ResourceState,
  observed: Bag,
  secretMoved: boolean
): string[] {
  const bears = (key: string): boolean =>
    secretBearingKey(before, observed, key) || secretBearingKey(now, observed, key);
  const keys = Object.keys(observed);
  if (
    !secretMoved &&
    ![...keys, ...Object.keys(before.properties ?? {}), ...Object.keys(now.properties ?? {})].some(
      bears
    )
  ) {
    return [];
  }
  // Not one declared then only: it can have become a secret since.
  const declared = scalarsOf(
    Object.entries(before.properties ?? {})
      .filter(([key, value]) => !bears(key) && deepEqualJsonValue(value, now.properties?.[key]))
      .map(([, value]) => value)
  );
  return keys.filter(
    (key) => bears(key) || [...scalarsOf(observed[key])].some((text) => !declared.has(text))
  );
}

/**
 * `later`, and one more bag when a place of the record that holds a secret since `before` held none
 * then: it counts the snapshot's keys that may repeat the plaintext as sent.
 */
export function withMovedSecretsSent(
  before: ResourceState,
  now: ResourceState,
  later: readonly Bag[]
): readonly Bag[] {
  const secrets = new SecretPositions();
  for (const bag of later) secrets.note(bag);
  if (secrets.in(before.properties) === 'secret') return later;
  const hidden = keysNotTaken(before, now, before.observedProperties ?? {}, true);
  return [...later, withKeysNotKnown(now.properties ?? {}, hidden)];
}

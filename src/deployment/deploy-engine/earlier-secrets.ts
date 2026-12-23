import type { ResourceState } from '../../types/state.js';
import { secretBearingKey } from '../expected-baseline.js';
import { mentionsDynamicReference, mentionsMask } from '../secret-redaction/recorded-secrecy.js';
import { deepEqualJsonValue } from '../secret-redaction/redact-path/json-equality.js';

/** What of an earlier record must not come back into the state with its drift baseline. */

type Bag = Record<string, unknown>;

/** Equal to no value of a template or of AWS, so the key counts as sent. */
const NOT_KNOWN = { 'cdkd:not-known': true };

export const withKeysNotKnown = (bag: Bag, keys: Iterable<string>): Bag => ({
  ...bag,
  ...Object.fromEntries([...keys].map((key) => [key, NOT_KNOWN])),
});

const isSecretText = (text: string): boolean =>
  mentionsMask(text) || mentionsDynamicReference(text);

/** Each mask and secret reference in `node`, with its place. */
function secretsIn(node: unknown, path = '', out = new Set<string>()): Set<string> {
  if (typeof node === 'string') {
    if (isSecretText(node)) out.add(`${path}=${node}`);
  } else if (typeof node === 'object' && node !== null) {
    for (const [key, member] of Object.entries(node)) {
      secretsIn(member, `${path}/${JSON.stringify(key)}`, out);
    }
  }
  return out;
}

export function holdsSecret(node: unknown): boolean {
  if (typeof node === 'string') return isSecretText(node);
  return typeof node === 'object' && node !== null && Object.values(node).some(holdsSecret);
}

function scalarsOf(value: unknown, out = new Set<string>()): Set<string> {
  if (typeof value === 'string' || typeof value === 'number') out.add(String(value));
  else if (typeof value === 'object' && value !== null) {
    for (const member of Object.values(value)) scalarsOf(member, out);
  }
  return out;
}

/**
 * The snapshot's keys that may repeat a secret, if there can be one (`secretSeen`, or the record's
 * own): what is plain text in it can have become a secret anywhere since, and AWS can echo it
 * anywhere. Only a value both records declare in the open is known to be none.
 */
export function keysNotTaken(
  before: ResourceState,
  now: ResourceState,
  secretSeen: boolean
): string[] {
  const observed = before.observedProperties ?? {};
  const [then, today] = [before.properties ?? {}, now.properties ?? {}];
  const bears = (key: string): boolean =>
    secretBearingKey(before, observed, key) || secretBearingKey(now, observed, key);
  const keys = Object.keys(observed);
  if (!secretSeen && ![...keys, ...Object.keys(then), ...Object.keys(today)].some(bears)) return [];
  const declared = scalarsOf(
    Object.entries(then)
      .filter(([key, value]) => !bears(key) && deepEqualJsonValue(value, today[key]))
      .map(([, value]) => value)
  );
  return keys.filter(
    (key) => bears(key) || [...scalarsOf(observed[key])].some((text) => !declared.has(text))
  );
}

/**
 * `later` of a journaled baseline, and one more bag that counts the keys above as sent, unless each
 * secret the record held since `before` was the same one at the same place then.
 */
export function withNewSecretsSent(
  before: ResourceState,
  now: ResourceState,
  later: readonly Bag[],
  secretSeen = false
): readonly Bag[] {
  const then = secretsIn(before.properties);
  if (!secretSeen && later.every((bag) => [...secretsIn(bag)].every((s) => then.has(s)))) {
    return later;
  }
  return [...later, withKeysNotKnown(now.properties ?? {}, keysNotTaken(before, now, true))];
}

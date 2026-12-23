import type { ResourceState } from '../../types/state.js';
import type { JournaledBaseline } from './journaled-baseline.js';
import { secretBearingKey } from '../expected-baseline.js';
import { mentionsDynamicReference, mentionsMask } from '../secret-redaction/recorded-secrecy.js';
import { MIN_NEEDLE_LENGTH } from '../secret-redaction/rules.js';
import { deepEqualJsonValue } from '../secret-redaction/redact-path/json-equality.js';

/** What of an earlier record must not come back into the state with its drift baseline. */

type Bag = Record<string, unknown>;

/** Equal to no value of a template or of AWS, so the key counts as sent. Keeps a secret visible. */
const notKnown = (value: unknown): Bag => ({ 'cdkd:not-known': value ?? null });

export const withKeysNotKnown = (bag: Bag, keys: Iterable<string>): Bag => ({
  ...bag,
  ...Object.fromEntries([...keys].map((key) => [key, notKnown(bag[key])])),
});

const isSecretText = (text: string): boolean =>
  mentionsMask(text) || mentionsDynamicReference(text);

/** Each mask and secret reference in `node`, with its place. */
function secretsIn(
  node: unknown,
  path: readonly string[] = [],
  out = new Set<string>()
): Set<string> {
  if (typeof node === 'string') {
    if (isSecretText(node)) out.add(JSON.stringify([...path, node]));
  } else if (typeof node === 'object' && node !== null) {
    for (const [key, member] of Object.entries(node)) secretsIn(member, [...path, key], out);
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
 * The snapshot's keys that may repeat a secret: what is plain text in it can have become one anywhere
 * since, and AWS can echo it anywhere. Only a value both records declare in the open is known to be
 * none.
 */
export function keysNotInTheOpen(before: ResourceState, now: ResourceState): string[] {
  const observed = before.observedProperties ?? {};
  const [then, today] = [before.properties ?? {}, now.properties ?? {}];
  const bears = (key: string): boolean =>
    secretBearingKey(before, observed, key) || secretBearingKey(now, observed, key);
  const declared = scalarsOf(
    Object.entries(then)
      .filter(([key, value]) => !bears(key) && deepEqualJsonValue(value, today[key]))
      .map(([, value]) => value)
  );
  return Object.keys(observed).filter(
    (key) => bears(key) || [...scalarsOf(observed[key])].some((text) => !declared.has(text))
  );
}

/** For a baseline of an earlier version. `secretSeen`: in anything this deploy read or deploys. */
export function mayRepeatFromVersion(
  before: ResourceState,
  now: ResourceState,
  secretSeen: boolean
): string[] {
  const keys = new Set(
    [before, now].flatMap((r) =>
      [r.observedProperties, r.properties].flatMap((b) => Object.keys(b ?? {}))
    )
  );
  const bears = [...keys].some((key) =>
    [before, now].some((r) => secretBearingKey(r, before.observedProperties ?? {}, key))
  );
  return secretSeen || bears ? keysNotInTheOpen(before, now) : [];
}

/**
 * For a journaled one: none while each secret the record held in `later` was the same one at the
 * same place then. Otherwise what holds a text its template declared and no longer does: that one
 * may be the secret. Hiding more would report what the user accepted.
 */
export function mayRepeatFromJournal(
  before: ResourceState,
  now: ResourceState,
  later: readonly Bag[]
): string[] {
  const then = secretsIn(before.properties);
  if (later.every((bag) => [...secretsIn(bag)].every((s) => then.has(s)))) return [];
  const hidden = keysNotInTheOpen(before, now);
  if (before.properties === undefined) return hidden;
  const today = [...scalarsOf(now.properties)];
  const holds = (text: string, part: string): boolean =>
    text === part || (part.length >= MIN_NEEDLE_LENGTH && text.includes(part));
  const gone = [...scalarsOf(before.properties)].filter(
    (g) => !today.some((text) => holds(text, g))
  );
  const observed = before.observedProperties ?? {};
  return hidden.filter(
    (key) =>
      secretBearingKey(before, observed, key) ||
      secretBearingKey(now, observed, key) ||
      [...scalarsOf(observed[key])].some((text) => gone.some((g) => holds(text, g)))
  );
}

export function baselinesOnceDone(
  versioned: ReadonlyMap<string, JournaledBaseline>,
  usedSecret: (() => boolean) | undefined
): ReadonlyMap<string, JournaledBaseline> {
  if (versioned.size === 0 || usedSecret?.() === false) return versioned;
  return new Map(
    [...versioned].map(([id, baseline]) => [
      id,
      { ...baseline, mayRepeat: baseline.mayRepeatIfSecret ?? baseline.mayRepeat },
    ])
  );
}

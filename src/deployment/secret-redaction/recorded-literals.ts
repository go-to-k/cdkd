/**
 * The record's own plain literals, as the provenance a value scan cannot see
 * (go-to-k/cdkd#7351, go-to-k/cdkd#7353).
 *
 * The value scan rewrites every occurrence of a recorded plaintext, so a
 * generated username `postgres` turns the declared `postgresql` into
 * `{{resolve:...}}ql`, though the persist path deliberately kept that literal
 * in `properties` (#6303 / #7037 / #7291). A string `properties` already holds
 * in plaintext at the same position discloses nothing the record does not, so
 * a leaf EQUAL to one is kept as written.
 *
 * What it relies on: a restored string is one the record ALREADY holds in the
 * clear at the same path, so showing or writing it discloses nothing new. That
 * holds whatever wrote the record. Why such a string is a public literal
 * rather than a plaintext an older cdkd persisted (the case
 * `templateLiteralElementKeeper`'s STATE-source refusal guards): the needles
 * come only from the record's own `{{resolve:...}}` tokens, and every writer
 * that puts a token in a record runs `properties` through the persist
 * redaction in the same write; a pre-GHSA record has no token, so no needle.
 * `observedProperties` is NOT such a source: an older binary's plaintext can
 * survive there beside a token, so `properties` is the only bag passed here.
 */
import { isDeepStrictEqual } from 'node:util';
import { defineOwnKey, hasOwnKey, ownValue } from '../../utils/own-keys.js';
import { mentionsDynamicReference, mentionsMask } from './recorded-secrecy.js';
import { pathCrossesDottedKey } from './redact-path/subtree.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isLiteral(value: unknown): value is string {
  return typeof value === 'string' && !mentionsDynamicReference(value) && !mentionsMask(value);
}

function collectLiterals(node: unknown, into: Set<string>): void {
  if (typeof node === 'string') {
    if (isLiteral(node)) into.add(node);
    return;
  }
  if (node === null || typeof node !== 'object') return;
  for (const child of Array.isArray(node) ? node : Object.values(node))
    collectLiterals(child, into);
}

/**
 * The plain strings `properties` holds at or under `segments`. The walk stops
 * at the first ARRAY on the path and collects everything under it: an AWS
 * readback may reorder or extend a list, so an index names no position in
 * `properties`, and a literal anywhere in the list is the list's.
 */
function recordedLiteralsAtSegments(
  properties: unknown,
  segments: readonly string[]
): ReadonlySet<string> {
  const literals = new Set<string>();
  let cursor: unknown = properties;
  for (const segment of segments) {
    if (Array.isArray(cursor)) break;
    if (!isRecord(cursor) || !hasOwnKey(cursor, segment)) return literals;
    cursor = cursor[segment];
  }
  collectLiterals(cursor, literals);
  return literals;
}

/**
 * The plain strings the record's `properties` holds at or under the dotted
 * `path`, never one holding a reference or the mask. A path through a key
 * containing `.` reads nothing, rather than a sibling's subtree; an array on
 * the path ends the walk there (see {@link recordedLiteralsAtSegments}).
 */
export function recordedLiteralsAt(properties: unknown, path: string): ReadonlySet<string> {
  if (pathCrossesDottedKey(properties, path)) return new Set();
  return recordedLiteralsAtSegments(properties, path.length === 0 ? [] : path.split('.'));
}

/**
 * Is `value` a literal the record's `properties` holds at `path`, and not a
 * position whose `properties` leaf spells a reference? `path` is a walk's own
 * coordinate, array indices included: the exact `properties` leaf there, when
 * one exists, must not mention a reference, so a list holding a token beside a
 * literal equal to its secret still marks the token's position.
 */
export function holdsRecordedLiteral(properties: unknown, path: string, value: string): boolean {
  if (!recordedLiteralsAt(properties, path).has(value)) return false;
  let cursor: unknown = properties;
  for (const segment of path.length === 0 ? [] : path.split('.')) {
    if (cursor === null || typeof cursor !== 'object') return true;
    if (!hasOwnKey(cursor, segment)) return true;
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  return !(typeof cursor === 'string' && mentionsDynamicReference(cursor));
}

/**
 * `redacted` with every string leaf whose ORIGINAL text is in `literals`, and
 * which the value scan re-spelled with a reference, put back. A mask is never
 * undone. The value scan rewrites string leaves only, so the two values share
 * their shape; where they do not, the redacted value is returned whole.
 */
export function restoreRecordedLiterals(
  original: unknown,
  redacted: unknown,
  literals: ReadonlySet<string>
): unknown {
  if (literals.size === 0 || original === redacted) return redacted;
  if (typeof original === 'string') {
    const respelled =
      typeof redacted === 'string' && mentionsDynamicReference(redacted) && !mentionsMask(redacted);
    return respelled && literals.has(original) ? original : redacted;
  }
  if (Array.isArray(original)) {
    if (!Array.isArray(redacted) || redacted.length !== original.length) return redacted;
    return redacted.map((item, i) => restoreRecordedLiterals(original[i], item, literals));
  }
  if (!isRecord(original) || !isRecord(redacted)) return redacted;
  const out = Object.create(Object.getPrototypeOf(redacted)) as Record<string, unknown>;
  for (const key of Object.keys(redacted)) {
    const source = hasOwnKey(original, key) ? original[key] : undefined;
    defineOwnKey(out, key, restoreRecordedLiterals(source, ownValue(redacted, key), literals));
  }
  return out;
}

/**
 * A whole redacted bag with {@link restoreRecordedLiterals} applied at every
 * string leaf and list, against the literals the record's `properties` holds
 * there (go-to-k/cdkd#7353): the state-sourced `observedProperties` writers,
 * whose readback list no longer pairs with `properties` once AWS adds an
 * element. `raw` is the readback BEFORE redaction; objects pair by own key.
 * Returns `redacted` by identity when nothing is put back, and never writes
 * into an input.
 */
export function keepRecordedLiteralLeaves<T>(raw: unknown, redacted: T, properties: unknown): T {
  const walk = (rawNode: unknown, node: unknown, segments: readonly string[]): unknown => {
    if (typeof node === 'string' || Array.isArray(node)) {
      const literals = recordedLiteralsAtSegments(properties, segments);
      if (literals.size === 0) return node;
      const restored = restoreRecordedLiterals(rawNode, node, literals);
      return isDeepStrictEqual(restored, node) ? node : restored;
    }
    if (!isRecord(node) || !isRecord(rawNode)) return node;
    let out: Record<string, unknown> | undefined;
    for (const key of Object.keys(node)) {
      if (!hasOwnKey(rawNode, key)) continue;
      const value = ownValue(node, key);
      const kept = walk(rawNode[key], value, [...segments, key]);
      if (kept === value) continue;
      if (out === undefined) {
        out = Object.create(Object.getPrototypeOf(node)) as Record<string, unknown>;
        for (const k of Object.keys(node)) defineOwnKey(out, k, ownValue(node, k));
      }
      defineOwnKey(out, key, kept);
    }
    return out ?? node;
  };
  return walk(raw, redacted, []) as T;
}

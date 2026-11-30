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
import { mentionsDynamicReference, mentionsMask } from './recorded-secrecy.js';
import { pathCrossesDottedKey } from './redact-path/subtree.js';
import { isSingleDynamicReferenceToken } from './rules.js';

// The own-key rule of `src/utils/own-keys.ts`, copied: this directory imports
// nothing outside it at runtime but `utils/display-safe.ts`
// (`secret-redaction-module-load.test.ts`).
function hasOwnKey(target: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(target, key);
}
function ownValue(target: Record<string, unknown>, key: string): unknown {
  return hasOwnKey(target, key) ? target[key] : undefined;
}
function defineOwnKey(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isLiteral(value: unknown): value is string {
  return typeof value === 'string' && !mentionsDynamicReference(value) && !mentionsMask(value);
}

/** Does `node` hold a string mentioning a reference anywhere (own values only)? */
function holdsReference(node: unknown): boolean {
  if (typeof node === 'string') return mentionsDynamicReference(node);
  if (node === null || typeof node !== 'object') return false;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) if (holdsReference(node[i])) return true;
    return false;
  }
  for (const key in node) {
    if (Object.hasOwn(node, key) && holdsReference((node as Record<string, unknown>)[key])) {
      return true;
    }
  }
  return false;
}

/**
 * What `properties` holds at a path: its plain literals, and the
 * reference-bearing strings beside them, `spellings`. A leaf the walk spelled
 * exactly as one of those, or spelled as a whole reference where any is
 * held, is the token's own position (or may be), so it keeps its reference
 * even when the readback's text there equals a literal of the same list.
 */
export interface RecordedLiterals {
  readonly literals: ReadonlySet<string>;
  readonly spellings: ReadonlySet<string>;
}

const NOTHING_RECORDED: RecordedLiterals = { literals: new Set(), spellings: new Set() };

function collectRecorded(
  node: unknown,
  into: { literals: Set<string>; spellings: Set<string> }
): void {
  if (typeof node === 'string') {
    if (isLiteral(node)) into.literals.add(node);
    else if (mentionsDynamicReference(node)) into.spellings.add(node);
    return;
  }
  if (node === null || typeof node !== 'object') return;
  for (const child of Array.isArray(node) ? node : Object.values(node))
    collectRecorded(child, into);
}

/**
 * What `properties` holds at or under `segments`. The walk stops at the first
 * ARRAY on the path and collects everything under it: an AWS readback may
 * reorder or extend a list, so an index names no position in `properties`,
 * and a literal anywhere in the list is the list's.
 */
function recordedAtSegments(properties: unknown, segments: readonly string[]): RecordedLiterals {
  let cursor: unknown = properties;
  for (const segment of segments) {
    if (Array.isArray(cursor)) break;
    if (!isRecord(cursor) || !hasOwnKey(cursor, segment)) return NOTHING_RECORDED;
    cursor = cursor[segment];
  }
  const into = { literals: new Set<string>(), spellings: new Set<string>() };
  collectRecorded(cursor, into);
  return into;
}

/**
 * What the record's `properties` holds at or under the dotted `path`: its
 * plain strings (never one holding a reference or the mask) and its
 * reference-bearing ones. A path through a key containing `.` reads nothing,
 * rather than a sibling's subtree; an array on the path ends the walk there
 * (see {@link recordedAtSegments}).
 */
export function recordedLiteralsAt(properties: unknown, path: string): RecordedLiterals {
  if (pathCrossesDottedKey(properties, path)) return NOTHING_RECORDED;
  return recordedAtSegments(properties, path.length === 0 ? [] : path.split('.'));
}

/**
 * Is `value` a literal the record's `properties` holds at `path`, and not a
 * position whose `properties` leaf spells a reference? `path` is a walk's own
 * coordinate, array indices included: the exact `properties` leaf there, when
 * one exists, must not mention a reference, so a list holding a token beside a
 * literal equal to its secret still marks the token's position.
 */
export function holdsRecordedLiteral(properties: unknown, path: string, value: string): boolean {
  if (!recordedLiteralsAt(properties, path).literals.has(value)) return false;
  let cursor: unknown = properties;
  for (const segment of path.length === 0 ? [] : path.split('.')) {
    if (cursor === null || typeof cursor !== 'object') return true;
    if (!hasOwnKey(cursor, segment)) return true;
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  return !(typeof cursor === 'string' && mentionsDynamicReference(cursor));
}

/**
 * `redacted` with every string leaf whose ORIGINAL text is a recorded literal,
 * and which the value scan re-spelled with a reference, put back. A mask is
 * never undone, and neither is a leaf that may be a token's own position (see
 * {@link RecordedLiterals}): where the record spells a reference at that path,
 * a leaf spelled exactly as one of those, or as one whole reference (its
 * original then equals a recorded secret), keeps the reference. The value scan
 * rewrites string leaves only, so the two values share their shape; where they
 * do not, the redacted value is returned whole.
 */
export function restoreRecordedLiterals(
  original: unknown,
  redacted: unknown,
  recorded: RecordedLiterals
): unknown {
  if (recorded.literals.size === 0 || original === redacted) return redacted;
  if (typeof original === 'string') {
    if (typeof redacted !== 'string') return redacted;
    if (!mentionsDynamicReference(redacted) || mentionsMask(redacted)) return redacted;
    if (
      recorded.spellings.size > 0 &&
      (recorded.spellings.has(redacted) || isSingleDynamicReferenceToken(redacted))
    ) {
      return redacted;
    }
    return recorded.literals.has(original) ? original : redacted;
  }
  if (Array.isArray(original)) {
    if (!Array.isArray(redacted) || redacted.length !== original.length) return redacted;
    return redacted.map((item, i) => restoreRecordedLiterals(original[i], item, recorded));
  }
  if (!isRecord(original) || !isRecord(redacted)) return redacted;
  const out = Object.create(Object.getPrototypeOf(redacted)) as Record<string, unknown>;
  for (const key of Object.keys(redacted)) {
    const source = hasOwnKey(original, key) ? original[key] : undefined;
    defineOwnKey(out, key, restoreRecordedLiterals(source, ownValue(redacted, key), recorded));
  }
  return out;
}

/**
 * Whether a record's `properties` hold a reference anywhere, memoized per bag
 * object: the deploy persist scrubs every record on every save, so an
 * unchanged record costs one lookup. A bag mutated in place after its first
 * answer keeps that answer; a stale `false` only skips the keep (the
 * pre-#7353 spelling, never less redacted), a stale `true` only walks.
 */
const propertiesReferenceVerdicts = new WeakMap<object, boolean>();

function propertiesHoldReference(properties: unknown): boolean {
  if (properties === null || typeof properties !== 'object') return holdsReference(properties);
  const known = propertiesReferenceVerdicts.get(properties);
  if (known !== undefined) return known;
  const verdict = holdsReference(properties);
  propertiesReferenceVerdicts.set(properties, verdict);
  return verdict;
}

/**
 * A whole redacted bag with {@link restoreRecordedLiterals} applied at every
 * string leaf and list, against what the record's `properties` holds there
 * (go-to-k/cdkd#7353): the state-sourced `observedProperties` writers, whose
 * readback list no longer pairs with `properties` once AWS adds an element.
 * `raw` is the readback BEFORE redaction; objects pair by own key. Only a
 * re-spelled leaf holds a reference, so a bag (or a leaf, or a list) holding
 * none is returned at once. So is any bag when `properties` hold no reference:
 * a re-spelling needs a needle, and a needle comes from a token the record's
 * own `properties` spell (a writer's map is resolved from them, or learned
 * where they hold one). A needle with no such token (a mask-only one masks,
 * never re-spells) only leaves the leaf re-spelled, as before #7353. Returns
 * `redacted` by identity when nothing is put back, and never writes into an
 * input.
 */
export function keepRecordedLiteralLeaves<T>(raw: unknown, redacted: T, properties: unknown): T {
  if (!propertiesHoldReference(properties)) return redacted;
  if (!holdsReference(redacted)) return redacted;
  const walk = (rawNode: unknown, node: unknown, segments: readonly string[]): unknown => {
    if (typeof node === 'string' || Array.isArray(node)) {
      if (!holdsReference(node)) return node;
      const recorded = recordedAtSegments(properties, segments);
      if (recorded.literals.size === 0) return node;
      const restored = restoreRecordedLiterals(rawNode, node, recorded);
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

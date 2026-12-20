import type { FreshNoEchoLeaf } from './secret-redaction.js';
import { statusCodeKeyedListAt } from './secret-redaction/identity-keys.js';
import { readbackPathFor } from './secret-redaction/noecho-leaves.js';
import type { PropertyChange } from '../types/state.js';

/**
 * Whether a property change's `requiresReplacement` is only a CEILING the diff
 * set before the value could be known — a synthetic change from in-place
 * attribute propagation or replacement propagation (go-to-k/cdkd#3662). The
 * UPDATE arm lowers such a ceiling when the resolved value equals the record.
 */
export function isReplacementCeiling(pc: PropertyChange): boolean {
  return (
    pc.requiresReplacement && (pc.inPlacePropagated === true || pc.replacementPropagated === true)
  );
}

/**
 * `JSON.stringify` with every object's keys in sorted order, arrays kept
 * positional: the equality the replacement-ceiling lowering and the
 * post-readback skip compare with (go-to-k/cdkd#3803 review). The diff raised
 * the ceiling through `DiffCalculator.valuesEqual`, which ignores key order,
 * and a template and a `JSON.parse`d record can spell the same create-only
 * object in different orders; an order-sensitive compare there read an equal
 * value as moved and replaced the resource.
 */
export function keyOrderFreeJson(value: unknown): string {
  return JSON.stringify(value, (_key, node: unknown) => {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) return node;
    // Null prototype, so a `__proto__` key stays an own key.
    const sorted = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(node).sort()) {
      sorted[key] = (node as Record<string, unknown>)[key];
    }
    return sorted;
  });
}

/**
 * Why a create-only path carrying a fresh `NoEcho` value kept its replacement
 * ceiling (go-to-k/cdkd#3729), or `held` when AWS confirmed it may be lowered.
 * The class is all a log line says: never a value, never an error's text.
 *
 *  - `not-readable` — no provider readback for the record's route, the
 *    readback returned nothing, or it did not report the property at all;
 *  - `read-failed` — the readback threw, or outlived its cap;
 *  - `differs` — the property was read, and some fresh position does not hold
 *    exactly this value (a different string, a non-string, an array that does
 *    not reach that index).
 */
export type FreshNoEchoCeilingVerdict = 'held' | 'not-readable' | 'read-failed' | 'differs';

/** The result of reading a reader back once for its fresh-`NoEcho` ceilings. */
export type FreshNoEchoReadback =
  | { live: Record<string, unknown> }
  | { failure: 'not-readable' | 'read-failed'; denied?: ReadDenial };

/**
 * A readback AWS refused for a missing permission (go-to-k/cdkd#6759): a
 * re-run reads it the same way, so the refusal names the permission to grant
 * instead of suggesting a retry. `action` is the IAM action AWS named in the
 * error ("not authorized to perform: kms:ListResourceTags"), kept only when it
 * is identifier-shaped; `errorClass` likewise. Nothing else of the error is
 * kept: its message could echo a value.
 */
export interface ReadDenial {
  readonly action?: string;
  readonly errorClass?: string;
}

const IAM_ACTION = /^[a-z0-9-]{1,64}:[A-Za-z0-9*]{1,128}$/;
const ACTION_IN_MESSAGE = [
  /\bperform:\s*([a-z0-9-]{1,64}:[A-Za-z0-9*]{1,128})(?=\s|$|[.,;])/,
  /\ballows the ([a-z0-9-]{1,64}:[A-Za-z0-9*]{1,128}) action\b/,
];
/**
 * The access-denial classes, by name only: a bare HTTP 403 also covers an
 * expired or invalid credential (`ExpiredToken`, `InvalidClientTokenId`,
 * `SignatureDoesNotMatch`), which fresh credentials and a re-run fix. The
 * price: a bodiless 403 (S3's HEAD, named `Forbidden` / `403`) keeps the
 * retry wording even when a permission is missing.
 */
const DENIAL_CLASSES: ReadonlySet<string> = new Set([
  'AccessDenied',
  'AccessDeniedException',
  'AuthorizationError',
  'UnauthorizedOperation',
]);

/** The {@link ReadDenial} of a readback error, or `undefined` when it is not an access denial. */
export function readDenialOf(error: unknown): ReadDenial | undefined {
  try {
    const name = (error as { name?: unknown } | null)?.name;
    if (typeof name !== 'string' || !DENIAL_CLASSES.has(name)) return undefined;
    const message = (error as { message?: unknown }).message;
    let action: string | undefined;
    if (typeof message === 'string') {
      for (const pattern of ACTION_IN_MESSAGE) {
        const found = pattern.exec(message)?.[1];
        if (found !== undefined && IAM_ACTION.test(found)) {
          action = found;
          break;
        }
      }
    }
    return {
      ...(action !== undefined && { action }),
      errorClass: name,
    };
  } catch {
    return undefined;
  }
}

/** The sentence a refusal ends with for a denied readback: what to grant. */
export function grantSentence(denied: ReadDenial): string {
  const what =
    denied.action !== undefined
      ? `the ${denied.action} permission`
      : `the read permission the provider's readback of this resource type needs`;
  return (
    `AWS denied the read${denied.errorClass !== undefined ? ` (${denied.errorClass})` : ''}, ` +
    `and re-running would be denied the same way: grant ${what} to the credentials cdkd runs ` +
    `with, then re-run`
  );
}

/**
 * Does `live` hold every fresh leaf's plaintext at that leaf's position, with
 * strict string equality (go-to-k/cdkd#3729)? Each leaf's path is relative
 * to one top-level property of the resolved template. ALL must hold.
 * Anything this walk cannot follow counts as a difference: a missing key, an
 * index past the end of an array, a container where a string should be. That
 * is the direction that keeps the replacement, which is today's behaviour.
 */
export function liveHoldsFreshLeaves(
  live: Record<string, unknown>,
  { resourceType, resolvedProps }: { resourceType: string; resolvedProps: Record<string, unknown> },
  key: string,
  leaves: readonly FreshNoEchoLeaf[]
): boolean {
  for (const leaf of leaves) {
    let path = leaf.path;
    // GetMethod orders responses by code. A positional comparison could
    // confirm two swapped values and skip the very update that swaps them.
    const index =
      resourceType === 'AWS::ApiGateway::Method'
        ? path.findIndex((part) => typeof part === 'number')
        : -1;
    if (index >= 0 && statusCodeKeyedListAt(resourceType, [key, ...path.slice(0, index)]).length) {
      const mapped = readbackPathFor(live, resolvedProps, [key, ...path], resourceType);
      if (mapped?.length !== path.length + 1) return false;
      path = mapped.slice(1);
    }
    let node: unknown = live[key];
    for (const segment of path) {
      if (typeof segment === 'number') {
        if (!Array.isArray(node) || segment >= node.length) return false;
        node = node[segment];
        continue;
      }
      if (node === null || typeof node !== 'object' || Array.isArray(node)) return false;
      if (!Object.prototype.hasOwnProperty.call(node, segment)) return false;
      node = (node as Record<string, unknown>)[segment];
    }
    // A value-arm leaf is a string and compares strictly; a POSITIONAL leaf
    // (a `Number`, a list, a short value; go-to-k/cdkd#4043) compares by
    // key-order-free JSON, so `1` never equals `"1"`.
    if (typeof leaf.plaintext === 'string') {
      if (typeof node !== 'string' || node !== leaf.plaintext) return false;
    } else if (node === undefined || keyOrderFreeJson(node) !== keyOrderFreeJson(leaf.plaintext)) {
      return false;
    }
  }
  return true;
}

/**
 * Structural equality for resolved Outputs maps (issue #875).
 *
 * Output values are intrinsic-resolved primitives or nested objects/arrays
 * and key order is irrelevant. Used by the no-change deploy path to decide
 * whether an Outputs-only change (a new Export added because a downstream
 * stack now references this one, with no resource diff) must be persisted.
 */
export function outputMapsEqual(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  return deepEqualValue(a, b);
}

function deepEqualValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a == null || b == null) return a === b;
  if (typeof a !== typeof b) return false;
  if (typeof a !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => deepEqualValue(v, b[i]));
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const ak = Object.keys(ao);
  if (ak.length !== Object.keys(bo).length) return false;
  for (const k of ak) {
    if (!Object.prototype.hasOwnProperty.call(bo, k)) return false;
    if (!deepEqualValue(ao[k], bo[k])) return false;
  }
  return true;
}

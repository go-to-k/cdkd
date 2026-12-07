import { isDeepStrictEqual } from 'node:util';
import type { JsonPatchOp } from './json-patch-generator.js';

/**
 * go-to-k/cdkd#7799: Cloud Control's OWN model validation refusing an update
 * over a top-level key its read model spells as an empty value.
 *
 * Cloud Control applies an update patch on top of the model its read handler
 * returns. Where that model spells "not set" as `[]`, `""` or `{}` and the
 * type schema refuses the empty value (`minItems` / `minLength` /
 * `minProperties`, or a `pattern` an empty string fails), `UpdateResource`
 * throws a synchronous `ValidationException` naming the key's JSON pointer,
 * before any service call: nothing changed in AWS. The measured messages:
 *
 * - `Model validation failed (#/Tags: expected minimum item count: 1, found: 0)` (#7798)
 * - `Model validation failed (#/Name: expected minLength: 1, actual: 0)` (#6676)
 * - `Model validation failed (#/Description: failed validation constraint for keyword [pattern])` (#7262)
 *
 * `CC_READ_BACK_EMPTY_KEYS` (`cc-read-back-empty-keys.ts`) avoids the refused
 * round trip for a MEASURED type; this decides the same `remove /<Key>` per
 * refusal, so a type nobody measured is not left failing every update. It
 * re-sends nothing declared (not go-to-k/cdkd#6684's general rule): the
 * remove touches only a key AWS holds empty and the desired bag does not set.
 * A service-API refusal (#6569's `ResourceTags`) does not carry this shape
 * and still needs measurement.
 */

/** Which empty-value constraint the refusal names; each maps to one empty shape. */
export type EmptyValueConstraint = 'minItems' | 'minLength' | 'minProperties' | 'pattern';

export interface EmptyValueRefusal {
  /** The refused top-level key, from the message's JSON pointer (never a value). */
  readonly key: string;
  readonly constraint: EmptyValueConstraint;
}

// A single top-level pointer: `#/<Key>` with no deeper segment. Schema
// top-level keys are identifiers, so no RFC 6901 escape can occur in one.
const REFUSAL = /^Model validation failed \(#\/([A-Za-z0-9_]+): (.+)\)$/;

// Every form says the value found was EMPTY (`found: 0` / `actual: 0`); the
// expected minimum does not matter, only that the live value is empty.
const CONSTRAINTS: ReadonlyArray<readonly [RegExp, EmptyValueConstraint]> = [
  [/^expected minimum item count: [1-9]\d*, found: 0$/, 'minItems'],
  [/^expected minLength: [1-9]\d*, actual: 0$/, 'minLength'],
  [/^expected minimum property count: [1-9]\d*, found: 0$/, 'minProperties'],
  // Says nothing about the value: decided only when the live value is `""`.
  [/^failed validation constraint for keyword \[pattern\]$/, 'pattern'],
];

/**
 * The refused key and constraint when `error` is Cloud Control's synchronous
 * model-validation `ValidationException` over ONE top-level key in one of the
 * empty-value forms; `undefined` for every other error (a nested pointer, a
 * multi-violation message, another constraint, another error class).
 */
export function parseEmptyValueRefusal(error: unknown): EmptyValueRefusal | undefined {
  if (error === null || typeof error !== 'object') return undefined;
  const { name, message } = error as { name?: unknown; message?: unknown };
  if (name !== 'ValidationException' || typeof message !== 'string') return undefined;
  const match = REFUSAL.exec(message.trim());
  if (match === null) return undefined;
  const found = CONSTRAINTS.find(([form]) => form.test(match[2]!));
  return found === undefined ? undefined : { key: match[1]!, constraint: found[1] };
}

function isEmptyFor(constraint: EmptyValueConstraint, value: unknown): boolean {
  switch (constraint) {
    case 'minItems':
      return Array.isArray(value) && value.length === 0;
    case 'minProperties':
      return (
        value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        Object.keys(value).length === 0
      );
    case 'minLength':
    case 'pattern':
      return value === '';
  }
}

/**
 * The patch to re-send once for `refusal`, or `undefined` when the refusal
 * must propagate. A retry needs ALL of:
 *
 * - `liveModel` (the Cloud Control read model the patch is applied to) HOLDS
 *   the key with the empty value the constraint names. An absent key is not
 *   the refused value, and a non-empty one is something AWS holds.
 * - `desired` omits the key or holds that same empty value (a
 *   `drift --revert` bag is the AWS read-back, which may carry it): the
 *   request then omits the key, as a CloudFormation update does.
 * - `patch` has no op on the key or below it, except an `add` / `replace` OF
 *   that same empty value, which is the refused request and becomes the
 *   `remove`.
 */
export function emptyKeyRetryPatch(
  patch: readonly JsonPatchOp[],
  desired: Record<string, unknown>,
  liveModel: Record<string, unknown> | undefined,
  refusal: EmptyValueRefusal
): JsonPatchOp[] | undefined {
  const { key, constraint } = refusal;
  if (liveModel === undefined || !Object.prototype.hasOwnProperty.call(liveModel, key)) {
    return undefined;
  }
  const live = liveModel[key];
  if (!isEmptyFor(constraint, live)) return undefined;
  if (desired[key] !== undefined && !isDeepStrictEqual(desired[key], live)) return undefined;
  const path = `/${key}`;
  const remove: JsonPatchOp = { op: 'remove', path };
  let replaced = false;
  const out: JsonPatchOp[] = [];
  for (const op of patch) {
    if (op.path.startsWith(`${path}/`)) return undefined;
    if (op.path !== path) {
      out.push(op);
      continue;
    }
    if ((op.op !== 'add' && op.op !== 'replace') || !isDeepStrictEqual(op.value, live)) {
      return undefined;
    }
    if (!replaced) out.push(remove);
    replaced = true;
  }
  return replaced ? out : [...out, remove];
}

/**
 * Send `patch` through `send`; on an empty-value model-validation refusal
 * {@link emptyKeyRetryPatch} accepts, re-send ONCE with the key removed.
 * `readLiveModel` is called only after such a refusal, so an update that
 * succeeds (or fails any other way) makes no extra call. Every other error,
 * a failed read, and the retry's own refusal propagate as thrown.
 */
export async function sendWithEmptyKeyRetry<T>(args: {
  patch: readonly JsonPatchOp[];
  desired: Record<string, unknown>;
  send: (patch: readonly JsonPatchOp[]) => Promise<T>;
  readLiveModel: () => Promise<Record<string, unknown> | undefined>;
  onRetry: (refusal: EmptyValueRefusal) => void;
}): Promise<T> {
  try {
    return await args.send(args.patch);
  } catch (error) {
    const refusal = parseEmptyValueRefusal(error);
    if (refusal === undefined) throw error;
    let liveModel: Record<string, unknown> | undefined;
    try {
      liveModel = await args.readLiveModel();
    } catch {
      throw error;
    }
    const retry = emptyKeyRetryPatch(args.patch, args.desired, liveModel, refusal);
    if (retry === undefined) throw error;
    args.onRetry(refusal);
    return args.send(retry);
  }
}

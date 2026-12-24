import { isDeepStrictEqual } from 'node:util';
import type { UpdateContext } from '../../types/resource/contexts.js';
import type { JsonPatchOp } from '../json-patch-generator.js';
import { declaredAnywhere } from '../cc-named-member-retry.js';
import { parsePointer, valueAtIndexed, type Json } from '../cc-patch-model.js';

interface Sent {
  /** The model before this update's first request. */
  readonly held: Json | undefined;
  readonly removed: Map<string, string[]>;
}

const sentBy = new WeakMap<object, Sent>();

/** `update` is the id log of the `update()` call, so a confirmation re-send adds to the first. */
export function noteRemovalsSent(
  update: object,
  patch: readonly JsonPatchOp[],
  held: Json | undefined
): void {
  const sent = sentBy.get(update) ?? { held, removed: new Map<string, string[]>() };
  sentBy.set(update, sent);
  for (const { op, path } of patch) {
    if (op === 'remove') sent.removed.set(path, parsePointer(path)!);
  }
}

/** A member AWS holds as before stays out: the removal did nothing, and drift decides on it. */
export function undeclaredResets(
  update: object,
  bags: readonly Json[],
  live: Json | undefined
): { resetUndeclared?: string[][] } {
  const { held, removed } = sentBy.get(update) ?? {};
  if (held === undefined || live === undefined || removed === undefined) return {};
  const resetUndeclared = [...removed.values()].filter(
    (at) =>
      !bags.some((bag) => declaredAnywhere(bag, at)) &&
      !isDeepStrictEqual(valueAtIndexed(held, at), valueAtIndexed(live, at))
  );
  return resetUndeclared.length > 0 ? { resetUndeclared } : {};
}

/** What `desired` is on this update, and which bag says what the template declares. */
export function templateSideOf(
  context: Pick<UpdateContext, 'desiredFromAwsReadback' | 'recordedTemplate'> | undefined
): {
  desiredIsReadBack: boolean;
  retryNamedUndeclaredMembers: boolean;
  recordedTemplate: Readonly<Json> | undefined;
} {
  const revert = context?.desiredFromAwsReadback === true;
  return {
    desiredIsReadBack: revert,
    retryNamedUndeclaredMembers: !revert,
    recordedTemplate: context?.recordedTemplate,
  };
}

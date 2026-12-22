import type { JsonPatchOp } from './json-patch-generator.js';
import {
  declaredAnywhere,
  isContentRefusalCode,
  isNonEmpty,
  topLevelLiftable,
} from './cc-named-member-retry.js';
import {
  appliedModel,
  isPlainObject,
  isPrefix,
  parsePointer,
  toPointer,
  type Json,
} from './cc-patch-model.js';
import { withoutParentEmptyingRemovals } from './cc-emptied-parent-removals.js';
import { refusalText } from './cc-up-front-removal-fallback.js';
import { readModelSchema, type ReadModelSchema } from './cc-read-model-refusals.js';

type Schema = Pick<ReadModelSchema, 'removable' | 'hasMembers'>;

function holdsUnset(value: unknown, at: readonly string[], schema: Schema): boolean {
  if (Array.isArray(value)) return value.some((v, i) => holdsUnset(v, [...at, String(i)], schema));
  if (!isPlainObject(value)) return false;
  const members = Object.entries(value);
  if (members.length === 0) return schema.hasMembers(at);
  return members.some(([key, member]) => holdsUnset(member, [...at, key], schema));
}

/**
 * The outermost undeclared members that hold an unset `{}`: AWS filled them in, and a service can
 * refuse the settings it reads back unset. A `{}` whose schema has no members is a choice
 * (Shield's `Action: {Block: {}}`), not an unset object.
 */
export function undeclaredSubtreeRemovals(
  resourceType: string,
  patch: readonly JsonPatchOp[],
  desired: Json,
  live: Json | undefined,
  schema: Schema
): JsonPatchOp[] {
  if (live === undefined) return [];
  const sent = appliedModel(live, patch);
  if (sent === undefined) return [];
  const opPaths = patch.map((op) => parsePointer(op.path)!);
  const removals: JsonPatchOp[] = [];
  const walk = (node: Json, tokens: readonly string[]): void => {
    for (const [key, child] of Object.entries(node)) {
      const at = [...tokens, key];
      if (opPaths.some((op) => isPrefix(op, at)) || !isPlainObject(child)) continue;
      const liftable =
        tokens.length > 0 || (isNonEmpty(child) && topLevelLiftable(resourceType, key, desired));
      if (
        liftable &&
        holdsUnset(child, at, schema) &&
        !declaredAnywhere(desired, at) &&
        !opPaths.some((op) => isPrefix(at, op)) &&
        schema.removable(at)
      ) {
        removals.push({ op: 'remove', path: toPointer(at) });
        continue;
      }
      walk(child, at);
    }
  };
  walk(sent, []);
  return withoutParentEmptyingRemovals(sent, removals);
}

export interface UndeclaredSubtreeHooks {
  onUndeclaredSubtreesRemoved?: (paths: readonly string[]) => void;
}

/** The last fallback: `last` is what the earlier ones ended with, `first` the original refusal. */
export async function sendWithoutUndeclaredSubtrees<T>(
  first: unknown,
  last: unknown,
  patch: readonly JsonPatchOp[],
  args: UndeclaredSubtreeHooks & {
    desired: Json;
    resourceType?: string;
    desiredIsReadBack?: boolean;
    retryNamedUndeclaredMembers?: boolean;
    send: (patch: readonly JsonPatchOp[]) => Promise<T>;
    readLiveModel: () => Promise<Json | undefined>;
    readModelSchema?: (resourceType: string) => Promise<ReadModelSchema | undefined>;
  }
): Promise<T> {
  const { resourceType } = args;
  if (args.retryNamedUndeclaredMembers !== true || args.desiredIsReadBack === true) throw last;
  if (resourceType === undefined) throw last;
  for (const error of [first, last]) {
    if (refusalText(error) === undefined) throw last;
    if (!isContentRefusalCode((error as { ccErrorCode?: unknown }).ccErrorCode)) throw last;
  }
  let live: Json | undefined;
  try {
    live = await args.readLiveModel();
  } catch {
    throw last;
  }
  const any: Schema = { removable: () => true, hasMembers: () => true };
  if (undeclaredSubtreeRemovals(resourceType, patch, args.desired, live, any).length === 0) {
    throw last;
  }
  const schema = await (args.readModelSchema ?? readModelSchema)(resourceType);
  if (schema === undefined) throw last;
  const removals = undeclaredSubtreeRemovals(resourceType, patch, args.desired, live, schema);
  if (removals.length === 0) throw last;
  const paths = removals.map((op) => op.path);
  args.onUndeclaredSubtreesRemoved?.(paths);
  try {
    return await args.send([...patch, ...removals]);
  } catch (retryError) {
    try {
      (retryError as { message: string }).message +=
        `\ncdkd: this was a re-send without the undeclared ${paths.join(', ')} (go-to-k/cdkd#8873); ` +
        `before it, the update was refused: ${refusalText(last)}`;
    } catch {
      // A frozen error: propagate it as AWS sent it.
    }
    throw retryError;
  }
}

import type { JsonPatchOp } from './json-patch-generator.js';
import { displayIdent } from '../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../utils/pasteable-command.js';
import { markNonRetryable } from '../deployment/retryable-errors.js';
import { throwIfDeadlineExpired } from '../deployment/resource-deadline.js';
import {
  declaredAnywhere,
  isNonEmpty,
  namedInRefusal,
  namedMemberRetryPatch,
  refusalWords,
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
import { isSettledContentRefusal, refusalText } from './cc-up-front-removal-fallback.js';

type Removable = (tokens: readonly string[]) => boolean;

/**
 * The undeclared members beside a declared one the refusal names. Nested objects only: a top-level
 * property the template lacks can be a setting made outside cdkd.
 */
export function exclusiveSiblingRemovals(
  patch: readonly JsonPatchOp[],
  template: Json,
  live: Json | undefined,
  message: string,
  removable: Removable
): JsonPatchOp[] {
  const sent = live && appliedModel(live, patch);
  if (sent === undefined) return [];
  const words = refusalWords(message);
  const opPaths = patch.map((op) => parsePointer(op.path)!);
  const removals: JsonPatchOp[] = [];
  // A message can name a path, so only the innermost named object with something to remove counts.
  const walk = (node: unknown, tokens: readonly string[]): boolean => {
    if (opPaths.some((op) => isPrefix(op, tokens))) return false;
    if (Array.isArray(node)) {
      return node.map((element, i) => walk(element, [...tokens, String(i)])).includes(true);
    }
    if (!isPlainObject(node)) return false;
    const members = Object.entries(node).map(([key, value]) => ({
      at: [...tokens, key],
      value,
      declared: declaredAnywhere(template, [...tokens, key]),
    }));
    const inner = members.map(({ at, value, declared }) => declared && walk(value, at));
    if (inner.includes(true)) return true;
    if (tokens.length === 0) return false;
    if (!members.some(({ at, declared }) => declared && namedInRefusal(at, words))) return false;
    const siblings = members.filter(
      ({ at, value, declared }) =>
        !declared &&
        isNonEmpty(value) &&
        !opPaths.some((op) => isPrefix(op, at) || isPrefix(at, op)) &&
        removable(at)
    );
    removals.push(...siblings.map(({ at }) => ({ op: 'remove' as const, path: toPointer(at) })));
    return siblings.length > 0;
  };
  walk(sent, []);
  return withoutParentEmptyingRemovals(sent, removals);
}

/** A revert keeps a top-level member the template lacks: its baseline value is part of the revert. */
function revertRemovals(
  patch: readonly JsonPatchOp[],
  template: Json,
  live: Json | undefined,
  message: string,
  removable: Removable
): JsonPatchOp[] {
  const named = namedMemberRetryPatch(patch, template, live, message, removable);
  const nested = (named?.slice(patch.length) ?? []).filter(
    (op) => parsePointer(op.path)!.length > 1
  );
  return nested.length > 0
    ? withoutParentEmptyingRemovals(appliedModel(live!, patch)!, nested)
    : exclusiveSiblingRemovals(patch, template, live, message, removable);
}

export interface ExclusiveSiblingHooks {
  onExclusiveSiblingsRemoved?: (paths: readonly string[]) => void;
}

/**
 * The last fallback: `last` is what the earlier ones ended with, `first` the original refusal. The
 * caller skips it when a retry for a member AWS named was sent and refused.
 */
export async function sendWithoutExclusiveSiblings<T>(
  first: unknown,
  last: unknown,
  patch: readonly JsonPatchOp[],
  args: ExclusiveSiblingHooks & {
    desired: Json;
    desiredIsReadBack?: boolean;
    /** On a drift revert `desired` is a read-back, so only this says what the template declares. */
    declaredMembers?: Readonly<Json> | undefined;
    retryNamedUndeclaredMembers?: boolean;
    send: (patch: readonly JsonPatchOp[]) => Promise<T>;
    readLiveModel: () => Promise<Json | undefined>;
    namedRemovable?: (() => Promise<Removable | undefined>) | undefined;
  }
): Promise<T> {
  const revert = args.desiredIsReadBack === true;
  if (!revert && args.retryNamedUndeclaredMembers !== true) throw last;
  const template = revert ? args.declaredMembers : args.desired;
  if (template === undefined || args.namedRemovable === undefined) throw last;
  if (!isSettledContentRefusal(first) || !isSettledContentRefusal(last)) throw last;
  // cdkd's own notes, which name members too, follow AWS's text.
  const message = refusalText(first)!.split('\ncdkd:')[0]!;
  let live: Json | undefined;
  try {
    live = await args.readLiveModel();
  } catch {
    throw last;
  }
  const select = revert ? revertRemovals : exclusiveSiblingRemovals;
  if (select(patch, template, live, message, () => true).length === 0) throw last;
  const removable = await args.namedRemovable();
  if (removable === undefined) throw last;
  const removals = select(patch, template, live, message, removable);
  if (removals.length === 0) throw last;
  const paths = removals.map((op) => op.path);
  throwIfDeadlineExpired(last);
  args.onExclusiveSiblingsRemoved?.(paths);
  let result: T;
  try {
    result = await args.send([...patch, ...removals]);
  } catch (retryError) {
    if (retryError === last) throw last;
    try {
      (retryError as { message: string }).message +=
        `\ncdkd: this was a re-send without the undeclared ${shown(paths)} (go-to-k/cdkd#9180); ` +
        `before it, the update was refused: ${refusalText(last)}`;
    } catch {
      // A frozen error: propagate it as AWS sent it.
    }
    throw retryError;
  }
  if (revert) await requireUnchanged(paths, appliedModel(live!, patch)!, args.readLiveModel);
  return result;
}

/** The paths AWS holds another value at than `before`: all of them when it cannot be read. */
export async function movedPaths(
  paths: readonly string[],
  before: Json,
  readLiveModel: () => Promise<Json | undefined>
): Promise<{ moved: string[]; unread: boolean }> {
  const after = await readLiveModel().catch(() => undefined);
  const moved = paths.filter((path) => {
    const at = parsePointer(path)!;
    return after === undefined || heldAt(before, at) !== heldAt(after, at);
  });
  return { moved, unread: after === undefined };
}

/** `before` is what the refused request held. A read that cannot tell fails too. */
async function requireUnchanged(
  paths: readonly string[],
  before: Json,
  readLiveModel: () => Promise<Json | undefined>
): Promise<void> {
  const { moved, unread } = await movedPaths(paths, before, readLiveModel);
  if (moved.length === 0) return;
  const [found, next] = unread
    ? ['cdkd could not read whether AWS changed the value there', 'check it']
    : ['AWS changed the value there', 'see the difference'];
  throw markNonRetryable(
    new Error(
      `AWS accepted the revert only without ${shown(moved)}, which the template does not declare, ` +
        `and ${found}. The other reverted values were applied. Run ${proseQuoted(cdkdRemedy('cdkd drift'))} to ${next}, then ` +
        `declare the value you want and deploy, or accept it (go-to-k/cdkd#9180).`
    )
  );
}

/** The values at a path in every element of a list, free of order: AWS can return a list reordered. */
function heldAt(root: Json, tokens: readonly string[]): string {
  const valuesAt = (node: unknown, [head, ...rest]: readonly string[]): unknown[] => {
    if (head === undefined) return [node];
    if (Array.isArray(node)) return node.flatMap((element) => valuesAt(element, rest));
    return valuesAt(
      isPlainObject(node) && Object.hasOwn(node, head) ? node[head] : undefined,
      rest
    );
  };
  return orderFree(valuesAt(root, tokens));
}

function orderFree(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(orderFree).sort().join()}]`;
  if (!isPlainObject(value)) return JSON.stringify(value) ?? 'undefined';
  const members = Object.keys(value).sort();
  return `{${members.map((key) => `${JSON.stringify(key)}:${orderFree(value[key])}`).join()}}`;
}

function shown(paths: readonly string[]): string {
  return paths.map((path) => displayIdent(path)).join(', ');
}

export function exclusiveSiblingLog(
  logicalId: string,
  warn: (line: string) => void
): Required<ExclusiveSiblingHooks> {
  return {
    onExclusiveSiblingsRemoved: (paths) =>
      warn(
        `${logicalId}: the update was refused naming a member the template declares, and AWS holds ${shown(paths)} beside it, which the template does not declare (AWS filled them in, or they were set outside cdkd); re-sending it once without them, as CloudFormation's template-only request omits them (go-to-k/cdkd#9180)`
      ),
  };
}

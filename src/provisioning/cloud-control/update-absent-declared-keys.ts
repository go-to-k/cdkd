/**
 * go-to-k/cdkd#8181: Cloud Control applies an update's patch to the type's
 * READ model, so a declared key that model never returns is absent from what
 * the handler validates. Measured (us-east-1, 2026-12-12, the #8171 lane):
 * an `AWS::IAM::VirtualMFADevice` (read model `{Path, SerialNumber,
 * VirtualMfaDeviceName}`) refuses a Tags-only update with `Model validation
 * failed (#: required key [Users] not found)` though `Users` is declared and
 * unchanged; the same patch plus `add /Users` (the declared value) passes that
 * validation and reaches the handler, which then fails a Tags change with IAM's
 * 403, as it does under CloudFormation.
 * CloudFormation hands the handler the template's model, so it never fails so.
 *
 * REACTIVE, never up front: a successful update sends what it sent before.
 * Re-adding every absent declared key on every update would change the request
 * of every type whose read model omits one, and a handler that diffs the
 * models could act on a key it now sees as added (#8128 / #8145's shape).
 * Only a refusal that NAMES a top-level required key re-sends, once, with
 * `add /K <declared value>`, and only when the provenance says the key is the
 * template's and merely missing from the read model:
 *
 * - `desired` declares it with a non-empty value, deep-equal to `previous`
 *   (unchanged: cdkd never re-sends a CHANGE this way);
 * - the live model, read after the refusal, lacks it at the top level (a
 *   failed read re-sends nothing);
 * - the patch writes nothing at or under it;
 * - it is not write-only (#809 re-adds those), nor at or above a create-only
 *   path (Cloud Control refuses one brought into the model it read, #4416) or a
 *   read-only one; a failed schema lookup re-sends nothing.
 *
 * Every named key must pass, else the refusal propagates as it came. The
 * learned ops ride every later send of the same update (the empty-key /
 * named-member retries of `sendWithEmptyKeyRetry` call this wrapper per
 * attempt), and the budget is shared by every run inside one `update()` call
 * (a #8098 confirmation re-runs it), so this module adds ONE send at most per
 * `update()` call. A protection flip never
 * reaches it (only `update()` wraps its send), and a `drift --revert` bag only
 * holds the key when its baseline did.
 */
import { isDeepStrictEqual } from 'node:util';
import { displayIdent } from '../../utils/display-safe.js';
import type { JsonPatchOp } from '../json-patch-generator.js';
import { parsePointer, toPointer } from '../cc-patch-model.js';
import {
  latestModelReadThrough,
  offFeatureRemovalsFor,
  readRecordingLatest,
} from '../cc-read-model-omitted-enablers.js';

/** `#: required key [K] not found`, top level only (`#/A: ...` is a member). */
const REQUIRED_TOP_LEVEL_KEY = /(?:^|[^/\w])#: required key \[([A-Za-z0-9_]+)\] not found/g;

/**
 * The top-level keys an update refusal names as missing: Cloud Control's
 * synchronous `ValidationException`, or the same model validation text in the
 * update's `FAILED` event (`UPDATE failed for <logicalId>: ` cut, so a logical
 * id never matches). Empty for anything else, a timeout or an interrupted wait
 * included: re-sending while the first operation may still run would bury it.
 */
export function requiredTopLevelKeysNamedIn(error: unknown): string[] {
  if (error === null || typeof error !== 'object') return [];
  const { name, message, ccOperation } = error as Record<string, unknown>;
  if (typeof message !== 'string') return [];
  let text: string;
  if (name === 'ValidationException') {
    text = message;
  } else if (name === 'CloudControlOperationFailedError' && ccOperation === 'UPDATE') {
    const cut = /^UPDATE failed for [^:\s]+: /.exec(message);
    if (cut === null) return [];
    text = message.slice(cut[0].length);
  } else {
    return [];
  }
  return [...new Set([...text.matchAll(REQUIRED_TOP_LEVEL_KEY)].map((m) => m[1]!))];
}

function isEmpty(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return true;
  if (Array.isArray(value)) return value.length === 0;
  return typeof value === 'object' && Object.keys(value).length === 0;
}

/** The type's schema paths the decision needs; `undefined` when unknown. */
export interface AbsentKeySchema {
  readonly createOnly: ReadonlyArray<readonly string[]>;
  readonly readOnly: ReadonlyArray<readonly string[]>;
}

/**
 * The `add` ops that re-send `keys`, or `undefined` when any of them fails a
 * predicate (see the module doc): the refusal then propagates unchanged.
 */
export function absentDeclaredKeyAdds(
  keys: readonly string[],
  inputs: {
    readonly patch: readonly JsonPatchOp[];
    readonly desired: Readonly<Record<string, unknown>>;
    readonly previous: Readonly<Record<string, unknown>>;
    readonly live: Readonly<Record<string, unknown>> | undefined;
    readonly writeOnly: ReadonlySet<string>;
    readonly schema: AbsentKeySchema | undefined;
  }
): JsonPatchOp[] | undefined {
  const { patch, desired, previous, live, writeOnly, schema } = inputs;
  if (keys.length === 0 || live === undefined || schema === undefined) return undefined;
  const written = new Set(patch.map((op) => parsePointer(op.path)?.[0]));
  const fixed = [...schema.createOnly, ...schema.readOnly];
  const adds: JsonPatchOp[] = [];
  for (const key of keys) {
    if (!Object.hasOwn(desired, key) || isEmpty(desired[key])) return undefined;
    if (!Object.hasOwn(previous, key) || !isDeepStrictEqual(desired[key], previous[key])) {
      return undefined;
    }
    if (Object.hasOwn(live, key)) return undefined;
    if (written.has(key) || writeOnly.has(key)) return undefined;
    if (fixed.some((path) => path[0] === key)) return undefined;
    adds.push({ op: 'add', path: toPointer([key]), value: desired[key] });
  }
  return adds;
}

/**
 * The re-send budget of ONE `update()` call: whether its one re-send was spent,
 * and the ops it learned. Shared by every run of the update inside that call
 * (a #8098 confirmation re-runs it), so the bound holds per call.
 */
export interface AbsentKeyBudget {
  used: boolean;
  learned: JsonPatchOp[];
}

const budgets = new WeakMap<object, AbsentKeyBudget>();

/**
 * The budget for the `update()` call `owner` identifies (an object that call
 * creates once and hands to every run, its id log).
 */
export function absentKeyBudgetOf(owner: object): AbsentKeyBudget {
  let budget = budgets.get(owner);
  if (budget === undefined) {
    budget = { used: false, learned: [] };
    budgets.set(owner, budget);
  }
  return budget;
}

/**
 * `send`, re-sent ONCE with the declared value of each unchanged top-level key
 * a refusal names as missing (see the module doc). Ops learned that way ride
 * every later send through the returned function, unless that send already
 * writes at or under the same top-level key.
 */
export function absentDeclaredKeyResender<T>(args: {
  readonly desired: Readonly<Record<string, unknown>>;
  readonly previous: Readonly<Record<string, unknown>>;
  readonly writeOnly: ReadonlySet<string>;
  readonly schema: () => Promise<AbsentKeySchema | undefined>;
  /** A fresh read of the live model; `undefined` when it failed. */
  readonly readLiveModel: () => Promise<Record<string, unknown> | undefined>;
  readonly send: (patch: readonly JsonPatchOp[]) => Promise<T>;
  readonly onResend: (keys: readonly string[]) => void;
  /** Shared across runs of one `update()` call; a fresh one by default. */
  readonly budget?: AbsentKeyBudget;
  /** The type, so the re-send recomputes a measured off-feature removal against its fresh read (#8800; update.ts passes it from go-to-k/cdkd#8814). */
  readonly resourceType?: string;
}): (patch: readonly JsonPatchOp[]) => Promise<T> {
  const budget = args.budget ?? { used: false, learned: [] };
  const topKey = (op: JsonPatchOp): string | undefined => parsePointer(op.path)?.[0];
  // #8814: the LATEST model read through `readLiveModel`, this re-send's or a later retry's,
  // decides the off-feature removal of every send (a #8145 retry rebuilds from an older read).
  const recomputed = (ops: readonly JsonPatchOp[]): JsonPatchOp[] => [
    ...offFeatureRemovalsFor(
      args.resourceType,
      ops,
      args.desired,
      latestModelReadThrough(args.readLiveModel)
    ),
  ];
  return async (patch) => {
    const written = new Set(patch.map(topKey));
    const out = [...patch, ...budget.learned.filter((op) => !written.has(topKey(op)))];
    try {
      return await args.send(recomputed(out));
    } catch (error) {
      if (budget.used) throw error;
      const keys = requiredTopLevelKeysNamedIn(error);
      if (keys.length === 0) throw error;
      let live: Record<string, unknown> | undefined;
      let schema: AbsentKeySchema | undefined;
      try {
        [live, schema] = await Promise.all([
          readRecordingLatest(args.readLiveModel),
          args.schema(),
        ]);
      } catch {
        throw error;
      }
      const adds = absentDeclaredKeyAdds(keys, {
        patch: out,
        desired: args.desired,
        previous: args.previous,
        live,
        writeOnly: args.writeOnly,
        schema,
      });
      if (adds === undefined) throw error;
      budget.used = true;
      budget.learned = adds;
      args.onResend(keys);
      return args.send(recomputed([...out, ...adds]));
    }
  };
}

/** The debug line for {@link absentDeclaredKeyResender}'s `onResend`. Names keys only. */
export function absentDeclaredKeyResendLine(logicalId: string, keys: readonly string[]): string {
  return (
    `${displayIdent(logicalId)}: Cloud Control refused the update for missing ` +
    `${keys.map((key) => displayIdent(key)).join(', ')}, which the template declares unchanged and Cloud ` +
    `Control's read model omits; re-sent once with the declared value (go-to-k/cdkd#8181)`
  );
}

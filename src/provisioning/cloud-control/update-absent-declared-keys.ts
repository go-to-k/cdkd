/** Re-add only after a refusal: up front, a handler could see the key as newly added. */
import { isDeepStrictEqual } from 'node:util';
import { displayIdent } from '../../utils/display-safe.js';
import type { JsonPatchOp } from '../json-patch-generator.js';
import { parsePointer, toPointer } from '../cc-patch-model.js';
import { readModelReconcilingSend, type AttemptSides } from './read-model-reconcile.js';
import { requireModelBeforeSend } from './update-live-read.js';
import {
  latestModelReadThrough,
  offFeatureRemovalsFor,
  readRecordingLatest,
} from '../cc-read-model-omitted-enablers.js';

const REQUIRED_TOP_LEVEL_KEY = /(?:^|[^/\w])#: required key \[([A-Za-z0-9_]+)\] not found/g;

/**
 * Never match a timeout or interrupted wait: re-sending while the first operation runs would bury
 * it.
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

export interface AbsentKeySchema {
  readonly createOnly: ReadonlyArray<readonly string[]>;
  readonly readOnly: ReadonlyArray<readonly string[]>;
}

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

export interface AbsentKeyBudget {
  used: boolean;
  learned: JsonPatchOp[];
  /** The id log of the `update()` call, which also identifies its live model. */
  readonly log?: object;
}

const budgets = new WeakMap<object, AbsentKeyBudget>();

export function absentKeyBudgetOf(owner: object): AbsentKeyBudget {
  let budget = budgets.get(owner);
  if (budget === undefined) {
    budget = { used: false, learned: [], log: owner };
    budgets.set(owner, budget);
  }
  return budget;
}

export function absentDeclaredKeyResender<T>(args: {
  readonly desired: Readonly<Record<string, unknown>>;
  readonly previous: Readonly<Record<string, unknown>>;
  readonly writeOnly: ReadonlySet<string>;
  readonly schema: () => Promise<AbsentKeySchema | undefined>;
  readonly readLiveModel: () => Promise<Record<string, unknown> | undefined>;
  readonly send: (patch: readonly JsonPatchOp[]) => Promise<T>;
  readonly onResend: (keys: readonly string[]) => void;
  readonly budget?: AbsentKeyBudget;
  readonly attempts?: AttemptSides | undefined;
  readonly resourceType?: string;
}): (patch: readonly JsonPatchOp[]) => Promise<T> {
  const budget = args.budget ?? { used: false, learned: [] };
  const send = readModelReconcilingSend({
    resourceType: args.resourceType,
    desired: args.desired,
    previous: args.previous,
    attempts: args.attempts,
    readLiveModel: args.readLiveModel,
    requireModel: (purpose) => requireModelBeforeSend(budget.log, purpose),
    send: args.send,
    owner: budget,
  });
  const topKey = (op: JsonPatchOp): string | undefined => parsePointer(op.path)?.[0];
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
      return await send(out);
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
      return send(recomputed([...out, ...adds]));
    }
  };
}

export function absentDeclaredKeyResendLine(logicalId: string, keys: readonly string[]): string {
  return (
    `${displayIdent(logicalId)}: Cloud Control refused the update for missing ` +
    `${keys.map((key) => displayIdent(key)).join(', ')}, which the template declares unchanged and Cloud ` +
    `Control's read model omits; re-sent once with the declared value (go-to-k/cdkd#8181)`
  );
}

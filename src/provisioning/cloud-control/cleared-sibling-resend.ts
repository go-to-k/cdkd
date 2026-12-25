import type { JsonPatchOp } from '../json-patch-generator.js';
import {
  isUnusedFeatureSetting,
  withMeasuredOffFeatureSettingsRemoved,
} from '../cc-read-model-omitted-enablers.js';
import type { ResourceUpdateResult } from '../../types/resource.js';
import { sentAsRead } from './kms-key-spelling.js';
import { sameUncutValue } from './unapplied-update.js';

export const CC_CLEARED_SIBLING_TAG = '[cc-cleared-sibling]';

export interface ClearedSiblingInput {
  resourceType: string;
  physicalId?: string | undefined;
  previous: Readonly<Record<string, unknown>>;
  desired: Readonly<Record<string, unknown>>;
  observedBefore: Readonly<Record<string, unknown>> | undefined;
  live: Readonly<Record<string, unknown>> | undefined;
  sent: Iterable<string>;
  writeOnly: ReadonlySet<string>;
  readModelOmitted?: readonly string[] | undefined;
  /** Unset on a rollback, where the update being undone may be what emptied a key. */
  heldBeforeSend?: Readonly<Record<string, unknown>> | undefined;
  createOnly?: ReadonlySet<string> | undefined;
}

// Cloud Control patches the live model, so a property a handler clears is never re-sent; resend
// only when proven lost.
export function provenClearedSiblings(input: ClearedSiblingInput): string[] {
  const { previous, desired, observedBefore, live } = input;
  if (observedBefore === undefined || live === undefined) return [];
  const sent = new Set(input.sent);
  const omitted = new Set(input.readModelOmitted ?? []);
  const out: string[] = [];
  const asRead = sentAsRead(input.resourceType, input.physicalId, desired, observedBefore);
  for (const key of Object.keys(desired)) {
    const declared = desired[key];
    if (isEmpty(declared)) continue;
    if (sent.has(key) || input.writeOnly.has(key) || omitted.has(key)) continue;
    if (input.createOnly?.has(key) === true) continue;
    // Gone with the feature the template turned off; the update that turns it on sends it.
    if (isUnusedFeatureSetting(input.resourceType, key, desired)) continue;
    if (input.heldBeforeSend !== undefined && isEmpty(input.heldBeforeSend[key])) continue;
    if (!Object.hasOwn(previous, key) || !sameUncutValue(previous[key], declared)) continue;
    if (!Object.hasOwn(observedBefore, key)) continue;
    if (!sameUncutValue(observedBefore[key], asRead[key])) continue;
    if (!isEmpty(live[key])) continue;
    out.push(key);
  }
  return out.sort();
}

export function clearedSiblingPatch(
  keys: readonly string[],
  desired: Readonly<Record<string, unknown>>
): JsonPatchOp[] {
  return keys.map((key) => ({
    op: 'add',
    path: `/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`,
    value: desired[key],
  }));
}

export async function resendClearedSiblings(
  keys: readonly string[],
  desired: Readonly<Record<string, unknown>>,
  send: (patch: JsonPatchOp[]) => Promise<Readonly<Record<string, unknown>> | undefined>,
  carried: readonly JsonPatchOp[] = []
): Promise<{ stillLost: string[]; live: Readonly<Record<string, unknown>> | undefined }> {
  if (keys.length === 0) return { stillLost: [], live: undefined };
  const own = clearedSiblingPatch(keys, desired);
  const paths = new Set(own.map((op) => op.path));
  const live = await send([...own, ...carried.filter((op) => !paths.has(op.path))]);
  if (live === undefined) return { stillLost: [...keys], live };
  return { stillLost: keys.filter((key) => isEmpty(live[key])), live };
}

/**
 * Allowlist: any other or missing code (e.g. GeneralServiceException) may have landed or may still
 * land.
 */
const REFUSING_CC_ERROR_CODES: ReadonlySet<string> = new Set([
  'InvalidRequest',
  'NotUpdatable',
  'AccessDenied',
  'InvalidCredentials',
  'AlreadyExists',
  'NotFound',
  'NonCompliant',
  'UnsupportedTarget',
]);

const REFUSING_EXCEPTIONS: ReadonlySet<string> = new Set([
  'ValidationException',
  'InvalidRequestException',
  'UnsupportedActionException',
  'TypeNotFoundException',
  'NotUpdatableException',
]);

export function isExplicitRefusal(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === 'CloudControlOperationFailedError') {
    const code = (error as { ccErrorCode?: unknown }).ccErrorCode;
    return typeof code === 'string' && REFUSING_CC_ERROR_CODES.has(code);
  }
  return REFUSING_EXCEPTIONS.has(error.name);
}

type SettleInput = ClearedSiblingInput & {
  logicalId: string;
  desiredFromAwsReadback?: boolean | undefined;
  /** Set on a rollback, which settles only the keys its patch left out for holding no write-only member. */
  replayLeftOut?: ReadonlySet<string> | undefined;
  reread: () => Promise<Readonly<Record<string, unknown>> | undefined>;
  createOnlyKeys?: (() => Promise<ReadonlySet<string>>) | undefined;
  send: (patch: JsonPatchOp[]) => Promise<Readonly<Record<string, unknown>> | undefined>;
  carried?: readonly JsonPatchOp[] | undefined;
  warn: (message: string) => void;
  info: (message: string) => void;
  debug: (message: string) => void;
  budget: ClearedSiblingBudget;
};

type SettleOutcome = {
  resent: string[];
  stillLost: string[];
  live: Readonly<Record<string, unknown>> | undefined;
};

export async function settleClearedSiblings(input: SettleInput): Promise<SettleOutcome> {
  const out = await settleCore(input);
  const budget = input.budget;
  const restored = out.resent.filter((key) => !out.stillLost.includes(key));
  const newest = out.live ?? input.live;
  const pending = budget.pending.filter((key) => newest === undefined || isEmpty(newest[key]));
  const stillLost = union(pending, out.stillLost).filter(
    (key) => !budget.refused.includes(key) && !restored.includes(key)
  );
  budget.pending = stillLost;
  return { ...out, stillLost };
}

async function settleCore(input: SettleInput): Promise<SettleOutcome> {
  const none = { resent: [], stillLost: [], live: undefined };
  if (input.desiredFromAwsReadback === true) return none;
  const first = provenClearedSiblings(input).filter(
    (key) => input.replayLeftOut?.has(key) !== false
  );
  if (first.length === 0) return none;
  const fresh = await input.reread();
  if (fresh === undefined) {
    input.warn(
      `${CC_CLEARED_SIBLING_TAG} ${input.logicalId} (${input.resourceType}): AWS may no longer hold ${first.join(', ')} after this update, though the template did not change ${first.length === 1 ? 'it' : 'them'}, but the confirming read failed; nothing was sent. Check the resource, and change the property in the template to send it again (go-to-k/cdkd#8175).`
    );
    return none;
  }
  const createOnly = await input.createOnlyKeys?.();
  const confirmed = provenClearedSiblings({ ...input, live: fresh, createOnly });
  const keys = confirmed.filter((key) => first.includes(key));
  if (keys.length === 0) return { ...none, live: fresh };
  if (input.budget.used) {
    const carry = keys.filter((key) => !input.budget.refused.includes(key));
    const relost = carry.filter((key) => input.budget.restored.includes(key));
    if (relost.length > 0)
      input.warn(clearedSiblingStillLostMessage(input.logicalId, input.resourceType, relost));
    else if (carry.length > 0)
      input.debug(clearedSiblingStillLostMessage(input.logicalId, input.resourceType, carry));
    return { resent: [], stillLost: carry, live: fresh };
  }
  input.budget.used = true;
  let outcome: { stillLost: string[]; live: Readonly<Record<string, unknown>> | undefined };
  try {
    const send = (ops: JsonPatchOp[]) =>
      input.send([
        ...withMeasuredOffFeatureSettingsRemoved(input.resourceType, ops, input.desired, fresh),
      ]);
    outcome = await resendClearedSiblings(keys, input.desired, send, input.carried);
  } catch (error) {
    const code = (error as { ccErrorCode?: unknown } | undefined)?.ccErrorCode;
    const name =
      (error instanceof Error ? error.name : 'unknown error') +
      (typeof code === 'string' ? ` ${code}` : '');
    if (isExplicitRefusal(error)) {
      // A refused extra send never fails the update; do not leave refused keys unsettled, or the
      // next deploy fails on them.
      input.warn(clearedSiblingRefusedMessage(input.logicalId, input.resourceType, keys, name));
      input.budget.refused = union(input.budget.refused, keys);
      return { ...none, live: fresh };
    }
    input.warn(clearedSiblingInterruptedMessage(input.logicalId, input.resourceType, keys, name));
    return { resent: [], stillLost: keys, live: fresh };
  }
  const { stillLost, live } = outcome;
  const restored = keys.filter((key) => !stillLost.includes(key));
  input.budget.restored = union(input.budget.restored, restored);
  if (restored.length > 0)
    input.info(clearedSiblingResentMessage(input.logicalId, input.resourceType, restored));
  if (stillLost.length > 0)
    input.warn(clearedSiblingStillLostMessage(input.logicalId, input.resourceType, stillLost));
  return { resent: keys, stillLost, live: live ?? fresh };
}

function union(a: readonly string[], b: readonly string[]): string[] {
  return [...new Set([...a, ...b])].sort();
}

/** A key still lost must not join `sent`, or it is recorded as omitted by the read model. */
export function applyClearedSiblings(
  result: ResourceUpdateResult,
  sent: string[],
  outcome: {
    resent: readonly string[];
    stillLost: readonly string[];
    live?: Readonly<Record<string, unknown>> | undefined;
  }
): void {
  for (const key of outcome.resent) {
    if (!outcome.stillLost.includes(key) && !sent.includes(key)) sent.push(key);
  }
  if (outcome.live !== undefined) result.attributes = { ...outcome.live };
  if (outcome.stillLost.length > 0) {
    result.leftUnsettled = union(result.leftUnsettled ?? [], outcome.stillLost);
  }
}

export interface ClearedSiblingBudget {
  used: boolean;
  restored: string[];
  pending: string[];
  refused: string[];
}

const budgets = new WeakMap<object, ClearedSiblingBudget>();

export function clearedSiblingBudgetOf(owner: object): ClearedSiblingBudget {
  let budget = budgets.get(owner);
  if (budget === undefined) {
    budget = { used: false, restored: [], pending: [], refused: [] };
    budgets.set(owner, budget);
  }
  return budget;
}

export function clearedSiblingInterruptedMessage(
  logicalId: string,
  resourceType: string,
  keys: readonly string[],
  errorName: string
): string {
  return `${CC_CLEARED_SIBLING_TAG} ${logicalId} (${resourceType}): AWS no longer holds ${keys.join(', ')} after this update, though the template did not change ${keys.length === 1 ? 'it' : 'them'}; sending the template's value again was interrupted (${errorName}) and the operation may still be running, so cdkd keeps ${keys.length === 1 ? 'it' : 'them'} unsettled and the next deploy sends ${keys.length === 1 ? 'it' : 'them'} again (go-to-k/cdkd#8175).`;
}

export function clearedSiblingResentMessage(
  logicalId: string,
  resourceType: string,
  keys: readonly string[]
): string {
  return `${CC_CLEARED_SIBLING_TAG} ${logicalId} (${resourceType}): AWS no longer holds ${keys.join(', ')} after this update, though the template did not change ${keys.length === 1 ? 'it' : 'them'} and the last deploy left ${keys.length === 1 ? 'it' : 'them'} in place; sent the template's value again (go-to-k/cdkd#8175).`;
}

export function clearedSiblingRefusedMessage(
  logicalId: string,
  resourceType: string,
  keys: readonly string[],
  errorName: string
): string {
  return `${CC_CLEARED_SIBLING_TAG} ${logicalId} (${resourceType}): AWS no longer holds ${keys.join(', ')} after this update, though the template did not change ${keys.length === 1 ? 'it' : 'them'}, and sending the template's value again failed (${errorName}); the record keeps the template's value, so set ${keys.length === 1 ? 'it' : 'them'} by hand or change ${keys.length === 1 ? 'it' : 'them'} in the template (go-to-k/cdkd#8175).`;
}

export function clearedSiblingStillLostMessage(
  logicalId: string,
  resourceType: string,
  keys: readonly string[]
): string {
  return `${CC_CLEARED_SIBLING_TAG} ${logicalId} (${resourceType}): AWS no longer holds ${keys.join(', ')} after this update, though the template did not change ${keys.length === 1 ? 'it' : 'them'} and the last deploy left ${keys.length === 1 ? 'it' : 'them'} in place, and sending the template's value again did not restore ${keys.length === 1 ? 'it' : 'them'}; the record marks ${keys.length === 1 ? 'it' : 'them'} unsettled, so the next deploy sends ${keys.length === 1 ? 'it' : 'them'} again (go-to-k/cdkd#8175).`;
}

function isEmpty(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'object') return Object.keys(value).length === 0;
  return false;
}

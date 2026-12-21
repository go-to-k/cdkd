import type { JsonPatchOp } from '../json-patch-generator.js';
import { withMeasuredOffFeatureSettingsRemoved } from '../cc-read-model-omitted-enablers.js';
import type { ResourceUpdateResult } from '../../types/resource.js';
import { sameUncutValue } from './unapplied-update.js';

/**
 * go-to-k/cdkd#8175: an update whose AWS side effect CLEARS a declared
 * property the template did not change.
 *
 * Measured in us-east-1 on 2026-12-12 (`AWS::CloudFormation::StackSet`,
 * SELF_MANAGED): removing `ManagedExecution` makes the handler call
 * `UpdateStackSet` with no `Description`, and AWS clears it. This happens
 * under CloudFormation and Cloud Control alike, since both run the same
 * handler. The engines then diverge. CloudFormation hands the handler the
 * TEMPLATE model, so its next update that goes through the handler's full
 * path (a `Tags` or `Parameters` change) sends `Description` again. Cloud
 * Control applies cdkd's patch onto the LIVE read model, which lacks it, so
 * no later update sends it: the description stays empty for good. The record
 * keeps the template's value, and the observed snapshot captured after the
 * update holds the empty one, so `cdkd diff` and `cdkd drift` both show
 * nothing.
 *
 * The check is provenance, never a list of types: a key is proven cleared
 * only when ALL of these hold:
 *  - the template declares it, with a value that is not empty, unchanged
 *    since the previous deploy;
 *  - this update's patch did not write it, and it is not write-only;
 *  - the record does not prove the type's read model omits it
 *    (`ResourceState.ccReadModelOmittedKeys`, go-to-k/cdkd#8171);
 *  - the snapshot read after the previous deploy (`observedProperties`)
 *    held the declared value, so the read model does return it;
 *  - the read-back after this update lacks it.
 *
 * A successful update therefore sends nothing more unless the read-back
 * proves the loss (the go-to-k/cdkd#8128 lesson). For each proven key,
 * cdkd sends one more update that `add`s the declared value back. A key still
 * missing after that is left unsettled, so the next deploy sends it again
 * (`resender`, go-to-k/cdkd#8098).
 */

/** The stable, greppable prefix of every report this module drives. */
export const CC_CLEARED_SIBLING_TAG = '[cc-cleared-sibling]';

export interface ClearedSiblingInput {
  /** The previous template values, cleaned as the patch generator saw them. */
  previous: Readonly<Record<string, unknown>>;
  /** The desired template values, cleaned as the patch generator saw them. */
  desired: Readonly<Record<string, unknown>>;
  /**
   * The record's `observedProperties`: what AWS held after the previous
   * deploy. Undefined when the record has none, and then nothing is proven.
   */
  observedBefore: Readonly<Record<string, unknown>> | undefined;
  /** The read model after this update succeeded. */
  live: Readonly<Record<string, unknown>> | undefined;
  /** The top-level keys this update's patch wrote. */
  sent: Iterable<string>;
  writeOnly: ReadonlySet<string>;
  /** `ResourceState.ccReadModelOmittedKeys`. */
  readModelOmitted?: readonly string[] | undefined;
  /**
   * The live model a read made just before this update's first send held,
   * when the update made one (it is never forced). A key it already lacked
   * was lost before this update (out of band since the last deploy), so this
   * update did not clear it: not proven.
   */
  heldBeforeSend?: Readonly<Record<string, unknown>> | undefined;
  /**
   * Top-level keys the schema makes create-only: an update cannot send them,
   * so they are never proven.
   */
  createOnly?: ReadonlySet<string> | undefined;
}

/** The top-level keys the update provably cleared, sorted. */
export function provenClearedSiblings(input: ClearedSiblingInput): string[] {
  const { previous, desired, observedBefore, live } = input;
  if (observedBefore === undefined || live === undefined) return [];
  const sent = new Set(input.sent);
  const omitted = new Set(input.readModelOmitted ?? []);
  const out: string[] = [];
  for (const key of Object.keys(desired)) {
    const declared = desired[key];
    if (isEmpty(declared)) continue;
    if (sent.has(key) || input.writeOnly.has(key) || omitted.has(key)) continue;
    if (input.createOnly?.has(key) === true) continue;
    if (input.heldBeforeSend !== undefined && isEmpty(input.heldBeforeSend[key])) continue;
    if (!Object.hasOwn(previous, key) || !sameUncutValue(previous[key], declared)) continue;
    if (!Object.hasOwn(observedBefore, key)) continue;
    if (!sameUncutValue(observedBefore[key], declared)) continue;
    if (!isEmpty(live[key])) continue;
    out.push(key);
  }
  return out.sort();
}

/** One `add` per key, carrying the declared value. */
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

/**
 * Send the proven keys back in ONE update, and return the keys the read model
 * after it still lacks. `send` performs the update and returns the read model
 * after it (undefined when none could be read: every key counts as still
 * lost, so the next deploy sends it again).
 */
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
 * Cloud Control `ErrorCode`s of a FAILED operation in which the handler
 * REFUSED the patch itself. An allowlist: any other code, or none
 * (`GeneralServiceException` is the handler's catch-all, unknown outcome in
 * `retryable-errors/transient.ts`), may have landed or may still land.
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

/** Synchronous `UpdateResource` exceptions that refuse the patch itself. */
const REFUSING_EXCEPTIONS: ReadonlySet<string> = new Set([
  'ValidationException',
  'InvalidRequestException',
  'UnsupportedActionException',
  'TypeNotFoundException',
]);

/**
 * Did AWS REFUSE the extra send (the handler or Cloud Control's validation
 * named the patch), as opposed to a throttle, a conflict, a wait cdkd
 * abandoned (`CloudControlWaitAbandonedError`), a catch-all service fault or
 * a network failure, after which the operation may still be running or land?
 */
export function isExplicitRefusal(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === 'CloudControlOperationFailedError') {
    const code = (error as { ccErrorCode?: unknown }).ccErrorCode;
    return typeof code === 'string' && REFUSING_CC_ERROR_CODES.has(code);
  }
  return REFUSING_EXCEPTIONS.has(error.name);
}

/**
 * The whole check for one successful update: prove, send once, report. Never
 * runs for a `cdkd drift --revert` (its desired bag is a read-back) nor a
 * rollback replay (a recorded template): only the deploy's in-place update
 * hands `observedBefore`, and these flags are checked again here. Returns the
 * keys still lost (for `leftUnsettled`), the keys the extra send wrote (for
 * the written-keys list), and the read model after it, if any.
 *
 * A key still lost (or whose extra send was interrupted) goes to
 * `leftUnsettled` for ONE retry through #8098's path on the next deploy. A
 * key AWS still lacks after that retry settles silently there (an absent
 * read is "cannot judge"); the warning here named it. No case was measured
 * where AWS refuses a declared value twice.
 */
type SettleInput = ClearedSiblingInput & {
  logicalId: string;
  resourceType: string;
  desiredFromAwsReadback?: boolean | undefined;
  replayingState?: boolean | undefined;
  /**
   * A fresh read of the live model, throttle-retried (undefined when the
   * read failed). A key is sent only when the update's own read-back AND
   * this read both lack it: the update's model can be an empty map after a
   * failed sparse read-back, or a partial event model.
   */
  reread: () => Promise<Readonly<Record<string, unknown>> | undefined>;
  /** The schema's top-level create-only keys, asked only when a key is a candidate. */
  createOnlyKeys?: (() => Promise<ReadonlySet<string>>) | undefined;
  send: (patch: JsonPatchOp[]) => Promise<Readonly<Record<string, unknown>> | undefined>;
  /**
   * Ops the extra send carries beside its own adds, so Cloud Control's model
   * validation passes as it did for the update (go-to-k/cdkd#8181's learned
   * re-adds of required keys the read model omits).
   */
  carried?: readonly JsonPatchOp[] | undefined;
  warn: (message: string) => void;
  info: (message: string) => void;
  debug: (message: string) => void;
  /** The `update()` call's budget ({@link clearedSiblingBudgetOf}). */
  budget: ClearedSiblingBudget;
};

type SettleOutcome = {
  resent: string[];
  stillLost: string[];
  live: Readonly<Record<string, unknown>> | undefined;
};

export async function settleClearedSiblings(input: SettleInput): Promise<SettleOutcome> {
  const out = await settleCore(input);
  // One update() call, whatever #8098 re-runs inside it: a key an earlier run
  // left lost stays lost in the final result (its pre-send read no longer
  // shows it, so a re-run cannot find it again), and a key AWS refused is
  // never handed to the next deploy.
  const budget = input.budget;
  const restored = out.resent.filter((key) => !out.stillLost.includes(key));
  // A carried key the NEWEST model holds landed after all (an interrupted send
  // that completed late): it is no longer lost. No model keeps it.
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
  if (input.desiredFromAwsReadback === true || input.replayingState === true) return none;
  const first = provenClearedSiblings(input);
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
  // Only a key BOTH reads lack: a key one read holds proves nothing.
  const keys = confirmed.filter((key) => first.includes(key));
  if (keys.length === 0) return { ...none, live: fresh };
  // The one extra send of this update() call is spent (a #8098 re-run of the
  // update): report the keys still lost without sending again.
  if (input.budget.used) {
    // A key AWS refused is reported already and never handed on (see the wrapper).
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
    // go-to-k/cdkd#8800: this send also goes on top of the read model, so it drops
    // the undeclared settings the main update removed, as that update's did.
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
      // The update itself succeeded: a refused extra send never fails it. A
      // REFUSED key is reported but not left unsettled: the next deploy would
      // put it in its whole patch and fail there instead (#8175 review).
      input.warn(clearedSiblingRefusedMessage(input.logicalId, input.resourceType, keys, name));
      input.budget.refused = union(input.budget.refused, keys);
      return { ...none, live: fresh };
    }
    // Throttled, conflicting or abandoned: the operation may still be running
    // or land later, so the keys stay unsettled and the next deploy retries.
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

/**
 * Fold {@link settleClearedSiblings}' outcome into the update's result:
 *  - a key the extra send RESTORED joins the written-keys list `sent`
 *    (go-to-k/cdkd#8171's own-write capture); a key still lost does not, or
 *    the capture, finding it absent after cdkd wrote it, would record the
 *    read model as omitting it;
 *  - the read model after the extra send REPLACES `attributes` (it is the
 *    newest whole model);
 *  - a key still lost joins `leftUnsettled`, so the next deploy sends it
 *    again (go-to-k/cdkd#8098's `resender`). The record keeps the template's
 *    value, which is what the next deploy must send.
 */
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

/**
 * The extra-send budget of ONE `update()` call: at most one cleared-sibling
 * re-send per call, whatever re-runs the update inside it (a #8098
 * confirmation). Separate from go-to-k/cdkd#8181's refusal re-send budget
 * (`absentKeyBudgetOf`), keyed on the same owner, the call's id log.
 * `restored` names the keys that send restored, so a re-run that finds one
 * lost again warns.
 */
export interface ClearedSiblingBudget {
  used: boolean;
  restored: string[];
  /** Keys a run of this call left lost (still lost, or the send interrupted). */
  pending: string[];
  /** Keys AWS refused the extra send for: never left unsettled. */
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

import type { JsonPatchOp } from '../json-patch-generator.js';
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
  send: (patch: JsonPatchOp[]) => Promise<Readonly<Record<string, unknown>> | undefined>
): Promise<{ stillLost: string[]; live: Readonly<Record<string, unknown>> | undefined }> {
  if (keys.length === 0) return { stillLost: [], live: undefined };
  const live = await send(clearedSiblingPatch(keys, desired));
  if (live === undefined) return { stillLost: [...keys], live };
  return { stillLost: keys.filter((key) => isEmpty(live[key])), live };
}

/**
 * The whole check for one successful update: prove, send once, report. Never
 * runs for a `cdkd drift --revert` (its desired bag is a read-back) nor a
 * rollback replay (a recorded template): only the deploy's in-place update
 * hands `observedBefore`, and these flags are checked again here. Returns the
 * keys still lost (for `leftUnsettled`), the keys the extra send wrote (for
 * the written-keys list), and the read model after it, if any.
 */
export async function settleClearedSiblings(
  input: ClearedSiblingInput & {
    logicalId: string;
    resourceType: string;
    desiredFromAwsReadback?: boolean | undefined;
    replayingState?: boolean | undefined;
    send: (patch: JsonPatchOp[]) => Promise<Readonly<Record<string, unknown>> | undefined>;
    warn: (message: string) => void;
    info: (message: string) => void;
    /** The `update()` call's budget ({@link clearedSiblingBudgetOf}). */
    budget: ClearedSiblingBudget;
  }
): Promise<{
  resent: string[];
  stillLost: string[];
  live: Readonly<Record<string, unknown>> | undefined;
}> {
  const none = { resent: [], stillLost: [], live: undefined };
  if (input.desiredFromAwsReadback === true || input.replayingState === true) return none;
  const keys = provenClearedSiblings(input);
  if (keys.length === 0) return none;
  // The one extra send of this update() call is spent (a #8098 re-run of the
  // update): report the keys still lost without sending again.
  if (input.budget.used) {
    input.warn(clearedSiblingStillLostMessage(input.logicalId, input.resourceType, keys));
    return { resent: [], stillLost: keys, live: undefined };
  }
  input.budget.used = true;
  const { stillLost, live } = await resendClearedSiblings(keys, input.desired, input.send);
  const restored = keys.filter((key) => !stillLost.includes(key));
  if (restored.length > 0)
    input.info(clearedSiblingResentMessage(input.logicalId, input.resourceType, restored));
  if (stillLost.length > 0)
    input.warn(clearedSiblingStillLostMessage(input.logicalId, input.resourceType, stillLost));
  return { resent: keys, stillLost, live };
}

/**
 * Fold {@link settleClearedSiblings}' outcome into the update's result:
 *  - a key the extra send RESTORED joins the written-keys list `sent`
 *    (go-to-k/cdkd#8171's own-write capture); a key still lost does not, or
 *    the capture, finding it absent after cdkd wrote it, would record the
 *    read model as omitting it;
 *  - the read model after the extra send refreshes `attributes`;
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
  if (outcome.live !== undefined) result.attributes = { ...result.attributes, ...outcome.live };
  if (outcome.stillLost.length > 0) {
    result.leftUnsettled = [
      ...new Set([...(result.leftUnsettled ?? []), ...outcome.stillLost]),
    ].sort();
  }
}

/**
 * The extra-send budget of ONE `update()` call: at most one cleared-sibling
 * re-send per call, whatever re-runs the update inside it (a #8098
 * confirmation). Separate from go-to-k/cdkd#8181's refusal re-send budget
 * (`absentKeyBudgetOf`), keyed on the same owner, the call's id log.
 */
export interface ClearedSiblingBudget {
  used: boolean;
}

const budgets = new WeakMap<object, ClearedSiblingBudget>();

export function clearedSiblingBudgetOf(owner: object): ClearedSiblingBudget {
  let budget = budgets.get(owner);
  if (budget === undefined) {
    budget = { used: false };
    budgets.set(owner, budget);
  }
  return budget;
}

export function clearedSiblingResentMessage(
  logicalId: string,
  resourceType: string,
  keys: readonly string[]
): string {
  return `${CC_CLEARED_SIBLING_TAG} ${logicalId} (${resourceType}): the update cleared ${keys.join(', ')} in AWS, though the template did not change ${keys.length === 1 ? 'it' : 'them'}; sent the template's value again (go-to-k/cdkd#8175).`;
}

export function clearedSiblingStillLostMessage(
  logicalId: string,
  resourceType: string,
  keys: readonly string[]
): string {
  return `${CC_CLEARED_SIBLING_TAG} ${logicalId} (${resourceType}): the update cleared ${keys.join(', ')} in AWS, though the template did not change ${keys.length === 1 ? 'it' : 'them'}, and sending the template's value again did not restore ${keys.length === 1 ? 'it' : 'them'}; the record marks ${keys.length === 1 ? 'it' : 'them'} unsettled, so the next deploy sends ${keys.length === 1 ? 'it' : 'them'} again (go-to-k/cdkd#8175).`;
}

function isEmpty(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'object') return Object.keys(value).length === 0;
  return false;
}

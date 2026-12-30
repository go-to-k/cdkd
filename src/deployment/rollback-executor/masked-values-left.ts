/** What a revert cannot put back: state holds the earlier value of a masked property only as `***`. */
import {
  unsettledPropertiesOf,
  withUnsettledProperties,
} from '../../state/unsettled-properties.js';
import type { ResourceState } from '../../types/state.js';
import { safeMsg } from '../../utils/display-safe.js';
import { cdkdRemedy, plainOrDescribed, proseQuoted } from '../../utils/pasteable-command.js';
import { valueAtCoordinate } from '../secret-redaction.js';
import { noEchoValueMacsOf } from '../noecho-value-macs.js';
import { maskAtCoordinates, readbackPathFor } from '../secret-redaction/noecho-leaves.js';
import { holdsMaskLeaf } from '../secret-redaction/recorded-secrecy.js';
import { NESTED_STACK_ROW_TYPE } from '../../provisioning/stack-tags.js';
import { shownLogicalId } from './messages.js';
import { deepEqual, isReplacementOp, templatePoliciesDiffer } from './plan/classify.js';
import { maskedKeysMoved } from './plan/masked-value-moved.js';
import { revertReferences } from './plan.js';
import type { SubstitutedLeaf } from './replay-noecho.js';
import type { CompletedOperation, FailedOperation, RollbackExecutorContext } from './types.js';

type Records = Readonly<Record<string, ResourceState>>;
type Ctx = Pick<RollbackExecutorContext, 'logger' | 'forwardRecords' | 'ccCreateHistory'>;

interface Reverted<Op> {
  readonly op: Op;
  /** The record before the revert. */
  readonly current: ResourceState;
  /** The leaves the revert read from AWS and sent back. */
  readonly noEcho: { readonly substituted: readonly SubstitutedLeaf[] };
  readonly stateResources: Records;
  readonly stackName: string;
  readonly ctx: Ctx;
}

const told = new WeakSet<object>();

const kept = new WeakSet<object>();

/** How the log ends the line of a revert that landed. */
export function revertedHow(op: object): string {
  return kept.has(op) ? 'successfully, except what the warning above names' : 'successfully';
}

/**
 * The resources of this stack a reader depends on that answer a masked value. A deploy that does
 * not update them has no value to send, so it is refused where a property of the reader is unsettled.
 */
export function maskedSourcesOf(ids: Iterable<string>, records: Records): string[] {
  return [...ids]
    .filter((id) => Object.hasOwn(records, id) && holdsMaskLeaf(records[id]!.attributes))
    .sort();
}

/**
 * The unsettled names a `drift --revert` must keep: it sends back the masked value AWS holds, which
 * settles nothing.
 */
export function maskedMarksNextDeploySends(record: ResourceState, records: Records): string[] {
  const names = [...unsettledPropertiesOf(record)].filter((key) =>
    holdsMaskLeaf(record.properties?.[key])
  );
  const sources = names.length === 0 ? [] : maskedSourcesOf(record.dependencies ?? [], records);
  return sources.length === 0 ? names : [];
}

/** The value comes from the stack's own parameter: a MAC tells the next deploy whether to send it. */
function nextDeployCompares(key: string, previous: ResourceState): boolean {
  return (noEchoValueMacsOf(previous).get(key)?.size ?? 0) > 0;
}

/** Marks what the reverted deploy provably left in AWS, so that the next deploy sends it. */
export function withMaskedValuesLeft(
  record: ResourceState,
  reverted: Reverted<CompletedOperation>
): ResourceState {
  const { op, current, ctx } = reverted;
  const { substituted } = reverted.noEcho;
  const previous = op.previousState!;
  const forward = ctx.forwardRecords?.[op.logicalId] ?? current;
  const moved = new Set(maskedKeysMoved(forward, previous));
  const marked = unsettledPropertiesOf(current);
  const proven = new Set<string>();
  const unproven = new Set<string>();
  for (const key of keysOf(substituted)) {
    // An earlier replay may have marked it, and sending back what AWS holds settles nothing.
    if (marked.has(key) || replacedByPlainValue(key, substituted, forward.properties, previous)) {
      proven.add(key);
    } else if (moved.has(key)) {
      const same = samePublicPart(key, substituted, forward.properties, previous.properties);
      if (same) proven.add(key);
      else if (!nextDeployCompares(key, previous)) unproven.add(key);
    }
  }
  const left = withLeft(record, reverted, proven, unproven);
  // A mark the revert's own send left is not one of these: a re-run sends that one again.
  const before = unsettledPropertiesOf(record);
  const names = [...unsettledPropertiesOf(left)].filter((name) => !before.has(name));
  if (names.length > 0) op.maskedValuesLeft = names;
  return left;
}

/**
 * As {@link withMaskedValuesLeft}, for a failed update. Nothing recorded tells whether it moved a
 * masked value: it sends each one as changed, since state holds only the mask to compare with.
 */
export function withMaskedAttemptLeft(
  record: ResourceState,
  reverted: Omit<Reverted<FailedOperation>, 'current'>
): ResourceState {
  const { op } = reverted;
  const marked = unsettledPropertiesOf(op.previousState);
  const stillMarked = new Set<string>();
  const unproven = new Set<string>();
  for (const key of keysOf(reverted.noEcho.substituted)) {
    if (marked.has(key)) stillMarked.add(key);
    // Without them the update was refused before it sent anything.
    else if (op.attemptedProperties === undefined || op.sentAsChanged?.includes(key) === false)
      continue;
    else if (!nextDeployCompares(key, op.previousState!)) unproven.add(key);
  }
  return withLeft(record, reverted, stillMarked, unproven, 'may keep what a failed deploy sent');
}

function withLeft(
  record: ResourceState,
  {
    op,
    stateResources,
    stackName,
    ctx,
  }: Omit<Reverted<CompletedOperation | FailedOperation>, 'current'>,
  proven: ReadonlySet<string>,
  unproven: ReadonlySet<string>,
  what = 'keeps what the failed deploy sent'
): ResourceState {
  if (proven.size + unproven.size === 0) return record;
  told.add(op);
  const read = revertReferences(
    op as CompletedOperation,
    stateResources as Record<string, ResourceState>
  );
  const sources = [
    ...new Set([
      ...maskedSourcesOf(read, ctx.forwardRecords ?? stateResources),
      ...maskedBeforeTheDeploy(read, ctx),
    ]),
  ].sort();
  const sendable = sources.length === 0 ? proven : new Set<string>();
  const others = [...proven, ...unproven].filter((key) => !sendable.has(key));
  const because = `state holds the earlier value only as '***', so cdkd cannot send it back.`;
  if (sendable.size > 0) {
    kept.add(op);
    ctx.logger.warn(
      safeMsg`  Rollback: ${shownLogicalId(op.logicalId)} ${what} for ${named(sendable)}: ${because} ` +
        safeMsg`The next ${proseQuoted(cdkdRemedy('cdkd deploy', stackName.split('~')[0]!), '`')} sends the value your app then gives, or names the source it needs.`
    );
  }
  if (others.length > 0) {
    ctx.logger.warn(
      safeMsg`  Rollback: ${shownLogicalId(op.logicalId)} may keep what the failed deploy sent for ${named(others)}: ${because} ` +
        (sources.length > 0
          ? safeMsg`A deploy that updates ${sources.map(shownLogicalId).join(', ')} sends the value again.`
          : safeMsg`Check it in AWS. A deploy that changes ${named(others)} sends the value again.`)
    );
  }
  return sendable.size > 0 ? withUnsettledProperties(record, sendable) : record;
}

/** The rollback puts these back to an answer state holds only as a mask. */
function maskedBeforeTheDeploy(ids: ReadonlySet<string>, { ccCreateHistory }: Ctx): string[] {
  const { completedOps = [], segments } = ccCreateHistory ?? {};
  return [...completedOps, ...(segments ?? []).flatMap((segment) => segment.operations)]
    .filter((op) => ids.has(op.logicalId) && holdsMaskLeaf(op.previousState?.attributes))
    .map((op) => op.logicalId);
}

function named(keys: Iterable<string>): string {
  return [...keys]
    .sort()
    .map((key) => plainOrDescribed(key, 'property'))
    .join(', ');
}

function keysOf(substituted: readonly SubstitutedLeaf[]): Set<string> {
  return new Set(substituted.map(({ coordinate }) => String(coordinate[0])));
}

/** `sent` must be in the form state saves: in memory a secret is not masked. */
function replacedByPlainValue(
  key: string,
  substituted: readonly SubstitutedLeaf[],
  sent: Record<string, unknown> | undefined,
  previous: ResourceState
): boolean {
  return substituted.some(({ coordinate }) => {
    if (coordinate[0] !== key) return false;
    // A list entry can move, so its index alone does not name it.
    const path = readbackPathFor(sent, previous.properties, coordinate, previous.resourceType);
    if (path?.length !== coordinate.length) return false;
    const value = valueAtCoordinate(sent, path);
    return value !== undefined && !holdsMaskLeaf(value);
  });
}

/** One fingerprint covers a whole property, so a public member that moved explains it as well. */
function samePublicPart(
  key: string,
  substituted: readonly SubstitutedLeaf[],
  sent: Record<string, unknown> | undefined,
  before: Record<string, unknown> | undefined
): boolean {
  const coordinates = substituted
    .map(({ coordinate }) => coordinate)
    .filter((coordinate) => coordinate[0] === key);
  const publicPart = (bag: Record<string, unknown> | undefined): unknown =>
    maskAtCoordinates({ [key]: bag?.[key] }, coordinates)[key];
  return deepEqual(publicPart(sent), publicPart(before));
}

/** The nested stacks and custom resources these operations updated that answer a masked value. */
function updatedMaskedSources(
  operations: readonly CompletedOperation[],
  records: Records
): ReadonlySet<string> {
  const updated = operations.filter((op) => op.changeType === 'UPDATE');
  return new Set(
    maskedSourcesOf(
      updated.map((op) => op.logicalId),
      records
    )
  );
}

/**
 * The masked properties of each update that no record explains: the bags are equal and nothing
 * under a mask is known to differ, so what the update sent came from outside them.
 */
function unexplainedMaskedUpdates(
  operations: readonly CompletedOperation[],
  records: Records,
  journaled: boolean
): ReadonlyMap<string, readonly string[]> {
  const found = new Map<string, readonly string[]>();
  for (const op of operations) {
    const { logicalId, changeType, previousState, nothingSent, properties } = op;
    const record = Object.hasOwn(records, logicalId) ? records[logicalId] : undefined;
    if (changeType !== 'UPDATE' || nothingSent || !record || !previousState) continue;
    // An earlier run of this rollback reverted it, and named what that left.
    if (op.maskedValuesLeft !== undefined) continue;
    if (journaled && properties && !deepEqual(properties, previousState.properties)) continue;
    // A nested stack's row also updates for its template alone.
    if (record.resourceType === NESTED_STACK_ROW_TYPE) continue;
    if (unsettledPropertiesOf(previousState).size > 0) continue;
    if (maskedKeysMoved(record, previousState).length > 0) continue;
    if (!deepEqual(record.properties, previousState.properties)) continue;
    if (templatePoliciesDiffer(record, previousState)) continue;
    const keys = Object.keys(record.properties ?? {}).filter(
      (key) => holdsMaskLeaf(record.properties![key]) && !nextDeployCompares(key, previousState)
    );
    if (keys.length > 0) found.set(logicalId, keys);
  }
  return found;
}

export interface MaskedUpdates {
  readonly sources: ReadonlySet<string>;
  readonly unexplained: ReadonlyMap<string, readonly string[]>;
}

/**
 * Ask before the replay, with the records in the form state saves them. `journaled`: the
 * operations are in that form too; a deploy's own rollback holds them with their secrets.
 */
export function maskedUpdatesOf(
  operations: readonly CompletedOperation[],
  records: Records,
  journaled: boolean
): MaskedUpdates {
  return {
    sources: updatedMaskedSources(operations, records),
    unexplained: unexplainedMaskedUpdates(operations, records, journaled),
  };
}

/** Names each update that may have left a masked value and that its own revert did not name. */
export function warnOfMaskedValuesLeft(
  operations: readonly CompletedOperation[],
  before: MaskedUpdates,
  stateResources: Record<string, ResourceState>,
  { logger }: Ctx
): void {
  if (before.sources.size + before.unexplained.size === 0) return;
  const warned = new Set<string>();
  for (const op of operations) {
    const record = Object.hasOwn(stateResources, op.logicalId)
      ? stateResources[op.logicalId]
      : undefined;
    if (op.changeType !== 'UPDATE' || isReplacementOp(op) || record === undefined) continue;
    if (told.has(op) || warned.has(op.logicalId) || !holdsMaskLeaf(record.properties)) continue;
    const read = [...revertReferences(op, stateResources)]
      .filter((id) => before.sources.has(id))
      .sort();
    const unexplained = before.unexplained.get(op.logicalId);
    if (read.length === 0 && unexplained === undefined) continue;
    warned.add(op.logicalId);
    const from = read.map(shownLogicalId).join(', ');
    logger.warn(
      (read.length > 0
        ? safeMsg`  Rollback: ${shownLogicalId(op.logicalId)} may keep a NoEcho value of ${from} that the failed deploy sent: `
        : safeMsg`  Rollback: ${shownLogicalId(op.logicalId)} may keep what the failed deploy sent for ${named(unexplained!)}: `) +
        `state holds the earlier value only as '***', so cdkd cannot send it back. ` +
        (read.length > 0
          ? safeMsg`A deploy that updates ${from} sends the value again.`
          : `Check it in AWS. If another stack's value changed, a deploy of both stacks sends that stack's current value.`)
    );
  }
}

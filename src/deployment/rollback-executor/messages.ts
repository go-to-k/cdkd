import { isCustomResourceType } from '../../provisioning/custom-resource-secure-references.js';
import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { isNestedRecordName } from '../../state/nested-stack-name.js';
import {
  cdkdRemedy,
  commandHole,
  pasteableCommand,
  physicalIdShownBesideCommand,
  plainOrDescribed,
  proseQuoted,
  quotedOrDescribed,
  withheldTargetClause,
} from '../../utils/pasteable-command.js';
import {
  SHORT_NAME_MAX_CODE_POINTS,
  hasAddressablePhysicalId,
} from '../../state/malformed-resources-bag.js';
import type { DeploymentEventError } from '../../types/deployment-events.js';
import { extractDeploymentEventError } from '../../types/deployment-events.js';
import type { ResourceState } from '../../types/state.js';
import type { CreateContext, ResourceDeleteResult } from '../../types/resource.js';
import { type MaskerFn } from '../../provisioning/masked-retry-logger.js';
import {
  ATOMIC_FINAL_SNAPSHOT_TYPES,
  buildFinalSnapshotIdentifier,
} from '../../provisioning/final-snapshot.js';
import {
  IDENT_MAX_CODE_POINTS,
  displayAwsMessage,
  displayIdent,
  displaySafe,
  plainIdentOr,
  safeMsg,
} from '../../utils/display-safe.js';
import { logicalIdShown, resourceTypeShown } from '../../provisioning/composite-id.js';
import { describeAwsFailure, VERBOSE_POINTER } from '../../utils/aws-failure-text.js';
import { createSecretMasker, SECRET_MASK, type RecordedSecretValues } from '../secret-redaction.js';
import {
  deleteIndeterminateGuards,
  deleteSkipReason,
  deleteSkippedMessage,
} from '../delete-outcome.js';
import {
  type CompletedOperation,
  type RollbackExecutorContext,
  type RollbackReplayResult,
} from './types.js';
import type { ForeignHolding } from './journaled-orphans.js';
import { RETAINED_SURVIVOR_REASON_PREFIX } from '../kept-in-history.js';

/** Record indeterminate guards before the skip check, so the throw cannot lose them. */
export function throwIfDeleteSkipped(
  result: void | ResourceDeleteResult,
  logicalId: string,
  physicalId: string,
  duringClause: string,
  guardScope: RollbackDeleteGuardScope
): void {
  recordRollbackDeleteGuards(result, logicalId, physicalId, guardScope);
  const reason = deleteSkipReason(result);
  if (reason === undefined) return;
  throw new Error(
    deleteSkippedMessage(
      logicalId,
      displayPhysicalId(guardScope.resourceType, physicalId),
      reason,
      duringClause
    )
  );
}

export interface RollbackDeleteGuardScope {
  ctx: Pick<RollbackExecutorContext, 'recordEvent'>;
  stackName: string;
  resourceType: string;
  provisionedBy: 'sdk' | 'cc-api' | undefined;
  /**
   * `cdkd rollback` stores events unmasked and replay re-resolves secrets to plaintext, so mask
   * here.
   */
  mask: MaskerFn;
}

function recordRollbackDeleteGuards(
  result: void | ResourceDeleteResult,
  logicalId: string,
  physicalId: string,
  scope: RollbackDeleteGuardScope
): void {
  for (const guard of deleteIndeterminateGuards(result)) {
    scope.ctx.recordEvent?.({
      eventType: 'RESOURCE_GUARD_INDETERMINATE',
      stackName: scope.stackName,
      operation: 'DELETE',
      logicalId,
      resourceType: scope.resourceType,
      ...(scope.provisionedBy && { provisionedBy: scope.provisionedBy }),
      ...(physicalId && { physicalId: scope.mask(physicalId) }),
      guard: guard.guard,
      reason: scope.mask(guard.reason),
    });
  }
}

export const SKIP_FINAL_SNAPSHOT_FLAG = '--skip-final-snapshot';

/** A holder whose failed update this rollback has not reverted (or not yet): it may use the copy. */
export const ATTEMPTING = 'whose failed update this rollback has not reverted';

/**
 * Replays state, not template: create refusals only warn. A provider with a create pre-flight
 * refusal must not re-create inside update().
 */
const REPLAYING_STATE_CREATE_CONTEXT: CreateContext = { replayingState: true };

/** Spread, never mutate, the shared constant: maskSecrets is per op. */
export function replayingStateCreateContext(
  secrets: RecordedSecretValues,
  typedPayloadLeaves?: (string | number)[][],
  customResourceStackId?: string,
  restoredObservedProperties?: Readonly<Record<string, unknown>>
): CreateContext {
  return {
    ...REPLAYING_STATE_CREATE_CONTEXT,
    maskSecrets: createSecretMasker(secrets),
    ...(typedPayloadLeaves !== undefined && { typedPayloadLeaves }),
    ...(customResourceStackId !== undefined && { customResourceStackId }),
    ...(restoredObservedProperties !== undefined && { restoredObservedProperties }),
  };
}

/**
 * The events store is durable: mask with the replay's secrets, which can differ from the deploy's
 * bag.
 */
export function maskedRollbackEventError(error: unknown, mask: MaskerFn): DeploymentEventError {
  const extracted = extractDeploymentEventError(error);
  if (isOwnRemedyError(error)) return { ...extracted, ownLines: true };
  const message = mask(extracted.message);
  return message === extracted.message ? extracted : { ...extracted, message };
}

/**
 * `reason` is masked but persisted unsanitized: `cdkd events` sanitizes it. No physicalId: it may
 * not name a live resource and could misdirect cleanup.
 */
export function recordRollbackSkip(
  scope: {
    ctx: Pick<RollbackExecutorContext, 'recordEvent'>;
    stackName: string;
    result: Pick<RollbackReplayResult, 'warnings' | 'skipped'>;
    mask: MaskerFn;
  },
  op: Pick<CompletedOperation, 'logicalId' | 'resourceType' | 'changeType' | 'provisionedBy'>,
  reason: string
): void {
  scope.result.warnings++;
  scope.result.skipped++;
  scope.ctx.recordEvent?.({
    eventType: 'ROLLBACK_RESOURCE_SKIPPED',
    stackName: scope.stackName,
    operation: op.changeType,
    logicalId: op.logicalId,
    resourceType: op.resourceType,
    ...(op.provisionedBy && { provisionedBy: op.provisionedBy }),
    reason: scope.mask(reason),
  });
}

/**
 * A provider given a blank or non-string id can answer NotFound, which a delete reads as already
 * deleted.
 */
export function rollbackCannotAddress(
  record: Pick<ResourceState, 'resourceType' | 'provisionedBy'> | undefined,
  opResourceType: string,
  route: 'sdk' | 'cc-api' | undefined,
  physicalId: unknown
): boolean {
  const byName =
    record?.resourceType === 'AWS::CloudFormation::Stack' &&
    opResourceType === 'AWS::CloudFormation::Stack' &&
    record.provisionedBy !== 'cc-api' &&
    route !== 'cc-api';
  return !byName && !hasAddressablePhysicalId({ physicalId });
}

export function retainedSurvivorId(
  record: { physicalId?: unknown },
  op: { physicalId?: unknown }
): string | undefined {
  if (hasAddressablePhysicalId(record)) return record.physicalId as string;
  if (hasAddressablePhysicalId(op)) return op.physicalId as string;
  return undefined;
}

export const UNADDRESSABLE_SKIP_CAUSE =
  "Its recorded 'physicalId' is not a non-empty string, so cdkd cannot address the resource " +
  'in AWS and sent nothing for it; the rollback left it and its state record exactly as they are.';

export const UNADDRESSABLE_JOURNAL_SKIP_CAUSE =
  "Its rollback-journal entry's 'physicalId' is not a non-empty string and no state record " +
  'holds the resource, so cdkd cannot address it in AWS and sent nothing for it; if it was ' +
  'created in AWS, delete it manually.';

export function skipUnaddressableReplay(
  scope: Parameters<typeof recordRollbackSkip>[0],
  logger: Pick<RollbackExecutorContext['logger'], 'warn'>,
  op: Parameters<typeof recordRollbackSkip>[1],
  what: string,
  source: 'record' | 'journal' = 'record'
): void {
  if (source === 'journal') {
    logger.warn(
      safeMsg`  Rollback: Cannot ${what} ${shownLogicalId(op.logicalId)} (${refusalResourceType(op.resourceType)}) ` +
        `\u2014 its rollback journal entry has no non-empty string 'physicalId' and no state ` +
        `record holds it, so cdkd cannot address it in AWS and sent nothing for it. If it was ` +
        `created in AWS, delete it manually.`
    );
    recordRollbackSkip(scope, op, UNADDRESSABLE_JOURNAL_SKIP_CAUSE);
    return;
  }
  logger.warn(
    safeMsg`  Rollback: Cannot ${what} ${shownLogicalId(op.logicalId)} (${refusalResourceType(op.resourceType)}) ` +
      `\u2014 its state record has no non-empty string 'physicalId', so cdkd cannot address it in ` +
      `AWS and sent nothing for it. The resource and its state record are left exactly as they ` +
      `are. Repair the record's 'physicalId' (inspect it with ` +
      safeMsg`${proseQuoted(cdkdRemedy('cdkd state show'), '`')}), then re-converge it with ` +
      safeMsg`${proseQuoted(cdkdRemedy('cdkd deploy'), '`')}.`
  );
  recordRollbackSkip(scope, op, UNADDRESSABLE_SKIP_CAUSE);
}

export async function keptForAnotherHolder(
  scope: Parameters<typeof recordRollbackSkip>[0] & {
    ctx: Pick<RollbackExecutorContext, 'createdResourceHolder' | 'createdResourceRetryCommand'>;
  },
  logger: Pick<RollbackExecutorContext['logger'], 'warn'>,
  op: Parameters<typeof recordRollbackSkip>[1],
  physicalId: string
): Promise<boolean> {
  const ask = scope.ctx.createdResourceHolder;
  if (ask === undefined || isCustomResourceType(op.resourceType)) return false;
  let holding: ForeignHolding;
  try {
    holding = await ask(op.resourceType, physicalId);
  } catch {
    holding = { kind: 'unreadable', what: "the other stacks' state records (the check failed)" };
  }
  if (holding === undefined) return false;
  const why =
    holding.kind === 'held'
      ? `${holding.by} holds it`
      : `${holding.what}, so it is not known whether another deployment owns it`;
  const retry =
    holding.kind === 'unreadable' && holding.retryable === true
      ? scope.ctx.createdResourceRetryCommand
      : undefined;
  logger.warn(
    safeMsg`  Rollback: Keeping created resource ${shownLogicalId(op.logicalId)} (${refusalResourceType(op.resourceType)}) ` +
      safeMsg`\u2014 ${why}. The failed deploy may have adopted a resource that existed under its name, so the rollback does not delete it; the rollback journal keeps it.` +
      (retry === undefined ? '' : safeMsg` Once S3 can be read, finish the rollback with: ${retry}`)
  );
  recordRollbackSkip(
    scope,
    op,
    'Another state record holds this resource, or it could not be checked, so the rollback did not delete it.'
  );
  return true;
}

export function effectiveProvisionedBy(
  record: Pick<ResourceState, 'provisionedBy'> | undefined,
  fallbackProvisionedBy?: 'sdk' | 'cc-api'
): 'sdk' | 'cc-api' | undefined {
  return record?.provisionedBy ?? fallbackProvisionedBy;
}

/**
 * Display only: not for ids sent to providers, state keys, free-form error text, or persisted
 * event reasons (`cdkd events` sanitizes).
 */
export function safe(value: unknown): string {
  return displayIdent(value);
}

/**
 * Trust by object identity, not error code: deploy-engine throws the same code with raw text that
 * could forge output lines.
 */
const OWN_REMEDY_ERRORS = new WeakSet<Error>();

export function isOwnRemedyError(error: unknown): boolean {
  return error instanceof Error && OWN_REMEDY_ERRORS.has(error);
}

export function ownRemedyError<E extends Error>(error: E): E {
  OWN_REMEDY_ERRORS.add(error);
  return error;
}

export function rollbackFailureText(error: unknown): string {
  if (error instanceof Error && OWN_REMEDY_ERRORS.has(error)) {
    return error.message
      .split('\n')
      .map((line) => displaySafe(line))
      .join('\n');
  }
  return displaySafe(describeAwsFailure(error).detail);
}

const COLLISION_VERBOSE_POINTER = "Re-run with verbose logging for AWS's own message.";

/**
 * Collapse blank-rendering runs by category, so padded AWS text cannot wrap into a forged `To
 * orphan it:` row.
 */
function collisionText(maskedMsg: string): string {
  // Mask before calling: collapsing or cutting first changes a secret's spelling so the mask
  // misses it.
  const msg = maskedMsg.replaceAll(VERBOSE_POINTER, COLLISION_VERBOSE_POINTER);
  return displayAwsMessage(
    displaySafe(msg).replace(/[\s\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]{2,}/gu, ' ')
  );
}

/** JSON-quoted so a `$( )` echoed by AWS cannot run when the line is pasted. */
export function collisionLine(maskedMsg: string): string {
  return JSON.stringify(collisionText(maskedMsg));
}

/** Stricter than safe(): a shell expands plain ids like `~user` or `=x` in a pasted command. */
const PASTEABLE_LOGICAL_ID = /^[A-Za-z0-9]{1,255}$/;

export function refusalLogicalId(logicalId: unknown): string {
  return typeof logicalId === 'string' && PASTEABLE_LOGICAL_ID.test(logicalId)
    ? logicalId
    : 'a resource whose logical id is not a plain CloudFormation logical id';
}

export function shownLogicalId(logicalId: unknown): string {
  return typeof logicalId === 'string'
    ? logicalIdShown(logicalId)
    : 'a logical id that is not a plain identifier';
}

export function shownChangeType(changeType: unknown): string {
  return typeof changeType === 'string'
    ? plainOrDescribed(changeType, 'change type')
    : 'a change type that is not a plain identifier';
}

export function refusalResourceType(resourceType: unknown): string {
  return typeof resourceType === 'string'
    ? resourceTypeShown(resourceType)
    : 'a resource type that is not a plain identifier';
}

export function quotedPlainOr(value: unknown, what: string): string {
  if (typeof value !== 'string' || Array.from(value).length > IDENT_MAX_CODE_POINTS) {
    return `a ${what} that is not a plain identifier`;
  }
  const unindexed = value.replace(/\[\d+\]/g, '');
  return unindexed !== '' && plainIdentOr(unindexed, '') === unindexed
    ? `'${value}'`
    : `a ${what} that is not a plain identifier`;
}

const DESCRIBED_PHYSICAL_ID = 'a physical id that is not a plain identifier';

export function refusalPhysicalId(maskedPhysicalId: unknown): string {
  return (
    physicalIdShownBesideCommand(maskedPhysicalId, { maskToken: SECRET_MASK }) ??
    DESCRIBED_PHYSICAL_ID
  );
}

export function describedPhysicalIdPointer(...shown: readonly string[]): string {
  return shown.includes(DESCRIBED_PHYSICAL_ID)
    ? ` A physical id is left out of the prose above: it is not a plain identifier — ` +
        // No apostrophe: it would pair with one in a JSON-quoted line below and expose `$( )` when
        // pasted.
        `read it from the rollback journal or from the state record of the stack.`
    : '';
}

/**
 * Keep the command alone on the last line, without backticks: pasted backticks run command
 * substitution.
 */
export function orphanRemedy(
  logicalId: unknown,
  ctx: Pick<RollbackExecutorContext, 'nestedChildRevert' | 'nestedChildStack' | 'region'>
): { readonly offered: boolean; readonly clause: string; readonly line: string } {
  if (ctx.nestedChildRevert === true) {
    const idPointer =
      typeof logicalId === 'string' && PASTEABLE_LOGICAL_ID.test(logicalId)
        ? ''
        : ` The id is left out of the prose above: it is not a plain CloudFormation logical ` +
          `id — read it from cdkd events.`;
    return {
      offered: false,
      // No apostrophe: it would pair with one in a JSON-quoted line below and expose `$( )` when
      // pasted.
      clause:
        ` This op is reverted inside the revert of a nested stack for the rollback of its ` +
        `parent, where cdkd rollback --orphan cannot reach it: resolve the cause and re-run the ` +
        `rollback of the top-level stack, or re-deploy the top-level stack.${idPointer}`,
      line: '',
    };
  }
  const pasteable = typeof logicalId === 'string' && PASTEABLE_LOGICAL_ID.test(logicalId);
  const idClause = pasteable
    ? ''
    : ` The id is left out of the prose above and of that command: it is not a plain ` +
      `CloudFormation logical id, so a pasted command could be reshaped by the shell or name a ` +
      `different resource — read it from cdkd events and fill the quoted hole.`;
  const target =
    ctx.nestedChildStack === undefined
      ? undefined
      : pasteableCommand('cdkd rollback', [
          { value: ctx.nestedChildStack, hole: 'stack', opts: { plainIdent: true } },
          {
            flag: '--stack-region',
            value: ctx.region,
            hole: 'region',
            opts: { plainIdent: true, maxCodePoints: SHORT_NAME_MAX_CODE_POINTS },
          },
        ]);
  const stackClause =
    target === undefined
      ? ''
      : // No apostrophe: it would pair with one in a JSON-quoted line below and expose `$( )` when pasted.
        ` This is the rollback of the nested stack itself, and only a rollback of the nested ` +
        `stack itself honours --orphan for this op, so the command names it.` +
        withheldTargetClause(target, 'stack', 'cdkd rollback', 'The name of the nested stack');
  const rollbackVerb = (target ?? pasteableCommand('cdkd rollback')).command;
  return {
    offered: true,
    clause: `${stackClause}${idClause}`,
    line: `\nTo orphan it: ${rollbackVerb} --orphan ${pasteable ? logicalId : commandHole('id')}`,
  };
}

export function rerunRollbackPhrase(
  ctx: Pick<RollbackExecutorContext, 'nestedChildStack'>,
  topLevel: string
): string {
  return ctx.nestedChildStack === undefined
    ? topLevel
    : `the rollback of the nested stack ${quotedOrDescribed(ctx.nestedChildStack, 'nested stack name')} itself`;
}

/**
 * The way out while an unreverted failed update also holds a kept copy. Promises no reversal: the
 * journal may no longer record that update, or its revert may run after the reversal.
 */
export function attemptHeldWayOut(
  ctx: Pick<RollbackExecutorContext, 'nestedChildStack' | 'nestedChildRevert'>,
  stackName: string,
  holders: readonly string[],
  attempting: readonly string[]
): string | undefined {
  if (attempting.length === 0) return undefined;
  const ids = [...new Set(attempting)].sort().map(shownLogicalId).join(', ');
  const retried = holders.filter((id) => !attempting.includes(id));
  const plain = rerunRollbackPhrase(ctx, proseQuoted(cdkdRemedy('cdkd rollback'), '`'));
  const retry =
    retried.length === 0
      ? ''
      : safeMsg`Re-running ${plain} retries ${retried.map(shownLogicalId).join(', ')}. `;
  const rerun =
    ctx.nestedChildStack === undefined
      ? proseQuoted(cdkdRemedy('cdkd rollback', '--revert-failed'), '`')
      : `${rerunRollbackPhrase(ctx, '')} with --revert-failed`;
  const deploy =
    ctx.nestedChildRevert === true ||
    ctx.nestedChildStack !== undefined ||
    isNestedRecordName(stackName)
      ? 're-deploy the top-level stack'
      : safeMsg`run ${proseQuoted(cdkdRemedy('cdkd deploy', stackName), '`')}`;
  return (
    retry +
    safeMsg`The failed update of ${ids}, which this rollback has not reverted, also holds the new resource: re-run ${rerun} while the rollback journal still records that update, or ${deploy} to re-converge it.`
  );
}

/** Other Snapshot shapes deliberately plain-delete: refusing would strand the revert half-done. */
export function rollbackFinalSnapshotId(
  resourceType: string,
  record: Pick<ResourceState, 'physicalId' | 'updateReplacePolicy' | 'provisionedBy'>,
  fallbackProvisionedBy?: 'sdk' | 'cc-api'
): string | undefined {
  if (record.updateReplacePolicy !== 'Snapshot') return undefined;
  if (!ATOMIC_FINAL_SNAPSHOT_TYPES.has(resourceType)) return undefined;
  if (effectiveProvisionedBy(record, fallbackProvisionedBy) === 'cc-api') return undefined;
  return buildFinalSnapshotIdentifier(record.physicalId, resourceType);
}

/**
 * CloudFormation keeps a replacement's new copy on rollback per UpdateReplacePolicy, not
 * DeletionPolicy, and orphans it from the stack. Pass a reversal's copy through
 * `reversedNewCopyRecord` first: an in-place re-create keeps nothing.
 */
export function rollbackRetainsNewResource(
  record: Pick<ResourceState, 'updateReplacePolicy'> | undefined
): boolean {
  return record?.updateReplacePolicy === 'Retain';
}

/**
 * The new copy's record as a reversal reads it: CloudFormation reverts a re-create it applies as
 * an in-place update in place, so no `UpdateReplacePolicy` keeps that copy.
 */
export function reversedNewCopyRecord(
  op: { cfnUpdatesInPlace?: true | undefined },
  current: ResourceState
): ResourceState {
  if (op.cfnUpdatesInPlace !== true || current.updateReplacePolicy === undefined) return current;
  const { updateReplacePolicy: _inPlace, ...record } = current;
  return record;
}

export function retainedSurvivorMessages(
  logicalId: string,
  resourceType: string,
  survivorPhysicalId: string,
  stateClause: string,
  /** Mask the raw values before rendering: displaySafe can change the spelling the masker matches. */
  mask: MaskerFn = (text) => text
): { warn: string; reason: string } {
  const survivorId = mask(survivorPhysicalId);
  const clause = mask(stateClause);
  // Only `warn` is sanitized; `reason` is persisted raw and `cdkd events` sanitizes it.
  return {
    warn:
      `  ⚠ ${safe(logicalId)} (${safe(resourceType)}) has UpdateReplacePolicy: Retain — the ` +
      `replacement's new physical resource (${displaySafe(survivorId)}) is RETAINED by this ` +
      `rollback and is no longer tracked by cdkd: it keeps running and incurring cost, ` +
      // No command on this line: a displayed `$( )` value would run beside a pasted command.
      `and destroying the stack will not remove it. Delete it yourself once you no longer ` +
      `need it. ${displaySafe(clause)}`,
    reason:
      `${RETAINED_SURVIVOR_REASON_PREFIX} ${resourceType} ` +
      `(${survivorId}); it is live, still billing, and no longer tracked by ` +
      `cdkd. ${clause}`,
  };
}

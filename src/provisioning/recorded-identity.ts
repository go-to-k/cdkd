import { markNonRetryable } from '../deployment/retryable-errors.js';
import {
  DELETE_IDENTITY_ATTRIBUTES,
  identityText,
  isSameIdentityValue,
  isUsableIdentityValue,
} from '../deployment/recorded-identity-attributes.js';
import { ProvisioningError } from '../utils/error-handler.js';
import { markNotGone } from './not-gone.js';
import type { DeleteContext } from './region-check.js';
import { markNameTaken } from './name-taken.js';
import { recordNamesAnother, stateOrphanRecordRemedy } from './state-orphan-remedy.js';
import { remedyLogicalId } from './import-helpers.js';
import { commandHole, pasteableCommand } from '../utils/pasteable-command.js';
import { asIsMessage, safeMsg } from '../utils/display-safe.js';
import {
  deadlineSleep,
  enclosingDeadlineExpired,
  isResourceDeadlineStop,
} from '../deployment/resource-deadline.js';

export function recordedIdentityId(
  resourceType: string,
  context: DeleteContext | undefined
): { key: string; value: string } | undefined {
  if (!Object.hasOwn(DELETE_IDENTITY_ATTRIBUTES, resourceType)) return undefined;
  const key = DELETE_IDENTITY_ATTRIBUTES[resourceType]!;
  const value = identityText(context?.recordedAttributes?.[key]);
  return isUsableIdentityValue(value) ? { key, value } : undefined;
}

export class RecordedIdentityError extends ProvisioningError {
  constructor(
    message: string,
    resourceType: string,
    logicalId: string,
    physicalId?: string,
    cause?: Error
  ) {
    super(message, resourceType, logicalId, physicalId, cause);
    // `ProvisioningError` pins its own prototype; without this, `instanceof` on the subclass is
    // false.
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = 'RecordedIdentityError';
  }
}

/**
 * Non-retryable. The message must carry neither id value nor any "already deleted" classifier
 * substring.
 */
export class RecordedIdentityMismatchError extends RecordedIdentityError {
  public readonly attribute: string;
  /** The recorded resource may still exist, renamed or re-created by AWS. */
  public readonly recordedMayLive: boolean;

  constructor(params: {
    label: string;
    resourceType: string;
    logicalId: string;
    physicalId: string;
    attribute: string;
    context: DeleteContext | undefined;
    /** Static text, never a value. */
    replacedBy?: string | undefined;
    /** Static text, never a value. */
    recreatedBy?: string | undefined;
  }) {
    const { label, resourceType, logicalId, physicalId, attribute, context, replacedBy } = params;
    const { recreatedBy } = params;
    super(
      recordNamesAnother(context)
        ? `Cannot delete ${label} ${logicalId}: the ${label} now holding the name cdkd recorded ` +
            `for this old copy is not the one cdkd created (its ${attribute} differs from the ` +
            `recorded one), so cdkd sent no delete. ` +
            (recreatedBy !== undefined
              ? `If AWS re-created it for this stack (${recreatedBy}), delete it yourself and ` +
                `re-run. Otherwise leave that ${label} alone.`
              : `Leave that ${label} alone.` +
                (replacedBy !== undefined
                  ? ` The recorded one may still exist under another name (${replacedBy}).`
                  : ''))
        : replacedBy === undefined && recreatedBy !== undefined
          ? `Cannot delete ${label} ${logicalId}: the ${label} now holding the name cdkd recorded ` +
            `is not the one cdkd created (its ${attribute} differs from the recorded one), so cdkd ` +
            `sent no delete and kept the record. If AWS re-created it for this stack's own ` +
            `resource (${recreatedBy}), adopt it with ${reAdoptRemedy(logicalId)} and re-run, or ` +
            `delete it yourself and re-run. Otherwise leave that ${label} alone and drop the ` +
            `record with ${stateOrphanRecordRemedy(context, logicalId)}.`
          : replacedBy === undefined
            ? `Cannot delete ${label} ${logicalId}: the ${label} holding the name cdkd recorded is not ` +
              `the one cdkd created (its ${attribute} differs from the recorded one), so cdkd sent no ` +
              `delete and kept the record. Leave that ${label} alone; if the one cdkd created is gone, ` +
              `drop the record with ${stateOrphanRecordRemedy(context, logicalId)}.`
            : `Cannot delete ${label} ${logicalId}: the ${label} now holding the name cdkd recorded is ` +
              `not the one cdkd recorded (its ${attribute} differs from the recorded one), so cdkd ` +
              `sent no delete and kept the record; the recorded one may still exist under another ` +
              `name. If you replaced it yourself (${replacedBy}), adopt the new one with ` +
              `${reAdoptRemedy(logicalId)} and re-run. Otherwise leave that ${label} alone, and to ` +
              `stop cdkd managing the recorded one, drop the record with ` +
              `${stateOrphanRecordRemedy(context, logicalId)}.`,
      resourceType,
      logicalId,
      physicalId
    );
    Object.setPrototypeOf(this, RecordedIdentityMismatchError.prototype);
    this.attribute = attribute;
    this.recordedMayLive = replacedBy !== undefined || recreatedBy !== undefined;
    this.name = 'RecordedIdentityMismatchError';
    markNonRetryable(this);
    markNameTaken(this);
  }
}

export function reAdoptRemedy(logicalId: string): string {
  return pasteableCommand('cdkd import', [
    { hole: 'stack' },
    { flag: '--region', hole: 'region' },
    { literal: '--resource' },
    { literal: `${remedyLogicalId(logicalId)}=${commandHole('physicalId')}` },
    { literal: '--force' },
  ]).command;
}

/**
 * IAM reads are eventually consistent after a same-name replacement, so a mismatch is re-read once
 * before refusing.
 */
export const RECORDED_IDENTITY_REREAD_DELAY_MS = 5_000;

export async function assertRecordedIdentity(params: {
  label: string;
  resourceType: string;
  logicalId: string;
  physicalId: string;
  liveId: string | undefined;
  reread: () => Promise<string | undefined>;
  context: DeleteContext | undefined;
  replacedBy?: string | undefined;
  recreatedBy?: string | undefined;
}): Promise<void> {
  const recorded = recordedIdentityId(params.resourceType, params.context);
  if (recorded === undefined) return;
  const { label, resourceType, logicalId, physicalId, context } = params;
  let liveId = params.liveId;
  if (typeof liveId === 'string' && liveId !== '' && !isSameIdentityValue(recorded.value, liveId)) {
    try {
      await deadlineSleep(RECORDED_IDENTITY_REREAD_DELAY_MS);
      liveId = await params.reread();
    } catch (error) {
      if (!isResourceDeadlineStop(error) && !enclosingDeadlineExpired()) throw error;
      // Another id was read already, so no caller may write to this name, protection included.
      throw markNonRetryable(
        markNotGone(
          new RecordedIdentityError(
            `Cannot delete ${label} ${logicalId}: the ${label} holding the name cdkd recorded ` +
              `answered with another ${recorded.key} than the recorded one, and --resource-timeout ` +
              `passed before cdkd could read it again, so cdkd did not delete it and kept the record. Re-run the operation.`,
            resourceType,
            logicalId,
            physicalId,
            error instanceof Error ? error : undefined
          )
        )
      );
    }
  }
  if (typeof liveId !== 'string' || liveId === '') {
    // Marked not gone: a `NotFound` substring from the logical id would read as "already deleted".
    throw markNotGone(
      new RecordedIdentityError(
        `Cannot delete ${label} ${logicalId}: AWS answered without its ${recorded.key}, so cdkd ` +
          `cannot confirm it is the one cdkd created; nothing was sent and the record is kept. Re-run the operation.`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }
  if (isSameIdentityValue(recorded.value, liveId)) return;
  throw new RecordedIdentityMismatchError({
    label,
    resourceType,
    logicalId,
    physicalId,
    attribute: recorded.key,
    context,
    replacedBy: params.replacedBy,
    recreatedBy: params.recreatedBy,
  });
}

export function differingIdentityWarning(
  logicalId: string,
  resourceType: string,
  attribute: string
): string {
  return safeMsg`${logicalId} (${resourceType}): the update answered with another ${attribute} than the recorded one, so it may have reached another resource under the same name; cdkd keeps the recorded ${attribute}. Check the resource before deleting anything by hand. If you re-created it yourself in a stack that is not nested, adopt it with ${asIsMessage(reAdoptRemedy(logicalId))} and deploy again.`;
}

export function identityWarner(
  logger: { warn: (message: string) => void },
  mask: (text: string) => string,
  op: { logicalId: string; resourceType: string }
): (attribute: string) => void {
  return (attribute) =>
    logger.warn(mask(differingIdentityWarning(op.logicalId, op.resourceType, attribute)));
}

import {
  type ProtectionFlagReach,
  protectionRefusalNote,
  rethrownDeleteFailureId,
  isRethrownDeleteFailure,
} from '../../provisioning/protection-refusal.js';
import type { MaskerFn } from '../../provisioning/masked-retry-logger.js';
import { journalOpPhysicalId, type JournalOpIdentitySource } from '../../types/rollback-journal.js';
import {
  isOwnRemedyError,
  rollbackFailureText,
  shownChangeType,
  shownLogicalId,
} from './messages.js';
import type { RollbackExecutorContext } from './types.js';

/** cdkd's own refusals skip the masker: a short id needle would cut into their pasteable commands. */
export function maskedFailureText(
  prefix: string,
  error: unknown,
  mask: MaskerFn,
  physicalId?: string,
  flag?: ProtectionFlagReach
): string {
  const text = rollbackFailureText(error);
  if (isOwnRemedyError(error)) return prefix + text;
  const note = physicalId === undefined ? '' : protectionRefusalNote(error, physicalId, flag);
  return prefix + mask(text) + note;
}

export function rollbackFailedLine(
  label: string,
  op: JournalOpIdentitySource,
  error: unknown,
  mask: MaskerFn,
  ctx?: Pick<RollbackExecutorContext, 'removeProtectionCommand' | 'removeProtection'>
): string {
  const prefix = `  Rollback failed for ${label}${shownLogicalId(op.logicalId)} (${shownChangeType(op.changeType)}): `;
  if (op.changeType !== 'CREATE') {
    const marked = isRethrownDeleteFailure(error);
    return maskedFailureText(
      prefix,
      error,
      mask,
      marked ? (rethrownDeleteFailureId(error) ?? journalOpPhysicalId(op) ?? '') : undefined
    );
  }
  const command = ctx?.removeProtectionCommand;
  return maskedFailureText(
    prefix,
    error,
    mask,
    journalOpPhysicalId(op),
    command === undefined
      ? undefined
      : { command, resourceType: op.resourceType, removeProtection: ctx?.removeProtection }
  );
}

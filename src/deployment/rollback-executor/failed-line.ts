/**
 * A rollback op's printed failure (`Rollback failed for ...`) and the masked
 * failure text it and the reverse replacement's own lines share. A failed
 * delete among them reads its deletion-protection verdict through
 * `protectionRefusalNote`, as every printer of a delete failure does
 * (go-to-k/cdkd#7635, #8636).
 */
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

/**
 * The per-op failure text through the op's masker, except for one of the
 * replay's own refusals, which `maskedRollbackEventError` explains: a short id
 * needle would otherwise cut into their pasteable commands. Given the op's
 * `physicalId` (stripped from AWS text before matching), a protection refusal
 * gets cdkd's own clause after the mask (go-to-k/cdkd#7635), naming `flag`'s
 * command when one reaches the resource again (go-to-k/cdkd#8636).
 */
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

/**
 * An op's `Rollback failed for` line. A CREATE's rollback is a delete, which
 * the journal keeps on failure, so the command that ran this replay
 * (`removeProtectionCommand`) reaches it again with `--remove-protection`. An
 * UPDATE's is a delete only when the reverse replacement marked its delete of
 * the new copy (`markRethrownDeleteFailure`); `--remove-protection` does not
 * reach that delete, so its clause names the console (go-to-k/cdkd#8636).
 * `label` prefixes the id (`failed-op `).
 */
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

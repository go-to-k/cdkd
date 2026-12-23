import { ACCESS_KEY, journalKeyRows, keyRecordsInFile } from '../state/kept-access-keys.js';
import {
  isSegmentSupersededBySuccess,
  supersededJournalSegmentsOf,
} from '../types/state/superseded-journal-segments.js';
import type { StackState } from '../types/state.js';
import { MalformedRollbackJournalError } from '../types/rollback-journal.js';
import { CdkdError } from '../utils/error-handler.js';
import { displayStackName, safeMsg } from '../utils/display-safe.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { cdkdRemedy, pasteableCommand } from '../utils/pasteable-command.js';
import { markNonRetryable } from './retryable-errors.js';

export interface UnsettledKeyHold {
  keyId: string;
  logicalId: string;
}

/** A loaded state, read leniently: a malformed one holds nothing as kept. */
type StateLike = unknown;

/**
 * The rotated access keys a journal keeps for started readers that the stack's state does not
 * record as held: the rollback decided to keep them but never saved it.
 */
export function unsettledKeyHolds(journal: unknown, state: StateLike): UnsettledKeyHold[] {
  const segments = (journal as { segments?: unknown } | null | undefined)?.segments;
  if (!Array.isArray(segments)) return [];
  const stamp = supersededJournalSegmentsOf(state as Pick<StackState, 'supersededJournalSegments'>);
  const open = segments.filter(
    (s: unknown) =>
      !(s !== null && typeof s === 'object' && isSegmentSupersededBySuccess(stamp, s as never))
  );
  const held = new Set(
    (keyRecordsInFile(state, 'state') ?? []).filter((r) => r.kind === 'kept').map((r) => r.keyId)
  );
  const out: UnsettledKeyHold[] = [];
  for (const row of journalKeyRows({ segments: open })) {
    if (!row.held || held.has(row.keyId) || out.some((h) => h.keyId === row.keyId)) continue;
    out.push({ keyId: row.keyId, logicalId: row.logicalId });
  }
  return out;
}

const stringField = (value: unknown, key: string): string | undefined => {
  const field = (value as Record<string, unknown> | null | undefined)?.[key];
  return typeof field === 'string' ? field : undefined;
};

/** The stack whose `cdkd rollback` settles `stackName`'s journal: a nested child's root. */
function rollbackStackOf(stackName: string, parentStack: string | undefined): string {
  return parentStack === undefined ? stackName : parentStack.split('~')[0]!;
}

/**
 * Refuses `command` on a stack whose journal keeps an access key for readers its state never
 * recorded: only `cdkd rollback` records it, and anything else could delete or drop the key.
 */
export function refuseUnsettledKeyHolds(
  stackName: string,
  journal: unknown,
  state: StateLike,
  command: string,
  parentStack?: string
): void {
  const holds = unsettledKeyHolds(journal, state);
  if (holds.length === 0) return;
  const owner = parentStack ?? stringField(state, 'parentStack');
  const rollback = pasteableCommand('cdkd rollback', [
    { value: rollbackStackOf(stackName, owner), hole: 'stack' },
  ]).command;
  const keys = holds.map((h) => safeMsg`${h.keyId} (${h.logicalId})`).join(', ');
  throw markNonRetryable(
    new CdkdError(
      safeMsg`Not running ${command} on ${displayStackName(stackName)}: its last rollback kept the ` +
        `access ${holds.length === 1 ? 'key' : 'keys'} ${keys} for resources that may still read ` +
        `${holds.length === 1 ? 'it' : 'them'}, but could not save that to the stack's state, so ` +
        `this command could delete ${holds.length === 1 ? 'it' : 'them'}. Nothing was changed. ` +
        `Run ${rollback}, which records the kept ${holds.length === 1 ? 'key' : 'keys'}, then re-run.`,
      'UNSETTLED_ACCESS_KEY_HOLD'
    )
  );
}

/**
 * Refuses `command` when the journal could not be read and the state names an access key: the
 * journal may keep one for readers the state does not record.
 */
export function refuseUnreadableKeyJournal(
  stackName: string,
  error: unknown,
  state: unknown,
  command: string
): void {
  // Scoped like the storage primitives: a state whose text never names the type records no key.
  if (state === null || state === undefined || !JSON.stringify(state).includes(ACCESS_KEY)) return;
  // The parser's own remedy discards the journal, which may hold the only record of the key.
  const cause =
    error instanceof MalformedRollbackJournalError
      ? error.reason
      : describeAwsFailure(error).summary;
  throw markNonRetryable(
    new CdkdError(
      safeMsg`Not running ${command} on ${displayStackName(stackName)}: cdkd could not read its ` +
        `rollback journal (${cause}), which may keep an access key ` +
        `the stack's state records for resources that may still read it. Nothing was changed. ` +
        `Re-run once the journal reads. If it stays unreadable, inspect the stack with ` +
        `${cdkdRemedy('cdkd state show')}, then put back the version of its rollback-journal.json ` +
        `just before it became unreadable, from the state bucket's object versions, as "An unreadable rollback ` +
        `journal" at https://cdkd.dev/rollback/#an-unreadable-rollback-journal shows. Never delete ` +
        `the journal: it may hold the only record of the key.`,
      'UNREADABLE_ACCESS_KEY_JOURNAL'
    )
  );
}

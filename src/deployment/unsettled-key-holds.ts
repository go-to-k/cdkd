import { ACCESS_KEY } from '../state/kept-access-keys.js';
import { heldRotationKey } from './credential-rotation-marks.js';
import { heldAndCurrentKeyIds } from './held-current-keys.js';
import {
  isSegmentSupersededBySuccess,
  supersededJournalSegmentsOf,
} from '../types/state/superseded-journal-segments.js';
import type { StackState } from '../types/state.js';
import {
  MalformedRollbackJournalError,
  rollbackJournalParseFailure,
} from '../types/rollback-journal.js';
import { CdkdError } from '../utils/error-handler.js';
import { displayStackName, safeMsg } from '../utils/display-safe.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { cdkdRemedy, pasteableCommand } from '../utils/pasteable-command.js';
import { markNonRetryable } from './retryable-errors.js';

export interface UnsettledKeyHold {
  keyId: string;
  logicalId: string;
}

/** A loaded state, read leniently. */
type StateLike = unknown;

/**
 * The rotated access keys of a rollback that began and never saved its result: the state records
 * each both as current and as held, and an open journal segment can still replay its rotation.
 */
export function unsettledKeyHolds(journal: unknown, state: StateLike): UnsettledKeyHold[] {
  const pending = heldAndCurrentKeyIds(state);
  if (pending.size === 0) return [];
  const segments = (journal as { segments?: unknown } | null | undefined)?.segments;
  if (!Array.isArray(segments)) return [];
  const stamp = supersededJournalSegmentsOf(state as Pick<StackState, 'supersededJournalSegments'>);
  const out: UnsettledKeyHold[] = [];
  for (const segment of segments as Array<{ operations?: unknown } | null>) {
    if (segment === null || typeof segment !== 'object') continue;
    if (isSegmentSupersededBySuccess(stamp, segment as never)) continue;
    for (const op of Array.isArray(segment.operations) ? (segment.operations as unknown[]) : []) {
      const keyId = heldRotationKey(op);
      if (keyId === undefined || !pending.has(keyId) || out.some((h) => h.keyId === keyId)) {
        continue;
      }
      const logicalId = stringField(op, 'logicalId') ?? '(unnamed)';
      out.push({ keyId, logicalId });
    }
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
 * Refuses `command` on a stack whose last rollback never saved its result: AWS may already be at
 * the old configuration, and only `cdkd rollback` can record that.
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
  const rollbackOf = (stack: string): string =>
    pasteableCommand('cdkd rollback', [{ value: stack, hole: 'stack' }]).command;
  const root = rollbackStackOf(stackName, owner);
  const own =
    root === stackName
      ? ''
      : ` If that stack has no rollback journal, run ${rollbackOf(stackName)}.`;
  const keys = holds.map((h) => safeMsg`${h.keyId} (${h.logicalId})`).join(', ');
  throw markNonRetryable(
    new CdkdError(
      safeMsg`Not running ${command} on ${displayStackName(stackName)}: its last rollback keeps the ` +
        `access ${holds.length === 1 ? 'key' : 'keys'} ${keys} for resources that may still read ` +
        `${holds.length === 1 ? 'it' : 'them'}, but its result was never saved to the stack's state. ` +
        `Nothing was changed. Run ${rollbackOf(root)}, which finishes and records the rollback, ` +
        `then re-run.${own}`,
      'UNSETTLED_ACCESS_KEY_HOLD'
    )
  );
}

/** `refuseUnsettledKeyHolds`, reading the journal only when the state calls for it. */
export async function refuseUnsettledKeyHoldsOf(
  backend: { loadRollbackJournal(stackName: string, region: string): Promise<unknown> },
  stackName: string,
  region: string,
  state: StateLike,
  command: string
): Promise<void> {
  if (heldAndCurrentKeyIds(state).size === 0) return;
  let journal: unknown;
  try {
    journal = await backend.loadRollbackJournal(stackName, region);
  } catch (error) {
    refuseUnreadableKeyJournal(stackName, error, state, command);
    throw error;
  }
  refuseUnsettledKeyHolds(stackName, journal, state, command);
}

const UNREADABLE_JOURNAL_GUIDE = 'https://cdkd.dev/rollback/#an-unreadable-rollback-journal';

/** Stands for a state that could not be read: it may name an access key. */
export const STATE_NOT_READ = Symbol('state not read');

/** A journal that may hold an access key's only record: its state or its own text names one. */
function keyJournal(error: unknown, state: unknown): boolean {
  // Scoped like the storage primitives: a file whose text never names the type records no key.
  if (rollbackJournalParseFailure(error)?.namesAccessKey === true) return true;
  if (state === STATE_NOT_READ) return true;
  return state !== null && state !== undefined && JSON.stringify(state).includes(ACCESS_KEY);
}

/**
 * The state a parse failure's text is judged against, read only on that error path and only when
 * the journal's own text names no access key; an unreadable state reads as `STATE_NOT_READ`.
 */
export async function stateForJournalParseFailure(
  error: unknown,
  readState: () => Promise<unknown>
): Promise<unknown> {
  const failure = rollbackJournalParseFailure(error);
  if (failure === undefined || failure.namesAccessKey) return undefined;
  return readState().then(
    (state) => state,
    () => STATE_NOT_READ
  );
}

/**
 * A malformed journal's failure text for a line that goes on: keeps the journal where it may hold
 * an access key's only record, else the parser's own remedy.
 */
export function malformedJournalText(error: unknown, state: unknown, fallback: string): string {
  if (rollbackJournalParseFailure(error) === undefined || !keyJournal(error, state))
    return fallback;
  const reason =
    error instanceof MalformedRollbackJournalError
      ? error.reason
      : describeAwsFailure(error).summary;
  return `${reason} Keep the journal: it may hold the only record of an access key (${UNREADABLE_JOURNAL_GUIDE}).`;
}

/** `refuseUnreadableKeyJournal` for a journal its parser refused; any other error is left alone. */
export function refuseKeyJournalParseFailure(
  stackName: string,
  error: unknown,
  state: unknown,
  command: string
): void {
  if (rollbackJournalParseFailure(error) !== undefined) {
    refuseUnreadableKeyJournal(stackName, error, state, command);
  }
}

/**
 * Refuses `command` when the journal could not be read and may keep an access key for readers
 * the state does not record.
 */
export function refuseUnreadableKeyJournal(
  stackName: string,
  error: unknown,
  state: unknown,
  command: string
): void {
  if (!keyJournal(error, state)) return;
  // The parser's own remedy discards the journal, which may hold the only record of the key.
  const cause =
    error instanceof MalformedRollbackJournalError
      ? error.reason
      : describeAwsFailure(error).summary;
  throw markNonRetryable(
    new CdkdError(
      safeMsg`Not running ${command} on ${displayStackName(stackName)}: cdkd could not read its ` +
        `rollback journal (${cause}), which may keep an access key ` +
        `for resources that may still read it. Nothing was changed. ` +
        `Re-run once the journal reads. If it stays unreadable, inspect the stack with ` +
        `${cdkdRemedy('cdkd state show')}, then put back the version of its rollback-journal.json ` +
        `just before it became unreadable, from the state bucket's object versions, as "An unreadable rollback ` +
        `journal" at ${UNREADABLE_JOURNAL_GUIDE} shows. Never delete ` +
        `the journal: it may hold the only record of the key.`,
      'UNREADABLE_ACCESS_KEY_JOURNAL'
    )
  );
}

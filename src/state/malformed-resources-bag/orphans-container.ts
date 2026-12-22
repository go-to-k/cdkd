import { CdkdError } from '../../utils/error-handler.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import type { LockRecoveryContext } from '../lock-contention-message.js';
import type { StackState } from '../../types/state.js';
import { STATE_RESOURCES_MALFORMED, absentIfEmpty } from './core.js';
import {
  dropRecordLine,
  withheldListingPointer,
  confirmKeyListing,
  destroyAccountClause,
} from './account-args.js';
import {
  mayNameTargetWithDestructiveRemedy,
  stackClause,
  inspectCommand,
  inspectClause,
} from './inspect-command.js';

export const UNREADABLE_ORPHANS_CONTAINER_ROW = '(orphans container)';

/** Absent `orphans` is the ordinary record and counts as readable; `null` does not. */
export function hasReadableOrphans(state: Pick<StackState, 'orphans'>): boolean {
  return state.orphans === undefined || Array.isArray(state.orphans);
}

/**
 * Read-only commands only: saving the emptied list erases the only record of resources left in
 * AWS.
 */
export function repairMalformedOrphansForReadOnly(state: StackState): boolean {
  if (hasReadableOrphans(state)) return false;
  state.orphans = [];
  return true;
}

export function malformedOrphansWarning(
  rawStackName: string,
  rawRegion: string,
  recovery?: LockRecoveryContext
): string {
  const stackName = absentIfEmpty(rawStackName);
  const region = absentIfEmpty(rawRegion);
  return (
    `${stackClause(stackName, region)} has no readable 'orphans' list — the ` +
    `record is malformed or truncated. Readers reach it on a bare '?? []' or '?.length', which ` +
    `admits a string, a number, a plain object and null alike: a string is WALKED, one garbage ` +
    `orphan per character, and the others read as no orphans at all. Continuing with it EMPTY: ` +
    `this view previews no adoption and names no orphan, which is NOT the same as the record ` +
    `holding none — resources from an earlier failed deploy may still be live in AWS. ${inspectClause(stackName, region, recovery)}See the ` +
    `stored value with: ` +
    inspectCommand(stackName, region, recovery)
  );
}

export function malformedOrphansRefusalMessage(
  rawStackName: string,
  rawRegion: string,
  recovery?: LockRecoveryContext
): string {
  const stackName = absentIfEmpty(rawStackName);
  const region = absentIfEmpty(rawRegion);
  return (
    `${stackClause(stackName, region)} has no readable 'orphans' list — the ` +
    `record is malformed or truncated. This command can WRITE state, so it refuses rather than ` +
    `continuing: a string container is WALKED one character at a time and written back as a ` +
    `list of character-shaped orphan records, and every other unreadable shape reads as no ` +
    `orphans at all — so a run would delete or adopt against a record whose evidence of ` +
    `resources left live in AWS by an earlier failed deploy it never read. Repair or remove the ` +
    `record first, and no cdkd command repairs this container: rewriting it to [] by hand ` +
    `discards the very evidence this refusal is protecting. ${inspectClause(stackName, region, recovery)}Inspect the record with: ` +
    inspectCommand(stackName, region, recovery)
  );
}

export function malformedDestroyOrphansRefusalMessage(
  stackName: string,
  region: string,
  recovery?: LockRecoveryContext
): string {
  const exact = mayNameTargetWithDestructiveRemedy(stackName, region);
  const listing = withheldListingPointer(recovery);
  const detail =
    `${stackClause(exact ? stackName : undefined, exact ? region : undefined)} has no readable ` +
    `'orphans' list — the record is malformed or truncated.`;
  const remedy = exact
    ? `To drop the record deliberately and ` +
      `leave every live resource standing, run ${proseQuoted(cdkdRemedy('cdkd state orphan'))} against the stack and the ` +
      `region THE RECORD'S S3 KEY holds. It is spelled as a template on its own line below ` +
      `rather than handed over ready to run, because that command DELETES a record and a key ` +
      `segment is chosen by anyone who can write this bucket: the key says WHICH record this ` +
      `is, which is not the same as vouching for it as a delete target. Confirm the key with ` +
      `${confirmKeyListing(recovery)} — a legacy record shows none, and for one of those the ` +
      `flag must be OMITTED or it selects nothing.`
    : `This record's stack name or region does NOT render exactly, so this message names no ` +
      `target and offers no command against one. List the records with ` +
      `${listing.pointer}.`;
  const prose =
    `${detail} This command DELETES state, so it refuses rather than continuing: an unreadable ` +
    `container counts as no orphans, so the run would proceed through resource deletion to ` +
    `removing state.json while the record's evidence that an earlier failed deploy left ` +
    `resources live in AWS was never read — and that evidence goes with the record. Reading it ` +
    `as EMPTY is that outcome rather than an alternative to it, so there is no repair available ` +
    `here. Repair or remove the record first. ${remedy}` +
    destroyAccountClause(recovery);
  return [
    prose,
    ...(!exact && listing.line !== undefined ? [listing.line] : []),
    `Inspect the record: ${inspectCommand(exact ? stackName : undefined, exact ? region : undefined, recovery)}`,
    ...(exact ? [dropRecordLine(recovery)] : []),
  ].join('\n');
}

export function refuseMalformedOrphansForDestroy(
  state: Pick<StackState, 'orphans'>,
  stackName: string,
  region: string,
  recovery?: LockRecoveryContext
): void {
  if (hasReadableOrphans(state)) return;
  throw markNonRetryable(
    new CdkdError(
      malformedDestroyOrphansRefusalMessage(stackName, region, recovery),
      STATE_RESOURCES_MALFORMED
    )
  );
}

/** Call at load, and on destroy also at the under-lock re-read, which the run acts on. */
export function refuseMalformedOrphans(
  state: Pick<StackState, 'orphans'>,
  stackName: string,
  region: string,
  recovery?: LockRecoveryContext
): void {
  if (hasReadableOrphans(state)) return;
  // markNonRetryable: a persisted record cannot change on retry, and a name in the message can
  // look transient.
  throw markNonRetryable(
    new CdkdError(
      malformedOrphansRefusalMessage(stackName, region, recovery),
      STATE_RESOURCES_MALFORMED
    )
  );
}

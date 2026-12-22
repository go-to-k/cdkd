import { CdkdError } from '../../utils/error-handler.js';
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import { displayIdent } from '../../utils/display-safe.js';
import type { LockRecoveryContext } from '../lock-contention-message.js';
import { isReadableBag } from '../../types/state.js';
import type { StackState } from '../../types/state.js';
import { STATE_RESOURCES_MALFORMED, displayLogicalId, absentIfEmpty } from './core.js';
import { stackClause, inspectCommand, inspectClause } from './inspect-command.js';
import { orphanRefusal } from './orphan-refusal.js';
import { hasReadableOrphans } from './orphans-container.js';
import {
  NAMED_UNREADABLE_ENTRIES,
  isReadableResourceEntry,
  hasReadableAttributes,
} from './entries.js';

export function malformedOrphanRecordsWarning(
  rawStackName: string,
  rawRegion: string,
  logicalIds: readonly string[],
  alsoRejectsTornMaps: boolean,
  recovery?: LockRecoveryContext
): string {
  const stackName = absentIfEmpty(rawStackName);
  const region = absentIfEmpty(rawRegion);
  return (
    `${stackClause(stackName, region)} holds ${logicalIds.length} ` +
    `rollback-orphan record(s) in 'orphans' that cannot be read as resources — ` +
    `${namedOrphanRows(logicalIds)} — because they are not objects, have no string 'logicalId' ` +
    `or share it with another row, or their 'state' is not an object, names no resource type${
      alsoRejectsTornMaps
        ? `, has no non-empty string 'physicalId', or holds a 'properties' or 'attributes' map ` +
          `that is not an object`
        : ` or has no non-empty string 'physicalId'`
    }. Continuing ` +
    `WITHOUT them: ${
      alsoRejectsTornMaps
        ? `they are excluded from the secret scan, so nothing this run does can certify them`
        : `they are not previewed for adoption, and 'cdkd deploy' refuses the record over them ` +
          `rather than dropping them as this command does`
    }. These ids were read from 'orphans'; ` +
    `the 'resources' map carries its own warning when it is damaged too. ${inspectClause(stackName, region, recovery)}See the ` +
    `stored values with: ` +
    inspectCommand(stackName, region, recovery)
  );
}

/**
 * `cdkd diff` only: torn `properties` rows stay for a later repair. Never filter a list with it
 * alone (shared ids).
 */
export function isPreviewableOrphanRecord(record: unknown): boolean {
  if (!isReadableBag(record)) return false;
  if (typeof (record as { logicalId?: unknown }).logicalId !== 'string') return false;
  const entry = (record as { state?: unknown }).state;
  return isReadableResourceEntry(entry) && hasStringPhysicalId(entry);
}

function hasStringPhysicalId(entry: unknown): boolean {
  const physicalId = (entry as { physicalId?: unknown }).physicalId;
  return typeof physicalId === 'string' && physicalId !== '';
}

/**
 * Blank counts as missing: a delete answered `*NotFound` reads as already deleted and drops a live
 * resource's record.
 */
export function hasAddressablePhysicalId(entry: { physicalId?: unknown }): boolean {
  const physicalId = entry.physicalId;
  return typeof physicalId === 'string' && physicalId.trim() !== '';
}

export function unaddressableUpdateRefusalMessage(
  rawStackName: string,
  rawRegion: string,
  logicalId: string,
  resourceType: string,
  recovery?: LockRecoveryContext
): string {
  const stackName = absentIfEmpty(rawStackName);
  const region = absentIfEmpty(rawRegion);
  return (
    `${stackClause(stackName, region)} holds a record for ${displayIdent(logicalId)} ` +
    `(${displayIdent(resourceType)}) with no non-empty string 'physicalId', so cdkd cannot ` +
    `address that resource in AWS and did not try to update it. 'cdkd deploy' fails on it ` +
    `rather than skipping it, since a skipped update would end the deploy without the ` +
    `template's change. Nothing was sent for this resource. Repair the record's ` +
    `'physicalId' and re-run. ${inspectClause(stackName, region, recovery)}Inspect the record with: ` +
    inspectCommand(stackName, region, recovery)
  );
}

/** `null` means no string `logicalId`; '' is a legal id, and `cdkd diff --json` carries these raw. */
export function unpreviewableOrphanRecords(
  state: Pick<StackState, 'orphans'>
): ReadonlyArray<string | null> {
  if (!Array.isArray(state.orphans)) return [];
  const rows = state.orphans as unknown[];
  const shared = sharedOrphanLogicalIds(rows);
  return rows
    .filter((record) => !isPreviewableOrphanRecord(record) || sharesLogicalId(record, shared))
    .map(orphanRowId);
}

export function previewableOrphanRecords(
  state: Pick<StackState, 'orphans'>
): NonNullable<StackState['orphans']> {
  if (!Array.isArray(state.orphans)) return [];
  const rows = state.orphans as unknown[];
  const shared = sharedOrphanLogicalIds(rows);
  return rows.filter(
    (record) => isPreviewableOrphanRecord(record) && !sharesLogicalId(record, shared)
  ) as NonNullable<StackState['orphans']>;
}

/**
 * Rows sharing a `logicalId` are all unusable: merging by id keeps only one, leaving a live
 * resource untracked.
 */
function sharedOrphanLogicalIds(rows: readonly unknown[]): ReadonlySet<string> {
  const seen = new Map<string, number>();
  for (const record of rows) {
    if (!isReadableBag(record)) continue;
    const id = (record as { logicalId?: unknown }).logicalId;
    if (typeof id !== 'string') continue;
    seen.set(id, (seen.get(id) ?? 0) + 1);
  }
  const shared = new Set<string>();
  for (const [id, count] of seen) if (count > 1) shared.add(id);
  return shared;
}

function sharesLogicalId(record: unknown, shared: ReadonlySet<string>): boolean {
  if (shared.size === 0 || !isReadableBag(record)) return false;
  const id = (record as { logicalId?: unknown }).logicalId;
  return typeof id === 'string' && shared.has(id);
}

function orphanRowName(record: unknown): string {
  return orphanRowId(record) ?? '';
}

function orphanRowId(record: unknown): string | null {
  const id = isReadableBag(record) ? (record as { logicalId?: unknown }).logicalId : undefined;
  return typeof id === 'string' ? id : null;
}

export function isReadableOrphanRecord(record: unknown): boolean {
  if (!isPreviewableOrphanRecord(record)) return false;
  const entry = (record as { state?: unknown }).state;
  return (
    isReadableBag((entry as { properties?: unknown }).properties) && hasReadableAttributes(entry)
  );
}

export function unreadableOrphanRecords(state: Pick<StackState, 'orphans'>): readonly string[] {
  if (!Array.isArray(state.orphans)) return [];
  const rows = state.orphans as unknown[];
  const shared = sharedOrphanLogicalIds(rows);
  return rows.filter((record) => isUnusableOrphanRow(record, shared)).map(orphanRowName);
}

function isUnusableOrphanRow(record: unknown, shared: ReadonlySet<string>): boolean {
  return !isReadableOrphanRecord(record) || sharesLogicalId(record, shared);
}

export function refuseMalformedOrphanRecords(
  state: Pick<StackState, 'orphans'>,
  stackName: string | undefined,
  region: string | undefined,
  recovery?: LockRecoveryContext
): void {
  const unreadable = unreadableOrphanRecords(state);
  if (unreadable.length === 0) return;
  throw markNonRetryable(
    new CdkdError(
      malformedOrphanRecordsRefusalMessage(stackName, region, unreadable, recovery),
      STATE_RESOURCES_MALFORMED
    )
  );
}

export function refuseMalformedOrphanRecordsForDestroy(
  state: Pick<StackState, 'orphans'>,
  stackName: string | undefined,
  region: string | undefined,
  recovery?: LockRecoveryContext
): void {
  const unreadable = unreadableOrphanRecords(state);
  if (unreadable.length === 0) return;
  throw markNonRetryable(
    new CdkdError(
      malformedOrphanRecordsForDestroyRefusalMessage(stackName, region, unreadable, recovery),
      STATE_RESOURCES_MALFORMED
    )
  );
}

export function malformedOrphanRecordsRefusalMessage(
  rawStackName: string | undefined,
  rawRegion: string | undefined,
  logicalIds: readonly string[],
  recovery?: LockRecoveryContext
): string {
  const stackName = absentIfEmpty(rawStackName);
  const region = absentIfEmpty(rawRegion);
  return orphanRefusal(
    stackName,
    region,
    recovery,
    `${stackClause(stackName, region)} holds ${logicalIds.length} rollback-orphan record(s) in ` +
      `'orphans' that cannot be read — ${namedOrphanRows(logicalIds)} — because the record has ` +
      `no string 'logicalId' or shares it with another row, or its 'state' is not an object, ` +
      `names no resource type, has no ` +
      `non-empty string 'physicalId', or holds a 'properties' or 'attributes' map that is not an ` +
      `object. This command can WRITE ` +
      `state, and ` +
      `what it would do with such a row is not one thing: 'cdkd rollback' merges by 'logicalId', ` +
      `so rows MISSING one, or SHARING one, key the same entry and only one of them survives ` +
      `into the record it saves, the others' resources left live in AWS with nothing tracking ` +
      `them; a row whose 'state' is absent or null aborts wherever it is first dereferenced, ` +
      `with an error naming neither the field nor the stack; and the quietest shape is neither — ` +
      `a 'state' that is a primitive, or an object naming no resource type, reads as 'undefined' ` +
      `and is carried or reported as if it were a record. It refuses rather than pick one of ` +
      `those outcomes.`,
    `Repair the record by hand rather than deleting it — it is the only record that an earlier ` +
      `failed deploy left its resource live in AWS.`,
    ORPHANS_DROP_CAVEAT
  );
}

export function malformedOrphanRecordsForDestroyRefusalMessage(
  rawStackName: string | undefined,
  rawRegion: string | undefined,
  logicalIds: readonly string[],
  recovery?: LockRecoveryContext
): string {
  const stackName = absentIfEmpty(rawStackName);
  const region = absentIfEmpty(rawRegion);
  return orphanRefusal(
    stackName,
    region,
    recovery,
    `${stackClause(stackName, region)} holds ${logicalIds.length} rollback-orphan record(s) in ` +
      `'orphans' that cannot be read — ${namedOrphanRows(logicalIds)} — because the record has ` +
      `no string 'logicalId' or shares it with another row, or its 'state' is not an object, ` +
      `names no resource type, has no ` +
      `non-empty string 'physicalId', or holds a 'properties' or 'attributes' map that is not an ` +
      `object. This command DELETES ` +
      `state, and the record is the only evidence that those resources are live in AWS — so it ` +
      `refuses over any part of a row it cannot read rather than removing evidence it could not ` +
      `fully report. What the DAMAGE costs the report depends on which part is torn: the listing ` +
      `that tells you which resources stop being tracked prints the row's own 'logicalId', ` +
      `resource type and physical id, from fields nothing else validates, so it can abort before ` +
      `the confirmation naming nothing, or print a row with a field missing and let you approve ` +
      `the delete. A torn 'properties' or 'attributes' map the listing never reads is refused too, ` +
      `because what is discarded is the whole record. So are rows sharing one 'logicalId', though ` +
      `the listing would print each: no cdkd command writes such a record — the rollback save ` +
      `merges by id and every other save carries the list unchanged — so it was damaged or ` +
      `edited by hand, and deleting it would discard it before ` +
      `anyone decides which of those resources the stack still owns.`,
    `Repair the record by hand rather than deleting it — it is the only record that an earlier ` +
      `failed deploy left its resource live in AWS.`,
    ORPHANS_DROP_CAVEAT
  );
}

export function repairMalformedOrphanRecordsForReadOnly(
  state: Pick<StackState, 'orphans'>
): readonly string[] {
  const unreadable = unreadableOrphanRecords(state);
  if (unreadable.length === 0) return [];
  const rows = state.orphans ?? [];
  const shared = sharedOrphanLogicalIds(rows);
  state.orphans = rows.filter((record) => !isUnusableOrphanRow(record, shared));
  return unreadable;
}

export function refuseMalformedOrphansForOrphan(
  state: Pick<StackState, 'orphans'>,
  stackName: string | undefined,
  region: string | undefined,
  recovery?: LockRecoveryContext
): void {
  if (!hasReadableOrphans(state)) {
    throw new CdkdError(
      malformedOrphansForOrphanRefusalMessage(stackName, region, undefined, recovery),
      STATE_RESOURCES_MALFORMED
    );
  }
  const unreadable = unreadableOrphanRecords(state);
  if (unreadable.length === 0) return;
  throw new CdkdError(
    malformedOrphansForOrphanRefusalMessage(stackName, region, unreadable, recovery),
    STATE_RESOURCES_MALFORMED
  );
}

export function deployRefusesOrphanRowsReason(logicalIds: readonly string[]): string {
  return (
    `${logicalIds.length} rollback-orphan record(s) in 'orphans' — ${namedOrphanRows(logicalIds)} — ` +
    `carry a 'properties' or 'attributes' map that cannot be read. This preview KEEPS them, so ` +
    `any adoption shown for them is one 'cdkd deploy' will not perform: it refuses the record ` +
    `over the same rows, and the deploy this previews will not start.`
  );
}

export function malformedOrphanRowsKeptWarning(
  rawStackName: string,
  rawRegion: string,
  logicalIds: readonly string[],
  recovery?: LockRecoveryContext
): string {
  const stackName = absentIfEmpty(rawStackName);
  const region = absentIfEmpty(rawRegion);
  return (
    `${stackClause(stackName, region)} holds ${logicalIds.length} rollback-orphan record(s) in ` +
    `'orphans' — ${namedOrphanRows(logicalIds)} — whose 'properties' or 'attributes' map is not ` +
    `an object. This preview KEEPS them. 'cdkd deploy' of THIS stack does NOT: it refuses the ` +
    `whole record over these rows and will not start until they are repaired. ${inspectClause(stackName, region, recovery)}See the stored ` +
    `values with: ` +
    inspectCommand(stackName, region, recovery)
  );
}

function namedOrphanRows(logicalIds: readonly string[]): string {
  const named = logicalIds
    .slice(0, NAMED_UNREADABLE_ENTRIES)
    .map((id) => displayLogicalId(id))
    .join(', ');
  const rest = logicalIds.length - NAMED_UNREADABLE_ENTRIES;
  return `${named}${rest > 0 ? ` and ${rest} more` : ''}`;
}

const ORPHANS_DROP_CAVEAT =
  `; it also discards the 'orphans' list, the only record of resources an earlier failed ` +
  `deploy left live in AWS`;

/**
 * The suggested hand repair must not delete the row: it is the only evidence of a resource left
 * live in AWS.
 */
export function malformedOrphansForOrphanRefusalMessage(
  rawStackName: string | undefined,
  rawRegion: string | undefined,
  logicalIds: readonly string[] | undefined,
  recovery?: LockRecoveryContext
): string {
  const stackName = absentIfEmpty(rawStackName);
  const region = absentIfEmpty(rawRegion);
  const verbatim =
    `'cdkd orphan' carries it into the record it saves VERBATIM, without reading it, so it ` +
    `refuses rather than continuing — under '--dry-run' too, so a dry run never prints a plan ` +
    `the real run refuses.`;
  if (logicalIds === undefined) {
    return orphanRefusal(
      stackName,
      region,
      recovery,
      `${stackClause(stackName, region)} has no readable 'orphans' list — the record is ` +
        `malformed or truncated. ${verbatim} The next 'cdkd deploy' refuses the same record, so ` +
        `continuing would only report success over it and leave that refusal one command later.`,
      `'cdkd orphan' cannot address this list at all, and rewriting it to [] by hand discards ` +
        `the only record of resources an earlier failed deploy left live in AWS.`,
      ORPHANS_DROP_CAVEAT
    );
  }
  return orphanRefusal(
    stackName,
    region,
    recovery,
    `${stackClause(stackName, region)} holds ${logicalIds.length} rollback-orphan record(s) in ` +
      `'orphans' that cannot be read — ${namedOrphanRows(logicalIds)} — because the record has no ` +
      `string 'logicalId' or shares it with another row, or its 'state' is not an object, names ` +
      `no resource type, has no ` +
      `non-empty string 'physicalId', or holds a 'properties' or 'attributes' map that is not an ` +
      `object. The record is malformed or truncated. ${verbatim} Those records are not inert: they ` +
      `are what the next 'cdkd deploy' may re-adopt into 'resources' and what 'cdkd diff' ` +
      `previews for adoption, so continuing would report success over damage the next command meets.`,
    `'cdkd orphan' cannot remove such a record itself: it is not in 'resources', so it has no ` +
      `construct path. Repair the record by hand rather than deleting it — it is the only ` +
      `record that an earlier failed deploy left its resource live in AWS.`,
    ORPHANS_DROP_CAVEAT
  );
}

import { CdkdError } from '../../utils/error-handler.js';
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import type { LockRecoveryContext } from '../lock-contention-message.js';
import { isReadableBag } from '../../types/state.js';
import type { StackState } from '../../types/state.js';
import {
  STATE_RESOURCES_MALFORMED,
  hasReadableResources,
  displayLogicalId,
  absentIfEmpty,
} from './core.js';
import { stackClause, inspectCommand, inspectClause } from './inspect-command.js';
import { SURVIVOR_THIRD_WAY_OUT, orphanRefusal } from './orphan-refusal.js';
import { malformedStateDiagnosis } from './resources.js';

export const NAMED_UNREADABLE_ENTRIES = 5;

/** Returns [] for an unreadable bag, so callers must check the bag too. */
export function unreadableResourceEntries(state: StackState): readonly string[] {
  if (!hasReadableResources(state)) return [];
  return Object.entries(state.resources)
    .filter(([, entry]) => !isReadableResourceEntry(entry))
    .map(([logicalId]) => logicalId);
}

/**
 * Checks only `resourceType` by design: a row without `physicalId` fails per resource where it is
 * used.
 */
export function isReadableResourceEntry(entry: unknown): boolean {
  return (
    isReadableBag(entry) && typeof (entry as { resourceType?: unknown }).resourceType === 'string'
  );
}

/**
 * Opt-in, not part of refuseMalformedState: `cdkd rollback` must not be blocked by an unrelated
 * broken row.
 */
export function refuseMalformedResourceEntries(
  state: StackState,
  stackName: string,
  region: string,
  recovery?: LockRecoveryContext
): void {
  const unreadable = unreadableResourceEntries(state);
  if (unreadable.length === 0) return;
  throw new CdkdError(
    malformedResourceEntriesRefusalMessage(stackName, region, unreadable, recovery),
    STATE_RESOURCES_MALFORMED
  );
}

/** Call after repairMalformedResourcesForReadOnly. For read-only commands only: it drops rows. */
export function repairMalformedResourceEntriesForReadOnly(state: StackState): readonly string[] {
  const unreadable = unreadableResourceEntries(state);
  for (const logicalId of unreadable) {
    delete state.resources[logicalId];
  }
  return unreadable;
}

export function malformedResourceEntriesWarning(
  rawStackName: string,
  rawRegion: string,
  logicalIds: readonly string[],
  recovery?: LockRecoveryContext
): string {
  const stackName = absentIfEmpty(rawStackName);
  const region = absentIfEmpty(rawRegion);
  return (
    `${namedEntriesClause(stackName, region, logicalIds)} Continuing WITHOUT them: this ` +
    `command's output describes the remaining resources only, which is not the same as the ` +
    `stack holding none of these. ${inspectClause(stackName, region, recovery)}See the stored values with: ` +
    inspectCommand(stackName, region, recovery)
  );
}

function namedEntriesClause(
  stackName: string | undefined,
  region: string | undefined,
  logicalIds: readonly string[]
): string {
  const named = logicalIds
    .slice(0, NAMED_UNREADABLE_ENTRIES)
    .map((id) => displayLogicalId(id))
    .join(', ');
  const rest = logicalIds.length - NAMED_UNREADABLE_ENTRIES;
  const more = rest > 0 ? ` and ${rest} more` : '';
  return (
    `${stackClause(stackName, region)} holds ${logicalIds.length} resource ` +
    `record(s) that cannot be read as resources — ${named}${more} — because they are not ` +
    `objects, or carry no resource type, so nothing can tell what AWS resource they name. The ` +
    `record is malformed or truncated.`
  );
}

export function malformedResourceEntriesRefusalMessage(
  rawStackName: string,
  rawRegion: string,
  logicalIds: readonly string[],
  recovery?: LockRecoveryContext
): string {
  const stackName = absentIfEmpty(rawStackName);
  const region = absentIfEmpty(rawRegion);
  return (
    `${namedEntriesClause(stackName, region, logicalIds)} This command can WRITE state, so it ` +
    `refuses rather than skipping them: saving over the record would report a clean run for ` +
    `entries nothing could read, and would leave the next command to fail on them with no more ` +
    `to go on. Nothing was locked, read from AWS or written FOR THIS STACK. ${inspectClause(stackName, region, recovery)}Inspect it with: ` +
    inspectCommand(stackName, region, recovery)
  );
}

export function refuseMalformedResourceEntriesForDeploy(
  state: StackState,
  stackName: string | undefined,
  region: string | undefined,
  recovery?: LockRecoveryContext
): void {
  const unreadable = unreadableResourceEntries(state);
  if (unreadable.length === 0) return;
  throw markNonRetryable(
    new CdkdError(
      malformedDeployResourceEntriesRefusalMessage(stackName, region, unreadable, recovery),
      STATE_RESOURCES_MALFORMED
    )
  );
}

export function malformedDeployResourceEntriesRefusalMessage(
  rawStackName: string | undefined,
  rawRegion: string | undefined,
  logicalIds: readonly string[],
  recovery?: LockRecoveryContext
): string {
  const stackName = absentIfEmpty(rawStackName);
  const region = absentIfEmpty(rawRegion);
  return (
    `${namedEntriesClause(stackName, region, logicalIds)} 'cdkd deploy' can WRITE state and AWS ` +
    `resources, so it refuses rather than continuing — under '--dry-run' too, because the plan ` +
    `a dry run would print is the wrong one: a row that is not an object reads as a resource ` +
    `cdkd does not manage, so the template's resource of that id is planned as a CREATE (a ` +
    `second copy of a live resource, or a name collision), and a row with no resource type is ` +
    `planned as a TYPE CHANGE, which replaces the live resource. Nothing was provisioned and no ` +
    `state was written FOR THIS STACK. Repair or remove the record first; 'cdkd diff' previews ` +
    `the rest of the stack without those rows and warns that it did. ${inspectClause(stackName, region, recovery)}Inspect the record with: ` +
    inspectCommand(stackName, region, recovery)
  );
}

/** Call above the first read of any row, and again on the record re-read under the lock. */
export function refuseMalformedResourceEntriesForDestroy(
  state: StackState,
  stackName: string,
  region: string,
  recovery?: LockRecoveryContext
): void {
  const unreadable = unreadableResourceEntries(state);
  if (unreadable.length === 0) return;
  throw markNonRetryable(
    new CdkdError(
      malformedDestroyResourceEntriesRefusalMessage(stackName, region, unreadable, recovery),
      STATE_RESOURCES_MALFORMED
    )
  );
}

/**
 * Do not offer the `state orphan` template here: the other rows are readable, so the next step is
 * repairing the record, not removing it.
 */
export function malformedDestroyResourceEntriesRefusalMessage(
  rawStackName: string,
  rawRegion: string,
  logicalIds: readonly string[],
  recovery?: LockRecoveryContext
): string {
  const stackName = absentIfEmpty(rawStackName);
  const region = absentIfEmpty(rawRegion);
  return (
    `${namedEntriesClause(stackName, region, logicalIds)} 'cdkd destroy' DELETES what this map ` +
    `names, so it refuses rather than continuing: a null row stops the run on a bare TypeError ` +
    `in the listing above the prompt; a false, 0 or empty-string row is SKIPPED as 'not found ` +
    `in state' and the record removed with its resource still live in AWS; and any other row ` +
    `it cannot read, unless its own deletion policy retains it, is routed to a provider on ` +
    `whatever its type field holds — nothing, or a non-string — with a physical id nothing ` +
    `checked, so its delete either fails on a type-lookup error that names the row but not ` +
    `what is wrong with its record, after every readable row not retained was deleted, or is ` +
    `counted done, the record removed and success reported with its resource still live. ` +
    `Nothing was deleted or written FOR THIS STACK. Repair the row first; ` +
    `'cdkd state orphan' drops the whole record with every resource left standing, which is ` +
    `more than this row asks for. ${inspectClause(stackName, region, recovery)}Inspect the record with: ` +
    inspectCommand(stackName, region, recovery)
  );
}

/**
 * Re-imported rows are exempt (that is their repair), but only a successful import replaces one,
 * so re-check before save.
 */
export function refuseMalformedResourceEntriesForImport(
  state: StackState,
  reimportedLogicalIds: readonly string[],
  stackName: string,
  region: string,
  recovery?: LockRecoveryContext
): void {
  const reimported = new Set(reimportedLogicalIds);
  const unreadable = unreadableResourceEntries(state).filter((id) => !reimported.has(id));
  if (unreadable.length === 0) return;
  throw new CdkdError(
    malformedResourceEntriesRefusalMessage(stackName, region, unreadable, recovery),
    STATE_RESOURCES_MALFORMED
  );
}

export function refuseMalformedResourceEntriesForImportSave(
  state: StackState,
  stackName: string,
  region: string,
  recovery?: LockRecoveryContext
): void {
  const unreadable = unreadableResourceEntries(state);
  if (unreadable.length === 0) return;
  throw new CdkdError(
    malformedImportUnrepairedEntriesRefusalMessage(stackName, region, unreadable, recovery),
    STATE_RESOURCES_MALFORMED
  );
}

export function malformedImportUnrepairedEntriesRefusalMessage(
  rawStackName: string,
  rawRegion: string,
  logicalIds: readonly string[],
  recovery?: LockRecoveryContext
): string {
  const stackName = absentIfEmpty(rawStackName);
  const region = absentIfEmpty(rawRegion);
  return (
    `${namedEntriesClause(stackName, region, logicalIds)} 'cdkd import' was asked to re-import ` +
    `these rows and their import did not succeed (each is reported above), so the record it ` +
    `would save still holds them unreadable; it refuses rather than saving a row it could not ` +
    `replace. Nothing was written FOR THIS STACK, and the resources this run did import stay ` +
    `as they are in AWS. Fix what the import reported, or repair the rows by hand, and re-run. ` +
    `${inspectClause(stackName, region, recovery)}Inspect the record with: ` +
    inspectCommand(stackName, region, recovery)
  );
}

export function malformedScrubResourceEntriesRefusalMessage(
  rawStackName: string,
  rawRegion: string,
  logicalIds: readonly string[],
  recovery?: LockRecoveryContext
): string {
  const stackName = absentIfEmpty(rawStackName);
  const region = absentIfEmpty(rawRegion);
  return (
    `${namedEntriesClause(stackName, region, logicalIds)} 'cdkd scrub' REBUILDS and SAVES the ` +
    `resource map whenever anything in the stack changed, so it refuses rather than continuing: ` +
    `a null row either stops the rewrite on a bare TypeError under the lock (the template still ` +
    `positions it and this stack recorded a secret) or is copied into the rebuilt map as it ` +
    `stands — reported clean when no secret was recorded at all, saved back the moment another ` +
    `record changed; a string or number the template positions is spread into an object and ` +
    `saved as one; and a row with no resource type is rewritten and saved still without one. ` +
    `Nothing was written FOR THIS STACK. Repair or ` +
    `remove the row first; '--dry-run' audits the rest of the record without it and warns ` +
    `that it did. ${inspectClause(stackName, region, recovery)}Inspect the record with: ` +
    inspectCommand(stackName, region, recovery)
  );
}

export function malformedLocalResourcesWarning(
  rawStackName: string,
  rawRegion: string,
  recovery?: LockRecoveryContext
): string {
  const stackName = absentIfEmpty(rawStackName);
  const region = absentIfEmpty(rawRegion);
  return (
    `${malformedStateDiagnosis(stackName, region)} Continuing with it EMPTY: every 'Ref' and ` +
    `'Fn::GetAtt' in this run's environment that names a resource of this record resolves to ` +
    `nothing and is dropped, and a bare '--assume-role' falls back to the developer's ` +
    `credentials — which is not the same as the record holding no resources. Nothing is ` +
    `written; 'cdkd deploy' and 'cdkd destroy' refuse this record instead. ${inspectClause(stackName, region, recovery)}See the stored ` +
    `value with: ` +
    inspectCommand(stackName, region, recovery)
  );
}

export function malformedLocalResourceEntriesWarning(
  rawStackName: string,
  rawRegion: string,
  logicalIds: readonly string[],
  recovery?: LockRecoveryContext
): string {
  const stackName = absentIfEmpty(rawStackName);
  const region = absentIfEmpty(rawRegion);
  return (
    `${namedEntriesClause(stackName, region, logicalIds)} Continuing WITHOUT them: a 'Ref' or ` +
    `'Fn::GetAtt' in this run's environment that names one of these ids resolves to nothing and ` +
    `is dropped, and a bare '--assume-role' read through one falls back to the developer's ` +
    `credentials — which is not the same as the record holding no such resource. Nothing is ` +
    `written; 'cdkd deploy' and 'cdkd destroy' refuse this record instead. ${inspectClause(stackName, region, recovery)}See the stored ` +
    `values with: ` +
    inspectCommand(stackName, region, recovery)
  );
}

/** Scoped to survivors: orphaning a damaged entry is the way out of it. */
export function refuseMalformedResourceEntriesForOrphan(
  state: StackState,
  removedLogicalIds: readonly string[],
  stackName: string | undefined,
  region: string | undefined,
  recovery?: LockRecoveryContext
): void {
  const removed = new Set(removedLogicalIds);
  const unreadable = unreadableResourceEntries(state).filter((id) => !removed.has(id));
  if (unreadable.length === 0) return;
  throw new CdkdError(
    malformedOrphanResourceEntriesRefusalMessage(stackName, region, unreadable, recovery),
    STATE_RESOURCES_MALFORMED
  );
}

export function malformedOrphanResourceEntriesRefusalMessage(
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
    `${namedEntriesClause(stackName, region, logicalIds)} 'cdkd orphan' REWRITES and SAVES ` +
      `every record it keeps, so it refuses rather than continuing — under '--dry-run' too, so ` +
      `a dry run never prints a plan the real run refuses. The rewrite rebuilds each kept record ` +
      `by copying its fields, and a value that is not an object does not survive the copy: a ` +
      `string or a list is saved as one key per character or element — a list's references to ` +
      `an orphaned resource left UNREWRITTEN — a number or a boolean as a record with no physical ` +
      `id, and null stops the run on a bare TypeError. An object with no resource type is saved ` +
      `as it stands. Continuing would save a record no cdkd command wrote and report success.`,
    SURVIVOR_THIRD_WAY_OUT
  );
}

export function hasReadableAttributes(entry: unknown): boolean {
  const attributes = (entry as { attributes?: unknown }).attributes;
  return attributes === undefined || isReadableBag(attributes);
}

export function unreadableResourceAttributeBags(state: StackState): readonly string[] {
  if (!hasReadableResources(state)) return [];
  return Object.entries(state.resources)
    .filter(([, entry]) => isReadableBag(entry) && !hasReadableAttributes(entry))
    .map(([logicalId]) => logicalId);
}

export function refuseMalformedResourceAttributesForOrphan(
  state: StackState,
  removedLogicalIds: readonly string[],
  stackName: string | undefined,
  region: string | undefined,
  recovery?: LockRecoveryContext
): void {
  const removed = new Set(removedLogicalIds);
  const unreadable = unreadableResourceAttributeBags(state).filter((id) => !removed.has(id));
  if (unreadable.length === 0) return;
  throw new CdkdError(
    malformedOrphanResourceAttributesRefusalMessage(stackName, region, unreadable, recovery),
    STATE_RESOURCES_MALFORMED
  );
}

export function malformedOrphanResourceAttributesRefusalMessage(
  rawStackName: string | undefined,
  rawRegion: string | undefined,
  logicalIds: readonly string[],
  recovery?: LockRecoveryContext
): string {
  const stackName = absentIfEmpty(rawStackName);
  const region = absentIfEmpty(rawRegion);
  const named = logicalIds
    .slice(0, NAMED_UNREADABLE_ENTRIES)
    .map((id) => displayLogicalId(id))
    .join(', ');
  const rest = logicalIds.length - NAMED_UNREADABLE_ENTRIES;
  const more = rest > 0 ? ` and ${rest} more` : '';
  return orphanRefusal(
    stackName,
    region,
    recovery,
    `${stackClause(stackName, region)} holds ${logicalIds.length} resource record(s) whose ` +
      `'attributes' map cannot be read — ${named}${more} — because it is null or not an object. ` +
      `The record is malformed or truncated. 'cdkd orphan' REWRITES and SAVES every record it ` +
      `keeps, so it refuses rather than continuing — under '--dry-run' too, so a dry run never ` +
      `prints a plan the real run refuses. The map is carried into the save VERBATIM, and a list ` +
      `is walked, so its rewrites are recorded into a container that is still not a map. It is ` +
      `the cache a later 'cdkd deploy' reads another resource's 'Fn::GetAtt' of this one from, so ` +
      `continuing would report success over the one map that read depends on.`,
    SURVIVOR_THIRD_WAY_OUT
  );
}

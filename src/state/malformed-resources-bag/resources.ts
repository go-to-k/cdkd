import { CdkdError } from '../../utils/error-handler.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import type { LockRecoveryContext } from '../lock-contention-message.js';
import type { StackState } from '../../types/state.js';
import {
  STATE_RESOURCES_MALFORMED,
  hasReadableResources,
  SHORT_NAME_MAX_CODE_POINTS,
  safeIdentifier,
  absentIfEmpty,
} from './core.js';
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
import { inspectTail } from './orphan-refusal.js';

const MALFORMED_RESOURCES_DIAGNOSIS =
  `has no readable 'resources' map — the record is malformed or truncated. Both 'cdkd deploy' ` +
  `and 'cdkd destroy' REFUSE such a record rather than acting on it: they read the same map, ` +
  `an unreadable one is indistinguishable from an empty stack, and acting on that reading ` +
  `would make a deploy re-CREATE every resource and a destroy delete none of them.`;

/**
 * No command here: callers append prose, which a line-select paste would pass as arguments.
 * Callers end on the command.
 */
export function malformedStateDiagnosis(
  stackName: string | undefined,
  region: string | undefined
): string {
  return `${stackClause(stackName, region)} ${MALFORMED_RESOURCES_DIAGNOSIS}`;
}

/**
 * Only for commands that never write state: saving the emptied bag launders a torn record. Call at
 * load, before any `resources` read; warn.
 */
export function repairMalformedResourcesForReadOnly(state: StackState): boolean {
  if (hasReadableResources(state)) return false;
  state.resources = {};
  return true;
}

/**
 * `cdkd scrub` throws its own error with exit 2 (1 means leak found); no shared code, since `cdkd
 * rollback` uses 2 for partial.
 */
export function malformedStateRefusalMessage(
  rawStackName: string,
  rawRegion: string | undefined,
  recovery?: LockRecoveryContext
): string {
  const stackName = absentIfEmpty(rawStackName);
  const region = absentIfEmpty(rawRegion);
  return inspectTail(
    `${malformedStateDiagnosis(stackName, region)} This command can WRITE state, so it refuses ` +
      `rather than continuing: saving over a record whose resource map could not be read would ` +
      `replace the evidence with a well-formed empty one and lose it permanently. Repair or ` +
      `remove the record first.`,
    stackName,
    region,
    recovery
  );
}

/**
 * Keep the `state orphan` remedy a template: the region comes from an S3 key segment a bucket
 * writer can plant, so it must not fill a destructive command.
 */
export function malformedDestroyResourcesRefusalMessage(
  stackName: string,
  region: string,
  recovery?: LockRecoveryContext
): string {
  // Compare with the raw values: trimming or truncation can render a planted name or region as a
  // healthy sibling's, so name no target then.
  const exact = mayNameTargetWithDestructiveRemedy(stackName, region);
  const detail = malformedStateDiagnosis(exact ? stackName : undefined, exact ? region : undefined);
  const listing = withheldListingPointer(recovery);
  const remedy = exact
    ? `To drop the record deliberately and leave the live resources standing, run ` +
      `${proseQuoted(cdkdRemedy('cdkd state orphan'))} against the stack and the region THE RECORD'S S3 KEY holds. It is ` +
      `spelled as a template on its own line below rather than handed over ready to run, ` +
      `because that command DELETES a record and a key segment is chosen by anyone who can ` +
      `write this bucket: the key says WHICH record this is, which is not the same as ` +
      `vouching for it as a delete target. Confirm the key with ` +
      `${confirmKeyListing(recovery)} — a legacy record shows none, and for one of those the ` +
      `flag must be OMITTED or it selects nothing.`
    : `This record's stack name or region does NOT render exactly — what is printed above is a ` +
      `sanitized form, and another record may render identically — so this message names no ` +
      `target and offers no command against one. List the records with ` +
      `${listing.pointer}.`;
  const prose =
    `${detail} This command DELETES state, so it refuses ` +
    `rather than continuing: the resource map IS the list of what to delete, so an unreadable ` +
    `one counts as ZERO resources and the run takes the empty-stack fast path, which removes ` +
    `state.json and reports success while every resource the record named is still live in AWS ` +
    `and no longer referenced by anything. Reading the bag as EMPTY is that same outcome rather ` +
    `than an alternative to it, so there is no repair available here. Repair or remove the ` +
    `record first. ${remedy}` +
    destroyAccountClause(recovery);
  // One command per line, each ending its line, so a line-select paste cannot pick up following
  // text as arguments.
  return [
    prose,
    ...(!exact && listing.line !== undefined ? [listing.line] : []),
    `Inspect the record: ${inspectCommand(exact ? stackName : undefined, exact ? region : undefined, recovery)}`,
    ...(exact ? [dropRecordLine(recovery)] : []),
  ].join('\n');
}

/**
 * Call before the `resourceCount` read: an unreadable bag counts as 0, and the empty-stack fast
 * path deletes the record.
 */
export function refuseMalformedResourcesForDestroy(
  state: StackState,
  stackName: string,
  region: string,
  recovery?: LockRecoveryContext
): void {
  if (hasReadableResources(state)) return;
  throw markNonRetryable(
    new CdkdError(
      malformedDestroyResourcesRefusalMessage(stackName, region, recovery),
      STATE_RESOURCES_MALFORMED
    )
  );
}

export function malformedDeployResourcesRefusalMessage(
  rawStackName: string,
  rawRegion: string,
  recovery?: LockRecoveryContext
): string {
  const stackName = absentIfEmpty(rawStackName);
  const region = absentIfEmpty(rawRegion);
  return (
    `${malformedStateDiagnosis(stackName, region)} 'cdkd deploy' can WRITE state and AWS ` +
    `resources, so it refuses rather than continuing — under '--dry-run' too, because the plan ` +
    `a dry run would print is the wrong one: an unreadable map reads as ZERO recorded ` +
    `resources, so every resource the template declares is planned as a CREATE and the deploy ` +
    `re-provisions a stack that already exists, colliding on each deterministic name and ` +
    `duplicating the rest, then saves a well-formed record over the only evidence anything was ` +
    `wrong. Reading the bag as EMPTY produces that same plan rather than avoiding it. Nothing ` +
    `was provisioned and no state was written FOR THIS STACK. Repair or remove the record ` +
    `first; 'cdkd diff' previews the stack with this map read as EMPTY and warns that it did. ` +
    `${inspectClause(stackName, region, recovery)}Inspect it with: ${inspectCommand(stackName, region, recovery)}`
  );
}

/** Call at state load, before any `resources` read; `calculateDiff` is too late. */
export function refuseMalformedResourcesForDeploy(
  state: StackState,
  stackName: string,
  region: string,
  recovery?: LockRecoveryContext
): void {
  if (hasReadableResources(state)) return;
  throw markNonRetryable(
    new CdkdError(
      malformedDeployResourcesRefusalMessage(stackName, region, recovery),
      STATE_RESOURCES_MALFORMED
    )
  );
}

export const EXPORT_LEGACY_LEAD =
  `The record was loaded from its legacy key, which carries no region segment — ` +
  `'cdkd state show' reads such a record only when its body names a region, and a ` +
  `'cdkd deploy' will not migrate it while it is torn — so inspect the object directly`;

export const EXPORT_DELETES_STATE =
  `'cdkd export' migrates the resources this record lists into CloudFormation and then ` +
  `DELETES the cdkd state, so it refuses rather than continuing, under '--dry-run' too.`;

export function malformedExportResourcesRefusalMessage(
  rawStackName: string,
  rawRegion: string | undefined,
  recovery?: LockRecoveryContext
): string {
  const stackName = absentIfEmpty(rawStackName);
  const region = absentIfEmpty(rawRegion);
  return inspectTail(
    `${malformedStateDiagnosis(stackName, region)} ${EXPORT_DELETES_STATE} An unreadable map ` +
      `lists no resources, so the export would migrate a truncated record — and, for a nested ` +
      `stack, a truncated tree: every stack below this record would drop out of the ` +
      `migration. Nothing was imported and no state was written. ` +
      `Repair the record by hand before exporting. Removing it does not unblock the export: ` +
      `without the root record there is nothing to migrate, and without the record of a nested ` +
      `child the export refuses the tree as missing that child.`,
    stackName,
    region,
    recovery,
    EXPORT_LEGACY_LEAD
  );
}

export function refuseMalformedResourcesForExport(
  state: StackState,
  stackName: string,
  region: string | undefined,
  recovery?: LockRecoveryContext
): void {
  if (hasReadableResources(state)) return;
  throw new CdkdError(
    malformedExportResourcesRefusalMessage(stackName, region, recovery),
    STATE_RESOURCES_MALFORMED
  );
}

/**
 * The closed union is not sanitization: the warning must still sanitize every container name it
 * prints.
 */
export type RenderedStateContainer = 'outputs' | 'skippedOutputs' | 'attributes' | 'properties';

export function malformedRenderedContainersWarning(
  rawStackName: string,
  rawRegion: string,
  containers: readonly RenderedStateContainer[],
  recovery?: LockRecoveryContext
): string {
  const stackName = absentIfEmpty(rawStackName);
  const region = absentIfEmpty(rawRegion);
  const names = containers
    .map((name) => `'${safeIdentifier(name, SHORT_NAME_MAX_CODE_POINTS)}'`)
    .join(', ');
  return (
    `${stackClause(stackName, region)} has a non-object ${names} — the record ` +
    `is malformed or truncated. 'Object.entries' walks a string or a list as readily as a map, ` +
    `so rendering one INVENTS a row per character or element. Continuing with it EMPTY: this ` +
    `view shows no rows there, which is not the same as the record holding none. A per-resource ` +
    `container is named once however many resources hold one. ${inspectClause(stackName, region, recovery)}See the stored values with: ` +
    inspectCommand(stackName, region, recovery)
  );
}

export function malformedResourcesWarning(
  rawStackName: string,
  rawRegion: string | undefined,
  recovery?: LockRecoveryContext
): string {
  const stackName = absentIfEmpty(rawStackName);
  const region = absentIfEmpty(rawRegion);
  return (
    `${malformedStateDiagnosis(stackName, region)} Continuing with an EMPTY resource set: this ` +
    `command's output describes zero resources, which is not the same as the stack having none. ` +
    `${inspectClause(stackName, region, recovery)}Inspect it with: ${inspectCommand(stackName, region, recovery)}`
  );
}

export function refuseMalformedState(
  state: StackState,
  stackName: string,
  region: string | undefined,
  recovery?: LockRecoveryContext
): void {
  if (hasReadableResources(state)) return;
  throw new CdkdError(
    malformedStateRefusalMessage(stackName, region, recovery),
    STATE_RESOURCES_MALFORMED
  );
}

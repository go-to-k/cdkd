import { CdkdError } from '../../utils/error-handler.js';
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import { IDENT_MAX_CODE_POINTS, displayIdent } from '../../utils/display-safe.js';
import { cdkdRemedy, isInertUnquoted, proseQuoted } from '../../utils/pasteable-command.js';
import type { LockRecoveryContext } from '../lock-contention-message.js';
import { isReadableBag } from '../../types/state.js';
import type { StackState } from '../../types/state.js';
import { STATE_RESOURCES_MALFORMED, hasReadableResources, absentIfEmpty } from './core.js';
import { stackClause, inspectCommand, inspectClause } from './inspect-command.js';
import { inspectTail, SURVIVOR_THIRD_WAY_OUT, orphanRefusal } from './orphan-refusal.js';
import { EXPORT_LEGACY_LEAD, EXPORT_DELETES_STATE } from './resources.js';

const NAMED_UNREADABLE_PROPERTY_BAGS = 5;

/**
 * Absent `properties` is unreadable (every writer assigns an object). Non-object entries are
 * skipped here.
 */
export function unreadableResourcePropertyBags(state: StackState): readonly string[] {
  if (!hasReadableResources(state)) return [];
  return Object.entries(state.resources)
    .filter(
      ([, entry]) =>
        isReadableBag(entry) && !isReadableBag((entry as { properties?: unknown }).properties)
    )
    .map(([logicalId]) => logicalId);
}

/** Never repair to `{}` on a write path: it can still REPLACE the live resource. */
export function refuseMalformedResourceProperties(
  state: StackState,
  stackName: string | undefined,
  region: string | undefined,
  recovery?: LockRecoveryContext
): void {
  const unreadable = unreadableResourcePropertyBags(state);
  if (unreadable.length === 0) return;
  // markNonRetryable: a persisted record cannot change on retry, and a name in the message can
  // look transient.
  throw markNonRetryable(
    new CdkdError(
      malformedResourcePropertiesRefusalMessage(stackName, region, unreadable, recovery),
      STATE_RESOURCES_MALFORMED
    )
  );
}

/**
 * Use `{}`, not dropping the entry (that previews a CREATE). Re-run after splicing more records
 * into `resources`.
 */
export function repairMalformedResourcePropertiesForReadOnly(state: StackState): readonly string[] {
  const unreadable = unreadableResourcePropertyBags(state);
  for (const logicalId of unreadable) {
    (state.resources[logicalId] as { properties: Record<string, unknown> }).properties = {};
  }
  return unreadable;
}

const UNSAFE_ID_DESCRIPTION = '(not shown: it is not a plain identifier)';

/**
 * Logical ids use displayIdent, not shellQuote: trimming could make a damaged id look like a
 * healthy sibling.
 */
function namedPropertyBagsDiagnosis(
  stackName: string | undefined,
  region: string | undefined,
  logicalIds: readonly string[],
  /**
   * describeUnsafe withholds non-plain ids: JSON quotes still expand `$( )` and backticks in a
   * shell.
   */
  describeUnsafe = false
): string {
  if (logicalIds.length === 0) {
    throw new Error(
      'malformed-resources-bag: a properties message needs at least one logical id to name'
    );
  }
  const named = logicalIds
    .slice(0, NAMED_UNREADABLE_PROPERTY_BAGS)
    .map((id) => {
      const shown = displayIdent(id, { maxCodePoints: IDENT_MAX_CODE_POINTS });
      if (!describeUnsafe || (shown === id && !/\s/.test(id) && isInertUnquoted(id))) return shown;
      return UNSAFE_ID_DESCRIPTION;
    })
    .join(', ');
  const rest = logicalIds.length - NAMED_UNREADABLE_PROPERTY_BAGS;
  const more = rest > 0 ? ` and ${rest} more` : '';
  return (
    `${stackClause(stackName, region)} holds ${logicalIds.length} resource ` +
    `record(s) whose 'properties' map cannot be read — ${named}${more} — because it is absent, ` +
    `null, or not an object. The record is malformed or truncated.`
  );
}

function namedPropertyBagsClause(
  stackName: string | undefined,
  region: string | undefined,
  logicalIds: readonly string[]
): string {
  return (
    `${namedPropertyBagsDiagnosis(stackName, region, logicalIds)} Comparing a template against ` +
    `one reports every property the template declares as ADDED (a string bag also invents one ` +
    `change per character), and a create-only property among them is a REPLACEMENT of the live ` +
    `resource.`
  );
}

export function malformedResourcePropertiesRefusalMessage(
  rawStackName: string | undefined,
  rawRegion: string | undefined,
  logicalIds: readonly string[],
  recovery?: LockRecoveryContext
): string {
  const stackName = absentIfEmpty(rawStackName);
  const region = absentIfEmpty(rawRegion);
  return (
    `${namedPropertyBagsClause(stackName, region, logicalIds)} 'cdkd deploy' can WRITE state and ` +
    `AWS resources, so it refuses rather than continuing — under '--dry-run' too, because the ` +
    `plan a dry run would print is the wrong one: a DELETE and re-create of resources the ` +
    `template did not change, and reading the bag as empty produces that same verdict rather ` +
    `than avoiding it. Nothing was provisioned and no state was written FOR THIS STACK. Repair or ` +
    `remove the record first; 'cdkd diff' previews the rest of the stack with those maps read ` +
    `as EMPTY and warns that it did. ${inspectClause(stackName, region, recovery)}Inspect the record with: ` +
    `${inspectCommand(stackName, region, recovery)}`
  );
}

export function malformedOrphanResourcePropertiesRefusalMessage(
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
    `${namedPropertyBagsClause(stackName, region, logicalIds)} 'cdkd orphan' REWRITES and SAVES ` +
      `every record it keeps, so it refuses rather than continuing — under '--dry-run' too, ` +
      `because the rewrite audit table a dry run prints is the wrong one. It is not that the save ` +
      `would fabricate a map: an unreadable bag is carried through VERBATIM. It is that this ` +
      `command exists to leave the record deployable by rewriting every reference to an orphaned ` +
      `resource, and a map it cannot read hides whichever references it holds — a string or a ` +
      `number presents none to find, and a list is walked, so its rewrites are recorded into a ` +
      `container that is still not a map. Continuing would rewrite, save, and report success over ` +
      `a record 'cdkd deploy' then REFUSES.`,
    SURVIVOR_THIRD_WAY_OUT
  );
}

export function refuseMalformedResourcePropertiesForOrphan(
  state: StackState,
  removedLogicalIds: readonly string[],
  stackName: string | undefined,
  region: string | undefined,
  recovery?: LockRecoveryContext
): void {
  const removed = new Set(removedLogicalIds);
  const unreadable = unreadableResourcePropertyBags(state).filter((id) => !removed.has(id));
  if (unreadable.length === 0) return;
  throw new CdkdError(
    malformedOrphanResourcePropertiesRefusalMessage(stackName, region, unreadable, recovery),
    STATE_RESOURCES_MALFORMED
  );
}

export function malformedResourcePropertiesWarning(
  rawStackName: string | undefined,
  rawRegion: string | undefined,
  logicalIds: readonly string[],
  recovery?: LockRecoveryContext
): string {
  const stackName = absentIfEmpty(rawStackName);
  const region = absentIfEmpty(rawRegion);
  return (
    `${namedPropertyBagsClause(stackName, region, logicalIds)} Continuing with those maps ` +
    `EMPTY: what these records are stored as holding is NOT what this preview compares against. ` +
    `Where the template still declares the resource, every property it declares previews as an ` +
    `addition and a create-only one as a replacement; where it no longer declares it, the ` +
    `DELETE row shows an empty previous side instead of the stored one. ` +
    `Do NOT run 'cdkd deploy' against this record — it REFUSES on the same defect rather than ` +
    `acting on this preview. ${inspectClause(stackName, region, recovery)}See the stored values with: ${inspectCommand(stackName, region, recovery)}`
  );
}

const DRIFT_PROPERTIES_ROLE =
  `To 'cdkd drift' this map is the baseline wherever no 'observedProperties' is recorded — a ` +
  `stored string reads as one drifted key per character, and an EMPTY reading compares nothing ` +
  `and reports the resource clean — and it is where cdkd finds the secret positions it must mask.`;

export function malformedDriftResourcePropertiesRefusalMessage(
  rawStackName: string | undefined,
  rawRegion: string | undefined,
  logicalIds: readonly string[],
  recovery?: LockRecoveryContext
): string {
  const stackName = absentIfEmpty(rawStackName);
  const region = absentIfEmpty(rawRegion);
  return (
    `${namedPropertyBagsDiagnosis(stackName, region, logicalIds)} 'cdkd drift --accept' and ` +
    `'--revert' WRITE this record back, so they refuse rather than continuing. ` +
    `${DRIFT_PROPERTIES_ROLE} Continuing would let '--accept' save, and '--revert' push to the ` +
    `live resource, a verdict about properties this record does not hold. Nothing was written ` +
    `and no AWS resource was modified. Repair or remove the record first; plain 'cdkd drift' ` +
    `compares the rest of the stack and reports these resources as not compared. ` +
    `${inspectClause(stackName, region, recovery)}Inspect the record with: ${inspectCommand(stackName, region, recovery)}`
  );
}

export function refuseMalformedResourcePropertiesForDrift(
  state: StackState,
  stackName: string | undefined,
  region: string | undefined,
  recovery?: LockRecoveryContext
): void {
  const unreadable = unreadableResourcePropertyBags(state);
  if (unreadable.length === 0) return;
  throw new CdkdError(
    malformedDriftResourcePropertiesRefusalMessage(stackName, region, unreadable, recovery),
    STATE_RESOURCES_MALFORMED
  );
}

/**
 * The caller must also report these ids as not compared: the repaired `{}` baseline otherwise
 * reads as clean.
 */
export function malformedDriftResourcePropertiesWarning(
  rawStackName: string | undefined,
  rawRegion: string | undefined,
  logicalIds: readonly string[],
  recovery?: LockRecoveryContext
): string {
  const stackName = absentIfEmpty(rawStackName);
  const region = absentIfEmpty(rawRegion);
  return (
    `${namedPropertyBagsDiagnosis(stackName, region, logicalIds)} ${DRIFT_PROPERTIES_ROLE} So ` +
    `'cdkd drift' does NOT compare these resources: each is reported as not compared, and the ` +
    `run does not exit clean. The rest of the stack is compared as usual. ` +
    `'cdkd drift --accept' / '--revert' and 'cdkd deploy' REFUSE this record. ` +
    `${inspectClause(stackName, region, recovery)}See the stored values with: ` +
    `${inspectCommand(stackName, region, recovery)}`
  );
}

export function malformedExportResourcePropertiesRefusalMessage(
  rawStackName: string | undefined,
  rawRegion: string | undefined,
  logicalIds: readonly string[],
  recovery?: LockRecoveryContext
): string {
  const stackName = absentIfEmpty(rawStackName);
  const region = absentIfEmpty(rawRegion);
  return inspectTail(
    `${namedPropertyBagsDiagnosis(stackName, region, logicalIds, true)} ${EXPORT_DELETES_STATE} ` +
      `The export reads this map to build the CloudFormation import identifier, to ` +
      `check it for the redaction mask, and to find what a phase-2 pre-delete removes, so a ` +
      `map it cannot read makes each of those answers wrong — and the record showing the ` +
      `damage is deleted once the export succeeds. Nothing was imported and no state was ` +
      `written. Repair the record by hand, or re-import each named resource with a selective ` +
      `${proseQuoted(cdkdRemedy('cdkd import', '--force'))}, which records the properties resolved from the template; then ` +
      `export again.`,
    stackName,
    region,
    recovery,
    EXPORT_LEGACY_LEAD
  );
}

/** Call at the root load and on every nested node, above buildImportPlan. */
export function refuseMalformedResourcePropertiesForExport(
  state: StackState,
  stackName: string | undefined,
  region: string | undefined,
  recovery?: LockRecoveryContext
): void {
  const unreadable = unreadableResourcePropertyBags(state);
  if (unreadable.length === 0) return;
  throw new CdkdError(
    malformedExportResourcePropertiesRefusalMessage(stackName, region, unreadable, recovery),
    STATE_RESOURCES_MALFORMED
  );
}

/** Retained rows are refused too: the delete order reads Ref/GetAtt edges from their `properties`. */
export function refuseMalformedResourcePropertiesForDestroy(
  state: StackState,
  stackName: string,
  region: string,
  recovery?: LockRecoveryContext
): void {
  const unreadable = unreadableResourcePropertyBags(state);
  if (unreadable.length === 0) return;
  throw markNonRetryable(
    new CdkdError(
      malformedDestroyResourcePropertiesRefusalMessage(stackName, region, unreadable, recovery),
      STATE_RESOURCES_MALFORMED
    )
  );
}

export function malformedDestroyResourcePropertiesRefusalMessage(
  rawStackName: string,
  rawRegion: string,
  logicalIds: readonly string[],
  recovery?: LockRecoveryContext
): string {
  const stackName = absentIfEmpty(rawStackName);
  const region = absentIfEmpty(rawRegion);
  return (
    `${namedPropertyBagsDiagnosis(stackName, region, logicalIds)} 'cdkd destroy' hands that map ` +
    `to the resource's delete, which reads keys off it — whether an RDS DB instance takes a ` +
    `final snapshot, whether an ECR repository is emptied first — so it refuses rather than ` +
    `continuing: the provider would get the torn value as it stands, and reading the map as ` +
    `EMPTY answers each of those keys as absent, a delete that fails or takes the wrong branch ` +
    `after every resource ordered before it was deleted. Nothing was deleted or written FOR ` +
    `THIS STACK. Repair the map first; 'cdkd state orphan' drops the whole record with every ` +
    `resource left standing, which is more than this asks for. ` +
    `${inspectClause(stackName, region, recovery)}Inspect the record with: ` +
    inspectCommand(stackName, region, recovery)
  );
}

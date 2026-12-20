/**
 * The destroy runner's module-level helpers (split out of
 * `../destroy-runner.ts`, go-to-k/cdkd#5835).
 */
import { isDeepStrictEqual } from 'node:util';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { displaySafe, displayStackName, safeMsg } from '../../../utils/display-safe.js';
import {
  PROTECTION_PROPERTY_BY_TYPE,
  isProtectionValueActive,
  perType,
  readProtection,
} from '../../../provisioning/protection-flags.js';
import { shouldRetainResource, type StackState } from '../../../types/state.js';
import type { DeploymentEventRecorder } from '../../../types/deployment-events.js';
import type { JournaledOrphans } from '../../../deployment/rollback-executor/journaled-orphans.js';
import { orphanNeedsIdentity } from '../../../deployment/rollback-executor/orphan-identity.js';
import { maskEventTextWithBoundBags } from '../../../deployment/secret-name-needles.js';
import { supersededResourcesOf } from '../../../deployment/superseded-resources.js';
import type { DestroyRunnerContext } from './types.js';

/**
 * go-to-k/cdkd#2346: purge the deleted record's earlier `state.json` versions
 * when the caller opted in ({@link DestroyRunnerContext.purgeStateHistory}).
 * Both of the runner's record deletes call it AFTER the kept-resource record
 * is written and before the lock is released. Never throws.
 */
export async function purgeStateHistoryIfOptedIn(
  ctx: DestroyRunnerContext,
  stackName: string,
  region: string
): Promise<void> {
  if (ctx.purgeStateHistory === true) {
    await ctx.stateBackend.purgeDeletedStateHistory(stackName, region);
  }
}

/**
 * The nested-stack resource type. A skipped row of this type means the CHILD
 * stack was not destroyed, and the record a user must repair lives in the
 * child's own state file (`<parent>~<logicalId>`) — see `skippedStateTargets`.
 */
export const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';

/**
 * The pre-delete final snapshot's logger, with every line routed through the
 * delete's masker (go-to-k/cdkd#2319): its debug line quotes a withheld AWS
 * failure's text. The `rollback-executor/names.ts` shape.
 */
export function maskedSnapshotLogger(
  logger: { info(message: string): void; debug(message: string): void },
  mask: (text: string) => string
): { info(message: string): void; debug(message: string): void } {
  return {
    info: (message) => logger.info(mask(message)),
    debug: (message) => logger.debug(mask(message)),
  };
}

/**
 * Record one destroy event with its human-authored text masked by the
 * printing bags bound where it is recorded (go-to-k/cdkd#3869,
 * {@link maskEventTextWithBoundBags}): a delete's own bag, or a
 * journaled-orphan batch's.
 */
export function recordDestroyEvent(
  recorder: DeploymentEventRecorder | undefined,
  event: Parameters<DeploymentEventRecorder['record']>[0]
): void {
  recorder?.record(maskEventTextWithBoundBags(event));
}

/**
 * The remedy both skip arms of the per-stack summary name (go-to-k/cdkd#2122).
 *
 * A skip has two kinds of producer, and they need different remedies: one that
 * could not ADDRESS the resource from its state record (issue #1752), where
 * repairing the record and re-running is the fix, and a custom-resource Delete
 * handler that RAN and refused (issue #2054) or whose invoke did not complete,
 * where the record is fine and editing it changes nothing: the destroy kept its
 * provider, so a re-run after fixing the cause retries it (go-to-k/cdkd#8756). Even a record-shaped
 * cause is not always repairable (a masked or referenced ServiceToken whose
 * handler this destroy deletes, a secret-derived principal list), so the
 * summary defers to the per-resource warning, which says which applies.
 * Worded for both callers: this runner serves `cdkd destroy` AND
 * `cdkd state destroy`, so it says "re-run" without naming either.
 */
export const SKIPPED_REMEDY =
  `Each 'skipped (...)' line above names its cause, and its warning says whether ` +
  `repairing the record in state.json helps. Where it does, repair it and re-run. ` +
  `A custom resource whose Delete handler reported FAILED, or whose request did not complete, ` +
  `kept what it depends on for a retry: fix what made it fail and re-run; one skipped over a ` +
  `masked NoEcho value is retried the same way by 'cdkd destroy' from the app once the value ` +
  `resolves. To give up on one, or for any other skip, delete the resources by hand, then drop the records.`;

/**
 * Count how many resources in a stack's recorded state appear to have
 * deletion protection enabled, reading each type's flag through its
 * `PROTECTION_PROPERTY_BY_TYPE` locator in `properties` and in
 * `observedProperties`.
 */
export function countProtectedResources(state: StackState): number {
  let count = 0;
  // go-to-k/cdkd#5111: the superseded copies too, whose delete gets the flag.
  // go-to-k/cdkd#7005: not a record its `DeletionPolicy` keeps, whose delete
  // returns before any flip.
  const records = [
    ...Object.values(state.resources ?? {}).filter((r) => !shouldRetainResource(r.deletionPolicy)),
    ...supersededResourcesOf(state).map((entry) => entry.state),
  ];
  for (const resource of records) {
    const locator = perType(PROTECTION_PROPERTY_BY_TYPE, resource.resourceType);
    if (locator) {
      const isActive = (recorded: unknown): boolean =>
        isProtectionValueActive(resource.resourceType, recorded);
      // EITHER bag, not the first one that holds a value. The template can
      // say off while the observed baseline says on (protection enabled out
      // of band): the delete flips what AWS has, so the prompt must count it.
      // Over-counting is the safe direction for a warning.
      if (
        isActive(readProtection(resource.properties, locator, state.region)) ||
        isActive(readProtection(resource.observedProperties, locator, state.region))
      ) {
        count++;
      }
      continue;
    }
  }
  return count;
}

/**
 * The journaled failed-CREATE orphans whose ATTEMPTED properties turn deletion
 * protection on: `--remove-protection` strips theirs too (go-to-k/cdkd#4678),
 * so the prompt counts them beside {@link countProtectedResources}. Not one
 * the sweep leaves alone (demoted, `Retain`), nor a name-keyed one with no
 * journaled identity, whose protection the delete never strips; one whose
 * identity a live read may yet disprove is counted (over-counting is the safe
 * direction for a warning).
 */
export function countProtectedJournaledOrphans(
  orphans: Pick<JournaledOrphans, 'segments'>,
  region: string | undefined
): number {
  let count = 0;
  for (const { ops } of orphans.segments) {
    for (const op of ops) {
      if (op.physicalIdRecoveredFromError !== true || op.deletionPolicy === 'Retain') continue;
      if (orphanNeedsIdentity(op) && !op.createdResourceIdentity) continue;
      const locator = perType(PROTECTION_PROPERTY_BY_TYPE, op.resourceType);
      if (
        locator &&
        isProtectionValueActive(
          op.resourceType,
          readProtection(op.attemptedProperties, locator, region)
        )
      ) {
        count++;
      }
    }
  }
  return count;
}

/**
 * go-to-k/cdkd#4705: once a top-level stack's record is gone (deleted FIRST, so
 * the registry never names a prefix for a stack it no longer records), delete
 * its registry marker when it names this prefix. Only for `cdkd destroy` /
 * `cdkd state destroy` of a top-level stack (`crossPrefixCheck` is set exactly
 * then). Best-effort: a marker left behind names a prefix with no record, which
 * another prefix's next check treats as stale and re-claims.
 */
export async function releaseRegistryMarkerAfterDestroy(
  ctx: Pick<DestroyRunnerContext, 'crossPrefixCheck' | 'stateBackend'>,
  stackName: string,
  region: string,
  logger: { warn(message: string): void; debug(message: string): void }
): Promise<void> {
  if (ctx.crossPrefixCheck === undefined) return;
  try {
    const known = await ctx.crossPrefixCheck.cache.knownMarker?.(stackName, region);
    const released = await ctx.stateBackend.releaseRegistryMarker(stackName, region, known);
    logger.debug(safeMsg`Stack registry marker: ${released}`);
  } catch (error) {
    logger.warn(
      safeMsg`Could not delete the stack registry marker of ${displayStackName(stackName)} ` +
        safeMsg`(${describeAwsFailure(error).summary}). It names this state prefix, which no longer ` +
        `records the stack, so a deploy under another prefix treats it as stale.`
    );
  }
}

/**
 * Whether `current` still holds exactly the resources `snapshot` holds
 * (go-to-k/cdkd#5220): the same `resources` rows, field for field, and the
 * same `supersededResources`. The delete loop acts on the snapshot's rows --
 * their physical ids, deletion policies and properties -- and the end of a
 * clean run deletes the whole record, so any difference is unsafe: a row gone
 * or re-pointed deletes a resource the record no longer owns, a row changed in
 * place deletes under a stale deletion policy, and a row added since would be
 * dropped with the record while its resource stays live. Exported for its
 * unit tests.
 */
export function holdsSameResourcesAs(snapshot: StackState, current: StackState): boolean {
  return (
    isDeepStrictEqual(snapshot.resources, current.resources) &&
    isDeepStrictEqual(snapshot.supersededResources, current.supersededResources)
  );
}

// The strong-reference scan moved to `src/state/active-import-consumers.ts`
// (go-to-k/cdkd#6088) so the deploy engine shares it.
export { scanActiveConsumers } from '../../../state/active-import-consumers.js';

/**
 * go-to-k/cdkd#3252: a re-read under the destroy's lock that finds an
 * unsettled abandoned Cloud Control CREATE refuses. The settle at the top of
 * the run left none, so a deploy failing since journaled it, and this destroy
 * would sweep the journal holding its only record.
 */
export function refuseNewPendingRequests(
  read: { pendingRequests?: number },
  stackName: string,
  region: string
): void {
  if ((read.pendingRequests ?? 0) === 0) return;
  throw new Error(
    `The rollback journal of stack ${displayStackName(stackName)} (${displaySafe(region, { asciiOnly: true })}) ` +
      `now records a Cloud Control CREATE a failed deploy stopped waiting for — another cdkd process ` +
      `wrote to it. Nothing was deleted; re-run the destroy, which checks how that CREATE ended first.`
  );
}

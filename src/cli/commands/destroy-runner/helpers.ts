import { lostRotationRows } from '../../../deployment/pending-key-holds.js';
import { openJournalOps } from '../../../deployment/unsettled-key-holds.js';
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

/** Call after the kept-resource record is written and before the lock is released. */
export async function purgeStateHistoryIfOptedIn(
  ctx: DestroyRunnerContext,
  stackName: string,
  region: string
): Promise<void> {
  if (ctx.purgeStateHistory === true) {
    await ctx.stateBackend.purgeDeletedStateHistory(stackName, region);
  }
}

export const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';

export function maskedSnapshotLogger(
  logger: { info(message: string): void; debug(message: string): void },
  mask: (text: string) => string
): { info(message: string): void; debug(message: string): void } {
  return {
    info: (message) => logger.info(mask(message)),
    debug: (message) => logger.debug(mask(message)),
  };
}

export function recordDestroyEvent(
  recorder: DeploymentEventRecorder | undefined,
  event: Parameters<DeploymentEventRecorder['record']>[0]
): void {
  recorder?.record(maskEventTextWithBoundBags(event));
}

export const SKIPPED_REMEDY =
  `Each 'skipped (...)' line above names its cause, and its warning says whether ` +
  `repairing the record in state.json helps. Where it does, repair it and re-run. ` +
  `A custom resource whose Delete handler reported FAILED, or whose request did not complete, ` +
  `kept what it depends on for a retry: fix what made it fail and re-run; one skipped over a ` +
  `masked NoEcho value is retried the same way by 'cdkd destroy' from the app once the value ` +
  `resolves. To give up on one, or for any other skip, delete the resources by hand, then drop the records.`;

export function countProtectedResources(state: StackState): number {
  let count = 0;
  // Include superseded copies (their delete gets the flag too), but not records that
  // `DeletionPolicy` keeps.
  const records = [
    ...Object.values(state.resources ?? {}).filter((r) => !shouldRetainResource(r.deletionPolicy)),
    ...supersededResourcesOf(state).map((entry) => entry.state),
  ];
  for (const resource of records) {
    const locator = perType(PROTECTION_PROPERTY_BY_TYPE, resource.resourceType);
    if (locator) {
      const isActive = (recorded: unknown): boolean =>
        isProtectionValueActive(resource.resourceType, recorded);
      // Check both bags: protection enabled out of band shows only in observed; over-counting is
      // the safe direction.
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

/** Delete the registry marker only after the state record is gone. */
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

export function holdsSameResourcesAs(snapshot: StackState, current: StackState): boolean {
  return (
    isDeepStrictEqual(snapshot.resources, current.resources) &&
    isDeepStrictEqual(snapshot.supersededResources, current.supersededResources) &&
    isDeepStrictEqual(snapshot.orphans, current.orphans)
  );
}

export {
  refuseDestroyOfImportedProducer,
  scanActiveConsumers,
} from '../../../state/active-import-consumers.js';

/** Fail closed: an unknown or malformed export set may still be imported by a consumer. */
export function mayPublishImportedExports(
  state: Pick<StackState, 'outputs' | 'exportNames'>
): boolean {
  if (state.outputs && Object.keys(state.outputs).length > 0) return true;
  return !Array.isArray(state.exportNames) || state.exportNames.length > 0;
}

/**
 * A pending request found under the lock was journaled by a later deploy; sweeping would lose its
 * only record.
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

/** The rotated keys only the journal names, as rows this destroy deletes like any kept key. */
export function lostKeyRows(
  journal: unknown,
  state: StackState
): ReturnType<typeof lostRotationRows> {
  const ops = openJournalOps(journal, state) as Parameters<typeof lostRotationRows>[1];
  return lostRotationRows(state, ops, state.parentStack !== undefined);
}

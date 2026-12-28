import { displayStackName, safeMsg } from '../../../utils/display-safe.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { holdsSupersededResources } from '../../../deployment/superseded-resources.js';
import { loadJournaledOrphans } from '../../../deployment/rollback-executor/journaled-orphans.js';
import type { LockRecoveryContext } from '../../../state/lock-contention-message.js';
import { shouldRetainResource, type ResourceState, type StackState } from '../../../types/state.js';
import { destroyChildSentence } from '../../../deployment/retained-nested-child.js';
import { destroyEmptyStack } from './preflight.js';
import type { DestroyLogger, DestroyRunnerContext, DestroyRunnerResult } from './types.js';

/**
 * Retiring is best-effort and only for empty records naming this parent; run after the parent's
 * record is gone, under its lock.
 */
export async function retireUnaddressedChildRecords(
  parentStackName: string,
  region: string,
  ctx: DestroyRunnerContext,
  logger: DestroyLogger,
  refusalRecovery: LockRecoveryContext,
  addressedChildNames: ReadonlySet<string>
): Promise<void> {
  const namePrefix = `${parentStackName}~`;
  let names: string[];
  try {
    const refs = await ctx.stateBackend.listStacks(namePrefix);
    names = refs
      .filter((ref) => ref.region === region && ref.stackName.startsWith(namePrefix))
      .map((ref) => ref.stackName);
  } catch (err) {
    logger.warn(
      safeMsg`Could not list the nested-stack records under ${displayStackName(parentStackName)} ` +
        safeMsg`to retire the ones its destroy left unaddressed: ${describeAwsFailure(err).detail}. ` +
        `They are kept; \`cdkd state list\` shows them.`
    );
    return;
  }
  // Deepest first: a grandchild must be settled before the child above it.
  names.sort((a, b) => depthOf(b) - depthOf(a) || a.localeCompare(b));
  const kept: string[] = [];
  for (const childName of names) {
    if (
      [...addressedChildNames].some((n) => childName === n || childName.startsWith(`${n}~`)) ||
      kept.some((k) => k.startsWith(`${childName}~`))
    ) {
      kept.push(childName);
      continue;
    }
    const verdict = await retireOne(childName, region, ctx, logger, refusalRecovery);
    if (verdict === 'kept') kept.push(childName);
  }
}

export function retainedNestedRowChildNames(
  parentStackName: string,
  resources: Readonly<
    Record<string, { resourceType?: unknown; deletionPolicy?: unknown } | null | undefined>
  >
): ReadonlySet<string> {
  const names = new Set<string>();
  for (const [logicalId, row] of Object.entries(resources)) {
    if (
      row?.resourceType === 'AWS::CloudFormation::Stack' &&
      shouldRetainResource(row.deletionPolicy as ResourceState['deletionPolicy'])
    ) {
      names.add(`${parentStackName}~${logicalId}`);
    }
  }
  return names;
}

function depthOf(stackName: string): number {
  return stackName.split('~').length;
}

function holdsNothing(state: StackState): boolean {
  const resources: unknown = state.resources;
  const orphans: unknown = state.orphans;
  return (
    resources !== null &&
    typeof resources === 'object' &&
    !Array.isArray(resources) &&
    Object.keys(resources).length === 0 &&
    (orphans === undefined || (Array.isArray(orphans) && orphans.length === 0)) &&
    !holdsSupersededResources(state)
  );
}

async function retireOne(
  childName: string,
  region: string,
  ctx: DestroyRunnerContext,
  logger: DestroyLogger,
  refusalRecovery: LockRecoveryContext
): Promise<'retired' | 'kept' | 'not-ours'> {
  const keptNote = (reason: string, remedy = ''): 'kept' => {
    logger.warn(
      safeMsg`Kept the nested-stack record ${displayStackName(childName)}: ${reason} ` +
        safeMsg`\`cdkd state show\` shows it.${remedy}`
    );
    return 'kept';
  };
  let read: Awaited<ReturnType<DestroyRunnerContext['stateBackend']['getState']>>;
  try {
    read = await ctx.stateBackend.getState(childName, region);
  } catch (err) {
    return keptNote(safeMsg`it could not be read (${describeAwsFailure(err).detail}).`);
  }
  if (!read) return 'not-ours';
  const state = read.state;
  const expectedParent = childName.slice(0, childName.lastIndexOf('~'));
  if (state.parentStack !== expectedParent || state.parentRegion !== region) return 'not-ours';
  if (!holdsNothing(state)) {
    return keptNote(
      'it still records resources, rollback orphans or superseded resources (or holds a ' +
        'container cdkd cannot read) that no row of its parent addresses.',
      ` ${destroyChildSentence(childName, region)}`
    );
  }
  const journaledOrphans = await loadJournaledOrphans(
    ctx.stateBackend,
    childName,
    region,
    state.orphans,
    logger
  );
  if (journaledOrphans.count > 0 || journaledOrphans.unreadable === true) {
    return keptNote(
      'its rollback journal records resources a failed deploy created.',
      ` ${destroyChildSentence(childName, region)}`
    );
  }
  if ((journaledOrphans.pendingRequests ?? 0) > 0) {
    return keptNote(
      'its rollback journal tracks a Cloud Control request that may still be running.',
      ` ${destroyChildSentence(childName, region)}`
    );
  }
  const result: DestroyRunnerResult = {
    stackName: childName,
    cancelled: false,
    skippedEmpty: false,
    deletedCount: 0,
    retainedCount: 0,
    skippedCount: 0,
    guardIndeterminateCount: 0,
    journaledOrphanSkips: 0,
    stateDeleted: false,
    blockedCount: 0,
    retrySkippedCount: 0,
    errorCount: 0,
    interrupted: false,
  };
  try {
    const { crossPrefixCheck: _topLevelOnly, ...childCtx } = ctx;
    await destroyEmptyStack({
      stackName: childName,
      ctx: childCtx,
      logger,
      stackLockBase: {
        lockManager: ctx.lockManager,
        stackName: childName,
        region,
        operation: 'destroy',
        recovery: refusalRecovery,
      },
      regionForState: region,
      refusalRecovery,
      journaledOrphans,
      result,
    });
  } catch (err) {
    return keptNote(safeMsg`retiring it was refused (${describeAwsFailure(err).detail}).`);
  }
  return result.stateDeleted ? 'retired' : 'kept';
}

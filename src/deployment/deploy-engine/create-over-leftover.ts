import type { DeployEngine } from '../deploy-engine.js';
import type { ResourceState, StackState } from '../../types/state.js';
import {
  loadJournaledOrphans,
  deleteJournaledOrphans,
} from '../rollback-executor/journaled-orphans.js';
import { createdIdIsProof } from '../rollback-executor/orphan-identity.js';
import type { FailedOperation } from '../rollback-executor.js';
import { samePhysicalId } from '../replacement-name-holder/name-keys.js';
import { isAmbiguousOutcomeError } from '../retryable-errors/transient.js';
import { createdBeforeFailure } from '../../provisioning/auxiliary-failure.js';
import { reportedCreatedResource } from '../../provisioning/created-resource-sink.js';
import { logicalIdShown, resourceTypeShown } from '../../provisioning/composite-id.js';
import { stackInstanceIdOf } from '../../state/stack-instance-id.js';
import { describeAwsFailure, isAwsAuthoredFailure } from '../../utils/aws-failure-text.js';
import { displayStackName, safeMsg } from '../../utils/display-safe.js';
import { foreignHolderResolver } from './rollback/settle.js';
import { rollbackExecutorContext } from './rollback/context.js';

export interface LeftoverCreate {
  readonly logicalId: string;
  readonly resourceType: string;
  readonly stackName: string;
  readonly stateResources: Record<string, ResourceState>;
}

/**
 * A leftover of this logical id's own interrupted create can be what AWS refuses the new create for
 * (a VPC endpoint's private DNS name), so a refusal deletes it and creates once more. Nothing is
 * read unless the create was refused.
 */
export async function createOverOwnLeftover<T>(
  engine: DeployEngine,
  input: LeftoverCreate,
  create: () => Promise<T>
): Promise<T> {
  try {
    return await create();
  } catch (error) {
    if (!refusedWithNothingMade(error, input) || engine.interrupted) throw error;
    let cleared = false;
    try {
      cleared = await deleteOwnLeftover(engine, input);
    } catch (clearError) {
      engine.logger.debug(
        safeMsg`Could not look for a leftover of ${logicalIdShown(input.logicalId)}: ${describeAwsFailure(clearError).summary}`
      );
    }
    if (!cleared || engine.interrupted) throw error;
    return create();
  }
}

function refusedWithNothingMade(error: unknown, input: LeftoverCreate): boolean {
  const { logicalId, resourceType } = input;
  if (createdBeforeFailure(error, logicalId, resourceType) !== undefined) return false;
  if (reportedCreatedResource(logicalId, resourceType) !== undefined) return false;
  if (isAmbiguousOutcomeError(error)) return false;
  let link: unknown = error;
  for (let depth = 0; depth < 10 && link instanceof Error; depth++) {
    if (isAwsAuthoredFailure(link)) return true;
    link = link.cause;
  }
  return false;
}

async function deleteOwnLeftover(engine: DeployEngine, input: LeftoverCreate): Promise<boolean> {
  const { logicalId, resourceType, stackName, stateResources } = input;
  const previousState: StackState | undefined = engine.stateAtStart;
  if (previousState === undefined) return false;
  const deps = engine.rollbackDeps();
  const all = await loadJournaledOrphans(
    deps.stateBackend,
    stackName,
    deps.stackRegion,
    previousState.orphans,
    { warn: (message: string) => engine.logger.debug(message) }
  );
  const recorded = [...Object.values(previousState.resources), ...Object.values(stateResources)];
  const mine = (op: FailedOperation): boolean =>
    op.logicalId === logicalId &&
    op.resourceType === resourceType &&
    op.physicalIdRecoveredFromError === true &&
    (op.deletionPolicy === undefined ||
      op.deletionPolicy === 'Delete' ||
      op.deletionPolicy === 'RetainExceptOnCreate') &&
    createdIdIsProof(op) &&
    !recorded.some(
      (r) =>
        r?.resourceType === resourceType &&
        typeof r.physicalId === 'string' &&
        samePhysicalId(resourceType, r.physicalId, op.physicalId!)
    );
  const segments = all.segments
    .map(({ segment, ops }) => ({ segment, ops: ops.filter(mine) }))
    .filter(({ ops }) => ops.length > 0);
  const count = segments.reduce((n, { ops }) => n + ops.length, 0);
  if (count === 0) return false;
  engine.logger.info(
    safeMsg`AWS refused to create ${logicalIdShown(logicalId)} (${resourceTypeShown(resourceType)}), and an ` +
      'interrupted or failed deploy of this stack left one behind; deleting that one and creating again:'
  );
  const outcome = await deleteJournaledOrphans(
    { segments, count },
    { ...stateResources },
    stackName,
    stackInstanceIdOf(previousState, displayStackName(stackName)),
    {
      ...rollbackExecutorContext(deps, previousState, stackName),
      foreignHolder: foreignHolderResolver(deps)({ stackName, region: deps.stackRegion }),
    },
    {
      pointAtDrop: false,
      isInterrupted: () => deps.interrupted(),
      retiredNameGenerations: previousState.retiredNameGenerations,
    }
  );
  return (
    outcome.failures === 0 &&
    outcome.skipped === 0 &&
    outcome.leftInPlace === 0 &&
    !outcome.interrupted &&
    outcome.handled.length === count
  );
}

import { InterruptedError, type DeployEngine } from '../deploy-engine.js';
import type { ResourceState, StackState } from '../../types/state.js';
import {
  loadJournaledOrphans,
  deleteJournaledOrphans,
} from '../rollback-executor/journaled-orphans.js';
import {
  createdIdIsProof,
  recordHidesItsId,
  recordHoldsId,
} from '../rollback-executor/orphan-identity.js';
import type { FailedOperation } from '../rollback-executor.js';
import { isAmbiguousOutcomeError } from '../retryable-errors/transient.js';
import { isAccessDeniedError } from '../../provisioning/name-lookup.js';
import { neverReachedAws } from '../../provisioning/never-reached-aws.js';
import { isMarkedNonRetryable, isThrottlingError } from '../retryable-errors/marks.js';
import { hasReplayMayCollide } from '../retryable-errors/name-collision.js';
import { createdBeforeFailure, isAuxiliaryFailure } from '../../provisioning/auxiliary-failure.js';
import { reportedCreatedResource } from '../../provisioning/created-resource-sink.js';
import { logicalIdShown, resourceTypeShown } from '../../provisioning/composite-id.js';
import {
  enclosingDeadlineExpired,
  sleepWithinDeadline,
  throwIfDeadlineExpired,
} from '../resource-deadline.js';
import { stackInstanceIdOf } from '../../state/stack-instance-id.js';
import { describeAwsFailure, isAwsAuthoredFailure } from '../../utils/aws-failure-text.js';
import { displayStackName, safeMsg } from '../../utils/display-safe.js';
import { foreignHolderResolver } from './rollback/settle.js';
import { rollbackExecutorContext } from './rollback/context.js';

export type HandledOrphans = Awaited<ReturnType<typeof deleteJournaledOrphans>>['handled'];

/** One deploy's view of what earlier interrupted deploys left. */
export class LeftoverRun {
  readonly cleared: HandledOrphans = [];
  readonly stateAtStart: StackState | undefined;
  constructor(stateAtStart?: StackState) {
    this.stateAtStart = stateAtStart;
  }
}

export interface LeftoverCreate {
  readonly logicalId: string;
  readonly resourceType: string;
  readonly stackName: string;
}

/**
 * AWS can refuse a create over what this logical id's own interrupted create left (a VPC endpoint's
 * private DNS name). An accepted create must read nothing here.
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
    // The caller deletes a replacement's old resource on some refusals, never after a stop.
    if (engine.userInterrupted) throw new InterruptedError('user');
    throwIfDeadlineExpired();
    if (!cleared || engine.interrupted) throw error;
    return createOnceReleased(engine, input, create);
  }
}

/** AWS can go on refusing for minutes after it reports the deleted resource gone. */
const HELD_AFTER_DELETE: Readonly<Record<string, RegExp>> = {
  'AWS::EC2::VPCEndpoint': /conflicting DNS domain/,
};
const RELEASE_POLL_MS = 5_000;
const RELEASE_CAP_MS = 10 * 60_000;

async function createOnceReleased<T>(
  engine: DeployEngine,
  input: LeftoverCreate,
  create: () => Promise<T>
): Promise<T> {
  const held = Object.hasOwn(HELD_AFTER_DELETE, input.resourceType)
    ? HELD_AFTER_DELETE[input.resourceType]
    : undefined;
  const giveUpAt = Date.now() + RELEASE_CAP_MS;
  let announced = false;
  for (;;) {
    try {
      return await create();
    } catch (error) {
      if (held === undefined || !refusedWithNothingMade(error, input)) throw error;
      if (!chainText(error).some((text) => held.test(text))) throw error;
      if (engine.interrupted || Date.now() >= giveUpAt) throw error;
      if (!announced) {
        announced = true;
        engine.logger.info(
          safeMsg`Waiting for AWS to release what the deleted ${logicalIdShown(input.logicalId)} held...`
        );
      }
      if (!(await sleepWithinDeadline(RELEASE_POLL_MS)) || engine.interrupted) throw error;
    }
  }
}

function chainText(error: unknown): string[] {
  const texts: string[] = [];
  let link: unknown = error;
  for (let depth = 0; depth < 10 && link instanceof Error; depth++) {
    texts.push(link.message);
    link = link.cause;
  }
  return texts;
}

function refusedWithNothingMade(error: unknown, input: LeftoverCreate): boolean {
  const { logicalId, resourceType } = input;
  if (createdBeforeFailure(error, logicalId, resourceType) !== undefined) return false;
  if (reportedCreatedResource(logicalId, resourceType) !== undefined) return false;
  if (isAmbiguousOutcomeError(error) || hasReplayMayCollide(error)) return false;
  // A failed step after the create, or a failure the provider says a second send cannot pass.
  if (isAuxiliaryFailure(error) || isMarkedNonRetryable(error)) return false;
  if (isThrottlingError(error)) return false;
  let link: unknown = error;
  for (let depth = 0; depth < 10 && link instanceof Error; depth++) {
    if (isAccessDeniedError(link) || neverReachedAws(link)) return false;
    if (isAwsAuthoredFailure(link)) return true;
    link = link.cause;
  }
  return false;
}

async function deleteOwnLeftover(engine: DeployEngine, input: LeftoverCreate): Promise<boolean> {
  const { logicalId, resourceType, stackName } = input;
  const stateResources: Record<string, ResourceState> = engine.deployStateResources ?? {};
  const previousState: StackState | undefined = engine.leftoverRun.stateAtStart;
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
    // Its journal entry is what a rollback re-creates the already deleted old resource from.
    op.replacedResourceDeleted !== true &&
    (op.deletionPolicy === undefined ||
      op.deletionPolicy === 'Delete' ||
      op.deletionPolicy === 'RetainExceptOnCreate') &&
    createdIdIsProof(op) &&
    !recorded.some(
      (r) => recordHoldsId(r, resourceType, op.physicalId!) || recordHidesItsId(r, resourceType)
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
      ownDeadline: false,
      isInterrupted: () => deps.interrupted() || enclosingDeadlineExpired(),
      retiredNameGenerations: previousState.retiredNameGenerations,
    }
  );
  if (outcome.skipped === 0 && outcome.leftInPlace === 0) {
    engine.leftoverRun.cleared.push(...outcome.handled);
  }
  return (
    outcome.failures === 0 &&
    outcome.skipped === 0 &&
    outcome.leftInPlace === 0 &&
    !outcome.interrupted &&
    outcome.handled.length === count
  );
}

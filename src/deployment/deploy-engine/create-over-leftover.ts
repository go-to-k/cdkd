import { markStoppedBySibling } from '../dag-executor.js';
import { markRefusedBeforeApplying } from '../prior-attempt-scope.js';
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
import { injectiveKey } from '../../state/record-keys.js';
import type { FailedOperation } from '../rollback-executor.js';
import type { S3StateBackend } from '../../state/s3-state-backend.js';
import type { RollbackJournal, RollbackJournalSegment } from '../../types/rollback-journal.js';
import { isAmbiguousOutcomeError } from '../retryable-errors/transient.js';
import { isAccessDeniedError } from '../../provisioning/name-lookup.js';
import { neverReachedAws } from '../../provisioning/never-reached-aws.js';
import { isMarkedNonRetryable, isThrottlingError } from '../retryable-errors/marks.js';
import { hasReplayMayCollide } from '../retryable-errors/name-collision.js';
import { createdBeforeFailure, isAuxiliaryFailure } from '../../provisioning/auxiliary-failure.js';
import { isCustomResourceType } from '../../provisioning/custom-resource-secure-references.js';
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
  /** The journal, where the read at the start failed. */
  journal: Promise<readonly RollbackJournalSegment[]> | undefined;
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
 * private DNS name). An accepted create must read nothing here, except a custom resource's: its
 * handler refuses nothing, and a Delete sent after the Create can remove what the Create made. A
 * journal read at the deploy's start costs nothing more.
 */
export async function createOverOwnLeftover<T>(
  engine: DeployEngine,
  input: LeftoverCreate,
  create: () => Promise<T>
): Promise<T> {
  if (isCustomResourceType(input.resourceType)) {
    const { logicalId, stackName } = input;
    const left = await customLeftovers(engine, stackName, (id) => id === logicalId);
    for (const leftover of left) await deleteLeftoverFirst(engine, leftover, false);
    return create();
  }
  if (
    FAILS_AFTER_ACCEPTING.has(input.resourceType) &&
    (await segmentsAtStart(engine, input.stackName)).some((segment) =>
      segment.failedOperations?.some((op) => op.logicalId === input.logicalId)
    )
  ) {
    await deleteLeftoverFirst(engine, input, false);
  }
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

async function segmentsAtStart(
  engine: DeployEngine,
  stackName: string
): Promise<readonly RollbackJournalSegment[]> {
  const read = engine.replacementRun.ccCreateSegments;
  if (read !== null) return read ?? [];
  engine.leftoverRun.journal ??= readJournalAgain(engine, stackName);
  return engine.leftoverRun.journal;
}

async function readJournalAgain(
  engine: DeployEngine,
  stackName: string
): Promise<readonly RollbackJournalSegment[]> {
  try {
    const deps = engine.rollbackDeps();
    const journal = await deps.stateBackend.loadRollbackJournal(stackName, deps.stackRegion);
    return journal?.segments ?? [];
  } catch (error) {
    // Refusing here would block every deploy of a stack whose journal is damaged.
    engine.logger.debug(
      safeMsg`Could not read the rollback journal again: ${describeAwsFailure(error).summary}`
    );
    return [];
  }
}

/** By logical id: the template may name another custom type for it than the failed Create had. */
async function customLeftovers(
  engine: DeployEngine,
  stackName: string,
  wanted: (logicalId: string) => boolean
): Promise<LeftoverCreate[]> {
  const found = new Map<string, LeftoverCreate>();
  for (const segment of await segmentsAtStart(engine, stackName)) {
    for (const { logicalId, resourceType } of segment.failedOperations ?? []) {
      if (!isCustomResourceType(resourceType) || !wanted(logicalId)) continue;
      found.set(injectiveKey(logicalId, resourceType), { logicalId, resourceType, stackName });
    }
  }
  return [...found.values()];
}

/** A Delete that fails does not stop the deploy: the success settle reports what is left. */
async function deleteLeftoverFirst(
  engine: DeployEngine,
  input: LeftoverCreate,
  ownDeadline: boolean
): Promise<void> {
  try {
    await deleteOwnLeftover(engine, input, { ownDeadline, first: true });
  } catch (error) {
    engine.logger.debug(
      safeMsg`Could not look for a leftover of ${logicalIdShown(input.logicalId)}: ${describeAwsFailure(error).summary}`
    );
  }
  if (engine.userInterrupted) throw new InterruptedError('user');
  // The delete stops too, so the create would meet the leftover. A re-create still goes: stopping
  // it would leave neither the old resource nor the new one.
  if (engine.interrupted && !engine.replacementRun.oldDeletedBeforeCreate.has(input.logicalId)) {
    throw markStoppedBySibling(
      markRefusedBeforeApplying(new InterruptedError(engine.interruptCause ?? 'user'))
    );
  }
  throwIfDeadlineExpired();
}

/**
 * AWS accepts the create and fails it minutes later over what the leftover holds (a NAT gateway's
 * Elastic IP), so a refusal comes too late to act on.
 */
const FAILS_AFTER_ACCEPTING: ReadonlySet<string> = new Set(['AWS::EC2::NatGateway']);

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

async function journalReadAtStart(
  engine: DeployEngine,
  stackName: string
): Promise<Pick<S3StateBackend, 'loadRollbackJournal'>> {
  // Loading demotes entries in place.
  const segments = structuredClone([...(await segmentsAtStart(engine, stackName))]);
  return { loadRollbackJournal: () => Promise.resolve({ segments } as RollbackJournal) };
}

/**
 * The failed Creates of custom resources the template dropped or gave another kind of type: their
 * Deletes must go before this deploy deletes the handler.
 */
export async function deleteDroppedCustomLeftovers(
  engine: DeployEngine,
  stackName: string,
  declared: Readonly<Record<string, { Type: string }>>
): Promise<void> {
  const dropped = await customLeftovers(
    engine,
    stackName,
    (id) => !Object.hasOwn(declared, id) || !isCustomResourceType(declared[id]!.Type)
  );
  for (const input of dropped) await deleteLeftoverFirst(engine, input, true);
}

/** Whether the create that meets this failed create's resource may delete it. */
export function nextCreateClearsIt(op: FailedOperation): boolean {
  return (
    op.physicalIdRecoveredFromError === true &&
    // Its journal entry is what a rollback re-creates the already deleted old resource from.
    op.replacedResourceDeleted !== true &&
    (op.deletionPolicy === undefined ||
      op.deletionPolicy === 'Delete' ||
      op.deletionPolicy === 'RetainExceptOnCreate') &&
    // The delete compares a journaled identity with the live resource.
    (isCustomResourceType(op.resourceType) ||
      createdIdIsProof(op) ||
      typeof op.createdResourceIdentity === 'string')
  );
}

async function deleteOwnLeftover(
  engine: DeployEngine,
  input: LeftoverCreate,
  { ownDeadline = false, first = false }: { ownDeadline?: boolean; first?: boolean } = {}
): Promise<boolean> {
  const { logicalId, resourceType, stackName } = input;
  const stateResources: Record<string, ResourceState> = engine.deployStateResources ?? {};
  const previousState: StackState | undefined = engine.leftoverRun.stateAtStart;
  if (previousState === undefined) return false;
  const deps = engine.rollbackDeps();
  const custom = isCustomResourceType(resourceType);
  const all = await loadJournaledOrphans(
    // A second read could fail where the first did not, and the Create would go first.
    first ? await journalReadAtStart(engine, stackName) : deps.stateBackend,
    stackName,
    deps.stackRegion,
    previousState.orphans,
    { warn: (message: string) => engine.logger.debug(message) }
  );
  const recorded = [previousState.resources, stateResources].flatMap((records) =>
    Object.entries(records)
      .filter(([id]) => !custom || id === logicalId)
      .map(([, record]) => record)
  );
  const mine = (op: FailedOperation): boolean =>
    op.logicalId === logicalId &&
    op.resourceType === resourceType &&
    nextCreateClearsIt(op) &&
    !recorded.some(
      (r) => recordHoldsId(r, resourceType, op.physicalId!) || recordHidesItsId(r, resourceType)
    );
  const segments = all.segments
    .map(({ segment, ops }) => ({ segment, ops: ops.filter(mine) }))
    .filter(({ ops }) => ops.length > 0);
  const count = segments.reduce((n, { ops }) => n + ops.length, 0);
  if (count === 0) return false;
  engine.logger.info(
    custom
      ? safeMsg`An earlier create of ${logicalIdShown(logicalId)} (${resourceTypeShown(resourceType)}) failed; ` +
          'sending its handler a Delete for that one:'
      : first
        ? safeMsg`An interrupted or failed deploy of this stack left a ${logicalIdShown(logicalId)} ` +
          safeMsg`(${resourceTypeShown(resourceType)}) behind; deleting that one before creating it:`
        : safeMsg`AWS refused to create ${logicalIdShown(logicalId)} (${resourceTypeShown(resourceType)}), and an ` +
          'interrupted or failed deploy of this stack left one behind; deleting that one and creating again:'
  );
  // A native resource that took over the logical id says nothing about the custom one's Create.
  const { [logicalId]: ownRecord, ...others } = stateResources;
  const replacedByNative =
    custom && ownRecord !== undefined && !isCustomResourceType(ownRecord.resourceType);
  const outcome = await deleteJournaledOrphans(
    { segments, count },
    replacedByNative ? others : { ...stateResources },
    stackName,
    stackInstanceIdOf(previousState, displayStackName(stackName)),
    {
      ...rollbackExecutorContext(deps, previousState, stackName),
      foreignHolder: foreignHolderResolver(deps)({ stackName, region: deps.stackRegion }),
      recordNamesAnother: replacedByNative,
      noEchoDeleteValuesFor: async (id, attempted) =>
        engine.replacementRun.customNoEchoValues.get(id)?.(attempted),
    },
    {
      pointAtDrop: false,
      ownDeadline,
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

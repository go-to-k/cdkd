import { samePhysicalId } from '../replacement-name-holder/name-keys.js';
import { recordStackAccessKeys, withStackAccessKeys } from '../stack-access-keys.js';
import { keptAccessKeyWriter } from '../retained-readoption.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { stackInstanceIdCarriedFrom } from '../../types/state/helpers.js';
import type { DeployEngine, ProvisionCounts } from '../deploy-engine.js';
import type { CompletedOperation } from '../rollback-executor.js';
import type { ResourceState, StackState, SupersededResourceRecord } from '../../types/state.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { asIsMessage, displayStackName, safeMsg } from '../../utils/display-safe.js';
import {
  type CleanupAbandonCause,
  type CleanupsBelow,
  type NestedCleanupContext,
  type NestedCleanupOutcome,
  type NestedCleanupQueue,
  getNestedCleanupQueue,
} from '../nested-cleanup-scope.js';
import {
  isSupersededHeld,
  supersededWaitsFor,
  isSupersededHeldBySameType,
  sameSupersededEntry,
  isSupersededResourceRecord,
  supersededResourcesOf,
} from '../superseded-resources.js';
import {
  type CarriedOldCopy,
  type CleanupRemovals,
  retryDeferredReplacedDeletes,
  warnUnretriedReplacedDeletes,
} from './replacement.js';
import { carriedSupersededRetrier } from './superseded-retry.js';
import { carriedNotHeldByConsumers, markHeldForConsumers } from './consumer-held-superseded.js';
import { lambdaVpcNames, namesVpcTarget } from '../../analyzer/lambda-vpc-deps.js';
import {
  namesRetainedTarget,
  projectCleanupTarget,
  retainedReferences,
  typesDeletedBefore,
} from '../../analyzer/implicit-delete-deps.js';
import { isConditionFailure } from '../../state/s3-state-backend/shared.js';
import { carryReadOutputs } from './state-persist.js';
import { retiredNameGenerationsAfter } from '../../state/name-generation.js';
import type { QueuedRemovalMode, RemovalCleanup } from './execute/cleanup-removals.js';
import { withPendingChildDeletesSettled } from '../../provisioning/providers/nested-stack/shared.js';
import { heldKeyUserNames } from './credential-held-superseded.js';
import { isCustomResourceType } from '../../provisioning/custom-resource-secure-references.js';
import { RemovalMarking } from './execute/removal-marker.js';

export async function runCleanupPhase(
  engine: DeployEngine,
  {
    stackName,
    counts,
    completedOperations,
    host,
    carried,
    resources,
    releasedSomething,
    removals,
    below,
    previous = {},
  }: {
    stackName: string;
    counts: { updated: number; updatePartial: number };
    completedOperations: CompletedOperation[];
    host: Pick<StackState, 'supersededResources'>;
    carried: readonly SupersededResourceRecord[];
    resources: Record<string, ResourceState>;
    releasedSomething: boolean;
    removals?: CleanupRemovals & { held: Map<string, string> };
    below?: CleanupsBelow | undefined;
    /** The records before the deploy. */
    previous?: Readonly<Record<string, ResourceState>>;
  }
): Promise<void> {
  // A rotated key IAM reported gone is dropped unsent: it holds nothing any more.
  const dropped = new Set<SupersededResourceRecord>();
  const sendable =
    carried.length === 0
      ? []
      : await carriedNotHeldByConsumers(engine, stackName, carried, resources, host, dropped);
  const sent = sendable.length === carried.length ? undefined : new Set(sendable);
  const keptRows =
    sent === undefined ? [] : carried.filter((entry) => !sent.has(entry) && !dropped.has(entry));
  if (removals !== undefined && sendable.length < carried.length) {
    holdRemovalsOfKeptRows(keptRows, removals);
  }
  keepUsersOfHeldKeys(engine, keptRows);
  const retryCarried =
    sendable.length === 0
      ? undefined
      : carriedSupersededRetrier(engine, host, resources, {
          waitInUse: releasedSomething,
          stackName,
        });
  const stillListed = (entry: SupersededResourceRecord): boolean =>
    supersededResourcesOf(host).some((row) => sameSuperseded(row, entry));
  const carriedCopies: CarriedOldCopy[] = sendable.map((entry) => {
    const follows = supersededWaitsFor(entry, resources);
    return {
      logicalId: entry.logicalId,
      resourceType: entry.state.resourceType,
      // It can only go once those records are gone, though it may use them.
      dependencies: recordDependencies(entry).filter((id) => !follows.includes(id)),
      physicalId: entry.state.physicalId,
      properties: entry.state.properties,
      ...projectCleanupTarget(entry.state),
      retainedRefs: retainedReferences(entry.state),
      follows,
      remove: async () => {
        await retryCarried!(entry);
        if (removals !== undefined && stillListed(entry)) {
          holdRemovalsOfRowLeft(entry, sendable, resources, removals);
        }
      },
    };
  });
  const oldCopyTried = (logicalId: string): void => {
    const row = engine.replacementRun.supersededEntries.get(logicalId);
    if (
      row !== undefined &&
      removals !== undefined &&
      isCustomResourceType(row.state.resourceType)
    ) {
      holdRemovalsOfKeptRows([row], removals);
    }
  };
  try {
    await retryDeferredReplacedDeletes(
      engine.replacementRun,
      engine.replacementDeps(),
      stackName,
      counts,
      carriedCopies,
      removals && { ...removals, oldCopyTried },
      below && {
        rows: below.rows,
        dependenciesOf: (id) => (Object.hasOwn(previous, id) ? dependenciesOf(previous[id]) : []),
        run: below.run,
      }
    );
  } finally {
    // Before the caller saves what the nested stacks' passes settled.
    await below?.runRest();
    restampReplacedVerdicts(engine, completedOperations);
  }
}

const recordDependencies = (entry: SupersededResourceRecord): string[] =>
  dependenciesOf(entry.state);

function dependenciesOf(record: ResourceState | undefined): string[] {
  const deps: unknown = record?.dependencies;
  return Array.isArray(deps) ? deps.filter((dep): dep is string => typeof dep === 'string') : [];
}

/**
 * go-to-k/cdkd#7204: holds each removed resource a kept carried row uses, to
 * that row: its record's `dependencies` naming the removal, or, for a record
 * naming none, a removal of a type that must be deleted after the row's type
 * (`IMPLICIT_DELETE_DEPENDENCIES`), as the delete order reads it; and, for an
 * old VPC Lambda, each removed subnet or security group its `VpcConfig` names.
 * A retained reference also holds the specific physical copy it names (#8260).
 *
 * @internal exported for tests
 */
export function holdRemovalsOfKeptRows(
  keptRows: readonly SupersededResourceRecord[],
  removals: CleanupRemovals & { held: Map<string, string> },
  except: ReadonlySet<string> = new Set()
): void {
  for (const row of keptRows) {
    for (const dep of removalsUsedBy(row, removals.removals)) {
      if (!removals.held.has(dep) && !except.has(dep)) removals.held.set(dep, row.logicalId);
    }
  }
}

function removalsUsedBy(
  row: SupersededResourceRecord,
  removals: CleanupRemovals['removals']
): string[] {
  const removed = new Set(removals.map((removal) => removal.logicalId));
  const named = recordDependencies(row).filter((dep) => dep !== row.logicalId);
  const uses =
    named.length > 0
      ? named.filter((dep) => removed.has(dep))
      : removals
          .filter((removal) =>
            typesDeletedBefore(removal.resourceType).includes(row.state.resourceType)
          )
          .map((removal) => removal.logicalId);
  // An old VPC Lambda's ENI holds the VpcConfig subnets and groups even when its dependencies
  // omit them.
  const vpcNames = lambdaVpcNames(row.state);
  const retained = retainedReferences(row.state);
  for (const removal of removals) {
    if (namesVpcTarget(vpcNames, removal.logicalId, removal)) uses.push(removal.logicalId);
    if (namesRetainedTarget(retained, removal)) uses.push(removal.logicalId);
  }
  // A user owning a kept key is not deleted while that key exists.
  for (const userName of heldKeyUserNames([row])) {
    for (const removal of removals) {
      if (
        removal.resourceType === 'AWS::IAM::User' &&
        removal.physicalId?.toLowerCase() === userName
      ) {
        uses.push(removal.logicalId);
      }
    }
  }
  return uses;
}

/**
 * Holds what an old copy left in state uses: all of it for a custom resource whose own delete
 * failed; for one still waiting for removals of this pass, all but what those need gone first,
 * through the copies using that too. A record that stays holds nothing. Anything more could keep
 * both for good.
 */
function holdRemovalsOfRowLeft(
  row: SupersededResourceRecord,
  copies: readonly SupersededResourceRecord[],
  resources: Record<string, ResourceState>,
  removals: CleanupRemovals & { held: Map<string, string> }
): void {
  const awaited = supersededWaitsFor(row, resources);
  if (awaited.length === 0) {
    if (isCustomResourceType(row.state.resourceType)) holdRemovalsOfKeptRows([row], removals);
    return;
  }
  const removed = new Set(removals.removals.map((removal) => removal.logicalId));
  const holds = (waitsFor: readonly string[]): boolean =>
    waitsFor.length > 0 && waitsFor.every((id) => removed.has(id));
  if (!holds(awaited)) return;
  const awaitedByUsers = new Map<string, string[]>();
  for (const copy of copies) {
    const waitsFor = supersededWaitsFor(copy, resources);
    if (!holds(waitsFor)) continue;
    for (const used of removalsUsedBy(copy, removals.removals)) {
      awaitedByUsers.set(used, [...(awaitedByUsers.get(used) ?? []), ...waitsFor]);
    }
  }
  const neededGone = new Set<string>();
  const queue = [...awaited];
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    if (neededGone.has(id)) continue;
    neededGone.add(id);
    queue.push(...(removals.order.get(id) ?? []), ...(awaitedByUsers.get(id) ?? []));
  }
  holdRemovalsOfKeptRows([row], removals, neededGone);
}

/**
 * Keeps this deploy's replaced old copy of an IAM user owning a kept rotated key: its superseded
 * entry stays for a later deploy, which deletes it only once the key is gone.
 */
function keepUsersOfHeldKeys(
  engine: DeployEngine,
  keptRows: readonly SupersededResourceRecord[]
): void {
  const deferred = engine.replacementRun.deferredReplacedDeletes;
  const owners = heldKeyUserNames(keptRows);
  if (deferred === undefined || owners.size === 0) return;
  for (const [logicalId, entry] of deferred) {
    if (entry.resourceType !== 'AWS::IAM::User' || !owners.has(entry.physicalId.toLowerCase())) {
      continue;
    }
    if (!engine.replacementRun.supersededEntries.has(logicalId)) continue;
    deferred.delete(logicalId);
    engine.logger.warn(
      safeMsg`  ⚠ The old ${logicalId} (IAM user ${displayPhysicalId(entry.resourceType, entry.physicalId)}) was not deleted: it owns an access key cdkd keeps for its readers. A later deploy deletes it once that key is gone.`
    );
  }
}

export function restampReplacedVerdicts(
  engine: DeployEngine,
  completedOperations: CompletedOperation[]
): void {
  for (const op of completedOperations) {
    if (op.changeType !== 'UPDATE') continue;
    const verdict = engine.replacementRun.replacedOldMaySurvive.get(op.logicalId);
    if (verdict !== undefined) op.oldResourceMaySurvive = verdict;
    else delete op.oldResourceMaySurvive;
    if (verdict !== 'deferred') delete op.oldResourceIdentity;
  }
}

/** Queues this stack's cleanup, or runs it (`runOwn`) with its nested stacks' queued ones. */
export async function runOrQueueCleanups(
  engine: DeployEngine,
  stackName: string,
  host: Pick<StackState, 'supersededResources'>,
  nestedCleanups: NestedCleanupQueue | undefined,
  actualCounts: { updatePartial: number; nestedUpdatePartial: number; deleteSkipped: number },
  pass: CleanupPass,
  removals: RemovalCleanup | undefined,
  rootRecords: Record<string, ResourceState>,
  queuedBelow: number,
  runOwn: (below?: CleanupsBelow) => Promise<void>
): Promise<boolean> {
  const held =
    engine.options.parentStackInfo === undefined ? engine.options.consumerCleanupQueue : undefined;
  if (nestedCleanups !== undefined && held !== undefined && nestedCleanups.size > 0) {
    nestedCleanups.drainInto(held);
  }
  if (
    queueNestedCleanup(engine, stackName, host, pass, removals, queuedBelow, (kept) => {
      actualCounts.deleteSkipped += kept;
    })
  ) {
    return true;
  }
  if (nestedCleanups === undefined) {
    await runOwn();
    return false;
  }
  const { updatePartial, nestedUpdatePartial, deleteSkipped } = await nestedCleanups.runAll(
    {
      interrupted: () => engine.interrupted,
      removalsSettled: (child: string, settled: number) =>
        settleChildRemovals(rootRecords, stackName, child, settled),
    },
    engine.logger,
    engine.options.concurrency,
    { stackName, run: runOwn }
  );
  actualCounts.updatePartial += updatePartial;
  actualCounts.nestedUpdatePartial += nestedUpdatePartial;
  actualCounts.deleteSkipped += deleteSkipped;
  return false;
}

export type CleanupPass = (
  stillOwed: (entry: SupersededResourceRecord) => boolean,
  counts: ProvisionCounts,
  queued: QueuedRemovalMode,
  below?: CleanupsBelow
) => Promise<void>;

/**
 * Added to pending child deletes so the next deploy re-runs an otherwise unchanged child; held
 * entries are never retried.
 */
export function owedOldCopies(
  host: Pick<StackState, 'supersededResources'>,
  resources: Record<string, ResourceState>
): number {
  return supersededResourcesOf(host).filter((entry) => !isSupersededHeld(entry, resources)).length;
}

function settleChildRemovals(
  rootRecords: Record<string, ResourceState>,
  rootStack: string,
  child: string,
  settled: number
): void {
  if (settled <= 0 || !child.startsWith(`${rootStack}~`)) return;
  const row = child.slice(rootStack.length + 1).split('~')[0]!;
  if (!Object.hasOwn(rootRecords, row)) return;
  const record = rootRecords[row]!;
  const properties = withPendingChildDeletesSettled(record.properties, settled);
  if (properties !== undefined) rootRecords[row] = { ...record, properties };
}

/**
 * Nested cleanup waits for ROOT success: deleting earlier leaves a root rollback nothing to
 * restore.
 */
export function queueNestedCleanup(
  engine: DeployEngine,
  stackName: string,
  host: Pick<StackState, 'supersededResources'>,
  pass: CleanupPass,
  removals?: RemovalCleanup,
  queuedBelow = 0,
  onKept?: (kept: number) => void
): boolean {
  const nested = engine.options.parentStackInfo !== undefined;
  const queue = nested ? getNestedCleanupQueue() : engine.options.consumerCleanupQueue;
  if (!nested && queue === undefined) return false;
  if (
    (engine.replacementRun.deferredReplacedDeletes?.size ?? 0) === 0 &&
    supersededResourcesOf(host).length === 0 &&
    (removals?.count ?? 0) === 0 &&
    queuedBelow === 0 &&
    // With two rows queued below, this stack's pass orders them.
    (queue?.rowsBelow(stackName).length ?? 0) < 2
  ) {
    return false;
  }
  if (queue === undefined) return false;
  // A producer's pass runs after its deploy returned, so restore its async context (name scope,
  // AWS clients, regions).
  const inDeployScope = nested ? undefined : AsyncLocalStorage.snapshot();
  if (!nested) markHeldForConsumers(host);
  const runPass = (context: NestedCleanupContext): Promise<NestedCleanupOutcome> =>
    runQueuedNestedCleanup(engine, stackName, host, pass, context, removals);
  const abandon = (why: CleanupAbandonCause): number => {
    warnUnretriedReplacedDeletes(engine.replacementRun, engine.replacementDeps(), why);
    return why === 'failed' ? 0 : (removals?.keepAll(why) ?? 0);
  };
  if (
    queue.enqueue({
      stackName,
      ...(!nested && { producer: true as const }),
      run: (context) =>
        inDeployScope === undefined ? runPass(context) : inDeployScope(() => runPass(context)),
      abandon,
      fail: () => passCouldNotRun(engine, removals),
    })
  ) {
    return true;
  }
  const abandonedWith = queue.abandonedWith;
  if (abandonedWith === undefined) return false;
  warnUnretriedReplacedDeletes(engine.replacementRun, engine.replacementDeps(), abandonedWith);
  onKept?.(removals?.keepAll(abandonedWith) ?? 0);
  return true;
}

function passCouldNotRun(engine: DeployEngine, removals?: RemovalCleanup): NestedCleanupOutcome {
  const left = engine.replacementRun.deferredReplacedDeletes?.size ?? 0;
  warnUnretriedReplacedDeletes(engine.replacementRun, engine.replacementDeps(), 'cleanup-failed');
  return { updatePartial: left, deleteSkipped: removals?.keepAll('cleanup-failed') ?? 0 };
}

/**
 * Drop deleted entries from child state (conditionally): a stale one later deletes a name someone
 * else may hold.
 */
async function runQueuedNestedCleanup(
  engine: DeployEngine,
  stackName: string,
  host: Pick<StackState, 'supersededResources'>,
  pass: CleanupPass,
  context: NestedCleanupContext,
  removals: RemovalCleanup | undefined
): Promise<NestedCleanupOutcome> {
  const region = engine.stackRegion;
  const display = displayStackName(stackName);
  const kind = engine.options.parentStackInfo === undefined ? 'stack' : 'nested stack';
  const onSigint = (): void => {
    engine.interrupted = true;
    engine.interruptCause ??= 'user';
    engine.userInterrupted = true;
  };
  if (context.interrupted()) onSigint();
  process.on('SIGINT', onSigint);
  try {
    try {
      await engine.lockManager.acquireLockWithRetry(stackName, region, undefined, 'deploy');
    } catch (error) {
      engine.logger.warn(
        safeMsg`  ⚠ Could not lock ${kind} ${display} to delete its replaced resources: ${asIsMessage(describeAwsFailure(error).summary)}`
      );
      return passCouldNotRun(engine, removals);
    }
    try {
      let fresh: Awaited<ReturnType<DeployEngine['stateBackend']['getState']>>;
      try {
        fresh = await engine.stateBackend.getState(stackName, region);
      } catch (error) {
        engine.logger.warn(
          safeMsg`  ⚠ Could not read the state of ${kind} ${display} to delete its replaced resources: ${asIsMessage(describeAwsFailure(error).summary)}`
        );
        return passCouldNotRun(engine, removals);
      }
      if (fresh === null || fresh === undefined) {
        engine.logger.warn(
          safeMsg`  ⚠ The ${kind} ${display} has no state record any more: its replaced resources were not deleted`
        );
        return passCouldNotRun(engine, removals);
      }
      let read = fresh;
      const marking = removals === undefined ? undefined : new RemovalMarking(removals);
      const marker: Pick<StackState, 'destroyUnsettled'> = {
        ...(fresh.state.destroyUnsettled !== undefined && {
          destroyUnsettled: fresh.state.destroyUnsettled,
        }),
      };
      const unmarked =
        marking === undefined
          ? 0
          : await marking.start(
              marker,
              (logicalId, record) => sameRecord(fresh.state.resources, logicalId, record),
              async () => {
                const written = await persistDropped(
                  engine,
                  stackName,
                  fresh,
                  [],
                  [],
                  [],
                  new Map(),
                  () => marker.destroyUnsettled
                );
                if (written.saved === undefined)
                  throw written.failure ?? new Error('nothing was saved');
                read = written.saved;
              },
              engine.logger,
              stackName
            );
      const persisted = supersededResourcesOf(fresh.state);
      const stillOwed = (entry: SupersededResourceRecord): boolean =>
        persisted.some((row) => sameSuperseded(row, entry)) &&
        // Only a record of the same resource takes the copy back; another type shares the id.
        !isSupersededHeldBySameType(entry, read.state.resources);
      const run = engine.replacementRun;
      for (const [logicalId, entry] of run.deferredReplacedDeletes ?? []) {
        const recorded = run.supersededEntries.get(logicalId);
        if (recorded !== undefined && !stillOwed(recorded)) {
          run.deferredReplacedDeletes?.delete(logicalId);
          engine.logger.debug(
            safeMsg`Old ${logicalId} of ${kind} ${display} is no longer awaiting its delete; not deleting it`
          );
        } else if (
          recorded === undefined &&
          Object.values(read.state.resources).some(
            (record) =>
              typeof record === 'object' &&
              record !== null &&
              record.resourceType === entry.resourceType &&
              samePhysicalId(entry.resourceType, record.physicalId, entry.physicalId)
          )
        ) {
          // Never delete an id a same-type record now names (it is live); a different-type record
          // with that string does not hold it.
          run.deferredReplacedDeletes?.delete(logicalId);
          engine.logger.warn(
            safeMsg`  ⚠ Old ${logicalId} of ${kind} ${display} (${displayPhysicalId(entry.resourceType, entry.physicalId)}) was not deleted: a record of that stack names its physical id again, and cdkd never deletes an id a record names`
          );
        }
      }
      const before = supersededResourcesOf(host);
      const seeded = run.deferredReplacedDeletes?.size ?? 0;
      const counts: ProvisionCounts = {
        created: 0,
        updated: seeded,
        deleted: 0,
        skipped: 0,
        deleteSkipped: unmarked,
        updatePartial: 0,
        nestedUpdatePartial: 0,
      };
      const queued: QueuedRemovalMode = {
        counts,
        owed: (logicalId, record) => sameRecord(read.state.resources, logicalId, record),
        deleted: [],
        notOwed: [],
      };
      const refusedBefore = run.refusedOldCopies;
      // Its own scope from the state re-read under its lock: the caller's may be another stack's.
      await withStackAccessKeys(
        false,
        () => {
          recordStackAccessKeys(read.state);
          return pass(stillOwed, counts, queued, context.below);
        },
        undefined,
        keptAccessKeyWriter(engine.stateBackend, stackName, region)
      );
      // Before this stack's save, which records what they settled.
      await context.below?.runRest();
      counts.deleteSkipped += run.refusedOldCopies - refusedBefore;
      // Compare by key, not identity: a delete that failed may swap its row for one without the
      // owed snapshot.
      const after = supersededResourcesOf(host);
      const dropped = before.filter((entry) => !after.some((row) => sameSuperseded(row, entry)));
      const replaced = after.filter(
        (row) => !before.includes(row) && before.some((entry) => sameSuperseded(row, entry))
      );
      const rowsSettled = context.rowsSettled ?? new Map<string, number>();
      const unrecorded =
        dropped.length > 0 ||
        replaced.length > 0 ||
        queued.deleted.length > 0 ||
        rowsSettled.size > 0 ||
        marking?.started === true
          ? await persistDropped(
              engine,
              stackName,
              read,
              dropped,
              replaced,
              queued.deleted,
              rowsSettled,
              marking?.started === true ? (resources) => marking.markerNow(resources) : undefined
            )
          : { superseded: 0, removals: 0 };
      const listedAfter = unrecorded.superseded > 0 ? before : after;
      const copiesOwed = owedOldCopies({ supersededResources: before }, read.state.resources);
      // A copy whose awaited record this pass deleted is free now: the next deploy must retry it.
      const recordsAfter = { ...read.state.resources };
      if (unrecorded.removals === 0) {
        for (const { logicalId } of queued.deleted) delete recordsAfter[logicalId];
      }
      const copiesLeft = before.filter(
        (entry) =>
          !isSupersededHeld(entry, recordsAfter) &&
          stillOwed(entry) &&
          listedAfter.some((row) => sameSuperseded(row, entry))
      ).length;
      context.removalsSettled?.(
        stackName,
        queued.deleted.length -
          unrecorded.removals +
          queued.notOwed.length +
          (copiesOwed - copiesLeft)
      );
      return {
        updatePartial: counts.updatePartial + unrecorded.superseded,
        updatedToPartial: seeded - counts.updated,
        deleted: counts.deleted,
        deleteSkipped: counts.deleteSkipped + unrecorded.removals,
      };
    } finally {
      try {
        await engine.lockManager.releaseLock(stackName, region);
      } catch (error) {
        engine.logger.warn(
          safeMsg`Failed to release the lock of ${kind} ${display}: ${asIsMessage(describeAwsFailure(error).detail)}`
        );
      }
    }
  } finally {
    process.removeListener('SIGINT', onSigint);
  }
}

const sameSuperseded = sameSupersededEntry;

function sameRecord(
  resources: Record<string, ResourceState>,
  logicalId: string,
  record: ResourceState | undefined
): boolean {
  if (record === undefined || !Object.hasOwn(resources, logicalId)) return false;
  const now: unknown = resources[logicalId];
  return (
    typeof now === 'object' &&
    now !== null &&
    (now as ResourceState).physicalId === record.physicalId &&
    (now as ResourceState).resourceType === record.resourceType
  );
}

export const PERSIST_DROPPED_ATTEMPTS = 4;

async function persistDropped(
  engine: DeployEngine,
  stackName: string,
  fresh: { state: StackState; etag: string },
  dropped: readonly SupersededResourceRecord[],
  replaced: readonly SupersededResourceRecord[] = [],
  removed: ReadonlyArray<{ logicalId: string; record: ResourceState }> = [],
  rowsSettled: ReadonlyMap<string, number> = new Map(),
  markerAfter?: (resources: Record<string, ResourceState>) => StackState['destroyUnsettled']
): Promise<{
  superseded: number;
  removals: number;
  saved?: { state: StackState; etag: string };
  failure?: unknown;
}> {
  const region = engine.stackRegion;
  let current = fresh;
  for (let attempt = 1; ; attempt++) {
    const rows = current.state.supersededResources;
    let changed = false;
    const kept = !Array.isArray(rows)
      ? undefined
      : rows
          .filter(
            (row) =>
              !isSupersededResourceRecord(row) ||
              !dropped.some((entry) => sameSuperseded(row, entry))
          )
          .map((row) => {
            if (!isSupersededResourceRecord(row)) return row;
            const replacement = replaced.find((entry) => sameSuperseded(row, entry));
            if (
              replacement === undefined ||
              replacement.finalSnapshotIdentifier !== undefined ||
              row.finalSnapshotIdentifier === undefined
            ) {
              return row;
            }
            changed = true;
            const { finalSnapshotIdentifier: _taken, ...rest } = row;
            return rest;
          });
    const leaving = removed.filter(({ logicalId, record }) =>
      sameRecord(current.state.resources, logicalId, record)
    );
    const resources = { ...current.state.resources };
    for (const { logicalId } of leaving) delete resources[logicalId];
    let rowsChanged = false;
    for (const [row, count] of rowsSettled) {
      if (!Object.hasOwn(resources, row)) continue;
      const record: unknown = resources[row];
      if (typeof record !== 'object' || record === null) continue;
      const properties = withPendingChildDeletesSettled(
        (record as ResourceState).properties,
        count
      );
      if (properties === undefined) continue;
      resources[row] = { ...(record as ResourceState), properties };
      rowsChanged = true;
    }
    const rowsDropped = kept !== undefined && kept.length !== (rows as unknown[]).length;
    const marker = markerAfter?.(resources);
    const markerChanged =
      markerAfter !== undefined &&
      JSON.stringify(marker) !== JSON.stringify(current.state.destroyUnsettled);
    if (!rowsDropped && !changed && leaving.length === 0 && !rowsChanged && !markerChanged) {
      return { superseded: 0, removals: 0 };
    }
    const { supersededResources: _rows, ...rest } = current.state;
    const next: StackState = {
      ...rest,
      resources,
      ...stackInstanceIdCarriedFrom(rest),
      ...retiredNameGenerationsAfter(rest, leaving),
      ...(kept === undefined
        ? rows !== undefined && { supersededResources: rows }
        : kept.length > 0 && { supersededResources: kept }),
      lastModified: Date.now(),
    };
    if (markerAfter !== undefined) {
      if (marker === undefined) delete next.destroyUnsettled;
      else next.destroyUnsettled = marker;
    }
    let failure: unknown;
    carryReadOutputs(current.state);
    try {
      const etag = await engine.stateBackend.saveState(
        stackName,
        region,
        engine.withParentInfo(next),
        { expectedEtag: current.etag }
      );
      return { superseded: 0, removals: 0, saved: { state: next, etag } };
    } catch (error) {
      failure = error;
    }
    const again =
      attempt < PERSIST_DROPPED_ATTEMPTS && isEtagConflict(failure)
        ? await engine.stateBackend.getState(stackName, region).catch(() => null)
        : null;
    if (again === null || again === undefined) {
      const ids = [
        ...dropped.map(
          (entry) =>
            `${entry.logicalId} (${displayPhysicalId(entry.state.resourceType, entry.state.physicalId)})`
        ),
        ...leaving.map(
          ({ logicalId, record }) =>
            `${logicalId} (${displayPhysicalId(record.resourceType, record.physicalId)})`
        ),
      ].join(', ');
      const kind = engine.options.parentStackInfo === undefined ? 'stack' : 'nested stack';
      const why = asIsMessage(describeAwsFailure(failure).summary);
      if (ids !== '') {
        engine.logger.warn(
          safeMsg`  ⚠ Could not record in the state of ${kind} ${displayStackName(stackName)} (region ${region}) that these resources were deleted: ${ids}: ${why}. They stay listed there, and its next deploy sends their deletes again`
        );
      }
      if (rowsChanged) {
        engine.logger.warn(
          safeMsg`  ⚠ Could not record in the state of ${kind} ${displayStackName(stackName)} (region ${region}) that its nested stacks' removed resources were deleted: ${why}. Its next deploy re-runs those nested stacks once`
        );
      }
      return { superseded: dropped.length, removals: leaving.length, failure };
    }
    current = again;
  }
}

function isEtagConflict(error: unknown): boolean {
  for (let link = error, depth = 0; link !== undefined && link !== null && depth < 5; depth++) {
    if (isConditionFailure(link)) return true;
    link = (link as { cause?: unknown }).cause;
  }
  return false;
}

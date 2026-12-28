import { owedDeleteContext } from '../../state/unsettled-properties.js';
import type { ResourceProvider, ResourceUpdateResult } from '../../types/resource.js';
import type { ResourceState, StackState, SupersededResourceRecord } from '../../types/state.js';
import {
  oldCopyGoneCause,
  unrecordedOldCopyRemedy,
  untrackedOldCopyNote,
} from '../old-copy-mismatch.js';
import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { protectionRefusalNote } from '../../provisioning/protection-refusal.js';
import { replacementDeletePolicy } from '../../provisioning/final-snapshot.js';
import { displaySafe } from '../../utils/display-safe.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import {
  addSuperseded,
  canRecordSuperseded,
  namesSameResource,
  removeSuperseded,
  supersededResourcesOf,
  supersededKeptRemedy,
} from '../superseded-resources.js';
import type { RecordedSecretValues } from '../secret-redaction.js';
import { replayStackMask, withReplayDeletePrinting } from './replay-scope.js';
import { convertDeleteBag } from '../scalar-coerce.js';
import { safe, shownLogicalId, throwIfDeleteSkipped } from './messages.js';
import { deleteWithRollbackRetry } from './replay-retry.js';
import type { MaskerFn } from '../../provisioning/masked-retry-logger.js';
import type { RollbackExecutorContext, RollbackReplayResult } from './types.js';
import { keepRetainedAccessKeys } from '../stack-access-keys.js';

interface MovedIdCleanup {
  readonly logicalId: string;
  readonly sent: ResourceState;
  readonly provider: ResourceProvider;
  readonly provisionedBy: 'sdk' | 'cc-api' | undefined;
  readonly superseded: SupersededResourceRecord | undefined;
  readonly secrets: RecordedSecretValues;
  readonly mask: MaskerFn;
}

/** Records the replay dropped from state while their resource stays live in AWS. */
export type LeftLiveReaders = Array<{ readonly logicalId: string; readonly record: ResourceState }>;

export interface MovedIdCleanupQueue {
  readonly pending: MovedIdCleanup[];
  /** Moved-off copies whose delete this queue sent and AWS did not complete. */
  readonly undeleted: ResourceState[];
  readonly leftLiveReaders: LeftLiveReaders;
  readonly listedCopies: (() => readonly SupersededResourceRecord[]) | undefined;
  readonly onSuperseded: ((entry: SupersededResourceRecord) => void) | undefined;
  readonly onSupersededSettled: ((entry: SupersededResourceRecord) => unknown) | undefined;
  /** The entries the run's saves list for `state`'s resource, loaded ones included. */
  readonly supersededNaming?: ((state: ResourceState) => SupersededResourceRecord[]) | undefined;
}

export function newMovedIdCleanupQueue(hooks: {
  onSuperseded?: ((entry: SupersededResourceRecord) => void) | undefined;
  onSupersededSettled?: ((entry: SupersededResourceRecord) => unknown) | undefined;
  supersededNaming?: ((state: ResourceState) => SupersededResourceRecord[]) | undefined;
  listedCopies?: (() => readonly SupersededResourceRecord[]) | undefined;
  leftLiveReaders?: LeftLiveReaders | undefined;
}): MovedIdCleanupQueue {
  return {
    pending: [],
    undeleted: [],
    leftLiveReaders: hooks.leftLiveReaders ?? [],
    listedCopies: hooks.listedCopies,
    onSuperseded: hooks.onSuperseded,
    onSupersededSettled: hooks.onSupersededSettled,
    supersededNaming: hooks.supersededNaming,
  };
}

// Keyed by the run's superseded host: an older segment's cleanup must see what a newer one left.
const leftLiveByHost = new WeakMap<object, LeftLiveReaders>();

/**
 * One queue per segment: an id a --revert-failed update moved off is deleted only once no completed
 * op still to revert can read it.
 */
export function segmentCleanupOptions(
  shared: boolean,
  host: Pick<StackState, 'supersededResources'>,
  /**
   * Settled entries must leave `base` too, or the save carries them and the next deploy re-sends
   * Delete.
   */
  base?: Pick<StackState, 'supersededResources'>
): {
  onSuperseded: (entry: SupersededResourceRecord) => void;
  onSupersededSettled: (entry: SupersededResourceRecord) => boolean;
  supersededNaming: (state: ResourceState) => SupersededResourceRecord[];
  listedCopies: () => SupersededResourceRecord[];
  leftLiveReaders: LeftLiveReaders;
  movedIdCleanups?: MovedIdCleanupQueue;
} {
  let leftLiveReaders = leftLiveByHost.get(host);
  if (leftLiveReaders === undefined) leftLiveByHost.set(host, (leftLiveReaders = []));
  const lists = base === undefined ? [host] : [host, base];
  const listedCopies = (): SupersededResourceRecord[] => [
    ...new Set(lists.flatMap((list) => supersededResourcesOf(list))),
  ];
  const hooks = {
    supersededNaming: (state: ResourceState) =>
      lists.flatMap((list) =>
        supersededResourcesOf(list).filter((own) => namesSameResource(own.state, state))
      ),
    onSuperseded: (entry: SupersededResourceRecord) => addSuperseded(host, entry),
    onSupersededSettled: (entry: SupersededResourceRecord) => {
      let removed = false;
      for (const list of lists) {
        for (const own of supersededResourcesOf(list)) {
          if (!namesSameResource(own.state, entry.state)) continue;
          removeSuperseded(list, own);
          removed = true;
        }
      }
      return removed;
    },
  };
  return shared
    ? {
        ...hooks,
        listedCopies,
        leftLiveReaders,
        movedIdCleanups: newMovedIdCleanupQueue({ ...hooks, listedCopies, leftLiveReaders }),
      }
    : { ...hooks, listedCopies, leftLiveReaders };
}

function stringLeaves(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (typeof value !== 'object' || value === null) return [];
  return Object.values(value).flatMap(stringLeaves);
}

// Any containment keeps the id: a needless keep costs a warning, a wrong delete a resource.
function readsMovedId(record: unknown, logicalId: string, needles: readonly string[]): boolean {
  if (typeof record !== 'object' || record === null) return false;
  const { dependencies, properties } = record as Partial<ResourceState>;
  if (!Array.isArray(dependencies) || !dependencies.includes(logicalId)) return false;
  return stringLeaves(properties).some((leaf) => needles.some((needle) => leaf.includes(needle)));
}

// An array index is a number in the path, so `['x']` and `{ 0: 'x' }` stay apart.
function leavesByPath(
  value: unknown,
  path: ReadonlyArray<string | number> = []
): Array<[string, string]> {
  if (typeof value === 'string') return [[JSON.stringify(path), value]];
  if (Array.isArray(value)) return value.flatMap((v, i) => leavesByPath(v, [...path, i]));
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([key, v]) => leavesByPath(v, [...path, key]));
}

function movedIdNeedles(
  logicalId: string,
  moved: Pick<ResourceState, 'physicalId' | 'attributes'>,
  stateResources: Record<string, ResourceState>
): string[] {
  const reverted = new Map(
    leavesByPath(
      Object.hasOwn(stateResources, logicalId) ? stateResources[logicalId]?.attributes : undefined
    )
  );
  return [
    moved.physicalId,
    ...leavesByPath(moved.attributes)
      .filter(([path, value]) => reverted.get(path) !== value)
      .map(([, value]) => value),
  ].filter((needle) => typeof needle === 'string' && needle.trim() !== '');
}

/**
 * The logical ids whose live resource may still read the id `logicalId` moved off (`moved`): a
 * record in state, a listed copy, or a resource the replay left in AWS and dropped from state,
 * whose properties hold that id anywhere (a join may prefix it) or an attribute the revert changed.
 */
export function movedIdReaders(
  logicalId: string,
  moved: Pick<ResourceState, 'physicalId' | 'attributes'>,
  stateResources: Record<string, ResourceState>,
  listed: readonly SupersededResourceRecord[],
  leftLive: LeftLiveReaders
): string[] {
  const needles = movedIdNeedles(logicalId, moved, stateResources);
  if (needles.length === 0) return [];
  const readers = [
    ...Object.entries(stateResources).map(([id, record]) => ({ id, record })),
    ...listed.map((row) => ({ id: row.logicalId, record: row.state })),
    ...leftLive.map((left) => ({ id: left.logicalId, record: left.record })),
  ].filter(({ id, record }) => id !== logicalId && readsMovedId(record, logicalId, needles));
  return [...new Set(readers.map(({ id }) => id))].sort();
}

// A reader's own moved-off copy goes first, so the id it read is no longer kept for it.
function dependentsFirst(entries: readonly MovedIdCleanup[]): MovedIdCleanup[] {
  const out: MovedIdCleanup[] = [];
  let left = [...entries];
  while (left.length > 0) {
    const ready = left.filter(
      (entry) =>
        !left.some(
          (other) =>
            other !== entry &&
            Array.isArray(other.sent.dependencies) &&
            other.sent.dependencies.includes(entry.logicalId)
        )
    );
    const take = ready.length > 0 ? ready : [left[0]!];
    out.push(...take);
    left = left.filter((entry) => !take.includes(entry));
  }
  return out;
}

/**
 * Retain (and Snapshot without --skip-final-snapshot) keeps the old id; else record it superseded
 * BEFORE the delete.
 */
export async function queueMovedIdCleanup(
  queue: MovedIdCleanupQueue | undefined,
  scope: {
    ctx: Pick<RollbackExecutorContext, 'logger' | 'skipFinalSnapshot'>;
    result: Pick<RollbackReplayResult, 'warnings'>;
    mask: MaskerFn;
    stateResources: Record<string, ResourceState>;
  },
  op: { logicalId: string },
  sent: ResourceState,
  answer: Pick<ResourceUpdateResult, 'oldPhysicalIdLeftForCleanup'> | undefined,
  route: {
    provider: ResourceProvider;
    provisionedBy: 'sdk' | 'cc-api' | undefined;
    secrets: RecordedSecretValues;
  }
): Promise<void> {
  const { logicalId } = op;
  const { mask } = scope;
  if (queue === undefined || answer?.oldPhysicalIdLeftForCleanup !== true) return;
  if (scope.stateResources[logicalId]?.physicalId === sent.physicalId) return;
  const shown = displaySafe(mask(String(displayPhysicalId(sent.resourceType, sent.physicalId))));
  const policy = sent.updateReplacePolicy;
  if (policy === 'Retain') {
    queue.leftLiveReaders.push({ logicalId, record: sent });
    await keepRetainedAccessKeys(sent.resourceType, logicalId, sent.physicalId);
    scope.ctx.logger.info(
      mask(
        `  Rollback: ${safe(logicalId)} has UpdateReplacePolicy: Retain — the physical id it ` +
          `moved off (${shown}) is not sent a Delete and is no longer tracked by cdkd`
      )
    );
    return;
  }
  if (policy === 'Snapshot' && scope.ctx.skipFinalSnapshot !== true) {
    queue.leftLiveReaders.push({ logicalId, record: sent });
    scope.ctx.logger.warn(
      mask(
        `  ⚠ Rollback: ${safe(logicalId)} has UpdateReplacePolicy: Snapshot, which a custom ` +
          `resource cannot take — the physical id it moved off (${shown}) is not sent a Delete ` +
          `and is no longer tracked by cdkd`
      )
    );
    scope.result.warnings++;
    return;
  }
  const record = canRecordSuperseded(sent, {});
  const superseded: SupersededResourceRecord | undefined =
    record && queue.onSuperseded !== undefined
      ? {
          logicalId,
          supersededAt: Date.now(),
          state: sent,
          ...((policy === 'Delete' || policy === 'RetainExceptOnCreate') && {
            updateReplacePolicy: policy,
          }),
        }
      : undefined;
  if (superseded !== undefined) queue.onSuperseded?.(superseded);
  queue.pending.push({
    logicalId,
    sent,
    provider: route.provider,
    provisionedBy: route.provisionedBy,
    superseded,
    secrets: route.secrets,
    mask,
  });
  scope.ctx.logger.info(
    mask(
      `  Rollback: ${safe(logicalId)} moved off ${shown}, which is sent a Delete once the ` +
        `rollback completes, unless another resource still reads it`
    )
  );
}

interface CleanupScope {
  stateResources: Record<string, ResourceState>;
  stackName: string;
  ctx: RollbackExecutorContext;
  result: RollbackReplayResult;
  afterOp: ((logicalId: string) => Promise<void> | void) | undefined;
}

export async function runMovedIdCleanups(
  queue: MovedIdCleanupQueue,
  scope: CleanupScope & { interrupted: boolean }
): Promise<void> {
  await runCleanupEntries(dependentsFirst(queue.pending.splice(0)), queue, scope);
}

/** A record the replay has yet to write, or to replay from: its current or its old version. */
export type UnreplayedRecord = { readonly logicalId: string; readonly record: unknown };

// Ahead of the end only what the end would send too: no holder, no reader, no pending dependent,
// and no record still to be replayed that holds or reads the id.
function sendableNow(
  entry: MovedIdCleanup,
  queue: MovedIdCleanupQueue,
  scope: CleanupScope,
  unreplayed: readonly UnreplayedRecord[]
): boolean {
  const { logicalId, sent } = entry;
  const { stateResources, ctx } = scope;
  const holds = (record: unknown): boolean =>
    typeof record === 'object' &&
    record !== null &&
    (record as Partial<ResourceState>).physicalId === sent.physicalId;
  if (
    queue.pending.some(
      (other) =>
        other !== entry &&
        ((Array.isArray(other.sent.dependencies) && other.sent.dependencies.includes(logicalId)) ||
          namesSameResource(other.sent, sent))
    )
  ) {
    return false;
  }
  // Settling this entry drops every listed row naming the same resource, an undeleted one's too.
  if (queue.undeleted.some((copy) => namesSameResource(copy, sent))) return false;
  if (Object.values(stateResources).some(holds)) return false;
  const listed = queue.listedCopies?.() ?? ctx.supersededResources ?? [];
  if (movedIdReaders(logicalId, sent, stateResources, listed, queue.leftLiveReaders).length > 0) {
    return false;
  }
  const needles = movedIdNeedles(logicalId, sent, stateResources);
  return !unreplayed.some(
    ({ logicalId: id, record }) =>
      holds(record) || (id !== logicalId && readsMovedId(record, logicalId, needles))
  );
}

/**
 * Sends each queued delete that is sendable now, one at a time, so a later step's reader check
 * no longer counts a moved-off copy this replay deleted.
 */
export async function runReadyMovedIdCleanups(
  queue: MovedIdCleanupQueue,
  scope: CleanupScope & {
    isInterrupted: () => boolean;
    unreplayed: readonly UnreplayedRecord[];
  }
): Promise<void> {
  for (;;) {
    if (scope.isInterrupted()) return;
    const entry = queue.pending.find((e) => sendableNow(e, queue, scope, scope.unreplayed));
    if (entry === undefined) return;
    queue.pending.splice(queue.pending.indexOf(entry), 1);
    await runCleanupEntries([entry], queue, { ...scope, interrupted: false });
  }
}

async function runCleanupEntries(
  entries: readonly MovedIdCleanup[],
  queue: MovedIdCleanupQueue,
  scope: CleanupScope & { interrupted: boolean }
): Promise<void> {
  const { stateResources, stackName, ctx, result, afterOp } = scope;
  const { logger } = ctx;
  for (const entry of entries) {
    const { logicalId, sent, mask, superseded } = entry;
    const shown = displaySafe(mask(String(displayPhysicalId(sent.resourceType, sent.physicalId))));
    const untracked = (why: string): void => {
      ctx.recordEvent?.({
        eventType: 'ROLLBACK_RESOURCE_SUCCEEDED',
        stackName,
        operation: 'UPDATE',
        logicalId,
        resourceType: sent.resourceType,
        ...(entry.provisionedBy && { provisionedBy: entry.provisionedBy }),
        physicalId: sent.physicalId,
        reason: mask(
          `The rollback moved ${logicalId} off ${shown}, which ${why}; it is no longer ` +
            `tracked by cdkd.`
        ),
      });
    };
    if (scope.interrupted) {
      logger.warn(
        mask(
          `  Rollback: the physical id ${safe(logicalId)} moved off (${shown}) was not sent its ` +
            `Delete: the rollback was interrupted. ` +
            (superseded !== undefined
              ? `${supersededKeptRemedy('not-sent')}.`
              : `It is no longer tracked by cdkd; delete what the handler made under it manually.`)
        )
      );
      result.warnings++;
      if (superseded === undefined) untracked('was not sent its Delete (interrupted)');
      continue;
    }
    const settle = async (): Promise<void> => {
      if (superseded === undefined) return;
      queue.onSupersededSettled?.(superseded);
      try {
        await afterOp?.(logicalId);
      } catch (saveError) {
        logger.warn(
          mask(
            `  Rollback: saving state after settling the physical id ${safe(logicalId)} moved ` +
              `off (${shown}) failed: ${displaySafe(describeAwsFailure(saveError).detail)}`
          )
        );
        result.warnings++;
      }
    };
    const holder = Object.entries(stateResources).find(
      ([, record]) =>
        typeof record === 'object' && record !== null && record.physicalId === sent.physicalId
    )?.[0];
    if (holder !== undefined) {
      logger.warn(
        mask(
          `  Rollback: the physical id ${safe(logicalId)} moved off (${shown}) is not sent a ` +
            `Delete: ${safe(holder)} records the same physical id, and cdkd never ` +
            `deletes an id a record names`
        )
      );
      result.warnings++;
      await settle();
      continue;
    }
    const readers = movedIdReaders(
      logicalId,
      sent,
      stateResources,
      queue.listedCopies?.() ?? ctx.supersededResources ?? [],
      queue.leftLiveReaders
    );
    if (readers.length > 0) {
      const named = readers.map((id) => safe(id)).join(', ');
      logger.warn(
        mask(
          `  ⚠ Rollback: the physical id ${safe(logicalId)} moved off (${shown}) is not sent a ` +
            `Delete: ${named} still ${readers.length === 1 ? 'reads' : 'read'} it. ` +
            (superseded !== undefined
              ? `${supersededKeptRemedy('not-sent')}.`
              : `It is no longer tracked by cdkd; delete what the handler made under it manually ` +
                `once nothing reads it.`)
        )
      );
      result.warnings++;
      if (superseded === undefined) untracked(`was not sent its Delete while ${named} read it`);
      continue;
    }
    let deleted = false;
    try {
      const sentProperties = await convertDeleteBag(
        sent.resourceType,
        sent.properties,
        [entry.secrets, ctx.logOnlyNeedlesFor?.(logicalId)],
        sent
      );
      const sendOutcome = () =>
        withReplayDeletePrinting(
          {
            ctx,
            op: { logicalId, changeType: 'UPDATE', resourceType: sent.resourceType },
            secrets: entry.secrets,
          },
          () =>
            entry.provider.delete(logicalId, sent.physicalId, sent.resourceType, sentProperties, {
              expectedRegion: ctx.region,
              maskStackSecretNames: replayStackMask({
                ctx,
                op: { logicalId },
                secrets: entry.secrets,
              }),
              deletionPolicy: replacementDeletePolicy(sent.updateReplacePolicy),
              supersededCopy: true,
              recordedAttributes: sent.attributes,
              recordedCreateOnlyDrops: sent.acceptedCreateOnlyDrops,
              recordedNoEchoLeaves: sent.noEchoLeaves,
              recordedTypedPayloadLeaves: sent.typedPayloadLeaves,
              recordedCustomResourceStackId: sent.customResourceStackId,
              ...owedDeleteContext(sent),
              maskSecrets: mask,
            })
        );
      const outcome = await deleteWithRollbackRetry(entry.provider, sendOutcome, logicalId, {
        logger,
        isInterrupted: undefined,
        mask,
      });
      throwIfDeleteSkipped(
        outcome,
        logicalId,
        sent.physicalId,
        'while deleting the physical id the rollback moved off',
        {
          ctx,
          stackName,
          resourceType: sent.resourceType,
          provisionedBy: entry.provisionedBy,
          mask,
        }
      );
      deleted = true;
    } catch (deleteError) {
      const goneCause = oldCopyGoneCause(deleteError, sent.resourceType);
      if (goneCause !== undefined) {
        logger.warn(
          mask(
            `  ⚠ Rollback: the ${sent.resourceType} ${shownLogicalId(logicalId)} moved off (${shown}) ` +
              `was not deleted: ${goneCause}. ${untrackedOldCopyNote(sent.resourceType)}`
          )
        );
        result.warnings++;
        await settle();
        continue;
      }
      logger.warn(
        mask(
          `  Rollback: ${shownLogicalId(logicalId)} was restored, but deleting the physical id ` +
            `it moved off (${shown}) failed: ${displaySafe(describeAwsFailure(deleteError).detail)}${protectionRefusalNote(deleteError, sent.physicalId)}. ` +
            (superseded !== undefined
              ? `${supersededKeptRemedy({ error: deleteError, resourceType: sent.resourceType, physicalId: sent.physicalId })}.`
              : `${unrecordedOldCopyRemedy(deleteError, 'It is no longer tracked by cdkd; delete what the handler made under it manually')}.`)
        )
      );
      result.warnings++;
      queue.undeleted.push(sent);
      if (superseded === undefined) untracked('its Delete did not complete');
    }
    if (deleted) {
      logger.info(mask(`  ✓ Rollback: ${safe(logicalId)}'s old physical id (${shown}) deleted`));
      await settle();
    }
  }
}

import { leavingSharedIds } from '../same-id-holder.js';
import { assertCrossRunIdentitySent } from './recreated-copy-vouch.js';
import { oldCopyGoneCause } from '../old-copy-mismatch.js';
import type { ResourceProvider } from '../../types/resource.js';
import type { ResourceState } from '../../types/state.js';
import type { FailedOperation } from './types.js';
import { CdkdError } from '../../utils/error-handler.js';
import { safeMsg } from '../../utils/display-safe.js';
import { markDeleteChangedNothing } from '../../provisioning/delete-started.js';
import { markNonRetryable } from '../retryable-errors.js';
import { ATTEMPTING, shownLogicalId } from './messages.js';
import { attemptHolds } from './attempt-reads.js';
import { currentAttemptGuard } from './attempt-guard.js';
import { deleteWithRollbackRetry } from './replay-retry.js';
import { withReplayDeletePrinting } from './replay-scope.js';
import { markedReplayDelete, type ReplayDeleteMarks } from './replay-delete-marks.js';
import {
  holdingEntries,
  leftLiveCopyReaders,
  aliasesOf,
  movedIdReaders,
  namesCopy,
  provesCopy,
  type CopyRef,
  type LeftLiveReader,
  type MovedIdCleanupQueue,
} from './replay-moved-id-cleanup.js';

/**
 * What a rollback delete removes. `new-copy` and `readopt`: a replacement's new copy; `created`: a
 * rolled-back CREATE; `moved-off`: the id a custom resource's revert moved off; `recreate-leftover`
 * and `failed-create`: what a failed create made, which no record names. `kept-copy`: a new copy a
 * re-adopt listed in the saved state and deletes after the cleanup, which no record names.
 */
export type GatedDeleteKind =
  | 'new-copy'
  | 'readopt'
  | 'kept-copy'
  | 'created'
  | 'moved-off'
  | 'in-update-old'
  | 'recreate-leftover'
  | 'failed-create';

export interface GatedDeleteTarget {
  readonly kind: GatedDeleteKind;
  readonly logicalId: string;
  readonly physicalId: string;
  readonly resourceType: string;
  /** The copy's bag, which scopes an id some types share (`namesSameResource`); else the send's. */
  readonly properties?: Record<string, unknown> | undefined;
  /** The copy's route, which tells apart a Glue connection id the two routes spell alike. */
  readonly provisionedBy?: 'sdk' | 'cc-api' | undefined;
  /**
   * The logical ids the copy's record names, which the state may no longer hold; `undefined` where
   * no record names them.
   */
  readonly dependencies?: readonly string[] | undefined;
  /** `moved-off`: the record that held the id, whose attributes the revert changed. */
  readonly record?: Pick<ResourceState, 'physicalId' | 'attributes'> | undefined;
  /** `moved-off`: the record the revert restored; an attribute it shares is no needle. */
  readonly restored?: Pick<ResourceState, 'attributes'> | undefined;
}

/** The run's left-live registry and the cleanup's queue: every queue of a run shares the first. */
export type DeleteRegistry = Pick<MovedIdCleanupQueue, 'leftLiveReaders' | 'pending'> &
  Partial<Pick<MovedIdCleanupQueue, 'records' | 'listedCopies' | 'listedSince'>>;

export const EMPTY_DELETE_REGISTRY: DeleteRegistry = { leftLiveReaders: [], pending: [] };

export interface RegistryHolders {
  /** Copies this run left live in AWS, recorded nowhere, that read the target. */
  readonly leftLive: readonly string[];
  /** Moved-off ids still queued for the cleanup that read the target. */
  readonly queued: readonly string[];
  /** Failed UPDATEs whose attempt may read the target and whose revert has not landed. */
  readonly attempting: readonly string[];
}

/**
 * The one registry verdict of every rollback delete. A new copy or a created resource is read by
 * dependency, copies a policy kept, attempts and saved reads aside, but not a saved read of a copy
 * a failure left (CloudFormation deletes under a Retain-kept reader); every kind by a failed
 * UPDATE whose revert has not landed (`attempting`); a moved-off id, or the copy a
 * revert's in-update replacement deletes, by `movedIdReaders`; what a failed create made likewise
 * by dependency.
 */
export function registryHolders(
  target: GatedDeleteTarget,
  registry: DeleteRegistry
): RegistryHolders {
  const holding = holdingEntries(registry);
  switch (target.kind) {
    case 'new-copy':
    case 'readopt':
    case 'kept-copy':
    case 'created':
    case 'recreate-leftover':
    case 'failed-create':
      return leftLiveCopyReaders(registry, copyOf(target));
    case 'moved-off':
    case 'in-update-old': {
      const attempts = holding.filter(attemptHolds);
      // A provider's own in-update replacement is a new copy's delete to CloudFormation: a copy a
      // policy left, an attempt or a saved read does not hold it, but a saved failure's copy does.
      const leftLiveReaders =
        target.kind === 'moved-off'
          ? holding.filter((r) => r.revertOf === undefined)
          : holding.filter(
              (r) =>
                r.attempt === undefined &&
                (r.saved === undefined || r.failed === true) &&
                r.byPolicy === undefined &&
                r.waiting === undefined
            );
      const moved = { ...(target.record ?? { physicalId: target.physicalId }), ...copyOf(target) };
      const aliases = aliasesOf(registry, copyOf(target));
      // A queued moved-off id is a copy left live until the cleanup decides it: read like one.
      const queuedCopies = registry.pending.map((p) => ({
        logicalId: p.logicalId,
        record: p.sent,
      }));
      const restored: Record<string, ResourceState> =
        target.restored === undefined
          ? {}
          : {
              [target.logicalId]: {
                physicalId: '',
                resourceType: '',
                properties: {},
                ...target.restored,
              },
            };
      return {
        leftLive: [
          ...new Set([
            ...movedIdReaders(target.logicalId, moved, restored, [], leftLiveReaders, aliases),
            // A provider's own delete has no listed-reader check of its own: a listed copy holds.
            ...(target.kind === 'in-update-old'
              ? movedIdReaders(
                  target.logicalId,
                  moved,
                  restored,
                  registry.listedCopies?.() ?? [],
                  [],
                  aliases,
                  registry.listedSince
                )
              : []),
          ]),
        ].sort(),
        queued: movedIdReaders(
          target.logicalId,
          moved,
          restored,
          [],
          [
            ...queuedCopies,
            ...(target.kind === 'moved-off' ? [] : holding.filter((r) => r.waiting === true)),
          ],
          aliases
        ),
        attempting: movedIdReaders(target.logicalId, moved, restored, [], attempts, aliases),
      };
    }
  }
}

const copyOf = (target: GatedDeleteTarget): CopyRef & { logicalId: string } => ({
  logicalId: target.logicalId,
  physicalId: target.physicalId,
  resourceType: target.resourceType,
  properties: target.properties ?? {},
  ...(target.provisionedBy !== undefined && { provisionedBy: target.provisionedBy }),
});

type RemovalListener = (logicalId: string, copy: CopyRef) => void;

const removalListeners = new WeakMap<object, RemovalListener[]>();

/**
 * Told of every copy a gated delete removed, by the registry's shared readers; returns the
 * unsubscribe. A copy found gone under an id another resource may hold now is not told.
 */
export function onCopyRemoved(registry: DeleteRegistry, listener: RemovalListener): () => void {
  const listeners = removalListeners.get(registry.leftLiveReaders) ?? [];
  listeners.push(listener);
  removalListeners.set(registry.leftLiveReaders, listeners);
  return () => {
    const at = listeners.indexOf(listener);
    if (at >= 0) listeners.splice(at, 1);
  };
}

/**
 * The only removal from the registry: AWS no longer holds that copy. Its own logical id's entry of
 * that id and type goes; another logical id's only on a proven scope (`provesCopy`), unless
 * `ownOnly`.
 */
function retire(
  registry: DeleteRegistry,
  target: CopyRef & { readonly logicalId: string },
  ownOnly = false
): void {
  for (let i = registry.leftLiveReaders.length - 1; i >= 0; i--) {
    const r = registry.leftLiveReaders[i]!;
    if (r.attempt !== undefined || (r.saved !== undefined && r.failed === undefined)) continue;
    // A saved failure's read goes with the copy it names, which only its own logical id records.
    if (r.saved !== undefined && r.logicalId !== target.logicalId) continue;
    const gone =
      r.logicalId === target.logicalId
        ? namesCopy(r.record, target)
        : !ownOnly && provesCopy(r.record, target);
    if (gone) registry.leftLiveReaders.splice(i, 1);
  }
}

/**
 * The one removal that is no delete: `op`'s revert landed whole (`reverted`), so AWS holds its
 * previous record, which state carries, and no attempt of its logical id. Those attempt-reads
 * entries go, and, when the revert wrote that resource back (`wroteBack`), a read an earlier pass
 * saved for it; nothing else.
 */
export function settleRevertedAttempt(
  registry: Pick<DeleteRegistry, 'leftLiveReaders'>,
  op: Pick<FailedOperation, 'logicalId' | 'physicalId' | 'resourceType' | 'previousState'>,
  reverted: boolean,
  wroteBack = false
): void {
  if (!reverted) return;
  const resource = {
    physicalId: typeof op.physicalId === 'string' ? op.physicalId : '',
    resourceType: op.resourceType,
    properties: op.previousState?.properties ?? {},
  };
  const reverts = (r: LeftLiveReader): boolean =>
    r.logicalId === op.logicalId &&
    (r.revertOf !== undefined ||
      (wroteBack && r.saved === true && r.failed === true && namesCopy(r.record, resource)));
  for (let i = registry.leftLiveReaders.length - 1; i >= 0; i--) {
    const r = registry.leftLiveReaders[i]!;
    if (reverts(r)) {
      registry.leftLiveReaders.splice(i, 1);
    }
  }
}

/** A delete answered gone (NotFound), or a provider's own replacement deleted the old copy. */
export function confirmGone(registry: DeleteRegistry, logicalId: string, target: CopyRef): void {
  retire(registry, { ...target, logicalId });
}

/** Only a delete that removed the copy: not a skip, a hand-over, or a part left in place. */
export function confirmsRemoval(answer: DeleteAnswer): boolean {
  if (answer === undefined) return true;
  return (
    answer.outcome === 'deleted' && answer.leftInPlace === undefined && answer.handedOver !== true
  );
}

export function holdsAny(holders: RegistryHolders): boolean {
  return holders.leftLive.length > 0 || holders.queued.length > 0 || holders.attempting.length > 0;
}

export const ROLLBACK_DELETE_HELD = 'ROLLBACK_DELETE_HELD';

export function isDeleteHeld(error: unknown): boolean {
  return error instanceof CdkdError && error.code === ROLLBACK_DELETE_HELD;
}

/** A refusal the gate raises before anything is sent: a failed delete to every caller. */
export function deleteHeldError(target: GatedDeleteTarget, holders: RegistryHolders): CdkdError {
  const { leftLive, queued, attempting } = holders;
  const parts = [
    ...(leftLive.length === 0
      ? []
      : [
          safeMsg`${leftLive.map(shownLogicalId).join(', ')}, left in AWS by this rollback without a record, still ${leftLive.length === 1 ? 'reads' : 'read'} it`,
        ]),
    ...(queued.length === 0
      ? []
      : [
          safeMsg`${queued.map(shownLogicalId).join(', ')}, ${queued.length === 1 ? 'an unlisted id' : 'unlisted ids'} this rollback moved off and has not decided yet, may still read it`,
        ]),
    ...(attempting.length === 0
      ? []
      : [
          safeMsg`${attempting.map(shownLogicalId).join(', ')}, ` +
            `${ATTEMPTING}, may still use it`,
        ]),
  ];
  return markDeleteChangedNothing(
    markNonRetryable(
      new CdkdError(
        safeMsg`the rollback did not send the Delete of ${shownLogicalId(target.logicalId)}: ${parts.join('; ')}`,
        ROLLBACK_DELETE_HELD
      )
    )
  );
}

type DeleteContext = NonNullable<Parameters<ResourceProvider['delete']>[4]>;
type DeleteAnswer = Awaited<ReturnType<ResourceProvider['delete']>>;

export interface GatedDeleteRequest {
  readonly target: GatedDeleteTarget;
  readonly registry: DeleteRegistry;
  readonly provider: ResourceProvider;
  readonly resourceType: string;
  readonly properties: Record<string, unknown> | undefined;
  readonly context: DeleteContext;
  readonly printing: Parameters<typeof withReplayDeletePrinting>[0];
  readonly retry: Parameters<typeof deleteWithRollbackRetry>[3];
  /** The replay's delete marker; omit for an id no record names. */
  readonly marks?: { readonly marks: ReplayDeleteMarks | undefined } | undefined;
  /** Before each send, e.g. `ctx.noteSending`. */
  readonly beforeSend?: (() => void) | undefined;
}

/**
 * The only provider delete of the rollback executor. It reads the registry when the send starts,
 * before any marker or attempt: a decision made earlier (a deferred delete, a flush) never sends
 * under a reader noted since.
 */
export function gatedDeleteSend(req: GatedDeleteRequest): () => Promise<DeleteAnswer> {
  const { registry, provider } = req;
  const target = { ...req.target, properties: req.target.properties ?? req.properties };
  const refuseIfHeld = (): void => {
    const holders = registryHolders(target, registry);
    if (holdsAny(holders)) throw deleteHeldError(target, holders);
  };
  // Async so a refusal rejects like any failed send.
  const attempt = async (): Promise<DeleteAnswer> => {
    assertCrossRunIdentitySent(target, req.resourceType, req.context);
    req.beforeSend?.();
    return await withReplayDeletePrinting(req.printing, () =>
      leavingSharedIds(provider, target).delete(
        target.logicalId,
        target.physicalId,
        req.resourceType,
        req.properties,
        req.context
      )
    );
  };
  const retried = (): Promise<DeleteAnswer> =>
    deleteWithRollbackRetry(provider, attempt, target.logicalId, req.retry);
  return async () => {
    refuseIfHeld();
    try {
      await currentAttemptGuard()?.admit({
        logicalId: target.logicalId,
        physicalId: target.physicalId,
        resourceType: req.resourceType,
        properties: [target.properties],
        kind: 'delete',
      });
    } catch (error) {
      throw markDeleteChangedNothing(error);
    }
    let answer: DeleteAnswer;
    try {
      answer =
        req.marks === undefined
          ? await retried()
          : await markedReplayDelete(req.marks.marks, target.logicalId, retried);
    } catch (error) {
      // The copy the record named is gone: another resource, maybe another logical id's, holds
      // the name now, so only this logical id's entries go.
      if (oldCopyGoneCause(error, target.resourceType) !== undefined) {
        retire(registry, copyOf(target), true);
      }
      throw error;
    }
    if (confirmsRemoval(answer)) {
      retire(registry, copyOf(target));
      for (const listener of [...(removalListeners.get(registry.leftLiveReaders) ?? [])]) {
        listener(target.logicalId, copyOf(target));
      }
    } else if (answer?.outcome === 'deleted' && answer.stillRecorded === true) {
      // Another record names this very object, so it is not a copy left without a record.
      retire(registry, copyOf(target), true);
    }
    return answer;
  };
}

export async function sendGatedDelete(req: GatedDeleteRequest): Promise<DeleteAnswer> {
  return await gatedDeleteSend(req)();
}

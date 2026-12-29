import { oldCopyGoneCause } from '../old-copy-mismatch.js';
import type { ResourceProvider } from '../../types/resource.js';
import type { ResourceState, SupersededResourceRecord } from '../../types/state.js';
import { CdkdError } from '../../utils/error-handler.js';
import { safeMsg } from '../../utils/display-safe.js';
import { markDeleteChangedNothing } from '../../provisioning/delete-started.js';
import { markNonRetryable } from '../retryable-errors.js';
import { shownLogicalId } from './messages.js';
import { deleteWithRollbackRetry } from './replay-retry.js';
import { withReplayDeletePrinting } from './replay-scope.js';
import { markedReplayDelete, type ReplayDeleteMarks } from './replay-delete-marks.js';
import {
  holdingEntries,
  leftLiveCopyReaders,
  movedIdReaders,
  sameCopyIdentity,
  type CopyIdentity,
  type MovedIdCleanupQueue,
} from './replay-moved-id-cleanup.js';

/**
 * What a rollback delete removes. `new-copy` and `readopt`: a replacement's new copy; `created`: a
 * rolled-back CREATE; `moved-off`: the id a custom resource's revert moved off; `recreate-leftover`
 * and `failed-create`: what a failed create made, which no record names.
 */
export type GatedDeleteKind =
  | 'new-copy'
  | 'readopt'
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
  /** `moved-off`: the record that held the id, whose attributes the revert changed. */
  readonly record?: Pick<ResourceState, 'physicalId' | 'attributes'> | undefined;
  /** `moved-off`: the record the revert restored; an attribute it shares is no needle. */
  readonly restored?: Pick<ResourceState, 'attributes'> | undefined;
}

/** The run's left-live registry and the cleanup's queue: every queue of a run shares the first. */
export type DeleteRegistry = Pick<MovedIdCleanupQueue, 'leftLiveReaders' | 'pending'> &
  Partial<Pick<MovedIdCleanupQueue, 'records' | 'listedCopies'>>;

export const EMPTY_DELETE_REGISTRY: DeleteRegistry = { leftLiveReaders: [], pending: [] };

export interface RegistryHolders {
  /** Copies this run left live in AWS, recorded nowhere, that read the target. */
  readonly leftLive: readonly string[];
  /** Moved-off ids still queued for the cleanup that read the target. */
  readonly queued: readonly string[];
}

// The id itself, or an ARN or path ending in it (a role name inside its ARN): never a longer id.
function holdsLeaf(value: unknown, needle: string): boolean {
  if (typeof value === 'string') {
    return value === needle || value.endsWith(`:${needle}`) || value.endsWith(`/${needle}`);
  }
  if (typeof value !== 'object' || value === null) return false;
  return Object.values(value).some((v) => holdsLeaf(v, needle));
}

/**
 * The one registry verdict of every rollback delete. A new copy or a created resource is read by
 * dependency, copies a policy kept, attempts and saved reads aside (CloudFormation deletes under a
 * Retain-kept reader; a failed op's own revert decides for it); a moved-off id, or the copy a
 * revert's in-update replacement deletes, by `movedIdReaders`; what a failed create made by a
 * dependency whose record holds its exact physical id.
 */
export function registryHolders(
  target: GatedDeleteTarget,
  registry: DeleteRegistry
): RegistryHolders {
  const sorted = (ids: Iterable<string>): string[] => [...new Set(ids)].sort();
  const holding = holdingEntries(registry);
  switch (target.kind) {
    case 'new-copy':
    case 'readopt':
    case 'created':
      return leftLiveCopyReaders(registry, target.logicalId, targetNeedles(target, registry));
    case 'moved-off':
    case 'in-update-old': {
      // A provider's own in-update replacement is a new copy's delete to CloudFormation: a copy a
      // policy left, an attempt or a saved read does not hold it.
      const leftLiveReaders =
        target.kind === 'moved-off'
          ? holding
          : holding.filter(
              (r) =>
                r.attempt === undefined &&
                r.saved === undefined &&
                r.byPolicy === undefined &&
                r.waiting === undefined
            );
      const moved = target.record ?? { physicalId: target.physicalId };
      const rows: SupersededResourceRecord[] = registry.pending.map((p) => ({
        logicalId: p.logicalId,
        supersededAt: 0,
        state: p.sent,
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
            ...movedIdReaders(target.logicalId, moved, restored, [], leftLiveReaders),
            // A provider's own delete has no listed-reader check of its own: a listed copy holds.
            ...(target.kind === 'in-update-old'
              ? movedIdReaders(
                  target.logicalId,
                  moved,
                  restored,
                  registry.listedCopies?.() ?? [],
                  []
                )
              : []),
          ]),
        ].sort(),
        queued: movedIdReaders(
          target.logicalId,
          moved,
          restored,
          rows,
          target.kind === 'moved-off' ? [] : holding.filter((r) => r.waiting === true)
        ),
      };
    }
    case 'recreate-leftover':
    case 'failed-create': {
      const needle = target.physicalId;
      if (needle.trim() === '') return { leftLive: [], queued: [] };
      const reads = (logicalId: string, record: ResourceState | undefined): boolean =>
        logicalId !== target.logicalId &&
        Array.isArray(record?.dependencies) &&
        record.dependencies.includes(target.logicalId) &&
        holdsLeaf(record.properties, needle);
      return {
        leftLive: sorted(
          holding
            .filter(
              (r) =>
                r.attempt === undefined &&
                r.saved === undefined &&
                r.byPolicy === undefined &&
                r.waiting === undefined &&
                reads(r.logicalId, r.record)
            )
            .map((r) => r.logicalId)
        ),
        queued: sorted([
          ...registry.pending.filter((p) => reads(p.logicalId, p.sent)).map((p) => p.logicalId),
          ...holding
            .filter((r) => r.waiting === true && reads(r.logicalId, r.record))
            .map((r) => r.logicalId),
        ]),
      };
    }
  }
}

/** A recorded value that names one resource: long enough, and not a bare word (`String`). */
export function isIdentifierLike(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 8 && /[0-9:/._-]/.test(value);
}

/** The target's id and every identifier its copy's records carry (attributes, an ARN). */
function targetNeedles(target: GatedDeleteTarget, registry: DeleteRegistry): string[] {
  const record = registry.records?.[target.logicalId];
  const own = registry.leftLiveReaders.filter(
    (r) => r.attempt === undefined && r.saved === undefined && sameCopyIdentity(r, target)
  );
  const attributes = [
    ...Object.values(target.record?.attributes ?? {}),
    ...own.flatMap((r) => Object.values(r.record.attributes ?? {})),
    ...(record !== undefined && sameCopyIdentity({ logicalId: target.logicalId, record }, target)
      ? Object.values(record.attributes ?? {})
      : []),
  ];
  return [target.physicalId, ...attributes.filter(isIdentifierLike)];
}

/** The only removal from the registry: AWS no longer holds that copy (same id and type). */
function retire(registry: DeleteRegistry, target: CopyIdentity): void {
  for (let i = registry.leftLiveReaders.length - 1; i >= 0; i--) {
    const r = registry.leftLiveReaders[i]!;
    if (r.attempt === undefined && r.saved === undefined && sameCopyIdentity(r, target)) {
      registry.leftLiveReaders.splice(i, 1);
    }
  }
}

/** A delete answered gone (NotFound), or a provider's own replacement deleted the old copy. */
export function confirmGone(registry: DeleteRegistry, target: CopyIdentity): void {
  retire(registry, target);
}

/** Only a delete that removed the copy: not a skip, a hand-over, or a part left in place. */
function confirmsRemoval(answer: DeleteAnswer): boolean {
  if (answer === undefined) return true;
  return (
    answer.outcome === 'deleted' && answer.leftInPlace === undefined && answer.handedOver !== true
  );
}

export function holdsAny(holders: RegistryHolders): boolean {
  return holders.leftLive.length > 0 || holders.queued.length > 0;
}

export const ROLLBACK_DELETE_HELD = 'ROLLBACK_DELETE_HELD';

export function isDeleteHeld(error: unknown): boolean {
  return error instanceof CdkdError && error.code === ROLLBACK_DELETE_HELD;
}

/** A refusal the gate raises before anything is sent: a failed delete to every caller. */
export function deleteHeldError(target: GatedDeleteTarget, holders: RegistryHolders): CdkdError {
  const { leftLive, queued } = holders;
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
  const { target, registry, provider } = req;
  const refuseIfHeld = (): void => {
    const holders = registryHolders(target, registry);
    if (holdsAny(holders)) throw deleteHeldError(target, holders);
  };
  const attempt = (): Promise<DeleteAnswer> => {
    req.beforeSend?.();
    return withReplayDeletePrinting(req.printing, () =>
      provider.delete(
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
    let answer: DeleteAnswer;
    try {
      answer =
        req.marks === undefined
          ? await retried()
          : await markedReplayDelete(req.marks.marks, target.logicalId, retried);
    } catch (error) {
      // The copy the record named is gone: another resource holds the name now.
      if (oldCopyGoneCause(error, target.resourceType) !== undefined) retire(registry, target);
      throw error;
    }
    if (confirmsRemoval(answer)) retire(registry, target);
    return answer;
  };
}

export async function sendGatedDelete(req: GatedDeleteRequest): Promise<DeleteAnswer> {
  return await gatedDeleteSend(req)();
}

import { replayStackMask } from '../replay-scope.js';
import { sendGatedDelete } from '../delete-gate.js';
import { samePhysicalId } from '../../replacement-name-holder/name-keys.js';
import type { ResourceProvider } from '../../../types/resource.js';
import { createdBeforeFailure } from '../../../provisioning/auxiliary-failure.js';
import { deleteSkipReason } from '../../delete-outcome.js';
import { displaySafe, safeMsg } from '../../../utils/display-safe.js';
import { describeAwsFailure, VERBOSE_POINTER } from '../../../utils/aws-failure-text.js';
import { isMarkedNameTaken } from '../../../provisioning/name-taken.js';
import { protectionRefusalNote } from '../../../provisioning/protection-refusal.js';
import { markRedactedCause } from '../../retryable-errors.js';
import { refusalResourceType, shownLogicalId } from '../messages.js';
import type { ReplayOpScope } from '../replay-scope.js';
import { convertDeleteBag } from '../../scalar-coerce.js';
import { keepRetainedAccessKeys, keptKeyWriterBound } from '../../stack-access-keys.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { markNonRetryable } from '../../retryable-errors.js';
import type { ResourceState } from '../../../types/state.js';
import { noteLeftLiveCopy, type MovedIdCleanupQueue } from '../replay-moved-id-cleanup.js';
import { equalIdNamesDifferentResources, equalIdScopesAgree } from '../../type-change-guard.js';
import { seedCreated } from '../left-live-seed.js';

export interface MarkedRecreateScope {
  op: ReplayOpScope['op'];
  oldType: string;
  provider: ResourceProvider;
  properties: Record<string, unknown> | undefined;
  deletionPolicy: string | undefined;
  stateResources: ReplayOpScope['stateResources'];
  region: string;
  logger: ReplayOpScope['logger'];
  mask: ReplayOpScope['mask'];
  isInterrupted: ReplayOpScope['isInterrupted'];
  ctx: ReplayOpScope['ctx'];
  secrets: ReplayOpScope['secrets'];
  /** The run's moves: a made id left in AWS is no later re-create's (#9435). */
  noteKnown?: (physicalId: string) => void;
  movedIdCleanups: MovedIdCleanupQueue;
}

/**
 * These messages are persisted, and AWS error text can name the caller's ARN: reduce such failures
 * to their class, text at debug only.
 */
export function embeddedFailureText(
  error: unknown,
  logDetail?: (detail: string) => void
): { text: string; redacted: boolean } {
  const failure = describeAwsFailure(error);
  if (!(error instanceof Error) || !failure.redacted) {
    return {
      text: failure.detail.replaceAll(VERBOSE_POINTER, REPLAY_VERBOSE_POINTER),
      redacted: false,
    };
  }
  logDetail?.(failure.detail);
  return {
    text: failure.summary.replace(VERBOSE_POINTER, REPLAY_VERBOSE_POINTER),
    redacted: true,
  };
}

/** No `--verbose` here: a line that displays an untrusted value must carry no pasteable flag. */
const REPLAY_VERBOSE_POINTER = "Re-run with verbose logging for AWS's own message.";

export function stampRedacted(error: Error, redacted: boolean): Error {
  return redacted && error.cause instanceof Error ? markRedactedCause(error) : error;
}

/**
 * Never record as an orphan: the next deploy would adopt it. Delete it unless DeletionPolicy is
 * Retain/Snapshot or a state record holds the id. Throws only when a kept access key could not be
 * recorded.
 */
export async function deleteMarkedRecreate(
  error: unknown,
  s: MarkedRecreateScope
): Promise<boolean> {
  const madeId = createdBeforeFailure(error, s.op.logicalId, s.oldType);
  if (madeId === undefined) return false;
  const shown = `${shownLogicalId(s.op.logicalId)} (${refusalResourceType(s.oldType)})`;
  const id = s.mask(madeId);
  const made: ResourceState = {
    physicalId: madeId,
    resourceType: s.oldType,
    properties: s.properties ?? {},
    dependencies: s.op.previousState?.dependencies ?? [],
  };
  // Kept, never deleted, while a record may hold the id (scopes not proven different); and in the
  // registry too unless that record is proven the same resource.
  const route = s.op.previousState?.provisionedBy;
  const scopes = (r: ResourceState) => ({
    resourceType: s.oldType,
    physicalId: madeId,
    oldProperties: r.properties,
    newProperties: made.properties,
    oldLayer: r.provisionedBy,
    newLayer: route,
  });
  const holders = Object.values(s.stateResources).filter(
    (r) =>
      r?.resourceType === s.oldType &&
      typeof r.physicalId === 'string' &&
      samePhysicalId(s.oldType, r.physicalId, madeId) &&
      !equalIdNamesDifferentResources(scopes(r))
  );
  if (holders.length > 0) {
    if (!holders.some((r) => equalIdScopesAgree(scopes(r)))) {
      seedCreated(s.movedIdCleanups, s.op.logicalId, made);
    }
    return false;
  }
  // A create this rollback issued: in the registry until a confirmed delete.
  seedCreated(s.movedIdCleanups, s.op.logicalId, made);
  if (s.deletionPolicy === 'Retain' || s.deletionPolicy === 'Snapshot') {
    s.noteKnown?.(madeId);
    noteLeftLiveCopy(s.movedIdCleanups, s.op.logicalId, made, 'policy');
    const key = s.oldType === 'AWS::IAM::AccessKey' && keptKeyWriterBound();
    try {
      await keepRetainedAccessKeys(s.oldType, s.op.logicalId, madeId);
    } catch (keepError) {
      // Nothing else names the key: failing the op keeps the rollback from reporting it settled.
      throw markNonRetryable(
        new CdkdError(
          s.mask(
            safeMsg`Rollback: the failed re-create of ${shown} made ${id} before failing ` +
              safeMsg`(${displaySafe(describeAwsFailure(error).detail)}) and it is left in AWS ` +
              safeMsg`(DeletionPolicy: ${s.deletionPolicy}), but it could not be recorded ` +
              safeMsg`(${displaySafe(describeAwsFailure(keepError).detail)}). No record holds it: delete it yourself if ` +
              `it is not needed.`
          ),
          'KEPT_ACCESS_KEY_UNRECORDED'
        )
      );
    }
    s.logger.warn(
      safeMsg`  Rollback: the failed re-create of ${shown} made ${id} before failing; ` +
        safeMsg`it is left in AWS (DeletionPolicy: ${s.deletionPolicy}) and ` +
        (key
          ? `the stack's kept-resource record holds it — delete it yourself if it is not needed`
          : `no record holds it — delete it yourself if it is not needed`)
    );
    return false;
  }
  s.logger.info(
    safeMsg`  Rollback: deleting ${id}, which the failed re-create of ${shown} made before failing`
  );
  let failure: string | undefined;
  let protectionNote = '';
  let nameTaken = false;
  try {
    const madeDeleteProps = await convertDeleteBag(s.oldType, s.properties, [
      s.secrets,
      s.ctx.logOnlyNeedlesFor?.(s.op.logicalId),
    ]);
    const outcome = await sendGatedDelete({
      target: {
        kind: 'recreate-leftover',
        logicalId: s.op.logicalId,
        physicalId: madeId,
        resourceType: s.oldType,
        properties: s.properties ?? {},
      },
      registry: s.movedIdCleanups,
      provider: s.provider,
      resourceType: s.oldType,
      properties: madeDeleteProps,
      context: {
        expectedRegion: s.region,
        maskStackSecretNames: replayStackMask(s),
        stackHoldersStillAttached: true,
        deletionPolicy: 'Delete',
        ...(s.stateResources[s.op.logicalId] !== undefined && { recordNamesAnother: true }),
        maskSecrets: s.mask,
      },
      printing: s,
      retry: s,
    });
    failure = deleteSkipReason(outcome);
  } catch (deleteError) {
    failure = describeAwsFailure(deleteError).detail;
    protectionNote = protectionRefusalNote(deleteError, madeId);
    nameTaken = isMarkedNameTaken(deleteError);
  }
  if (failure === undefined) return true;
  noteLeftLiveCopy(s.movedIdCleanups, s.op.logicalId, made, 'unrecorded');
  s.logger.warn(
    safeMsg`  Rollback: could not delete ${id}, which the failed re-create of ${shown} made before ` +
      safeMsg`failing (${s.mask(failure)})${protectionNote}; no record holds it` +
      (nameTaken
        ? '. Leave the resource holding that name alone unless it is yours'
        : ' — delete it yourself')
  );
  return false;
}

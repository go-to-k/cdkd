import type {
  ReplaceChange,
  ReplacementCopy,
  ResourceUpdateResult,
  UpdateContext,
} from '../../types/resource.js';
import type { ResourceState, SupersededResourceRecord } from '../../types/state.js';
import {
  inUpdateRepoint,
  listable,
  retainedDeleteFirstRefusal,
  type InUpdateRepoint,
} from '../deploy-engine/replacement/in-update-repoint.js';
import { isStandaloneInlinePolicyType } from '../inline-policy-claims.js';
import { replacementMarkerUnsaved } from '../deploy-engine/replacement/delete-marker.js';
import { canRecordSuperseded } from '../superseded-resources.js';
import { keptCopyIdentity } from './replaced-survivor.js';
import { replayReplaceHooks } from './replay-delete-marks.js';
import { noteLeftLiveCopy, type MovedIdCleanupQueue } from './replay-moved-id-cleanup.js';
import { confirmGone, deleteHeldError, holdsAny, registryHolders } from './delete-gate.js';
import { seedCreated } from './left-live-seed.js';
import type { RecordedSecretValues } from '../secret-redaction.js';
import type { RollbackExecutorContext } from './types.js';
import { redactRollbackRecord } from './replay-secrets.js';
import { recordAfterRollbackUpdate } from './replay-retry.js';
import { rollbackRetainsNewResource } from './messages.js';
import { keepRetainedAccessKeys } from '../stack-access-keys.js';
import { getStackRecords } from '../stack-records-scope.js';
import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';

export interface ReplayInUpdateRepointInput {
  logicalId: string;
  stateResources: Record<string, ResourceState>;
  /** The record the revert's `update()` addresses: the copy it deletes. */
  current: ResourceState;
  /** What the step records once `update()` returns, before its result is applied. */
  restored: () => ResourceState | Promise<ResourceState>;
  /** Applied to the re-pointed record as the step applies it to its own. */
  finish?: ((record: ResourceState) => ResourceState) | undefined;
  ctx: Pick<RollbackExecutorContext, 'deleteMarks' | 'providerRegistry' | 'region'>;
  hooks: MovedIdCleanupQueue;
  afterOp: ((logicalId: string) => Promise<void> | void) | undefined;
  secrets: RecordedSecretValues;
  stackName: string;
  inlinePolicyClaimed: unknown;
  onReplace?: (() => void) | undefined;
}

/** A revert's `update()` hooks, re-pointing the record at the copy before the old one's delete. */
export function replayInUpdateRepoint(input: ReplayInUpdateRepointInput): {
  hooks: Pick<UpdateContext, 'beforeReplace' | 'beforeOldDelete' | 'retainOldOnReplace'>;
  repoint: RevertRepoint;
} {
  const { logicalId, stateResources, current, ctx } = input;
  const marks = ctx.deleteMarks;
  const record = input.hooks?.onSuperseded;
  const unlist = input.hooks?.onSupersededSettled;
  let entry: SupersededResourceRecord | undefined;
  const repoint = inUpdateRepoint({
    logicalId,
    retains: rollbackRetainsNewResource(current),
    repoint: async (copy) => {
      if (record === undefined || unlist === undefined || !listable(current, copy)) return false;
      const claimed = isStandaloneInlinePolicyType(current.resourceType)
        ? input.inlinePolicyClaimed || undefined
        : undefined;
      if (!canRecordSuperseded(current, { inlinePolicyClaimed: claimed })) return false;
      const { verifiable, recorded } = await keptCopyIdentity(
        ctx,
        current.resourceType,
        current.physicalId
      );
      if (!verifiable) return false;
      const policy = current.updateReplacePolicy;
      entry = {
        logicalId,
        supersededAt: Date.now(),
        state: current,
        ...recorded,
        ...((policy === 'Delete' || policy === 'Snapshot' || policy === 'RetainExceptOnCreate') && {
          updateReplacePolicy: policy,
        }),
      };
      stateResources[logicalId] = repointedRecord(input, copy, await input.restored());
      record(entry);
      return true;
    },
    putBack: () => {
      stateResources[logicalId] = current;
      if (entry !== undefined) unlist?.(entry);
      entry = undefined;
    },
    drop: () => {
      if (entry !== undefined) unlist?.(entry);
      entry = undefined;
    },
    save: async () => {
      if (marks?.saveNow !== undefined) await marks.saveNow();
      else await input.afterOp?.(logicalId);
    },
    mark: async () => {
      await marks?.beforeDelete(logicalId);
    },
    unsaved: (error) => replacementMarkerUnsaved('rollback', input.stackName, logicalId, error),
  });
  const retains = rollbackRetainsNewResource(current);
  const replaceHooks = replayReplaceHooks(marks, logicalId, input.onReplace);
  const repoints = marks !== undefined || record !== undefined || retains;
  let createdFirst = false;
  // The provider deletes the record's copy itself: the delete gate decides it first.
  const refuseIfHeld = (copy?: ReplacementCopy): void => {
    const target = {
      kind: 'in-update-old' as const,
      logicalId,
      physicalId: current.physicalId,
      resourceType: current.resourceType,
      properties: current.properties,
      provisionedBy: current.provisionedBy,
      dependencies: current.dependencies,
      record: current,
      ...(copy?.attributes !== undefined && { restored: { attributes: copy.attributes } }),
    };
    const holders = registryHolders(target, input.hooks);
    if (holdsAny(holders)) throw deleteHeldError(target, holders);
  };
  return {
    hooks: {
      ...(retains && { retainOldOnReplace: true }),
      beforeReplace: async (order: 'create-first' | 'delete-first', change?: ReplaceChange) => {
        if (retains && order === 'delete-first' && change?.cfnUpdatesInPlace !== true) {
          throw retainedDeleteFirstRefusal(logicalId);
        }
        // The record's copy may outlive the replacement: in the registry until AWS lets it go.
        seedCreated(input.hooks, logicalId, current);
        if (order === 'delete-first') refuseIfHeld();
        createdFirst = order === 'create-first';
        await replaceHooks.beforeReplace?.(order);
      },
      beforeOldDelete: async (copy: ReplacementCopy) => {
        refuseIfHeld(copy);
        if (repoints) await repoint.beforeOldDelete(copy);
      },
    },
    repoint: confirmingDelete(
      retains
        ? keepingRetained(repoint, logicalId, current, () => createdFirst, input.hooks)
        : repoint,
      logicalId,
      current,
      input.hooks
    ),
  };
}

/** A replacement the provider finished deleted the record's copy: its entry goes. */
function confirmingDelete(
  repoint: RevertRepoint,
  logicalId: string,
  current: ResourceState,
  queue: MovedIdCleanupQueue
): RevertRepoint {
  const confirm = (result: RevertResult): RevertResult => {
    if (
      result?.wasReplaced === true &&
      result.outcome !== 'partial' &&
      result.oldRetained !== true &&
      result.oldPhysicalIdLeftForCleanup !== true &&
      result.physicalId !== current.physicalId
    ) {
      confirmGone(queue, logicalId, current);
    }
    return result;
  };
  return {
    ...repoint,
    settling: async (sent) => confirm(await repoint.settling(sent)),
    around:
      (send) =>
      async (...args) =>
        confirm(await repoint.around(send)(...args)),
  };
}

type RevertResult = ResourceUpdateResult | undefined;

/** The re-point a revert's send goes through; its result is the provider's update result. */
export interface RevertRepoint extends Pick<InUpdateRepoint, 'beforeOldDelete' | 'settle'> {
  settling(sent: Promise<RevertResult>): Promise<RevertResult>;
  around<A extends unknown[]>(
    send: (...args: A) => Promise<RevertResult>
  ): (...args: A) => Promise<RevertResult>;
}

/** `UpdateReplacePolicy: Retain` on the record the revert replaced keeps that resource, untracked. */
function keepingRetained(
  repoint: InUpdateRepoint,
  logicalId: string,
  current: ResourceState,
  createdFirst: () => boolean,
  queue: MovedIdCleanupQueue
): RevertRepoint {
  // A delete-first replacement already deleted the record's resource: nothing is kept.
  const kept = async (result: RevertResult): Promise<RevertResult> => {
    if (
      !createdFirst() ||
      result === undefined ||
      result.wasReplaced !== true ||
      (result.physicalId === current.physicalId && result.oldRetained !== true) ||
      result.outcome === 'partial' ||
      result.nothingRetained === true
    ) {
      return result;
    }
    await keepRetainedAccessKeys(current.resourceType, logicalId, current.physicalId);
    getStackRecords()?.ccCreateKeys?.retain(logicalId, current);
    noteLeftLiveCopy(queue, logicalId, current, 'policy');
    return {
      ...result,
      outcome: 'partial',
      reason:
        `UpdateReplacePolicy: Retain kept the ${current.resourceType} ` +
        `(${displayPhysicalId(current.resourceType, current.physicalId)}) this rollback ` +
        `replaced; it is live and no longer tracked by cdkd`,
    };
  };
  return {
    ...repoint,
    settling: async (sent) => kept(await repoint.settling(sent)),
    around:
      (send) =>
      async (...args) =>
        kept(await repoint.around(send)(...args)),
  };
}

/** Module scope: gen-provider-replace-branches.ts reads one in a walked body as a replace site. */
const REPLACED = { wasReplaced: true } as const;

function repointedRecord(
  input: ReplayInUpdateRepointInput,
  copy: ReplacementCopy,
  base: ResourceState
): ResourceState {
  const replaced = recordAfterRollbackUpdate(base, {
    ...REPLACED,
    physicalId: copy.physicalId,
    ...(copy.attributes !== undefined && { attributes: copy.attributes }),
  });
  return redactRollbackRecord(
    input.finish?.(replaced) ?? replaced,
    input.secrets,
    new Set([input.ctx.region, input.stackName]),
    base.properties,
    base.attributes
  );
}

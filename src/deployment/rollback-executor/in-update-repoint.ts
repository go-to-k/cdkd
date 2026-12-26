import type { ReplacementCopy, UpdateContext } from '../../types/resource.js';
import type { ResourceState, SupersededResourceRecord } from '../../types/state.js';
import {
  inUpdateRepoint,
  listable,
  type InUpdateRepoint,
} from '../deploy-engine/replacement/in-update-repoint.js';
import { isStandaloneInlinePolicyType } from '../inline-policy-claims.js';
import { replacementMarkerUnsaved } from '../deploy-engine/replacement/delete-marker.js';
import { canRecordSuperseded } from '../superseded-resources.js';
import { keptCopyIdentity } from './replaced-survivor.js';
import { replayReplaceHooks } from './replay-delete-marks.js';
import type { MovedIdCleanupQueue } from './replay-moved-id-cleanup.js';
import type { RecordedSecretValues } from '../secret-redaction.js';
import type { RollbackExecutorContext } from './types.js';
import { redactRollbackRecord } from './replay-secrets.js';
import { recordAfterRollbackUpdate } from './replay-retry.js';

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
  hooks: MovedIdCleanupQueue | undefined;
  afterOp: ((logicalId: string) => Promise<void> | void) | undefined;
  secrets: RecordedSecretValues;
  stackName: string;
  inlinePolicyClaimed: unknown;
  onReplace?: (() => void) | undefined;
}

/** A revert's `update()` hooks, re-pointing the record at the copy before the old one's delete. */
export function replayInUpdateRepoint(input: ReplayInUpdateRepointInput): {
  hooks: Pick<UpdateContext, 'beforeReplace' | 'beforeOldDelete'>;
  repoint: InUpdateRepoint;
} {
  const { logicalId, stateResources, current, ctx } = input;
  const marks = ctx.deleteMarks;
  const record = input.hooks?.onSuperseded;
  const unlist = input.hooks?.onSupersededSettled;
  let entry: SupersededResourceRecord | undefined;
  const repoint = inUpdateRepoint({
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
  return {
    hooks: {
      ...replayReplaceHooks(marks, logicalId, input.onReplace),
      // With neither a marker nor a superseded list, the hook would do nothing.
      ...((marks !== undefined || record !== undefined) && {
        beforeOldDelete: (copy: ReplacementCopy) => repoint.beforeOldDelete(copy),
      }),
    },
    repoint,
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

/**
 * The live Cloud Control model a CC update's patch builder reads
 * (go-to-k/cdkd#8073).
 *
 * Several patch corrections complete or prune the generated patch from the
 * model Cloud Control will apply it to: the nested read-only / create-only
 * carry (go-to-k/cdkd#6294, #6553), the read-back exclusive keys
 * (go-to-k/cdkd#6818, #8046), the read-back empty / default removals. The read
 * used to be best-effort with every failure swallowed at debug level, so a
 * throttled `GetResource` (the account's rate spent by a parallel deploy) sent
 * the patch UNcompleted: an `AWS::Lightsail::Instance` whose `Hardware` op
 * lacked the live read-only `CpuCount` / `RamSizeInGb` was refused
 * (`readOnlyProperties [/properties/Hardware/CpuCount, ...] cannot be
 * updated`) where CloudFormation applies the same change. Measured: the
 * refused deploy made no successful `GetResource` before its `UpdateResource`
 * while the account's `GetResource` calls were throttled 11-21 per second.
 *
 * So the read retries throttle-shaped failures, and a correction that NEEDS
 * the model (it is completing an op Cloud Control refuses without it) refuses
 * the update before anything is sent when the read is STILL throttled, naming
 * the cause, instead of sending a patch Cloud Control refuses with a message
 * that points at the template. Any other failed read (a missing resource, a
 * refused `GetResource`, no model) keeps the earlier behaviour, which
 * the #6294 tests pin unless a caller requires a model even on a permanent
 * read failure (#8325). Otherwise the patch goes as generated, since that
 * failure will not clear on a re-run and AWS may not hold the member.
 *
 * The read-back empty-key / default removals (#6569, #6676, #7237) and the
 * RDS option-group pruning (#7238) stay on the best-effort `read`: they read
 * on every update of a listed type, needed or not, so refusing there would
 * fail updates that never needed the correction; the #7799 empty-key retry
 * re-reads after a refusal.
 */

import { ProvisioningError } from '../../utils/error-handler.js';
import { safeMsg } from '../../utils/display-safe.js';
import type { CloudControlProvider } from '../cloud-control-provider.js';
import type { IdLogSink } from './id-log.js';
import type { JsonPatchOp } from '../json-patch-generator.js';
import type { UpdateContext } from '../../types/resource.js';
import {
  CC_READ_MODEL_OFF_FEATURE_SETTINGS,
  measuredFeatureKeysNeedingModel,
} from '../cc-read-model-omitted-enablers.js';
import { readCcResourceModelOutcome, type CcModelReadOutcome } from './read.js';

const refusedBeforeSendErrors = new WeakSet<object>();
const warnedKeys = new WeakMap<object, Set<string>>();

/**
 * go-to-k/cdkd#8814: whether `error` is {@link requireFeatureKeysModel}'s
 * refusal, made before that run of the update wrote anything (no measured type
 * has a write ahead of it: a reimport, a segment tag step or a pre-send step).
 * A #8098 re-send refused this way is a re-send not made
 * (`late-apply-settle.ts`), never a failed update: the first send was applied.
 */
export function isRefusedBeforeSend(error: unknown): boolean {
  return typeof error === 'object' && error !== null && refusedBeforeSendErrors.has(error);
}

export interface UpdateLiveModel {
  /** The model, read once and shared; `undefined` when it could not be read. */
  read(): Promise<Record<string, unknown> | undefined>;
  /**
   * The model for a correction that cannot be made without it: throws a
   * {@link ProvisioningError} naming `purpose` when the read was still
   * throttled after its retries. Set requireModel when a missing model
   * would risk sending a successful but incomplete patch.
   */
  readRequired(
    purpose: string,
    requireModel?: boolean
  ): Promise<Record<string, unknown> | undefined>;
  /** Forget the shared read: something was written to AWS since. */
  invalidate(): void;
  /**
   * go-to-k/cdkd#8175: the shared read's model if one has COMPLETED, without
   * making one (`undefined`: none made, none completed yet, or it failed, or
   * none since the last invalidate). A read still in flight is not used: it
   * may land after a write.
   */
  peek?(): Record<string, unknown> | undefined;
}

export function updateLiveModel(
  readOutcome: () => Promise<CcModelReadOutcome>,
  ids: { logicalId: string; physicalId: string; resourceType: string }
): UpdateLiveModel {
  let pending: Promise<CcModelReadOutcome> | undefined;
  let settled: Record<string, unknown> | undefined;
  const outcome = (): Promise<CcModelReadOutcome> => {
    if (pending !== undefined) return pending;
    const started = readOutcome();
    pending = started;
    void started.then(
      (result) => {
        if (pending === started && 'model' in result) settled = result.model;
      },
      () => undefined
    );
    return started;
  };
  return {
    read: async () => {
      const result = await outcome();
      return 'model' in result ? result.model : undefined;
    },
    readRequired: async (purpose, requireModel = false) => {
      const result = await outcome();
      if ('model' in result) return result.model;
      if (!result.transient && !requireModel) return undefined;
      const reason = result.transient ? ', still throttled after retries' : '';
      const remedy = result.transient
        ? 'Re-run the deploy once fewer Cloud Control calls run in this account and region'
        : 'Check the resource and read permissions, then retry';
      throw new ProvisioningError(
        safeMsg`Failed to update resource ${ids.logicalId}: cdkd could not read the current ` +
          safeMsg`${ids.resourceType} model from Cloud Control (${result.failure}${reason}), ` +
          safeMsg`and the update needs it to ${purpose}, so nothing was sent to Cloud Control. ${remedy} ` +
          `(go-to-k/cdkd#8073).`,
        ids.resourceType,
        ids.logicalId,
        ids.physicalId
      );
    },
    invalidate: () => {
      pending = undefined;
      settled = undefined;
    },
    peek: () => settled,
  };
}

/** {@link updateLiveModel} over `provider`'s throttle-retrying `GetResource`. */
export function updateLiveModelOf(
  provider: CloudControlProvider,
  ids: { logicalId: string; physicalId: string; resourceType: string },
  log: IdLogSink
): UpdateLiveModel {
  return updateLiveModel(
    () =>
      readCcResourceModelOutcome.call(provider, ids.resourceType, ids.physicalId, log, {
        retryThrottles: true,
      }),
    ids
  );
}

/** The purpose line of a carry read: the paths the op must hold, by name. */
export function carryPurpose(gaps: ReadonlyArray<readonly string[]>): string {
  return `carry ${gaps.map((gap) => gap.join('.')).join(', ')} into the op rewriting the object that holds ${gaps.length === 1 ? 'it' : 'them'}`;
}

/**
 * go-to-k/cdkd#8814: reads the model through `readRequired` when the update of
 * a template bag (a deploy or a rollback replay, not `drift --revert`) leaves a
 * measured feature key to a pass that needs it
 * ({@link measuredFeatureKeysNeedingModel}), so a read still throttled after
 * its retries refuses the update before anything is sent instead of sending
 * the key as the read model holds it (audit logging resumed, #8800). A read
 * failure a re-run will not clear still sends as generated (#6294). The read is
 * the shared one the send's passes use, so a successful one costs nothing extra.
 */
export async function requireFeatureKeysModel(
  target: { logicalId: string; resourceType: string },
  patch: readonly JsonPatchOp[],
  desired: Record<string, unknown>,
  context: UpdateContext | undefined,
  live: Pick<UpdateLiveModel, 'readRequired'>,
  log: Pick<IdLogSink, 'warn'>
): Promise<void> {
  if (context?.desiredFromAwsReadback === true) return;
  const { logicalId, resourceType } = target;
  const keys = measuredFeatureKeysNeedingModel(resourceType, patch, desired);
  if (keys.length === 0) return;
  const off = (k: string): boolean =>
    (CC_READ_MODEL_OFF_FEATURE_SETTINGS[resourceType] ?? []).includes(k);
  const purpose = keys
    .map((k) =>
      off(k)
        ? `remove ${k}, which the template does not declare`
        : `send ${k} as declared, not as the read model holds it`
    )
    .join(' and ');
  let model: Record<string, unknown> | undefined;
  try {
    model = await live.readRequired(purpose);
  } catch (error) {
    if (typeof error === 'object' && error !== null) refusedBeforeSendErrors.add(error);
    throw error;
  }
  if (model !== undefined) return;
  // A read a re-run will not clear (gone, denied, no model) sends as generated (#6294): say so.
  // Once per key per update() call: a #8098 re-send re-runs this with the same log.
  const warned = warnedKeys.get(log) ?? new Set<string>();
  warnedKeys.set(log, warned);
  for (const k of keys.filter((key) => !warned.has(key))) {
    warned.add(k);
    log.warn(
      off(k)
        ? safeMsg`${logicalId}: ${k} sent without its removal: the read model could not be read, so the feature the template turned off may resume (for LoggingProperties, audit logging). Check the resource and the cloudformation:GetResource permission, then redeploy (go-to-k/cdkd#8814).`
        : safeMsg`${logicalId}: ${k} sent as the read model holds it: the read model could not be read, so the feature the template declares may stay off. Check the resource and the cloudformation:GetResource permission, then redeploy (go-to-k/cdkd#8814).`
    );
  }
}

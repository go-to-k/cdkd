/**
 * A correction that needs the model refuses on a throttled read; best-effort ones must not, since
 * they read even when nothing needs correcting.
 */

import { ProvisioningError } from '../../utils/error-handler.js';
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import { safeMsg } from '../../utils/display-safe.js';
import type { CloudControlProvider } from '../cloud-control-provider.js';
import type { IdLogSink } from './id-log.js';
import type { JsonPatchOp } from '../json-patch-generator.js';
import type { UpdateContext } from '../../types/resource.js';
import {
  CC_READ_MODEL_OFF_FEATURE_SETTINGS,
  isFixedOnceOn,
  measuredFeatureKeysNeedingModel,
} from '../cc-read-model-omitted-enablers.js';
import {
  getTopLevelWriteOnlyProperties,
  WriteOnlyLookupUnresolvedError,
} from '../write-only-properties.js';
import type { IncompleteReadEvidence } from '../incomplete-cc-read.js';
import { readCcResourceModelOutcome, type CcModelReadOutcome } from './read.js';

const refusedBeforeSendErrors = new WeakSet<object>();
const liveModels = new WeakMap<object, UpdateLiveModel>();
const liveReadEvidence = new WeakMap<object, IncompleteReadEvidence & { logicalId: string }>();
const warnedKeys = new WeakMap<object, Set<string>>();

/**
 * True only if this run of the update wrote nothing: a re-send refused this way is a re-send not
 * made, not a failed update (the first send applied).
 */
export function isRefusedBeforeSend(error: unknown): boolean {
  return typeof error === 'object' && error !== null && refusedBeforeSendErrors.has(error);
}

export interface UpdateLiveModel {
  read(): Promise<Record<string, unknown> | undefined>;
  /** Set requireModel when a missing model risks a successful but incomplete patch. */
  readRequired(
    purpose: string,
    requireModel?: boolean
  ): Promise<Record<string, unknown> | undefined>;
  /** The failure of a read AWS did not answer for now, so another one can. */
  unanswered?(): Promise<string | undefined>;
  /** Whether the read failed for good, with this text in the error. */
  failedWith?(text: string): Promise<boolean>;
  invalidate(): void;
  /** Never use a read still in flight: it may land after a write. */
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
      // A read that confirms comes after the write.
      const sent = purpose.startsWith('confirm ')
        ? 'AWS accepted the change but it is not confirmed'
        : 'so nothing was sent to Cloud Control';
      throw new ProvisioningError(
        safeMsg`Failed to update resource ${ids.logicalId}: cdkd could not read the current ` +
          safeMsg`${ids.resourceType} model from Cloud Control (${result.failure}${reason}), ` +
          safeMsg`and the update needs it to ${purpose}, ${sent}. ${remedy} ` +
          `(go-to-k/cdkd#8073).`,
        ids.resourceType,
        ids.logicalId,
        ids.physicalId
      );
    },
    unanswered: async () => {
      const result = await outcome();
      return !('model' in result) && (result.transient || result.unanswered === true)
        ? result.failure
        : undefined;
    },
    failedWith: async (text) => {
      const result = await outcome();
      return !('model' in result) && !result.transient && result.mentions?.(text) === true;
    },
    invalidate: () => {
      pending = undefined;
      settled = undefined;
    },
    peek: () => settled,
  };
}

/** What the record proves AWS returns, for each model read of the update that logs to `log`. */
export function noteLiveReadEvidence(
  log: IdLogSink,
  evidence: IncompleteReadEvidence & { logicalId: string }
): void {
  liveReadEvidence.set(log, evidence);
}

export function updateLiveModelOf(
  provider: CloudControlProvider,
  ids: { logicalId: string; physicalId: string; resourceType: string },
  log: IdLogSink
): UpdateLiveModel {
  const live = updateLiveModel(
    () =>
      readCcResourceModelOutcome.call(provider, ids.resourceType, ids.physicalId, log, {
        retryThrottles: true,
        evidence: liveReadEvidence.get(log),
      }),
    ids
  );
  liveModels.set(log, live);
  return live;
}

/** The model of the update that logs to `log`, or a refusal that names why it could not be read. */
export async function requireModelBeforeSend(
  log: object | undefined,
  purpose: string
): Promise<Record<string, unknown>> {
  try {
    const model = await (log && liveModels.get(log))?.readRequired(purpose, true);
    if (model !== undefined) return model;
  } catch (error) {
    if (error instanceof ProvisioningError) refusedBeforeSendErrors.add(error);
    throw error;
  }
  throw new Error(`cdkd has no Cloud Control model, and the update needs it to ${purpose}`);
}

export function exclusiveKeysModel(
  live: UpdateLiveModel,
  log: object
): (requireModel: boolean) => Promise<Record<string, unknown> | undefined> {
  const purpose = 'remove the other spelling AWS reads back beside the written one';
  return (requireModel) =>
    requireModel ? requireModelBeforeSend(log, purpose) : live.readRequired(purpose);
}

export function carryPurpose(gaps: ReadonlyArray<readonly string[]>): string {
  return `carry ${gaps.map((gap) => gap.join('.')).join(', ')} into the op rewriting the object that holds ${gaps.length === 1 ? 'it' : 'them'}`;
}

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
    // Sent without this setting, the feature turns on for good without it.
    const mustRead = keys.some((k) => isFixedOnceOn(resourceType, k));
    model = await live.readRequired(purpose, mustRead);
  } catch (error) {
    if (typeof error === 'object' && error !== null) refusedBeforeSendErrors.add(error);
    throw error;
  }
  if (model !== undefined) return;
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

/**
 * Refuse even under replayingState: a patch built without write-only names loses those values or
 * gets handler defaults.
 */
export async function writeOnlyPropertiesOrRefuse(
  resourceType: string,
  logicalId: string,
  physicalId: string
): Promise<ReadonlySet<string>> {
  try {
    return await getTopLevelWriteOnlyProperties(resourceType);
  } catch (error) {
    if (!(error instanceof WriteOnlyLookupUnresolvedError)) throw error;
    throw markNonRetryable(
      new ProvisioningError(
        `Refusing to update ${logicalId} (${resourceType}): ${error.message}. An update ` +
          `without them would drop their values, or apply the type's defaults there. ` +
          `Grant cloudformation:DescribeType, or re-run once its throttling subsides.`,
        resourceType,
        logicalId,
        physicalId,
        error
      )
    );
  }
}

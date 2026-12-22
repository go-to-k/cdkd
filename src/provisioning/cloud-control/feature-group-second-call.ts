/**
 * For a group that ever had a TTL, the handler sends a change SageMaker accepted a second time, with an
 * empty `TtlDuration`, and reports the refusal of that call.
 */
import type { ProgressEvent } from '@aws-sdk/client-cloudcontrol';
import { enclosingDeadlineRemainingMs } from '../../deployment/resource-deadline.js';
import type { JsonPatchOp } from '../json-patch-generator.js';
import { patchTouchedTopLevelKeys } from './failed-update-marks.js';
import { waitUnlessInterrupted } from './handler-settle.js';
import { CloudControlOperationFailedError } from './shared.js';
import { showsDesired } from './unapplied-update.js';

type Bag = Readonly<Record<string, unknown>>;

export const FEATURE_GROUP_TYPE = 'AWS::SageMaker::FeatureGroup';
const REFUSAL = 'specify more than one action when you update a FeatureGroup';
const POLL_MS = 5_000;
export const SECOND_CALL_BOUND_MS = 60_000;

const isBag = (value: unknown): value is Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
/** `showsDesired` skips a member the live side lacks; here that member is not proven. */
const showsEach = (sent: unknown, live: unknown): boolean =>
  isBag(sent) &&
  isBag(live) &&
  Object.keys(sent).every(
    (name) => live[name] !== undefined && showsDesired(sent[name], live[name])
  );

/** SageMaker never removes a feature, so the group can hold more than the sent ones. */
export function showsFeatures(sent: unknown, live: unknown): boolean {
  if (!Array.isArray(sent) || !Array.isArray(live)) return false;
  return sent.every(
    (feature) =>
      isBag(feature) &&
      live.some(
        (held) =>
          isBag(held) &&
          held['FeatureName'] === feature['FeatureName'] &&
          held['FeatureType'] !== undefined &&
          showsDesired(feature, held)
      )
  );
}

function showsStore(sent: unknown, live: unknown): boolean {
  if (!isBag(sent) || !isBag(live)) return false;
  const [ttl, held] = [sent['TtlDuration'], live['TtlDuration']];
  return ttl === undefined ? held === undefined : showsEach(ttl, held);
}

/** Every member an update can change, each one `UpdateFeatureGroup` action. */
export const FEATURE_GROUP_ACTIONS: ReadonlyMap<string, (sent: unknown, live: unknown) => boolean> =
  new Map([
    ['FeatureDefinitions', showsFeatures],
    ['OnlineStoreConfig', showsStore],
    [
      'ThroughputConfig',
      (sent, live) => showsEach(sent === undefined ? { ThroughputMode: 'OnDemand' } : sent, live),
    ],
  ]);

function isSecondCallRefusal(resourceType: string, error: unknown): boolean {
  return (
    resourceType === FEATURE_GROUP_TYPE &&
    error instanceof CloudControlOperationFailedError &&
    error.ccOperation === 'UPDATE' &&
    error.ccErrorCode === 'InvalidRequest' &&
    error.message.includes(REFUSAL)
  );
}

/** `wait`, or the group's own model once it shows everything the reportedly failed update sent. */
export async function settleSecondCallRefusal(
  wait: Promise<ProgressEvent>,
  input: {
    logicalId: string;
    resourceType: string;
    patch: readonly JsonPatchOp[];
    desired: Bag;
    read: () => Promise<Bag | undefined>;
    sleep: (ms: number) => Promise<void>;
    debug: (message: string) => void;
  }
): Promise<ProgressEvent> {
  try {
    return await wait;
  } catch (error) {
    const { logicalId, resourceType, patch, desired } = input;
    if (!isSecondCallRefusal(resourceType, error)) throw error;
    const sent = patchTouchedTopLevelKeys(patch);
    if (sent.some((name) => !FEATURE_GROUP_ACTIONS.has(name))) throw error;
    const start = Date.now();
    for (;;) {
      const live = await input.read();
      const missing =
        live && sent.filter((name) => !FEATURE_GROUP_ACTIONS.get(name)!(desired[name], live[name]));
      if (missing?.length === 0) {
        input.debug(
          `${logicalId}: Cloud Control reported a failure, but AWS holds the sent ${sent.join(', ')} (go-to-k/cdkd#8945)`
        );
        return { OperationStatus: 'SUCCESS', ResourceModel: JSON.stringify(live) };
      }
      // Two missing actions were refused on the first call, which changes nothing.
      if ((missing?.length ?? 0) > 1 || Date.now() - start + POLL_MS > SECOND_CALL_BOUND_MS)
        throw error;
      if (enclosingDeadlineRemainingMs() <= POLL_MS) throw error;
      if (!(await waitUnlessInterrupted(input.sleep, POLL_MS, `The update of ${logicalId}`))) {
        throw error;
      }
    }
  }
}

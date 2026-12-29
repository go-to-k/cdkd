import { isDeepStrictEqual } from 'node:util';
import type { Detector } from '@aws-sdk/client-frauddetector';
import { usableText } from '../../frauddetector-model.js';
import {
  applyTags,
  listVersions,
  readDetector,
  readEventType,
  readVersion,
  type FraudApi,
} from './api.js';
import { putDetector } from './create.js';
import {
  droppedMembers,
  settleEventType,
  settleInlineEntities,
  type EntityChange,
} from './entities.js';
import { namedEntities, type DetectorModel } from './model.js';
import { deleteOwned, NONE_SERVED, shownKeys, versionKey, type Owned } from './ownership.js';
import { notePartsPlanned } from '../../tag-sends.js';
import {
  currentVersionId,
  ownRules,
  retireVersions,
  setStatus,
  settleRules,
  settleVersion,
  type CreatedVersions,
} from './versions.js';

export interface UpdateSteps extends Pick<
  EntityChange,
  'api' | 'mask' | 'attempts' | 'warn' | 'refuseExisting'
> {
  /** Throws when the detector is not the recorded one. */
  confirmDetector: (live: Detector | undefined) => void;
  /** Before the first write of the property, so that a failure keeps it to be sent again. */
  unsettle: (property: string) => void;
  /** `value` as in {@link ownedItem}. */
  onMade: (key: string, value: string | null) => void;
  /** Returns only where the update must go on without dropping them. */
  onDropped: (keys: readonly string[]) => void;
  replaying: boolean;
  /** DetectorVersionStatus of the last update that landed. */
  settledStatus: unknown;
}

/**
 * Entities, then the event type (a rule may only use its variables), then rules and the detector
 * version. `created` collects what a failure takes back; `owned` is brought up to date.
 */
export async function updateDetector(
  model: DetectorModel,
  previous: DetectorModel,
  recordedVersionId: unknown,
  resend: { eventType: boolean; rules: boolean; tags: boolean },
  owned: Owned,
  steps: UpdateSteps,
  created: CreatedVersions
): Promise<string> {
  notePartsPlanned();
  const { api } = steps;
  const { detectorId } = model;
  // Throws AWS's not-found for a detector that is gone.
  const versions = await listVersions(api, detectorId);
  const detector = await readDetector(api, detectorId);
  steps.confirmDetector(detector);
  const eventTypeChanged =
    resend.eventType || !isDeepStrictEqual(model.eventType, previous.eventType);
  let dropped: string[] = [];
  if (eventTypeChanged && model.eventType.inline) {
    dropped = droppedMembers(
      model.eventType,
      previous.eventType,
      await readEventType(api, model.eventType.name)
    );
    if (dropped.length > 0) steps.onDropped(dropped);
  }

  const change: EntityChange = {
    ...steps,
    previous,
    resend: resend.eventType || resend.rules,
    onCreated: (key, createdTime) => {
      owned.entities.set(key, createdTime);
      steps.onMade(key, createdTime);
    },
    isOwned: (key, live) => owned.entities.get(key) === live.createdTime,
  };
  const rulesChanged = resend.rules || !isDeepStrictEqual(model.rules, previous.rules);
  if (eventTypeChanged) steps.unsettle('EventType');
  if (rulesChanged) steps.unsettle('Rules');
  await settleInlineEntities(model, change);
  if (eventTypeChanged) await settleEventType(model, change);

  if (detector !== undefined && usableText(detector.description) !== model.description) {
    steps.unsettle('Description');
    await api.client.send(putDetector(model, false));
  }
  if (resend.tags || !isDeepStrictEqual(model.tags, previous.tags)) {
    steps.unsettle('Tags');
    await applyTags(api, detector?.arn, previous.tags, model.tags, resend.tags);
  }

  const currentId = currentVersionId(versions, recordedVersionId, previous.status);
  const current =
    currentId === undefined ? undefined : await readVersion(api, detectorId, currentId);
  if (model.status !== previous.status) steps.unsettle('DetectorVersionStatus');
  if (model.mode !== previous.mode) steps.unsettle('RuleExecutionMode');
  if (
    !isDeepStrictEqual(model.externalModelEndpoints, previous.externalModelEndpoints) ||
    !isDeepStrictEqual(model.modelVersions, previous.modelVersions)
  ) {
    steps.unsettle('AssociatedModels');
  }
  const rules = await settleRules(api, model, previous.rules, current, resend.rules, created);
  const serving = versions.find((v) => v.status === 'ACTIVE')?.detectorVersionId;
  // An earlier try of this update may have activated one already: then what served before that.
  const earlier = (id: string | undefined): string | null =>
    steps.replaying || id === undefined ? null : (owned.versions.get(id) ?? null);
  const isOwn = (id: string | undefined): boolean => id !== undefined && owned.versions.has(id);
  let tookOver = earlier(currentId);
  const versionId = await settleVersion(
    api,
    model,
    rules,
    // A rollback could not take back the activation of a version that no record holds.
    isOwn(currentId) || current?.status === model.status ? current : undefined,
    created,
    async ({ arn }) => {
      if (isOwn(currentId)) {
        await applyTags(api, arn, previous.tags, model.tags, resend.tags);
      } else if (resend.tags || !isDeepStrictEqual(model.tags, previous.tags)) {
        steps.warn(
          `detector version ${currentId} keeps its tags: the record does not show that cdkd made it`
        );
      }
    },
    (id, activates) => {
      tookOver = activates ? (earlier(serving) ?? serving ?? NONE_SERVED) : null;
      steps.onMade(versionKey(id), tookOver);
    }
  );
  // Taking the new version back after its predecessor is deleted would leave the detector empty.
  ownRules(owned, created.rules, steps.mask);
  created.rules = [];
  created.detectorVersionId = undefined;
  if (steps.replaying && model.status === 'DRAFT' && serving !== undefined) {
    // The write this undoes activated a version; what served before it serves again.
    const before = owned.versions.get(serving) ?? null;
    if (before !== null) {
      const back = versions.some((v) => v.detectorVersionId === before);
      await setStatus(api, detectorId, back ? before : serving, back ? 'ACTIVE' : 'INACTIVE');
    }
  }
  if (currentId !== undefined && currentId !== versionId && !owned.versions.has(currentId)) {
    steps.warn(
      `detector version ${currentId} stays: the record does not show that cdkd made it. The destroy deletes it with the detector`
    );
  }
  for (const id of owned.versions.keys()) owned.versions.set(id, null);
  if (versionId !== currentId || isOwn(versionId)) owned.versions.set(versionId, tookOver);
  // A rollback to a draft needs the version that served beside the draft.
  const kept = steps.settledStatus === 'DRAFT' ? tookOver : null;
  await retire(api, model, [versionId, kept], dropped, owned, steps);
  return versionId;
}

/** The update has landed: what cannot be cleaned up now stays recorded for the next one. */
async function retire(
  api: FraudApi,
  model: DetectorModel,
  keptVersions: ReadonlyArray<string | null>,
  dropped: readonly string[],
  owned: Owned,
  steps: UpdateSteps
): Promise<void> {
  const named = namedEntities(model);
  const givenUp = [...owned.entities.keys()].filter((key) => named.get(key)?.inline === false);
  if (givenUp.length > 0) {
    for (const key of givenUp) owned.entities.delete(key);
    steps.warn(
      `${shownKeys(givenUp, steps.mask)} is no longer Inline: true, so cdkd will not delete it`
    );
  }
  try {
    const superseded = [...owned.versions.keys()].filter((id) => !keptVersions.includes(id));
    await retireVersions(api, model.detectorId, superseded, owned);
    const unused = [...owned.entities].filter(
      ([key]) => !named.has(key) && !key.startsWith('event-type/') && !dropped.includes(key)
    );
    const { deleted, kept } = await deleteOwned(api, new Map(unused));
    for (const key of deleted) owned.entities.delete(key);
    if (kept.length > 0) {
      steps.warn(
        `${shownKeys(kept, steps.mask)} stays: it is in use, or was made again since cdkd made it`
      );
    }
  } catch (error) {
    steps.warn(
      `could not delete a superseded version or an unused entity (${
        error instanceof Error ? error.name : 'unknown error'
      }); a later update or the destroy deletes it`
    );
  }
}

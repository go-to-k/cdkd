import { PutDetectorCommand } from '@aws-sdk/client-frauddetector';
import type { ResourceCreateResult } from '../../../types/resource.js';
import { readDetector, readEntity, type FraudApi } from './api.js';
import { settleEventType, settleInlineEntities, type EntityChange } from './entities.js';
import { inlineEntities, sdkTags, type DetectorModel } from './model.js';
import {
  confirmAttempts,
  deleteOwned,
  detectorKey,
  noneOwned,
  type Attempts,
  type Owned,
} from './ownership.js';
import {
  ownRules,
  removeDetector,
  settleRules,
  settleVersion,
  type CreatedVersions,
} from './versions.js';

export interface CreateSteps extends Pick<
  EntityChange,
  'api' | 'mask' | 'warn' | 'refuseExisting'
> {
  /** `existed`: before the first write; else another caller made it since. */
  refuseDetector: (existed: boolean) => never;
  /** Right after AWS holds the detector. */
  onDetector: (arn: string) => void;
  finish: (arn: string, versionId: string, owned: Owned) => Promise<ResourceCreateResult>;
}

/** Both also hold the detector itself. */
export type CreateProgress = { owned: Owned; attempts: Attempts; writing: boolean };

export const newProgress = (): CreateProgress => ({
  owned: noneOwned(),
  attempts: new Map(),
  writing: false,
});

export const putDetector = (model: DetectorModel, withTags: boolean): PutDetectorCommand =>
  new PutDetectorCommand({
    detectorId: model.detectorId,
    eventTypeName: model.eventType.name,
    ...(model.description !== undefined && { description: model.description }),
    ...(withTags && sdkTags(model.tags)),
  });

/** CloudFormation's order. What `progress` collects is this call's own, for a failure to delete. */
export async function createDetector(
  model: DetectorModel,
  steps: CreateSteps,
  progress: CreateProgress
): Promise<ResourceCreateResult> {
  const { api } = steps;
  const { owned, attempts } = progress;
  const key = detectorKey(model.detectorId);
  if ((await readDetector(api, model.detectorId)) !== undefined) steps.refuseDetector(true);
  for (const entity of inlineEntities(model).filter((e) => e.kind !== 'outcome')) {
    if ((await readEntity(api, entity.kind, entity.name)) !== undefined) {
      steps.refuseExisting(entity);
    }
  }
  const change: EntityChange = {
    ...steps,
    attempts,
    previous: undefined,
    resend: false,
    onCreated: (made, createdTime) => owned.entities.set(made, createdTime),
    isOwned: () => false,
  };
  progress.writing = true;
  await settleInlineEntities(model, change);
  await settleEventType(model, change);
  attempts.set(key, 'sent');
  await api.creator.send(putDetector(model, true));
  attempts.set(key, 'made');
  let arn: string | undefined;
  const unproven = await confirmAttempts(api, attempts, (made, createdTime, liveArn) => {
    owned.entities.set(made, createdTime);
    if (made === key) arn = liveArn;
  });
  if (unproven.includes(key)) steps.refuseDetector(false);
  if (arn === undefined) throw new Error('Fraud Detector returned no ARN for the detector');
  steps.onDetector(arn);
  const created: CreatedVersions = { rules: [] };
  const rules = await settleRules(api, model, [], undefined, false, created);
  const versionId = await settleVersion(api, model, rules, undefined, created);
  owned.versions.set(versionId, null);
  ownRules(owned, created.rules, steps.mask);
  return steps.finish(arn, versionId, owned);
}

/**
 * Returns what stays: `kept` is in use, and `unproven` exists after a write that failed, so another
 * caller may have made it.
 */
export async function undoCreate(
  api: FraudApi,
  model: DetectorModel,
  progress: CreateProgress
): Promise<{ kept: string[]; unproven: string[] }> {
  const { owned, attempts } = progress;
  const key = detectorKey(model.detectorId);
  const unproven = await confirmAttempts(api, attempts, (made, time) =>
    owned.entities.set(made, time)
  );
  unproven.push(...attempts.keys());
  const made = owned.entities.get(key);
  // Another caller may have made it again since.
  if (made !== undefined && (await readDetector(api, model.detectorId))?.createdTime === made) {
    await removeDetector(api, model.detectorId);
  }
  owned.entities.delete(key);
  return { kept: (await deleteOwned(api, owned.entities)).kept, unproven };
}

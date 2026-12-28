import {
  CreateDetectorVersionCommand,
  CreateRuleCommand,
  DeleteDetectorCommand,
  DeleteDetectorVersionCommand,
  DeleteRuleCommand,
  UpdateDetectorVersionStatusCommand,
  UpdateRuleVersionCommand,
  type DetectorVersionSummary,
  type GetDetectorVersionResult,
  type Rule,
  type RuleDetail,
} from '@aws-sdk/client-frauddetector';
import { throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';
import { usableText } from '../../frauddetector-model.js';
import {
  applyTags,
  isInUse,
  isMissing,
  listRules,
  listVersions,
  orMissing,
  readVersion,
  type FraudApi,
} from './api.js';
import type { Owned } from './ownership.js';
import { noteFreshTags } from '../../tag-list.js';
import { planningTagsOf, tagHolderAt } from '../../tag-sends.js';
import { DEFAULT_MODE, sameItems, sdkTags, type DetectorModel, type RuleModel } from './model.js';

/** Rule and detector versions this operation created, for a failure to take back. */
export interface CreatedVersions {
  rules: Rule[];
  detectorVersionId?: string | undefined;
}

const ruleRef = (rule: Pick<Rule, 'ruleId' | 'ruleVersion'>): string =>
  `${rule.ruleId}/${rule.ruleVersion}`;

/** An id that is a secret value is not recorded: its rule then stays until the destroy. */
export function ownRules(
  owned: Owned,
  rules: readonly Rule[],
  mask: (text: string) => string
): void {
  for (const rule of rules) {
    if (mask(String(rule.ruleId)) === rule.ruleId) owned.rules.add(ruleRef(rule));
  }
}

const byNumber = (a: string | undefined, b: string | undefined): number => Number(a) - Number(b);

function matches(rule: RuleModel, live: RuleDetail): boolean {
  return (
    live.expression === rule.expression &&
    live.language === rule.language &&
    usableText(live.description) === rule.description &&
    sameItems(
      live.outcomes ?? [],
      rule.outcomes.map((o) => o.name)
    )
  );
}

/**
 * The live version the record stands for. A version left INACTIVE lost its place to a later one,
 * also where the record missed that. With none recorded, `declared` tells a draft just written from
 * the version serving beside it.
 */
export function currentVersionId(
  versions: readonly DetectorVersionSummary[],
  recorded: unknown,
  declared?: unknown
): string | undefined {
  const own = versions.find((v) => v.detectorVersionId === recorded);
  if (own !== undefined && own.status !== 'INACTIVE') return own.detectorVersionId;
  const newest = [...versions].sort((a, b) => byNumber(b.detectorVersionId, a.detectorVersionId));
  const written = own === undefined ? newest.find((v) => v.status === declared) : undefined;
  const active = newest.find((v) => v.status === 'ACTIVE');
  return (written ?? active ?? own ?? newest[0])?.detectorVersionId;
}

/** A rule version cannot change, so a changed rule gets a new one and an equal one in use is kept. */
export async function settleRules(
  api: FraudApi,
  model: DetectorModel,
  previous: readonly RuleModel[],
  current: GetDetectorVersionResult | undefined,
  resendTags: boolean,
  created: CreatedVersions
): Promise<Rule[]> {
  const { detectorId } = model;
  const live = await listRules(api, detectorId);
  const inUse = new Set((current?.rules ?? []).map(ruleRef));
  const settled: Rule[] = [];
  for (const rule of model.rules) {
    const holder = tagHolderAt(['Rules', rule.id]);
    const versions = live
      .filter((r) => r.ruleId === rule.id)
      .sort((a, b) => byNumber(b.ruleVersion, a.ruleVersion));
    // Only one in use: another may hold tags the record does not name.
    const reuse = versions.find((r) => inUse.has(ruleRef(r as Rule)) && matches(rule, r));
    if (reuse !== undefined) {
      const recorded = previous.find((r) => r.id === rule.id)?.tags;
      await planningTagsOf([holder], () =>
        applyTags(api, reuse.arn, recorded, rule.tags, resendTags)
      );
      settled.push({ detectorId, ruleId: rule.id, ruleVersion: reuse.ruleVersion });
      continue;
    }
    const content = {
      expression: rule.expression,
      language: rule.language as 'DETECTORPL',
      outcomes: rule.outcomes.map((o) => o.name),
      ...(rule.description !== undefined && { description: rule.description }),
      ...sdkTags(rule.tags),
    };
    const latest = versions[0]?.ruleVersion;
    throwIfDeadlineExpired();
    const { rule: made } =
      latest === undefined
        ? await api.creator.send(new CreateRuleCommand({ detectorId, ruleId: rule.id, ...content }))
        : await api.creator.send(
            new UpdateRuleVersionCommand({
              rule: { detectorId, ruleId: rule.id, ruleVersion: latest },
              ...content,
            })
          );
    if (made?.ruleVersion === undefined) {
      throw new Error('Fraud Detector returned no version for a rule it created');
    }
    planningTagsOf([holder], () => noteFreshTags(rule.tags));
    created.rules.push(made);
    settled.push({ detectorId, ruleId: rule.id, ruleVersion: made.ruleVersion });
  }
  return settled;
}

function holds(
  live: GetDetectorVersionResult,
  model: DetectorModel,
  rules: readonly Rule[]
): boolean {
  const models = (list: GetDetectorVersionResult['modelVersions']): string[] =>
    (list ?? []).map((m) => [m.modelType, m.modelId, m.modelVersionNumber].join('/'));
  return (
    usableText(live.description) === model.description &&
    (live.ruleExecutionMode ?? DEFAULT_MODE) === model.mode &&
    // In order: FIRST_MATCHED stops at the first rule that matches.
    (live.rules ?? []).map(ruleRef).join() === rules.map(ruleRef).join() &&
    sameItems(live.externalModelEndpoints ?? [], model.externalModelEndpoints) &&
    sameItems(models(live.modelVersions), models(model.modelVersions))
  );
}

/**
 * CloudFormation writes a new version for every change and, taking ACTIVE to DRAFT, leaves the
 * active one serving beside the new draft. A draft is not edited in place either: a failure would
 * leave it half changed.
 */
export async function settleVersion(
  api: FraudApi,
  model: DetectorModel,
  rules: readonly Rule[],
  current: GetDetectorVersionResult | undefined,
  created: CreatedVersions,
  /** For a version that is used again. */
  retag: (current: GetDetectorVersionResult) => Promise<void> = async () => {},
  /** Before AWS may hold the version in that state. */
  onVersion: (id: string, activates: boolean) => void = () => {}
): Promise<string> {
  const { detectorId } = model;
  const wantsActive = model.status === 'ACTIVE';
  let id: string | undefined;
  let status: string | undefined;
  if (
    current !== undefined &&
    holds(current, model, rules) &&
    (wantsActive || current.status === 'DRAFT')
  ) {
    id = current.detectorVersionId;
    status = current.status;
    await retag(current);
  } else {
    const made = await api.creator.send(
      new CreateDetectorVersionCommand({
        detectorId,
        rules: [...rules],
        ruleExecutionMode: model.mode as 'FIRST_MATCHED',
        externalModelEndpoints: model.externalModelEndpoints,
        modelVersions: model.modelVersions,
        ...(model.description !== undefined && { description: model.description }),
        ...sdkTags(model.tags),
      })
    );
    id = made.detectorVersionId;
    created.detectorVersionId = id;
    if (id !== undefined) onVersion(id, false);
  }
  if (id === undefined) throw new Error('Fraud Detector returned no detector version id');
  if (wantsActive && status !== 'ACTIVE') {
    onVersion(id, true);
    await setStatus(api, detectorId, id, 'ACTIVE');
  }
  return id;
}

export const setStatus = async (
  { client }: FraudApi,
  detectorId: string,
  detectorVersionId: string,
  status: 'ACTIVE' | 'INACTIVE'
): Promise<void> => {
  throwIfDeadlineExpired();
  await client.send(
    new UpdateDetectorVersionStatusCommand({ detectorId, detectorVersionId, status })
  );
};

/** `false`: another detector version uses it, so it stays. */
async function deleteRuleVersion({ client }: FraudApi, rule: Rule): Promise<boolean> {
  throwIfDeadlineExpired();
  try {
    await client.send(new DeleteRuleCommand({ rule }));
  } catch (error) {
    if (isInUse(error)) return false;
    if (!isMissing(error)) throw error;
  }
  return true;
}

async function deleteVersion(api: FraudApi, detectorId: string, id: string): Promise<void> {
  throwIfDeadlineExpired();
  await orMissing(() =>
    api.client.send(new DeleteDetectorVersionCommand({ detectorId, detectorVersionId: id }))
  );
}

export async function takeBack(
  api: FraudApi,
  detectorId: string,
  created: CreatedVersions
): Promise<void> {
  if (created.detectorVersionId !== undefined) {
    await deleteVersion(api, detectorId, created.detectorVersionId);
  }
  for (const rule of created.rules) await deleteRuleVersion(api, rule);
}

/**
 * Deletes the versions in `superseded` that serve no traffic, with the rule versions cdkd made
 * that only they used, and drops from `owned` what is gone. An ACTIVE one stays, as with CloudFormation. The
 * destroy deletes a rule version left here: it deletes every one of the detector.
 */
export async function retireVersions(
  api: FraudApi,
  detectorId: string,
  superseded: readonly string[],
  owned: Owned
): Promise<void> {
  const live = superseded.length === 0 ? [] : await listVersions(api, detectorId);
  for (const id of superseded) {
    const status = live.find((v) => v.detectorVersionId === id)?.status;
    if (status === 'ACTIVE') continue;
    const { rules } = status === undefined ? {} : await readVersion(api, detectorId, id);
    if (status !== undefined) await deleteVersion(api, detectorId, id);
    owned.versions.delete(id);
    for (const rule of rules ?? []) {
      const ref = ruleRef(rule);
      if (owned.rules.has(ref) && (await deleteRuleVersion(api, rule))) owned.rules.delete(ref);
    }
  }
}

/**
 * Fraud Detector deletes no detector that has a version or a rule, nor an ACTIVE version. A version
 * or a rule that is gone says nothing about the detector.
 */
export async function removeDetector(
  api: FraudApi,
  detectorId: string,
  progress: { stripped: boolean } = { stripped: false }
): Promise<void> {
  for (const version of (await orMissing(() => listVersions(api, detectorId))) ?? []) {
    const id = version.detectorVersionId;
    if (id === undefined) continue;
    if (version.status === 'ACTIVE') {
      await orMissing(() => setStatus(api, detectorId, id, 'INACTIVE'));
      progress.stripped = true;
    }
    await deleteVersion(api, detectorId, id);
    progress.stripped = true;
  }
  for (const { ruleId, ruleVersion } of (await orMissing(() => listRules(api, detectorId))) ?? []) {
    await deleteRuleVersion(api, { detectorId, ruleId, ruleVersion } as Rule);
    progress.stripped = true;
  }
  await orMissing(() => api.client.send(new DeleteDetectorCommand({ detectorId })));
}

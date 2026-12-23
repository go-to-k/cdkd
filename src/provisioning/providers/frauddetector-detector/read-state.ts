import type { GetDetectorVersionResult } from '@aws-sdk/client-frauddetector';
import { isPlainObject } from '../../cc-patch-model.js';
import {
  EVENT_TYPE_MEMBERS,
  fraudEntityName,
  isInline,
  usableText,
  type InlineKind,
} from '../../frauddetector-model.js';
import {
  listedIn,
  listRules,
  listVersions,
  orMissing,
  readDetector,
  readEntity,
  readEventType,
  readTags,
  readVersion,
  type FraudApi,
} from './api.js';
import { declaredStatus } from './model.js';
import { currentVersionId } from './versions.js';

type Bag = Record<string, unknown>;

/** Order means nothing here. `Rules` is ordered: FIRST_MATCHED stops at the first match. */
export const UNORDERED_PATHS: readonly string[] = [
  'AssociatedModels',
  'EventType.EntityTypes',
  'EventType.EventVariables',
  'EventType.Labels',
  'Rules.Outcomes',
];

const entries = (value: unknown): Bag[] =>
  Array.isArray(value) ? value.filter(isPlainObject) : [];

/** What AWS lists, in the declared order and with the rest after it. */
function inDeclaredOrder(
  declared: readonly Bag[],
  names: readonly string[]
): Array<{ name: string; entry: Bag | undefined }> {
  const listed = declared.flatMap((entry) => {
    const name = fraudEntityName(entry);
    return name !== undefined && names.includes(name) ? [{ name, entry }] : [];
  });
  const rest = names.filter((name) => !listed.some((l) => l.name === name)).sort();
  return [...listed, ...rest.map((name) => ({ name, entry: undefined }))];
}

async function tagsField(
  api: FraudApi,
  arn: string | undefined,
  declared: unknown
): Promise<{ Tags?: unknown }> {
  if (arn === undefined) return {};
  const tags = await readTags(api, arn);
  return tags.length > 0 || declared != null ? { Tags: tags } : {};
}

const textField = (key: string, value: unknown): Bag => {
  const text = usableText(value);
  return text === undefined ? {} : { [key]: text };
};

/** A referenced entity reads back as the template names it: its settings are another resource's. */
async function entityBag(
  api: FraudApi,
  kind: InlineKind,
  name: string,
  entry: Bag | undefined
): Promise<Bag> {
  if (entry !== undefined && !isInline(entry)) return { ...entry };
  const live = await readEntity(api, kind, name);
  if (live === undefined) return { Name: name };
  return {
    Name: name,
    ...(entry !== undefined && { Inline: entry['Inline'] }),
    ...textField('Description', live.description),
    ...(kind === 'variable' && {
      ...textField('DataSource', live.dataSource),
      ...textField('DataType', live.dataType),
      ...(live.defaultValue !== undefined && { DefaultValue: live.defaultValue }),
      ...textField('VariableType', live.variableType),
    }),
    ...(await tagsField(api, live.arn, entry?.['Tags'])),
  };
}

async function entityBags(
  api: FraudApi,
  kind: InlineKind,
  declared: unknown,
  names: readonly string[]
): Promise<Bag[]> {
  const bags: Bag[] = [];
  for (const { name, entry } of inDeclaredOrder(entries(declared), names)) {
    bags.push(await entityBag(api, kind, name, entry));
  }
  return bags;
}

async function eventTypeBag(api: FraudApi, name: string, declared: unknown): Promise<Bag> {
  const bag = isPlainObject(declared) ? declared : undefined;
  if (bag !== undefined && !isInline(bag)) {
    return fraudEntityName(bag) === name ? { ...bag } : { Name: name };
  }
  const live = await readEventType(api, name);
  if (live === undefined) return { Name: name };
  const members: Bag = {};
  for (const [key, kind] of EVENT_TYPE_MEMBERS) {
    members[key] = await entityBags(api, kind, bag?.[key], listedIn(live, kind));
  }
  return {
    Name: name,
    ...(bag !== undefined && { Inline: bag['Inline'] }),
    ...textField('Description', live.description),
    ...(await tagsField(api, live.arn, bag?.['Tags'])),
    ...members,
  };
}

async function ruleBags(
  api: FraudApi,
  detectorId: string,
  version: GetDetectorVersionResult,
  declared: unknown
): Promise<Bag[]> {
  const live = await listRules(api, detectorId);
  const declaredRules = entries(declared);
  const used = (version.rules ?? []).flatMap(
    (ref) =>
      live.find((rule) => rule.ruleId === ref.ruleId && rule.ruleVersion === ref.ruleVersion) ?? []
  );
  const bags: Bag[] = [];
  for (const rule of used) {
    const entry = declaredRules.find((d) => d['RuleId'] === rule.ruleId);
    bags.push({
      RuleId: rule.ruleId,
      // Optional in a template: an undeclared one is no drift.
      ...((entry === undefined || entry['DetectorId'] !== undefined) && { DetectorId: detectorId }),
      Expression: rule.expression,
      ...((entry === undefined || entry['Language'] !== undefined) && { Language: rule.language }),
      ...textField('Description', rule.description),
      Outcomes: await entityBags(api, 'outcome', entry?.['Outcomes'], rule.outcomes ?? []),
      ...(await tagsField(api, rule.arn, entry?.['Tags'])),
    });
  }
  return bags;
}

const ARN_HEAD = /^(arn:[^:]+:frauddetector:[^:]+:\d*:)/;

function modelBags(detectorArn: string, version: GetDetectorVersionResult): Bag[] {
  const head = ARN_HEAD.exec(detectorArn)?.[1] ?? '';
  return [
    ...(version.externalModelEndpoints ?? []).map((name) => `${head}external-model/${name}`),
    ...(version.modelVersions ?? []).map(
      (m) => m.arn ?? `${head}model-version/${m.modelType}/${m.modelId}/${m.modelVersionNumber}`
    ),
  ].map((Arn) => ({ Arn }));
}

/** `undefined`: AWS holds no such detector. */
export async function readDetectorState(
  api: FraudApi,
  detectorId: string,
  physicalId: string,
  recordedVersionId: unknown,
  properties: Bag | undefined
): Promise<Bag | undefined> {
  const detector = await readDetector(api, detectorId);
  if (detector === undefined) return undefined;
  const id = currentVersionId(
    await listVersions(api, detectorId),
    recordedVersionId,
    properties && declaredStatus(properties)
  );
  const version =
    id === undefined ? undefined : await orMissing(() => readVersion(api, detectorId, id));
  const models = version === undefined ? [] : modelBags(physicalId, version);
  return {
    DetectorId: detectorId,
    ...textField('Description', detector.description),
    ...(version !== undefined && {
      ...textField('DetectorVersionStatus', version.status),
      ...textField('RuleExecutionMode', version.ruleExecutionMode),
    }),
    ...(detector.eventTypeName !== undefined && {
      EventType: await eventTypeBag(api, detector.eventTypeName, properties?.['EventType']),
    }),
    Rules:
      version === undefined ? [] : await ruleBags(api, detectorId, version, properties?.['Rules']),
    ...((models.length > 0 || properties?.['AssociatedModels'] != null) && {
      AssociatedModels: models,
    }),
    ...(await tagsField(api, detector.arn, properties?.['Tags'])),
  };
}
